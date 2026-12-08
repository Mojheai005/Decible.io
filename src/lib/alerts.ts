// ===========================================
// OPS ALERTS — tell a person when something engine-wide breaks
// ===========================================
// From 28 Sep to 12 Oct 2026 two voice providers were out of credit and the
// only trace was log lines nobody read, which Vercel discards within a day.
//
// Where alerts go: ALERT_WEBHOOK_URL if it is set in Vercel (a Slack, Google
// Chat or Discord incoming webhook, or a Pabbly Connect webhook), otherwise
// the address saved by scripts/set-alert-webhook.mjs in the private Storage
// bucket (config/alerts.json), so no Vercel change is needed. The message is
// POSTed as JSON { text, content }. Without either, alerts are only logged as
// event "ops.alert". Each alert key is sent at most once an hour across all
// server instances, using the existing check_rate_limit database function.
//
// Call it after the user has been answered (next/server `after`), never on
// the request's critical path: during an outage it runs for every failure.
// ===========================================
import { logger } from './logger'
import { checkRateLimit } from './rate-limiter'
import { getAdminClient } from './supabase/admin'

const ONE_HOUR_MS = 60 * 60 * 1000
const CONFIG_BUCKET = process.env.ESCALATION_BUCKET || 'support-escalations'
const CONFIG_PATH = 'config/alerts.json'
let stored: { at: number; url: string | null } | null = null

/** ALERT_WEBHOOK_URL when set, else the address kept in the private bucket (re-read every 10 minutes). */
async function alertWebhookUrl(): Promise<string | null> {
    const fromEnv = process.env.ALERT_WEBHOOK_URL?.trim()
    if (fromEnv) return fromEnv
    if (stored && Date.now() - stored.at < 10 * 60 * 1000) return stored.url
    let url: string | null = null
    try {
        const { data } = await getAdminClient().storage.from(CONFIG_BUCKET).download(CONFIG_PATH)
        if (data) {
            const saved = JSON.parse(await data.text()) as { webhookUrl?: unknown }
            if (typeof saved.webhookUrl === 'string' && saved.webhookUrl.startsWith('https://')) url = saved.webhookUrl
        }
    } catch {
        // No saved address (or storage unreachable): the alert is still logged.
    }
    stored = { at: Date.now(), url }
    return url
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

    const url = await alertWebhookUrl()
    if (!url) return

    try {
        const gate = await checkRateLimit(`alert:${key}`, 1, ONE_HOUR_MS)
        if (!gate.success) return // already sent within the hour by some instance

        const message = `Decible: ${text}`
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // `text` for Slack and Google Chat, `content` for Discord
            body: JSON.stringify({ text: message, content: message }),
            signal: AbortSignal.timeout(3000),
        })
        if (!res.ok) {
            logger.warn('Ops alert webhook refused the message', { event: 'ops.alert_rejected', alertKey: key, status: res.status })
        }
    } catch (err) {
        logger.warn('Could not deliver ops alert', {
            event: 'ops.alert_failed', alertKey: key, detail: err instanceof Error ? err.message : String(err),
        })
    }
}
