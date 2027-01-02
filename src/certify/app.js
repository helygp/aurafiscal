/**
 * certify/app.js — API interna do AuraCertify. Só o AuraFiscal fala com ela, pela rede Docker (sem rota pública).
 *   GET  /health
 *   PUT  /v1/certificates {cnpj, pfx (base64), password} · GET /v1/certificates · GET /v1/certificates/by-cnpj/:cnpj · DELETE /v1/certificates/:id
 *   POST /v1/certificates/:id/release {purpose, destination}   única resposta com o arquivo e a senha
 *   POST /v1/certificates/:id/report {ok, destination, detail} · GET /v1/certificates/:id/log · POST /v1/alerts/claim
 * Autenticação: JWT HS256 curto com o cliente, público "auracertify", assinado com AURACERTIFY_SERVICE_SECRET.
 */
import express from 'express'
import { SignJWT, jwtVerify } from 'jose'
import { HttpError } from '../service.js'
import { isValidTenantSlug } from '../auth.js'

const ISSUER = 'aurafiscal', AUDIENCE = 'auracertify', raw = (s) => new TextEncoder().encode(String(s))
export const signCertifyToken = (secret, tenantSlug) => new SignJWT({ tenantSlug }).setProtectedHeader({ alg: 'HS256' }).setIssuer(ISSUER).setAudience(AUDIENCE).setIssuedAt().setExpirationTime('60s').sign(raw(secret))
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next)

export function createCertifyApp({ service, repo, secret, logger }) {
  if (!secret || String(secret).length < 32) throw new Error('AURACERTIFY_SERVICE_SECRET ausente ou curto (mínimo de 32 caracteres).')
  const app = express()
  app.disable('x-powered-by')
  app.use((_q, res, next) => { res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); next() })
  app.get('/health', wrap(async (_q, res) => { let db = true; try { await repo.ping() } catch { db = false } res.status(db ? 200 : 503).json({ ok: db, service: 'auracertify' }) }))
  const v1 = express.Router()
  v1.use(async (req, res, next) => {
    try {
      const { payload: p } = await jwtVerify(String(req.headers.authorization ?? '').replace(/^Bearer /i, ''), raw(secret), { algorithms: ['HS256'], issuer: ISSUER, audience: AUDIENCE, clockTolerance: 5 })
      if (!isValidTenantSlug(p.tenantSlug)) throw new Error('tenant')
      req.tenant = p.tenantSlug; req.actor = String(req.headers['x-aura-actor'] ?? '').replace(/[^\x20-\x7e]/g, '').slice(0, 120) || null; next()
    } catch { res.status(401).json({ error: 'Não autenticado.', code: 'unauthorized' }) }
  })
  v1.use(express.json({ limit: '300kb' }))
  v1.put('/certificates', wrap(async (q, r) => r.json(await service.store(q.tenant, { ...q.body, actor: q.actor }))))
  v1.get('/certificates', wrap(async (q, r) => r.json({ certificates: await service.list(q.tenant) })))
  v1.get('/certificates/by-cnpj/:cnpj', wrap(async (q, r) => r.json(await service.current(q.tenant, q.params.cnpj))))
  v1.delete('/certificates/:id', wrap(async (q, r) => r.json(await service.remove(q.tenant, q.params.id, q.actor))))
  v1.post('/certificates/:id/release', wrap(async (q, r) => r.json(await service.release(q.tenant, q.params.id, { ...q.body, actor: q.actor }))))
  v1.post('/certificates/:id/report', wrap(async (q, r) => { await service.report(q.tenant, q.params.id, { ...q.body, actor: q.actor }); r.json({ ok: true }) }))
  v1.get('/certificates/:id/log', wrap(async (q, r) => r.json({ log: await service.logs(q.tenant, q.params.id) })))
  v1.post('/alerts/claim', wrap(async (q, r) => r.json({ alerts: await service.claimAlerts(q.tenant) })))
  app.use('/v1', v1)
  app.use((_q, res) => res.status(404).json({ error: 'Rota não encontrada.', code: 'not_found' }))
  // eslint-disable-next-line no-unused-vars
  app.use((e, _q, res, _n) => {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message, code: e.code })
    if (e?.type === 'entity.parse.failed' || e?.type === 'entity.too.large') return res.status(400).json({ error: 'Corpo inválido.', code: 'bad_body' })
    logger?.error('erro interno', { message: e?.message }); res.status(500).json({ error: 'Erro interno.', code: 'internal' })   // nunca o corpo: pode ter certificado
  })
  return app
}

/** Cliente usado pelo AuraFiscal. Erro do AuraCertify vira HttpError com a mesma mensagem. */
export function createCertifyClient({ url, secret, fetchImpl = fetch }) {
  if (!url || !secret) return null
  const base = String(url).replace(/\/+$/, '')
  return async function call(tenant, method, path, { body, actor } = {}) {
    let r
    try {
      r = await fetchImpl(`${base}/v1${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(15_000), body: body === undefined ? undefined : JSON.stringify(body),
        headers: { Authorization: `Bearer ${await signCertifyToken(secret, tenant)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(actor ? { 'X-Aura-Actor': actor } : {}) } })
    } catch { throw new HttpError(503, 'O cofre de certificados não respondeu. Tente de novo em instantes.', { code: 'certify_unavailable' }) }
    const j = await r.json().catch(() => null)
    if (!r.ok || !j) throw new HttpError([404, 409, 422].includes(r.status) ? r.status : 502, j?.error ?? 'O cofre de certificados recusou o pedido.', { code: j?.code ?? 'certify_error' })
    return j
  }
}
