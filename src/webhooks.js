/**
 * webhooks.js — verificação de assinatura no padrão Standard Webhooks (usado pelo Spedy).
 *   headers:  webhook-id · webhook-timestamp (segundos Unix, UTC) · webhook-signature ("v1,<base64>" separados por espaço;
 *             vários durante a rotação do segredo — vale se QUALQUER um bater)
 *   assinado: `${webhook-id}.${webhook-timestamp}.${corpo-bruto}`  (corpo byte a byte, antes de qualquer JSON.parse)
 *   chave:    segredo "whsec_<base64>" → bytes do base64 (sem o prefixo) → HMAC-SHA256 → base64
 *   tolerância de relógio: 5 min (retentativas são reassinadas com novo timestamp; deduplicar por webhook-id).
 * Comparação em tempo constante.
 */
import crypto from 'node:crypto'

export const keyFromSecret = (secret) => {
  const s = String(secret ?? '').trim().replace(/^whsec_/, '')
  return Buffer.from(s, 'base64')
}

export function signWebhook({ id, timestamp, body, secret }) {
  const content = Buffer.concat([Buffer.from(`${id}.${timestamp}.`), Buffer.isBuffer(body) ? body : Buffer.from(String(body))])
  return 'v1,' + crypto.createHmac('sha256', keyFromSecret(secret)).update(content).digest('base64')
}

const hdr = (headers, name) => {
  const v = headers?.[name] ?? headers?.[name.toLowerCase()]
  return Array.isArray(v) ? v[0] : v
}

/**
 * @returns {{ok:true, id:string, matched:number}|{ok:false, reason:'headers'|'timestamp'|'signature'|'secret'}}
 */
export function verifyWebhook({ rawBody, headers, secrets, toleranceSec = 300, now = () => Date.now() }) {
  const id = hdr(headers, 'webhook-id'), ts = hdr(headers, 'webhook-timestamp'), sigHeader = hdr(headers, 'webhook-signature')
  if (!id || !ts || !sigHeader || !Buffer.isBuffer(rawBody)) return { ok: false, reason: 'headers' }
  const t = Number(ts)
  if (!Number.isInteger(t) || Math.abs(Math.floor(now() / 1000) - t) > toleranceSec) return { ok: false, reason: 'timestamp' }
  const list = (secrets ?? []).filter(Boolean)
  if (!list.length) return { ok: false, reason: 'secret' }
  const given = String(sigHeader).split(' ').map((s) => s.trim()).filter((s) => s.startsWith('v1,')).map((s) => Buffer.from(s.slice(3), 'base64'))
  if (!given.length) return { ok: false, reason: 'signature' }
  const content = Buffer.concat([Buffer.from(`${id}.${ts}.`), rawBody])   // bytes exatos, sem decodificar
  for (let si = 0; si < list.length; si++) {
    const key = keyFromSecret(list[si])
    if (!key.length) continue
    const expected = crypto.createHmac('sha256', key).update(content).digest()
    for (const g of given) if (g.length === expected.length && crypto.timingSafeEqual(g, expected)) return { ok: true, id, matched: si }
  }
  return { ok: false, reason: 'signature' }
}
