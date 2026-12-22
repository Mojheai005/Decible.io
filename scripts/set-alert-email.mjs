// Makes decible.io email its ops alerts (a voice provider out of credit, a low balance...) directly
// over SMTP. Saved in the PRIVATE Supabase Storage bucket "support-escalations" (config/alerts.json),
// next to the webhook address, which then becomes the backup. The site re-reads it within 10 minutes.
//
// The login comes from a text file kept OUTSIDE the repo, so it never appears in a command:
//   host=...
//   port=587
//   username=...
//   password=...
//
// Usage, from the repo folder (needs .env.local):
//   node scripts/set-alert-email.mjs <login file> --from a@b.com --to x@y.com,z@y.com           (checks the login only)
//   node scripts/set-alert-email.mjs <login file> --from ... --to ... --test                     (also sends one test email)
//   node scripts/set-alert-email.mjs <login file> --from ... --to ... --save                     (also saves it for the live site)
//   node scripts/set-alert-email.mjs --off                                                       (forget the email settings)
import { readFileSync } from 'node:fs'
import nodemailer from 'nodemailer'

const fail = (m) => { console.error(m); process.exit(1) }
const args = process.argv.slice(2)
const has = (f) => args.includes(f)
const opt = (f) => (has(f) ? args[args.indexOf(f) + 1] : '') || ''
const pairs = (text) => Object.fromEntries(text.replace(/^\uFEFF/, '').split(/\r?\n/)
    .filter(l => l.includes('=') && !l.trim().startsWith('#'))
    .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]))

let email = null
if (!has('--off')) {
    if (!args[0] || args[0].startsWith('--')) fail('Give the login file as the first argument, or --off.')
    const login = Object.fromEntries(Object.entries(pairs(readFileSync(args[0], 'utf8'))).map(([k, v]) => [k.toLowerCase(), v]))
    const isAddress = (a) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a)
    email = {
        host: login.host, port: Number(login.port), user: login.username, pass: login.password,
        from: opt('--from'), to: opt('--to').split(',').map(t => t.trim()).filter(Boolean),
    }
    if (!email.host || !email.port || !email.user || !email.pass) fail('The login file needs host=, port=, username= and password= lines.')
    if (!isAddress(email.from) || !email.to.length || !email.to.every(isAddress)) fail('Give --from and --to as email addresses.')

    const transport = nodemailer.createTransport({
        host: email.host, port: email.port, secure: email.port === 465, requireTLS: email.port !== 465,
        auth: { user: email.user, pass: email.pass }, connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
    })
    try {
        await transport.verify()
        console.log('Login works.')
        if (has('--test')) {
            const text = 'Decible: TEST alert. Nothing is wrong; this checks that alert emails arrive.'
            const sent = await transport.sendMail({ from: { name: 'Decible', address: email.from }, to: email.to, subject: text, text })
            console.log(`Test email accepted for ${sent.accepted.length} of ${email.to.length} addresses.`)
            if (sent.accepted.length !== email.to.length) fail('Some addresses were refused; nothing saved.')
        }
    } catch (err) {
        fail(`Email failed, nothing saved: ${err.message}`)
    } finally {
        transport.close()
    }
    if (!has('--save')) process.exit(0)
}

const env = pairs(readFileSync(new URL('../.env.local', import.meta.url), 'utf8'))
const url = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '')
const key = env.SUPABASE_SERVICE_ROLE_KEY
if (!url || !key) fail('.env.local needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY')
const BUCKET = env.ESCALATION_BUCKET || 'support-escalations'
const H = { apikey: key, Authorization: `Bearer ${key}` }

const bucket = await (await fetch(`${url}/storage/v1/bucket/${BUCKET}`, { headers: H })).json()
if (bucket.public !== false) fail(`Bucket "${BUCKET}" is missing or not private; nothing saved.`)
const file = `${url}/storage/v1/object/${BUCKET}/config/alerts.json`
const old = await fetch(`${file}?fresh=${Date.now()}`, { headers: { ...H, "Cache-Control": "no-cache" } })
if (!old.ok && !/not.?found/i.test(await old.clone().text())) fail(`Could not read the saved settings: ${old.status}`)
const saved = old.ok ? await old.json() : {}
const res = await fetch(file, {
    method: 'POST', headers: { ...H, 'Content-Type': 'application/json', 'x-upsert': 'true' },
    body: JSON.stringify({ ...saved, email, setAt: new Date().toISOString() }),
})
if (!res.ok) fail(`Could not save: ${res.status}`)
console.log(email ? `Saved: alerts will be emailed to ${email.to.length} address(es).` : 'Saved: alert emails switched off.')
