/**
 * log.js — logger JSON mínimo com máscara de segredos.
 *  - chaves sensíveis (apiKey, secret, token, password, authorization, signature, certificate…) viram "***";
 *  - segredos conhecidos em tempo de execução (registerSecret) são removidos de qualquer string, em qualquer lugar;
 *  - Bearer/JWT e "whsec_…" são mascarados por padrão.
 * Nunca registre corpo bruto de requisição/resposta do provedor sem passar por aqui.
 */
const SENSITIVE_KEY = /(api[-_]?key|secret|token|password|passwd|authorization|signature|certificate|pfx|private|cookie|x-api-key)/i
const known = new Set()

/** Registra um valor secreto (ex.: chave de API descriptografada) para ser removido de qualquer log. */
export function registerSecret(v) {
  const s = v == null ? '' : String(v)
  if (s.length >= 6) known.add(s)
}
export function clearSecrets() { known.clear() }

export function maskString(input) {
  let s = String(input ?? '')
  for (const k of known) if (s.includes(k)) s = s.split(k).join('***')
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '***jwt***')
    .replace(/whsec_[A-Za-z0-9+/=_-]{6,}/g, 'whsec_***')
}

export function mask(value, depth = 0) {
  if (value == null) return value
  if (typeof value === 'string') return maskString(value)
  if (typeof value !== 'object') return value
  if (depth > 6) return '[...]'
  if (value instanceof Error) return { name: value.name, message: maskString(value.message), code: value.code }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => mask(v, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE_KEY.test(k) ? '***' : mask(v, depth + 1)
  return out
}

/** Mensagem de provedor segura para guardar/mostrar: sem segredos, HTML, controles; tamanho limitado (padrão do ERP #335). */
export function sanitizeMessage(raw, secrets = {}) {
  let s = typeof raw === 'string' ? raw : raw == null ? '' : (() => { try { return JSON.stringify(raw) } catch { return '' } })()
  for (const v of Object.values(secrets ?? {})) if (v && String(v).length >= 4) s = s.split(String(v)).join('***')
  return maskString(s).replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240)
}

export function createLogger({ level = process.env.LOG_LEVEL ?? 'info', sink = (line) => process.stdout.write(line + '\n') } = {}) {
  const order = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 }
  const min = order[level] ?? 20
  const emit = (lvl, msg, ctx) => {
    if ((order[lvl] ?? 20) < min) return
    sink(JSON.stringify({ t: new Date().toISOString(), level: lvl, msg: maskString(msg), ...(ctx ? { ctx: mask(ctx) } : {}) }))
  }
  return { debug: (m, c) => emit('debug', m, c), info: (m, c) => emit('info', m, c), warn: (m, c) => emit('warn', m, c), error: (m, c) => emit('error', m, c) }
}
