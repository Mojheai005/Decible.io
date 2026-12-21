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
interface AlertSettings { email: EmailSettings | null; webhookUrl: string | null }
let stored: { at: number; settings: AlertSettings } | null = null

function readEmailSettings(value: unknown): EmailSettings | null {
    if (!value || typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    const to = Array.isArray(v.to) ? v.to.filter((t): t is string => typeof t === 'string' && t.includes('@')) : []
    if (typeof v.host !== 'string' || typeof v.port !== 'number' || typeof v.user !== 'string'
        || typeof v.pass !== 'string' || typeof v.from !== 'string' || to.length === 0) return null
    return { host: v.host, port: v.port, user: v.user, pass: v.pass, from: v.from, to }
}

/** The saved settings, re-read every 10 minutes. */
async function alertSettings(): Promise<AlertSettings> {
    if (stored && Date.now() - stored.at < 10 * 60 * 1000) return stored.settings
    const settings: AlertSettings = { email: null, webhookUrl: null }
    try {
        const { data } = await getAdminClient().storage.from(CONFIG_BUCKET).download(CONFIG_PATH)
        if (data) {
            const saved = JSON.parse(await data.text()) as { webhookUrl?: unknown; email?: unknown }
            if (typeof saved.webhookUrl === 'string' && saved.webhookUrl.startsWith('https://')) settings.webhookUrl = saved.webhookUrl
            settings.email = readEmailSettings(saved.email)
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

export async function alertOps(key: string, text: string, context: Record<string, unknown> = {}): Promise<void> {
    const now = Date.now()
    const seen = lastSeen.get(key)
    if (seen !== undefined && now - seen < LOCAL_QUIET_MS) return
    lastSeen.set(key, now)

    logger.error(`ALERT: ${text}`, undefined, { event: 'ops.alert', alertKey: key, ...context })

    const { email, webhookUrl } = await alertSettings()
    if (!email && !webhookUrl) return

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
