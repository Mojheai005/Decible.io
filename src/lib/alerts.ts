// ===========================================
// OPS ALERTS — tell a person when something engine-wide breaks
// ===========================================
// From 28 Sep to 12 Oct 2026 two voice providers were out of credit and the
// only trace was log lines nobody read, which Vercel discards within a day.
//
// Where alerts go, from config/alerts.json in the private Storage bucket (so no
// Vercel change is needed):
//   1. `email`: sent directly over SMTP (scripts/set-alert-email.mjs).
//   2. `webhookUrl`: POSTed as JSON { text, content } (scripts/set-alert-webhook.mjs).
//      ALERT_WEBHOOK_URL in Vercel overrides this address.
//   3. `whatsapp` (scripts/set-alert-whatsapp.mjs): only for alerts that pass
//      `whatsapp` values (a provider low on or out of credit), at most once
//      every 3 hours per alert, on top of the email. Either a Pabbly Connect
//      webhook, POSTed once per number as { phone, param1, param2 } for a
//      workflow whose AiSensy step sends the template, or AiSensy's API directly
//      (apiKey + campaignName).
// The webhook is used only when there is no email set or the email fails, so
// one broken channel cannot silence an alert again (Pabbly Connect ran out of
// tasks in Dec 2026 and nobody was told). With neither, alerts are only logged
// as event "ops.alert". Each alert key is sent at most once an hour across all
// server instances, using the existing check_rate_limit database function.
//
// Call it after the user has been answered (next/server `after`), never on
// the request's critical path: during an outage it runs for every failure.
// ===========================================
import nodemailer from 'nodemailer'
import { logger } from './logger'
import { checkRateLimit } from './rate-limiter'
import { getAdminClient } from './supabase/admin'

const ONE_HOUR_MS = 60 * 60 * 1000
const CONFIG_BUCKET = process.env.ESCALATION_BUCKET || 'support-escalations'
const CONFIG_PATH = 'config/alerts.json'

interface EmailSettings { host: string; port: number; user: string; pass: string; from: string; to: string[] }
interface WhatsAppSettings { to: string[]; webhookUrl?: string; apiKey?: string; campaignName?: string }
interface AlertSettings { email: EmailSettings | null; webhookUrl: string | null; whatsapp: WhatsAppSettings | null }
const WHATSAPP_QUIET_MS = 3 * ONE_HOUR_MS
const AISENSY_URL = 'https://backend.aisensy.com/campaign/t1/api/v2'
let stored: { at: number; settings: AlertSettings } | null = null

function readEmailSettings(value: unknown): EmailSettings | null {
    if (!value || typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    const to = Array.isArray(v.to) ? v.to.filter((t): t is string => typeof t === 'string' && t.includes('@')) : []
    if (typeof v.host !== 'string' || typeof v.port !== 'number' || typeof v.user !== 'string'
        || typeof v.pass !== 'string' || typeof v.from !== 'string' || to.length === 0) return null
    return { host: v.host, port: v.port, user: v.user, pass: v.pass, from: v.from, to }
}

function readWhatsAppSettings(value: unknown): WhatsAppSettings | null {
    if (!value || typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    const to = Array.isArray(v.to) ? v.to.filter((t): t is string => typeof t === 'string' && /^\d{11,15}$/.test(t)) : []
    if (!to.length) return null
    if (typeof v.webhookUrl === 'string' && v.webhookUrl.startsWith('https://')) return { webhookUrl: v.webhookUrl, to }
    if (typeof v.apiKey !== 'string' || !v.apiKey || typeof v.campaignName !== 'string' || !v.campaignName) return null
    return { apiKey: v.apiKey, campaignName: v.campaignName, to }
}

/** The saved settings, re-read every 10 minutes. */
async function alertSettings(): Promise<AlertSettings> {
    if (stored && Date.now() - stored.at < 10 * 60 * 1000) return stored.settings
    const settings: AlertSettings = { email: null, webhookUrl: null, whatsapp: null }
    try {
        const { data } = await getAdminClient().storage.from(CONFIG_BUCKET).download(CONFIG_PATH)
        if (data) {
            const saved = JSON.parse(await data.text()) as { webhookUrl?: unknown; email?: unknown; whatsapp?: unknown }
            if (typeof saved.webhookUrl === 'string' && saved.webhookUrl.startsWith('https://')) settings.webhookUrl = saved.webhookUrl
            settings.email = readEmailSettings(saved.email)
            settings.whatsapp = readWhatsAppSettings(saved.whatsapp)
        }
    } catch {
        // Nothing saved (or storage unreachable): the alert is still logged.
    }
    settings.webhookUrl = process.env.ALERT_WEBHOOK_URL?.trim() || settings.webhookUrl
    stored = { at: Date.now(), settings }
    return settings
}

async function sendEmail(email: EmailSettings, message: string): Promise<void> {
    const transport = nodemailer.createTransport({
        host: email.host,
        port: email.port,
        secure: email.port === 465,
        requireTLS: email.port !== 465, // never send the password unencrypted
        auth: { user: email.user, pass: email.pass },
        connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
    })
    try {
        await transport.sendMail({
            from: { name: 'Decible', address: email.from },
            to: email.to,
            subject: message.length > 120 ? `${message.slice(0, 117)}...` : message,
            text: message,
        })
    } finally {
        transport.close()
    }
}

/**
 * WhatsApp template values may not hold line breaks, tabs or runs of spaces, and
 * Pabbly's AiSensy step splits its values at commas: 1,23,456 becomes 123456 and any
 * other comma becomes " -".
 */
const templateValue = (v: string) =>
    v.replace(/\s+/g, ' ').replace(/(\d),(?=\d)/g, '$1').replace(/\s*,\s*/g, ' - ').trim().slice(0, 200)

/** Sends the template to every number; throws naming the numbers that were refused. */
async function sendWhatsApp(wa: WhatsAppSettings, params: string[]): Promise<void> {
    const refused: string[] = []
    const values = params.map(templateValue)
    for (const destination of wa.to) {
        try {
            const res = await fetch(wa.webhookUrl || process.env.AISENSY_API_URL || AISENSY_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(wa.webhookUrl
                    ? { phone: destination, param1: values[0] ?? '', param2: values[1] ?? '' }
                    : {
                        apiKey: wa.apiKey, campaignName: wa.campaignName, destination, userName: 'Decible alerts',
                        templateParams: values, source: 'decible-alerts',
                    }),
                signal: AbortSignal.timeout(8000),
            })
            const body = await res.json().catch(() => null) as { success?: unknown; message?: unknown; errorMessage?: unknown } | null
            if (!res.ok || body?.success === false || body?.success === 'false') {
                refused.push(`...${destination.slice(-4)}: ${String(body?.errorMessage ?? body?.message ?? `HTTP ${res.status}`).slice(0, 120)}`)
            }
        } catch (err) {
            refused.push(`...${destination.slice(-4)}: ${err instanceof Error ? err.message : String(err)}`)
        }
    }
    if (refused.length) throw new Error(refused.join('; '))
}

async function postWebhook(url: string, message: string): Promise<void> {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // `text` for Slack and Google Chat, `content` for Discord
        body: JSON.stringify({ text: message, content: message }),
        signal: AbortSignal.timeout(3000),
    })
    if (!res.ok) throw new Error(`webhook answered ${res.status}`)
}

// Per-instance memory, so an outage does not cost two database round trips per
// failed request just to learn the alert was already sent.
const LOCAL_QUIET_MS = 10 * 60 * 1000
const lastSeen = new Map<string, number>()

/**
 * `whatsapp`: the values for the WhatsApp template ({{1}}, {{2}}), only for alerts
 * worth a phone message (a provider low on or out of credit).
 */
export async function alertOps(
    key: string, text: string, context: Record<string, unknown> = {}, options: { whatsapp?: string[] } = {},
): Promise<void> {
    const now = Date.now()
    const seen = lastSeen.get(key)
    if (seen !== undefined && now - seen < LOCAL_QUIET_MS) return
    lastSeen.set(key, now)

    logger.error(`ALERT: ${text}`, undefined, { event: 'ops.alert', alertKey: key, ...context })

    const { email, webhookUrl, whatsapp } = await alertSettings()
    if (!email && !webhookUrl && !whatsapp) return

    const failed = (channel: string, err: unknown) => logger.error('Could not deliver ops alert', undefined, {
        event: 'ops.alert_failed', alertKey: key, channel, detail: err instanceof Error ? err.message : String(err),
    })
    try {
        const gate = await checkRateLimit(`alert:${key}`, 1, ONE_HOUR_MS)
        if (!gate.success) return // already sent within the hour by some instance
    } catch (err) {
        failed('rate-limit', err)
        return
    }

    const message = `Decible: ${text}`
    if (whatsapp && options.whatsapp?.length) {
        try {
            const waGate = await checkRateLimit(`wa:${key}`, 1, WHATSAPP_QUIET_MS)
            if (waGate.success) await sendWhatsApp(whatsapp, options.whatsapp)
        } catch (err) {
            failed('whatsapp', err)
        }
    }
    if (!email && !webhookUrl) return
    if (email) {
        try {
            await sendEmail(email, message)
            return
        } catch (err) {
            failed('email', err)
        }
    }
    if (webhookUrl) {
        try {
            await postWebhook(webhookUrl, message)
        } catch (err) {
            failed('webhook', err)
        }
    }
}
