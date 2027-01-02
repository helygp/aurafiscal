/**
 * certify/seal.js — cifra do certificado (AES-256-GCM) com uma chave por arquivo; essa chave é cifrada com a do serviço (AURACERTIFY_KEY).
 * O contexto (tenant:id) entra como AAD: material copiado para outra linha ou outro cliente não abre.
 * Troca da chave do serviço: a nova vai em AURACERTIFY_KEY e as antigas em AURACERTIFY_KEYS_OLD; key_id diz qual abre cada linha.
 */
import crypto from 'node:crypto'

const sha = (s) => crypto.createHash('sha256').update(s).digest()
const idOf = (k) => crypto.createHash('sha256').update(k).digest('hex').slice(0, 12)
function enc(key, data, aad) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv); c.setAAD(Buffer.from(aad))
  const out = Buffer.concat([c.update(data), c.final()])
  return ['v1', iv, c.getAuthTag(), out].map((x) => (typeof x === 'string' ? x : x.toString('base64url'))).join('.')
}
function dec(key, text, aad) {
  const [v, iv, tag, data] = String(text).split('.'); if (v !== 'v1' || !data) throw new Error('formato desconhecido')
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url')); d.setAAD(Buffer.from(aad)); d.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()])
}

export function createSeal({ key, oldKeys = [] }) {
  if (!key || String(key).length < 32) throw new Error('AURACERTIFY_KEY ausente ou curta (mínimo de 32 caracteres).')
  const keys = [key, ...oldKeys].map((k) => sha(`auracertify:${k}`)), byId = new Map(keys.map((k) => [idOf(k), k])), cur = keys[0]
  return {
    seal({ pfx, password }, aad) {
      const dk = crypto.randomBytes(32), plain = Buffer.from(JSON.stringify({ pfx: pfx.toString('base64'), password }))
      try { return { material: enc(dk, plain, aad), wrappedKey: enc(cur, dk, `key:${aad}`), keyId: idOf(cur) } } finally { dk.fill(0); plain.fill(0) }
    },
    open({ material, wrappedKey, keyId }, aad) {
      const k = byId.get(keyId); if (!k) throw new Error('chave do serviço não encontrada para este certificado')
      const dk = dec(k, wrappedKey, `key:${aad}`), plain = dec(dk, material, aad)
      try { const j = JSON.parse(plain.toString('utf8')); return { pfx: Buffer.from(j.pfx, 'base64'), password: j.password } } finally { dk.fill(0); plain.fill(0) }
    },
  }
}
