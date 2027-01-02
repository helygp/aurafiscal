/** admin/routes.js — tela de gestão (/admin/) e a API dela (/admin/api). Sessão por cookie; ver admin/auth.js. */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { HttpError } from '../service.js'
import { OPERATIONS, UFS } from '../base/profiles.js'

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

export function createAdminRouter({ adminAuth, base, profiles, accounts, loginLimit }) {
  const r = express.Router()
  r.use((_req, res, next) => { res.set('Content-Security-Policy', CSP); next() })
  const api = express.Router()
  // Só a própria tela manda este cabeçalho; formulário de outro site não consegue (reforço ao SameSite=Strict)
  api.use((req, _res, next) => (req.method === 'GET' || req.get('X-AuraFiscal') === '1' ? next() : next(new HttpError(403, 'Requisição recusada.', { code: 'csrf' }))))
  api.post('/login', loginLimit, wrap(async (req, res) => {
    const s = await adminAuth.login(req.body?.email, req.body?.password)
    if (!s) throw new HttpError(401, 'E-mail ou senha incorretos.', { code: 'bad_login' })
    res.set('Set-Cookie', s.cookie).json({ user: s.user })
  }))
  api.post('/logout', (_req, res) => res.set('Set-Cookie', adminAuth.clearCookie()).json({ ok: true }))
  api.use(wrap(async (req, _res, next) => { req.user = await adminAuth.session(req); next(req.user ? undefined : new HttpError(401, 'Entre para continuar.', { code: 'unauthorized' })) }))
  const admin = (req, _res, next) => next(req.user.role === 'admin' ? undefined : new HttpError(403, 'Só o administrador pode fazer isto.', { code: 'forbidden' }))

  api.get('/me', (req, res) => res.json({ user: req.user, today: base.today(), ufs: UFS, operations: Object.entries(OPERATIONS).map(([id, o]) => ({ id, label: o.label })) }))
  api.get('/base', wrap(async (_req, res) => res.json({ sources: await base.status(), loads: await base.listLoads({ limit: 30 }) })))
  api.get('/base/loads/:id', wrap(async (req, res) => res.json(await base.loadDetail(req.params.id))))
  api.post('/base/:source/refresh', admin, wrap(async (req, res) => res.json({ load: await base.load(req.params.source, { by: req.user.email, force: req.query.force === '1' }) })))
  api.post('/base/:source/upload', admin, express.raw({ type: 'application/octet-stream', limit: '30mb' }), wrap(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Escolha um arquivo.', { code: 'no_file' })
    res.json({ load: await base.load(req.params.source, { file: { buffer: req.body, name: String(req.query.name ?? '') }, effectiveDate: req.query.date ? String(req.query.date) : undefined, by: req.user.email, force: req.query.force === '1' }) })
  }))
  api.get('/ncm/:code', wrap(async (req, res) => res.json(await base.ncm(req.params.code, { date: req.query.date }))))
  api.get('/search/:source', wrap(async (req, res) => res.json(await base.search(req.params.source, { q: req.query.q, date: req.query.date }))))

  api.get('/profiles', wrap(async (_req, res) => res.json({ profiles: await profiles.list() })))
  api.get('/profiles/match', wrap(async (req, res) => res.json(await profiles.match(req.query))))
  api.post('/profiles', wrap(async (req, res) => res.status(201).json({ profile: await profiles.create(req.body, req.user.email) })))
  api.get('/profiles/:id', wrap(async (req, res) => res.json(await profiles.get(req.params.id))))
  api.put('/profiles/:id', wrap(async (req, res) => res.json({ profile: await profiles.update(req.params.id, req.body, req.user.email) })))
  api.post('/profiles/:id/approve', wrap(async (req, res) => res.json({ profile: await profiles.approve(req.params.id, req.user.email) })))
  api.post('/profiles/:id/version', wrap(async (req, res) => res.status(201).json({ profile: await profiles.newVersion(req.params.id, req.user.email) })))
  api.post('/profiles/:id/archive', wrap(async (req, res) => res.json({ profile: await profiles.archive(req.params.id, req.user.email) })))
  api.get('/accounts', admin, wrap(async (_req, res) => res.json({ accounts: await accounts.list() })))
  api.put('/accounts/:provider/:environment', admin, wrap(async (req, res) => { const r = await accounts.save(req.params.provider, req.params.environment, req.body?.apiKey, req.user.email); res.json({ ...r, accounts: await accounts.list() }) }))
  api.delete('/accounts/:provider/:environment', admin, wrap(async (req, res) => { await accounts.remove(req.params.provider, req.params.environment); res.json({ accounts: await accounts.list() }) }))
  api.use((_req, _res, next) => next(new HttpError(404, 'Rota não encontrada.', { code: 'not_found' })))
  r.use('/api', api)
  r.use(express.static(PUBLIC, { cacheControl: false }))
  return r
}
