/**
 * auth.js — autenticação service-to-service por tenant (padrão do token do assistente #349 do ERP).
 *
 * Token: JWT HS256 de curta duração { tenantSlug, scope:'fiscal' } (+ iss/aud). Quem assina é a API do tenant.
 *
 * Segredo (AURAFISCAL_SERVICE_SECRET = segredo-mestre, só o AuraFiscal conhece):
 *  - modo padrão (por tenant): cada tenant recebe uma chave DERIVADA  K_t = HMAC-SHA256(mestre, "aurafiscal-tenant:" + slug).
 *    O container da API do tenant X recebe só K_X (variável AURAFISCAL_SERVICE_SECRET dele). Um tenant comprometido
 *    NÃO consegue forjar token de outro tenant. O serviço lê o tenantSlug do token (sem confiar), deriva K_t e só então
 *    verifica a assinatura — slug forjado ⇒ assinatura inválida.
 *  - modo compartilhado (AURAFISCAL_ALLOW_SHARED_SIGNING=true): também aceita token assinado diretamente com o mestre
 *    (mais simples, mas qualquer portador do mestre fala por qualquer tenant). Só para dev/transição.
 * O tenant NUNCA vem de header/body/query: só do token verificado. Toda query do repositório é filtrada por ele.
 */
import crypto from 'node:crypto'
import { SignJWT, jwtVerify, decodeJwt } from 'jose'

export const SCOPE = 'fiscal'
export const ISSUER = 'aura-api'
export const AUDIENCE = 'aurafiscal'
export const MAX_TOKEN_LIFETIME_S = 600
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/

export const isValidTenantSlug = (s) => typeof s === 'string' && SLUG_RE.test(s)

export function deriveTenantSecret(master, tenantSlug) {
  if (!master) throw new Error('segredo-mestre ausente')
  return crypto.createHmac('sha256', String(master)).update(`aurafiscal-tenant:${tenantSlug}`).digest()
}
const raw = (s) => (Buffer.isBuffer(s) ? new Uint8Array(s) : new TextEncoder().encode(String(s)))

/** Assina um token de serviço. `secret` = chave derivada do tenant (ou o mestre, no modo compartilhado). */
export async function signServiceToken({ tenantSlug, secret, ttlSeconds = 300, subject = 'aura-api' }) {
  if (!isValidTenantSlug(tenantSlug)) throw new Error('tenantSlug inválido')
  return new SignJWT({ tenantSlug, scope: SCOPE })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(subject).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setIssuedAt().setExpirationTime(`${Math.min(ttlSeconds, MAX_TOKEN_LIFETIME_S)}s`).sign(raw(secret))
}

export function createServiceAuth({ master, allowShared = false } = {}) {
  if (!master) throw new Error('AURAFISCAL_SERVICE_SECRET não configurado.')
  /** Verifica o token e devolve { tenantSlug }. Lança Error('unauthorized') em qualquer falha (sem vazar o motivo). */
  async function verify(token) {
    let slug
    try { slug = decodeJwt(token)?.tenantSlug } catch { throw new Error('unauthorized') }
    if (!isValidTenantSlug(slug)) throw new Error('unauthorized')
    const keys = [deriveTenantSecret(master, slug)]
    if (allowShared) keys.push(master)
    for (const k of keys) {
      try {
        const { payload } = await jwtVerify(token, raw(k), { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE, clockTolerance: 5 })
        if (payload.scope !== SCOPE || payload.tenantSlug !== slug) continue
        if (!payload.exp || !payload.iat || payload.exp - payload.iat > MAX_TOKEN_LIFETIME_S) continue
        return { tenantSlug: slug, subject: payload.sub ?? null }
      } catch { /* tenta a próxima chave */ }
    }
    throw new Error('unauthorized')
  }
  /** Middleware Express: define req.tenant. */
  const middleware = async (req, res, next) => {
    const h = String(req.headers.authorization ?? '')
    const m = /^Bearer\s+(\S+)$/i.exec(h)
    if (!m) return res.status(401).json({ error: 'Não autenticado.', code: 'unauthorized' })
    try { req.tenant = (await verify(m[1])).tenantSlug; next() }
    catch { res.status(401).json({ error: 'Não autenticado.', code: 'unauthorized' }) }
  }
  return { verify, middleware }
}

/* CLI: `node src/auth.js <tenantSlug>` imprime a chave do tenant (base64) a partir de AURAFISCAL_SERVICE_SECRET. */
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const slug = process.argv[2]
  if (!isValidTenantSlug(slug) || !process.env.AURAFISCAL_SERVICE_SECRET) {
    console.error('uso: AURAFISCAL_SERVICE_SECRET=<mestre> node src/auth.js <tenantSlug>')
    process.exit(1)
  }
  // hex: é o valor que o container da API do tenant guarda; ao assinar, use Buffer.from(hex, 'hex') como `secret`.
  console.log(deriveTenantSecret(process.env.AURAFISCAL_SERVICE_SECRET, slug).toString('hex'))
}
