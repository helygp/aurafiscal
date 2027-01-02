/**
 * app.js — aplicação Express (sem listen). Dependências injetadas: dá para testar com repo em memória e gateways falsos.
 *
 * API v1 (JSON; autenticação: Authorization: Bearer <JWT de serviço do tenant>):
 *   GET  /health                               sem auth
 *   POST /v1/companies · GET /v1/companies · GET /v1/companies/:id
 *   PUT  /v1/companies/:id/nfce {series, tokenId, csc, allowOfflineContingency} · PUT /v1/companies/:id/simples {rbt12, month | cbsRate, ibsRate}
 *   PUT|GET|DELETE /v1/companies/:id/certificate · POST …/certificate/deliver · GET …/certificate/log · POST /v1/certificates/alerts/claim   (AuraCertify)
 *   POST /v1/invoices                          Idempotency-Key obrigatório (ou body.integrationId); 201 nova · 200 repetição (Idempotent-Replay: true)
 *   GET  /v1/invoices?orderId&status&companyId · GET /v1/invoices/:id · GET /v1/invoices/:id/events
 *   POST /v1/invoices/:id/refresh · /cancel {reason} (200 confirmado | 202 pendente) · /correct {text} (201 | 202)
 *   GET  /v1/invoices/:id/document?kind=pdf|xml
 *   GET  /v1/usage?from&to                     metering do tenant
 *   GET  /v1/base · /v1/base/ncm?q · /v1/base/ncm/:code · /v1/base/cest?ncm · /v1/base/cnae?q   base fiscal pública, por data (?date=)
 *   GET  /v1/profiles · /v1/profiles/match?cnae&uf&regime&date                    perfis fiscais aprovados
 *   POST /v1/taxes/calculate                   fatos da venda → CFOP, CST/CSOSN, alíquotas e valores, pelo perfil aprovado
 *   /admin/                                    tela de gestão (login próprio; desligada sem AURAFISCAL_ADMIN_USERS)
 *   POST /v1/webhooks/:provider                público; autenticado por assinatura HMAC (Standard Webhooks)
 *   POST /v1/integrations/aurapay/webhook      público; X-AuraPay-Signature. Assinatura paga ⇒ NFS-e da AuraWorx
 */
import express from 'express'
import { HttpError } from './service.js'
import { RateLimitError } from './limiter.js'
import { sanitizeMessage } from './log.js'
import { createAdminRouter } from './admin/routes.js'

/** Janela fixa em memória — proteção barata do serviço (não confundir com o limitador do provedor, que é por empresa). */
function fixedWindow({ max, windowMs, keyFn, now = () => Date.now() }) {
  const hits = new Map()
  return (req, res, next) => {
    const t = now(), key = keyFn(req); let h = hits.get(key)
    if (!h || h.reset <= t) { h = { n: 0, reset: t + windowMs }; hits.set(key, h) }
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset <= t) hits.delete(k)
    if (++h.n > max) { res.set('Retry-After', String(Math.ceil((h.reset - t) / 1000))); return res.status(429).json({ error: 'Muitas requisições.', code: 'too_many_requests' }) }
    next()
  }
}

const ID_RE = /^[\w-]{1,64}$/
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

export function createApp({ service, auth, repo, logger, limits = {}, aurapayBilling, base, profiles, engine, adminAuth, accounts }) {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', 1)
  // saindo de serviço: fecha a conexão a cada resposta, e a próxima chamada já encontra o novo
  app.use((_req, res, next) => { if (app.locals.draining) res.set('Connection', 'close'); next() })
  app.use((_req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }); next() })

  app.get('/health', wrap(async (_req, res) => {
    if (app.locals.draining) return res.status(503).json({ ok: false, draining: true })   // saindo: o Traefik para de mandar gente para cá
    let db = true
    try { await repo.ping() } catch { db = false }
    res.status(db ? 200 : 503).json({ ok: db, service: 'aurafiscal', repo: repo.kind, db })
  }))

  /* Webhook: corpo BRUTO (a assinatura cobre os bytes exatos) — registrado antes do express.json. */
  app.post('/v1/webhooks/:provider',
    fixedWindow({ max: limits.webhookPerMin ?? 300, windowMs: 60_000, keyFn: (req) => `wh:${req.ip}` }),
    express.raw({ type: () => true, limit: '1mb' }),
    wrap(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'Corpo inválido.', { code: 'bad_body' })
      const out = await service.handleWebhook(String(req.params.provider).toLowerCase(), { rawBody: req.body, headers: req.headers })
      res.status(200).json(out)
    }))

  if (aurapayBilling) app.post('/v1/integrations/aurapay/webhook',
    fixedWindow({ max: limits.webhookPerMin ?? 300, windowMs: 60_000, keyFn: (req) => `ap:${req.ip}` }),
    express.raw({ type: () => true, limit: '1mb' }),
    wrap(async (req, res) => {
      if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'Corpo inválido.', { code: 'bad_body' })
      res.status(200).json(await aurapayBilling({ rawBody: req.body, headers: req.headers }))
    }))

  app.use(express.json({ limit: '1mb' }))
  if (adminAuth?.enabled) app.use('/admin', createAdminRouter({ adminAuth, base, profiles, accounts,
    loginLimit: fixedWindow({ max: limits.loginPerMin ?? 10, windowMs: 60_000, keyFn: (req) => `login:${req.ip}` }) }))
  const v1 = express.Router()
  v1.use(auth.middleware)
  v1.use(fixedWindow({ max: limits.apiPerMin ?? 600, windowMs: 60_000, keyFn: (req) => `t:${req.tenant}` }))
  v1.use((req, _res, next) => { req.actor = String(req.headers['x-aura-actor'] ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, 120) || null; next() })
  v1.param('id', (req, _res, next, id) => (ID_RE.test(id) ? next() : next(new HttpError(404, 'Não encontrado.', { code: 'not_found' }))))

  /* empresas */
  v1.post('/companies', wrap(async (req, res) => { res.status(201).json(await service.createCompany(req.tenant, req.body)) }))
  v1.get('/companies', wrap(async (req, res) => { res.json({ companies: await service.listCompanies(req.tenant) }) }))
  v1.get('/companies/:id', wrap(async (req, res) => { res.json(await service.getCompany(req.tenant, req.params.id)) }))
  v1.put('/companies/:id/nfce', wrap(async (req, res) => { res.json(await service.configureNfce(req.tenant, req.params.id, req.body)) }))
  v1.put('/companies/:id/simples', wrap(async (req, res) => { res.json(await service.configureSimples(req.tenant, req.params.id, req.body)) }))
  v1.put('/companies/:id/certificate', wrap(async (req, res) => { res.json(await service.putCertificate(req.tenant, req.params.id, { pfx: req.body?.pfx, password: req.body?.password, actor: req.actor })) }))
  v1.get('/companies/:id/certificate', wrap(async (req, res) => { res.json(await service.certificateStatus(req.tenant, req.params.id)) }))
  v1.delete('/companies/:id/certificate', wrap(async (req, res) => { res.json(await service.removeCertificate(req.tenant, req.params.id, req.actor)) }))
  v1.post('/companies/:id/certificate/deliver', wrap(async (req, res) => { res.json(await service.deliverCertificate(req.tenant, req.params.id, req.actor)) }))
  v1.get('/companies/:id/certificate/log', wrap(async (req, res) => { res.json(await service.certificateLog(req.tenant, req.params.id)) }))
  v1.post('/certificates/alerts/claim', wrap(async (req, res) => { res.json(await service.claimCertificateAlerts(req.tenant)) }))

  /* notas */
  v1.post('/invoices', wrap(async (req, res) => {
    const key = req.get('Idempotency-Key') ?? req.body?.integrationId
    const { invoice, replay } = await service.emit(req.tenant, { companyId: req.body?.companyId, payload: req.body?.payload, idempotencyKey: key, createdBy: req.actor, expectedEnvironment: typeof req.body?.environment === 'string' ? req.body.environment : undefined })
    if (replay) res.set('Idempotent-Replay', 'true')
    res.status(replay ? 200 : 201).json(service.invoiceView(invoice))
  }))
  v1.get('/invoices', wrap(async (req, res) => {
    const rows = await service.listInvoices(req.tenant, { orderRef: req.query.orderId ? String(req.query.orderId) : undefined, status: req.query.status ? String(req.query.status) : undefined,
      companyId: req.query.companyId ? String(req.query.companyId) : undefined, limit: Number(req.query.limit) || 100 })
    res.json({ invoices: rows.map(service.invoiceView) })
  }))
  v1.get('/invoices/:id', wrap(async (req, res) => { res.json(service.invoiceView(await service.getInvoice(req.tenant, req.params.id))) }))
  v1.get('/invoices/:id/events', wrap(async (req, res) => { res.json({ events: await service.listEvents(req.tenant, req.params.id) }) }))
  v1.post('/invoices/:id/refresh', wrap(async (req, res) => { res.json(service.invoiceView(await service.refresh(req.tenant, req.params.id))) }))
  v1.post('/invoices/:id/cancel', wrap(async (req, res) => {
    const r = await service.cancel(req.tenant, req.params.id, { reason: req.body?.reason, by: req.actor })
    res.status(r.accepted ? 202 : 200).json(service.invoiceView(r.invoice))
  }))
  v1.post('/invoices/:id/correct', wrap(async (req, res) => {
    const r = await service.correct(req.tenant, req.params.id, { text: req.body?.text, by: req.actor })
    res.status(r.accepted ? 202 : 201).json({ event: r.event, ...(r.warning ? { warning: r.warning } : {}) })
  }))
  v1.get('/invoices/:id/document', wrap(async (req, res) => {
    const f = await service.document(req.tenant, req.params.id, String(req.query.kind ?? '').toLowerCase())
    res.set({ 'Content-Type': f.contentType, 'Content-Disposition': `attachment; filename="${f.filename}"`, 'Cache-Control': 'private, no-store' })
    res.send(f.buffer)
  }))
  v1.get('/usage', wrap(async (req, res) => {
    const DATE = /^\d{4}-\d{2}-\d{2}$/
    res.json({ usage: await service.usage(req.tenant, { from: DATE.test(req.query.from ?? '') ? req.query.from : undefined, to: DATE.test(req.query.to ?? '') ? req.query.to : undefined }) })
  }))
  /* base fiscal pública e perfis por ramo (F6): referência comum, igual para todos os tenants; só leitura */
  v1.get('/base', wrap(async (_req, res) => {
    res.json({ sources: (await base.status()).map(({ id, label, owner, rows, since, lastGood }) => ({ id, label, owner, rows, since, updatedAt: lastGood?.createdAt ?? null })) })
  }))
  v1.get('/base/ncm', wrap(async (req, res) => { res.json(await base.search('ncm', req.query)) }))
  v1.get('/base/ncm/:code', wrap(async (req, res) => { res.json(await base.ncm(req.params.code, { date: req.query.date })) }))
  v1.get('/base/cest', wrap(async (req, res) => { res.json(await base.cest(req.query)) }))
  v1.get('/base/cnae', wrap(async (req, res) => { res.json(await base.search('cnae', req.query)) }))
  v1.get('/profiles', wrap(async (_req, res) => { res.json({ profiles: await profiles.listPublic() }) }))
  v1.get('/profiles/match', wrap(async (req, res) => { res.json(await profiles.match(req.query)) }))
  v1.post('/taxes/calculate', wrap(async (req, res) => { res.json(await engine.calculate(req.body)) }))
  app.use('/v1', v1)

  app.use((_req, res) => res.status(404).json({ error: 'Rota não encontrada.', code: 'not_found' }))
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof RateLimitError) {
      res.set('Retry-After', String(Math.max(1, Math.ceil(err.retryAfterMs / 1000))))
      return res.status(503).json({ error: err.message, code: err.code, retryAfterMs: err.retryAfterMs })
    }
    if (err instanceof HttpError) {
      const { status, message, code, problems, invoiceId } = err
      return res.status(status).json({ error: message, code, ...(problems ? { problems } : {}), ...(invoiceId ? { invoiceId } : {}) })
    }
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido.', code: 'bad_json' })
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Corpo grande demais.', code: 'too_large' })
    if (err?.status) return res.status(err.status).json({ error: sanitizeMessage(err.message), code: err.code ?? 'error' })   // ex.: 502 de download, 501 de gateway
    logger?.error('erro interno', { message: err?.message, stack: String(err?.stack ?? '').split('\n').slice(0, 4).join(' | ') })
    res.status(500).json({ error: 'Erro interno.', code: 'internal' })
  })
  return app
}
