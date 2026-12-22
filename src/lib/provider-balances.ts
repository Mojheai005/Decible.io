// ===========================================
// VOICE PROVIDER BALANCES — warn before an account runs dry
// ===========================================
// All three voice providers are prepaid, and each has run out without warning
// (Sep-Oct, 12 Nov, 26 Nov, 5-6 Dec 2026): a refused request costs nothing, so
// the providers' own dashboards stay quiet while every voice on them fails.
//
// checkProviderBalances() reads each balance (no audio is generated) and sends
// an ops alert for a low or unreadable one. It runs:
//   - from /api/cron/provider-balances (Vercel Cron, or by hand), and
//   - on its own, at most every BALANCE_CHECK_MINUTES (default 30, 0 = off),
//     after a voice request has been answered: maybeCheckProviderBalances().
//     So no scheduler or secret is needed for the early warning.
//
// Thresholds (optional env vars, defaults in brackets):
//   LOW_BALANCE_SMALLEST_USD [25]    ~ half a day at normal volume
//   LOW_BALANCE_FISH_USD     [5]
//   LOW_BALANCE_KIE_CREDITS  [3000]
// ===========================================
import { alertOps } from './alerts'
import { logger } from './logger'
import { checkRateLimit } from './rate-limiter'

export type BalanceCheck = {
    provider: string
    ok: boolean
    balance: number | null
    unit: 'USD' | 'credits'
    threshold: number
    detail?: string
}

/** A threshold from the environment; 0 is a valid choice (alert only when unreadable). */
function threshold(name: string, fallback: number): number {
    const raw = process.env[name]
    if (raw === undefined || raw.trim() === '') return fallback
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) {
        logger.warn('Ignoring invalid balance threshold', { event: 'ops.bad_threshold', name, value: raw, using: fallback })
        return fallback
    }
    return n
}

async function read(url: string, key: string | undefined): Promise<{ status: number | string; json: unknown }> {
    if (!key) return { status: 'NO_KEY', json: null }
    try {
        const res = await fetch(url, {
            headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(10_000),
        })
        return { status: res.status, json: await res.json().catch(() => null) }
    } catch (err) {
        return { status: 'NETWORK', json: { error: err instanceof Error ? err.message : String(err) } }
    }
}

/** Today in India, e.g. "22 Dec 2026", for the WhatsApp alert's date. */
export const alertDate = () =>
    new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' })

const num = (v: unknown) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v))

/** Reads the three balances and alerts on each low or unreadable one. */
export async function checkProviderBalances(): Promise<{ checked_at: string; all_ok: boolean; checks: BalanceCheck[] }> {
    const thresholds = {
        smallest: threshold('LOW_BALANCE_SMALLEST_USD', 25),
        fish: threshold('LOW_BALANCE_FISH_USD', 5),
        kie: threshold('LOW_BALANCE_KIE_CREDITS', 3000),
    }

    const [smallest, fish, kie] = await Promise.all([
        read('https://api.smallest.ai/payment/v1/credits/balance', process.env.SMALLEST_API_KEY),
        read('https://api.fish.audio/wallet/self/api-credit', process.env.FISH_AUDIO_API_KEY),
        read('https://api.kie.ai/api/v1/chat/credit', process.env.KIEAI_API_KEY),
    ])

    const checks: BalanceCheck[] = [
        {
            provider: 'Smallest.ai',
            balance: num((smallest.json as { data?: { creditBalance?: unknown } } | null)?.data?.creditBalance),
            unit: 'USD', threshold: thresholds.smallest, ok: false, detail: `HTTP ${smallest.status}`,
        },
        {
            provider: 'Fish Audio',
            balance: num((fish.json as { credit?: unknown } | null)?.credit),
            unit: 'USD', threshold: thresholds.fish, ok: false, detail: `HTTP ${fish.status}`,
        },
        {
            provider: 'Kie.ai',
            balance: num((kie.json as { data?: unknown } | null)?.data),
            unit: 'credits', threshold: thresholds.kie, ok: false, detail: `HTTP ${kie.status}`,
        },
    ]

    for (const c of checks) {
        c.ok = c.balance !== null && c.balance >= c.threshold
        const amount = c.balance === null ? null : (c.unit === 'USD' ? `$${c.balance.toFixed(2)}` : `${Math.round(c.balance).toLocaleString('en-IN')} credits`)
        if (c.balance === null) {
            await alertOps(`balance:${c.provider}`, `Could not read the ${c.provider} balance (${c.detail}). `
                + 'Check the key and the account dashboard.', { provider: c.provider, detail: c.detail })
        } else if (!c.ok) {
            await alertOps(`balance:${c.provider}`, `${c.provider} balance is low: ${amount} `
                + `(alert below ${c.unit === 'USD' ? `$${c.threshold}` : `${c.threshold} credits`}). Top it up `
                + 'before it reaches zero, or every voice on it will fail.', { provider: c.provider, balance: c.balance },
                { whatsapp: [`${c.provider} (balance ${amount} - below ${c.unit === 'USD' ? `$${c.threshold}` : `${c.threshold} credits`})`, alertDate()] })
        }
    }

    logger.info('Provider balances checked', {
        event: 'ops.balances_checked',
        balances: Object.fromEntries(checks.map(c => [c.provider, c.balance])),
        allOk: checks.every(c => c.ok),
    })

    return { checked_at: new Date().toISOString(), all_ok: checks.every(c => c.ok), checks }
}

// Per-instance memory first, so a busy server asks the database at most once
// per interval; the shared rate-limit key then lets one instance in per interval.
let lastLocalRun = 0

/**
 * Runs checkProviderBalances() if the interval has passed. Call it with `after()`
 * once a request has been answered; it never throws.
 */
export async function maybeCheckProviderBalances(): Promise<void> {
    const minutes = Number(process.env.BALANCE_CHECK_MINUTES ?? 30)
    if (!Number.isFinite(minutes) || minutes <= 0) return
    const intervalMs = minutes * 60_000
    const now = Date.now()
    if (now - lastLocalRun < intervalMs) return
    lastLocalRun = now
    try {
        const gate = await checkRateLimit('ops:balance-check', 1, intervalMs)
        if (!gate.success) return
        await checkProviderBalances()
    } catch (err) {
        logger.warn('Automatic balance check failed', { event: 'ops.balance_check_failed', detail: err instanceof Error ? err.message : String(err) })
    }
}
