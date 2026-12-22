// Sets where decible.io sends its ops alerts (a voice provider out of credit, a low balance, a
// refund that could not be paid...). The site POSTs JSON { text, content } to this address.
// Saved in the PRIVATE Supabase Storage bucket "support-escalations" (config/alerts.json), so no
// Vercel change is needed; ALERT_WEBHOOK_URL in Vercel, if ever set, takes priority.
// The site re-reads it within 10 minutes.
//
// Usage, from the repo folder (needs .env.local with NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY):
//   node scripts/set-alert-webhook.mjs "https://connect.pabbly.com/workflow/sendwebhookdata/..."
//   node scripts/set-alert-webhook.mjs --off        (forget the webhook)
// If alert emails are set up (scripts/set-alert-email.mjs), the webhook is only the backup.
import { readFileSync } from 'node:fs'

const arg = (process.argv[2] || '').trim()
if (arg !== '--off' && !/^https:\/\/\S+$/.test(arg)) {
    console.error('Give the webhook address (https://...) as the first argument, or --off.')
    process.exit(1)
}
const env = Object.fromEntries(readFileSync(new URL('../.env.local', import.meta.url), 'utf8').split(/\r?\n/)
    .filter(l => l.includes('=') && !l.trim().startsWith('#'))
    .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]))
const url = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '')
const key = env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) { console.error('.env.local needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY'); process.exit(1) }

const BUCKET = env.ESCALATION_BUCKET || 'support-escalations'
const H = { apikey: key, Authorization: `Bearer ${key}` }
// Keep the email settings saved in the same file
const old = await fetch(`${url}/storage/v1/object/${BUCKET}/config/alerts.json?fresh=${Date.now()}`, { headers: { ...H, "Cache-Control": "no-cache" } })
if (!old.ok && !/not.?found/i.test(await old.clone().text())) { console.error('Could not read the saved settings:', old.status); process.exit(1) }
const saved = old.ok ? await old.json() : {}
const body = JSON.stringify({ ...saved, webhookUrl: arg === '--off' ? null : arg, setAt: new Date().toISOString() })
const put = () => fetch(`${url}/storage/v1/object/${BUCKET}/config/alerts.json`, {
    method: 'POST', headers: { ...H, 'Content-Type': 'application/json', 'x-upsert': 'true' }, body,
})
let res = await put()
if (!res.ok && /not found/i.test(await res.clone().text())) {
    const made = await fetch(`${url}/storage/v1/bucket`, {
        method: 'POST', headers: { ...H, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }),
    })
    if (!made.ok && !/exist/i.test(await made.text())) { console.error('Could not create the private bucket'); process.exit(1) }
    res = await put()
}
if (!res.ok) { console.error('Could not save:', res.status, (await res.text()).slice(0, 200)); process.exit(1) }
const check = await (await fetch(`${url}/storage/v1/bucket/${BUCKET}`, { headers: H })).json()
console.log(`Saved: ${arg === '--off' ? 'webhook removed' : 'webhook address set'} (bucket "${BUCKET}" is ${check.public ? 'PUBLIC - fix this!' : 'private'}).`)
