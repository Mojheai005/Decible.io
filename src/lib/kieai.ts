// ===========================================
// KIE.AI TTS CLIENT — ElevenLabs Multilingual v2
// ===========================================
// Asynchronous: create a job, poll it, download the MP3 (44.1 kHz mono, 128 kbps).
// Price: 12 Kie credits per 1,000 characters, 1,000 characters minimum.
//
// MEASURED 18 Dec 2026, 48 jobs: about 1 job in 3 (15) was accepted and then sat in
// "waiting" for good (still there after 8 minutes). Every other job finished in
// 5-15 s for short text and 50 s for 4,900 characters, and the same voice did both,
// so a hang is bad luck, not a bad request. Waiting longer never helps; asking again
// does. So when a job is overdue another one is started beside it, and the first to
// finish wins. With five jobs the chance that all hang is about 0.3%.
// ===========================================
import { EngineError } from './tts-errors'

export const KIEAI_BASE_URL = 'https://api.kie.ai/api/v1'
export const KIEAI_TTS_MODEL = 'elevenlabs/text-to-speech-multilingual-v2'

export const ELEVENLABS_OUTPUT_FORMAT = {
    extension: 'mp3',
    mimeType: 'audio/mpeg',
} as const

// Per-call deadlines, so one hung connection cannot hold the function until
// it is killed after the credits were taken and before the refund runs.
const CREATE_TIMEOUT_MS = 30_000
const POLL_CALL_TIMEOUT_MS = 20_000
const DOWNLOAD_TIMEOUT_MS = 60_000
const DEFAULT_TIMEOUT_MS = 170_000
const POLL_INTERVAL_MS = 1_500
// One failed status check is a hiccup; this many in a row is a failure.
const MAX_CONSECUTIVE_POLL_ERRORS = 3

const MAX_JOBS = 5
/** When a job counts as overdue: a little above the slowest healthy run for its length. */
const overdueAfterMs = (characters: number) => {
    const fixed = Number(process.env.KIE_OVERDUE_MS)
    return fixed > 0 ? fixed : 15_000 + characters * 8
}

const timeLeft = (deadline: number, cap: number) => Math.max(1000, Math.min(cap, deadline - Date.now()))
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
// Kie refuses any setting with more than two decimals ("must be a multiple of 0.01"),
// and the Text to Speech sliders move in 0.1% steps (50.5% = 0.505), so round.
const clamp = (v: number | undefined, fallback: number, lo: number, hi: number) =>
    Math.round(Math.min(hi, Math.max(lo, Number.isFinite(v) ? (v as number) : fallback)) * 100) / 100

export interface ElevenLabsTTSParams {
    text: string
    /** ElevenLabs voice id, e.g. nPczCjzI2devNBz1zQrb */
    voiceId: string
    voice_settings?: { stability?: number; similarity_boost?: number; style?: number; speed?: number }
    /** Overall deadline, so the caller can still refund and answer. */
    timeoutMs?: number
}

function apiKey(): string {
    const key = process.env.KIEAI_API_KEY
    if (!key) throw new EngineError('elevenlabs', 'Missing KIEAI_API_KEY environment variable', { phase: 'create' })
    return key
}

async function createJob(params: ElevenLabsTTSParams, deadline: number): Promise<string> {
    const s = params.voice_settings ?? {}
    const response = await fetch(`${KIEAI_BASE_URL}/jobs/createTask`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: KIEAI_TTS_MODEL,
            input: {
                text: params.text,
                voice: params.voiceId,
                stability: clamp(s.stability, 0.5, 0, 1),
                similarity_boost: clamp(s.similarity_boost, 0.75, 0, 1),
                style: clamp(s.style, 0, 0, 1),
                speed: clamp(s.speed, 1, 0.7, 1.2),
            },
        }),
        signal: AbortSignal.timeout(timeLeft(deadline, CREATE_TIMEOUT_MS)),
    })

    if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new EngineError('elevenlabs', `Kie.ai task creation failed (HTTP ${response.status}): ${detail.slice(0, 400)}`, {
            status: response.status, phase: 'create',
        })
    }
    // Kie.ai reports most errors inside an HTTP 200, with its own code (402 no
    // credit, 429 busy, 455 maintenance...). Carry it so the classifier can tell.
    const result = await response.json() as { code: number; msg?: string; data?: { taskId?: string } }
    if (result.code !== 200 || !result.data?.taskId) {
        throw new EngineError('elevenlabs', `Kie.ai task creation failed (code ${result.code}): ${result.msg || 'no task id'}`, {
            status: Number(result.code) || undefined, phase: 'create',
        })
    }
    return result.data.taskId
}

/** Wait for one job. Resolves to its audio URL; stops quietly once `done` says another job won. */
async function pollJob(taskId: string, deadline: number, done: () => boolean): Promise<string> {
    const started = Date.now()
    let errorsInARow = 0
    while (Date.now() < deadline && !done()) {
        try {
            const response = await fetch(`${KIEAI_BASE_URL}/jobs/recordInfo?taskId=${taskId}`, {
                headers: { 'Authorization': `Bearer ${apiKey()}` },
                signal: AbortSignal.timeout(timeLeft(deadline, POLL_CALL_TIMEOUT_MS)),
            })
            if (!response.ok) {
                throw new EngineError('elevenlabs', `Kie.ai poll failed (HTTP ${response.status})`, { status: response.status, phase: 'poll' })
            }
            const result = await response.json() as {
                code: number; msg?: string
                data?: { state?: string; resultJson?: string; failMsg?: string | null; failCode?: string | null }
            }
            if (result.code !== 200) {
                throw new EngineError('elevenlabs', `Kie.ai poll failed (code ${result.code}): ${result.msg}`, {
                    status: Number(result.code) || undefined, phase: 'poll',
                })
            }
            errorsInARow = 0
            const { state, resultJson, failMsg, failCode } = result.data ?? {}
            if (state === 'success') {
                let url: string | undefined
                try { url = JSON.parse(resultJson || '{}').resultUrls?.[0] } catch { /* handled below */ }
                if (url) return url
                throw new EngineError('elevenlabs', 'Kie.ai returned no audio URL', { phase: 'poll', final: true })
            }
            if (state === 'fail') {
                throw new EngineError('elevenlabs', `TTS generation failed: ${failMsg || failCode || 'Unknown error'}`, {
                    status: Number(failCode) || undefined, phase: 'poll', final: true,
                })
            }
        } catch (err) {
            if (err instanceof EngineError && err.final) throw err
            if (++errorsInARow >= MAX_CONSECUTIVE_POLL_ERRORS) {
                throw err instanceof EngineError
                    ? err
                    : new EngineError('elevenlabs', `Kie.ai poll failed: ${err instanceof Error ? err.message : String(err)}`, { phase: 'poll' })
            }
        }
        await sleep(POLL_INTERVAL_MS)
    }
    throw new EngineError('elevenlabs', `TTS generation timed out after ${Math.round((Date.now() - started) / 1000)} seconds`, { phase: 'poll' })
}

/** Start a job, add another each time the latest is overdue, and return the first audio URL. */
function firstFinishedJob(params: ElevenLabsTTSParams, deadline: number): Promise<string> {
    const overdueMs = overdueAfterMs(params.text.length)
    return new Promise((resolve, reject) => {
        let settled = false, started = 0, running = 0
        let timer: ReturnType<typeof setTimeout> | undefined
        const finish = (act: () => void) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            act()
        }
        const start = () => {
            started++
            running++
            if (started > 1) console.warn('[Kie.ai] Job overdue, starting another — job', started, '| text length:', params.text.length)
            createJob(params, deadline)
                .then(taskId => pollJob(taskId, deadline, () => settled))
                .then(
                    url => finish(() => resolve(url)),
                    err => { if (--running === 0) finish(() => reject(err)) }, // others may still deliver
                )
            // Only worth starting if the new job has time to finish normally.
            timer = setTimeout(() => {
                if (!settled && started < MAX_JOBS && deadline - Date.now() > overdueMs) start()
            }, overdueMs)
        }
        start()
    })
}

/** Generate speech and return the MP3. */
export async function generateElevenLabsTTS(params: ElevenLabsTTSParams): Promise<ArrayBuffer> {
    const deadline = Date.now() + (params.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    console.log('[Kie.ai] Generating — voice:', params.voiceId, '| text length:', params.text.length)

    const url = await firstFinishedJob(params, deadline)
    const response = await fetch(url, { signal: AbortSignal.timeout(timeLeft(deadline, DOWNLOAD_TIMEOUT_MS)) })
    if (!response.ok) {
        throw new EngineError('elevenlabs', `Kie.ai audio download failed (HTTP ${response.status})`, {
            status: response.status, phase: 'download',
        })
    }
    const audio = await response.arrayBuffer()
    if (audio.byteLength < 500) {
        throw new EngineError('elevenlabs', 'Kie.ai returned empty audio', { phase: 'download' })
    }
    return audio
}
