// Makes decible.io send a WhatsApp message when a voice provider is low on or out of credit (on top of
// the alert email). Saved in the PRIVATE Supabase Storage bucket "support-escalations"
// (config/alerts.json). The site re-reads it within 10 minutes.
//
// The WhatsApp template takes two values: {{1}} the provider and its balance, {{2}} a date. Two ways:
//   --webhook <Pabbly Connect webhook URL>: the site POSTs { phone, param1, param2 } once per number, and
//       the Pabbly workflow's AiSensy step sends the template to {{phone}} with {{param1}}, {{param2}}.
//   <key file> --campaign "<AiSensy API campaign name>": the site calls AiSensy's API itself. The key file,
//       kept OUTSIDE the repo, holds just the API key (or a line apikey=...).
//
// Usage, from the repo folder (needs .env.local):
//   node scripts/set-alert-whatsapp.mjs --webhook <url> --to 7017592695,7693927745 --test 7017592695
//        (sends one TEST message to that number only; nothing saved)
//   node scripts/set-alert-whatsapp.mjs --webhook <url> --to 7017592695,7693927745 --save
//   node scripts/set-alert-whatsapp.mjs <key file> --campaign "decible expiry" --to ... --test ... | --save
//   node scripts/set-alert-whatsapp.mjs --off        (stop WhatsApp alerts)
import { readFileSync } from 'node:fs'

const fail = (m) => { console.error(m); process.exit(1) }
const args = process.argv.slice(2)
const has = (f) => args.includes(f)
const opt = (f) => (has(f) ? args[args.indexOf(f) + 1] : '') || ''
const pairs = (text) => Object.fromEntries(text.replace(/^\uFEFF/, '').split(/\r?\n/)
    .filter(l => l.includes('=') && !l.trim().startsWith('#'))
    .map(l => [l.slice(0, l.indexOf('=')).trim().toLowerCase(), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]))
// 10-digit Indian numbers get 91 in front; anything else must already carry its country code.
const phone = (n) => { const d = String(n).replace(/\D/g, ''); return d.length === 10 ? `91${d}` : d }
const date = () => new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' })

let whatsapp = null
if (!has('--off')) {
    const to = opt('--to').split(',').map(phone).filter(Boolean)
    if (!to.length || !to.every(n => /^\d{11,15}$/.test(n))) fail('Give --to as phone numbers, comma separated.')
    if (has('--webhook')) {
        const webhookUrl = opt('--webhook')
        if (!/^https:\/\/\S+$/.test(webhookUrl)) fail('Give --webhook <https://... address>.')
        whatsapp = { webhookUrl, to }
    } else {
        if (!args[0] || args[0].startsWith('--')) fail('Give --webhook <url>, or the key file as the first argument, or --off.')
        const raw = readFileSync(args[0], 'utf8').replace(/^\uFEFF/, '').trim()
        const p = pairs(raw)
        const apiKey = (p.apikey || p.api_key || p.key || (raw.includes('=') ? '' : raw)).trim()
        if (!apiKey || /\s/.test(apiKey)) fail('The key file should hold only the AiSensy API key (or a line apikey=...).')
        if (!opt('--campaign')) fail('Give --campaign "<the API campaign name exactly as in AiSensy>".')
        whatsapp = { apiKey, campaignName: opt('--campaign'), to }
    }

    if (has('--test')) {
        const destination = phone(opt('--test'))
        if (!/^\d{11,15}$/.test(destination)) fail('Give --test <one phone number>.')
        const values = ['TEST ONLY - nothing is wrong (Decible alert check)', date()]
        const res = await fetch(whatsapp.webhookUrl || process.env.AISENSY_API_URL || 'https://backend.aisensy.com/campaign/t1/api/v2', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(whatsapp.webhookUrl
                ? { phone: destination, param1: values[0], param2: values[1] }
                : { apiKey: whatsapp.apiKey, campaignName: whatsapp.campaignName, destination, userName: 'Decible alerts', source: 'decible-alerts', templateParams: values }),
            signal: AbortSignal.timeout(15000),
        })
        const body = await res.json().catch(() => null)
        const ok = res.ok && body?.success !== false && body?.success !== 'false' && body?.status !== 'error'
        const said = String(body?.errorMessage ?? body?.message ?? (ok ? 'accepted' : `HTTP ${res.status}`)).slice(0, 200)
        console.log(`Test to ...${destination.slice(-4)} via ${whatsapp.webhookUrl ? 'Pabbly webhook' : 'AiSensy API'}: ${ok ? 'ACCEPTED' : 'REFUSED'} (${said})`)
        process.exit(ok ? 0 : 1)
    }
    if (!has('--save')) fail('Nothing done: add --test <number> or --save.')
}

const env = pairs(readFileSync(new URL('../.env.local', import.meta.url), 'utf8'))
const url = (env.supabase_url || env.next_public_supabase_url || '').replace(/\/+$/, '')
const key = env.supabase_service_role_key
if (!url || !key) fail('.env.local needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
const BUCKET = env.escalation_bucket || 'support-escalations'
const H = { apikey: key, Authorization: `Bearer ${key}` }

const bucket = await (await fetch(`${url}/storage/v1/bucket/${BUCKET}`, { headers: H })).json()
if (bucket.public !== false) fail(`Bucket "${BUCKET}" is missing or not private; nothing saved.`)
const file = `${url}/storage/v1/object/${BUCKET}/config/alerts.json`
const old = await fetch(`${file}?fresh=${Date.now()}`, { headers: { ...H, 'Cache-Control': 'no-cache' } })
if (!old.ok && !/not.?found/i.test(await old.clone().text())) fail(`Could not read the saved settings: ${old.status}`)
const saved = old.ok ? await old.json() : {}
const res = await fetch(file, {
    method: 'POST', headers: { ...H, 'Content-Type': 'application/json', 'x-upsert': 'true' },
    body: JSON.stringify({ ...saved, whatsapp, setAt: new Date().toISOString() }),
})
if (!res.ok) fail(`Could not save: ${res.status}`)
console.log(whatsapp
    ? `Saved: WhatsApp alerts via ${whatsapp.webhookUrl ? 'the Pabbly webhook' : `AiSensy campaign "${whatsapp.campaignName}"`} to ${whatsapp.to.map(n => '...' + n.slice(-4)).join(', ')}.`
    : 'Saved: WhatsApp alerts switched off.')
