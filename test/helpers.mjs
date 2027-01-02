/**
 * helpers.mjs — monta um AuraFiscal completo em memória + servidor Spedy simulado, com relógio falso no limitador
 * (nada espera 60 s de verdade) e logger capturado (para provar que segredos não vazam).
 */
import crypto from 'node:crypto'
import { buildApp } from '../src/server.js'
import { startSpedySim } from './spedy-sim.mjs'
import { createLimiter } from '../src/limiter.js'
import { defaultRegistry } from '../src/gateways/index.js'
import { loadConfig } from '../src/config.js'
import { createLogger, clearSecrets } from '../src/log.js'
import { signServiceToken, deriveTenantSecret } from '../src/auth.js'
import { signWebhook } from '../src/webhooks.js'

export const MASTER = 'master-secret-for-tests-0123456789'
export const WH_SECRET = 'whsec_' + Buffer.from('webhook-secret-bytes-for-tests-01').toString('base64')
export const API_KEY_A = 'spedy-key-A-123456', API_KEY_B = 'spedy-key-B-123456'

/** Gera CNPJ/CPF válidos a partir de uma base. */
export function cnpj(base12 = '112223330001') {
  const d = base12.split('').map(Number)
  const dv = (len) => { let s = 0, p = len - 7; for (let i = 0; i < len; i++) { s += d[i] * p--; if (p < 2) p = 9 } const r = s % 11; return r < 2 ? 0 : 11 - r }
  d.push(dv(12)); d.push(dv(13)); return d.join('')
}
export function cpf(base9 = '123456789') {
  const d = base9.split('').map(Number)
  const dv = (len) => { let s = 0; for (let i = 0; i < len; i++) s += d[i] * (len + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r }
  d.push(dv(9)); d.push(dv(10)); return d.join('')
}
export const CNPJ_EMIT = cnpj('112223330001')    // 11222333000181
export const CNPJ_BUYER = cnpj('445556660001')

export const companyInput = (over = {}) => ({
  cnpj: CNPJ_EMIT, legalName: 'Fast Malhas Ltda', tradeName: 'Fast Malhas', taxRegime: 'simples', stateRegistration: '123456789110', email: 'fiscal@fastmalhas.test',
  address: { street: 'Rua A', number: '10', district: 'Centro', city: 'Franca', state: 'SP', zip: '14400000', cityIbge: '3516200' },
  provider: 'spedy', environment: 'sandbox', providerApiKey: API_KEY_A, ...over,
})

export const payloadInput = (over = {}) => ({
  orderId: 'ped-1', total: 200, interstate: false, note: 'Pedido 1',
  buyer: { name: 'Loja do João', document: CNPJ_BUYER, email: 'joao@loja.test', ieIndicator: 1, stateRegistration: '987654321110',
    address: { street: 'Rua B', number: '55', district: 'Centro', city: 'Franca', state: 'SP', zip: '14400-000', cityIbge: '3516200' } },
  items: [{ code: 'SKU1', description: 'Meia esportiva', ncm: '61159500', origin: 0, unit: 'PAR', qty: 10, unitPrice: 12.5, total: 125, cfop: '5102', csosn: '102' },
    { code: 'SKU2', description: 'Camiseta', ncm: '61091000', origin: 0, unit: 'UN', qty: 3, unitPrice: 25, total: 75, cfop: '5102', csosn: '102' }],
  ...over,
})

export async function makeEnv({ envVars = {}, limiter: limiterOpts = {}, registryOpts = {}, enableMock = true, repo, aurapayClient, baseOpts, certify, today = '2026-12-29' } = {}) {
  clearSecrets()
  const sim = await startSpedySim()
  const clock = { t: 1_800_000_000_000 }
  const sleeps = []
  const limiter = createLimiter({ perSecond: 5, perMinute: 60, maxQueue: 200, maxWaitMs: 120_000, now: () => clock.t, sleep: async (ms) => { sleeps.push(ms); clock.t += ms }, random: () => 0.5, ...limiterOpts })
  const lines = []
  const logger = createLogger({ level: 'debug', sink: (l) => lines.push(l) })
  const env = { NODE_ENV: 'test', AURAFISCAL_SERVICE_SECRET: MASTER, AURAFISCAL_VAULT_KEY: 'vault-key-for-tests', AURAFISCAL_REPO: 'memory',
    SPEDY_BASE_URL_SANDBOX: sim.url, SPEDY_WEBHOOK_SECRETS: WH_SECRET, AURAFISCAL_ENABLE_MOCK: enableMock ? 'true' : 'false', ...envVars }
  const config = loadConfig(env)
  const registry = defaultRegistry({ config, limiter, ...registryOpts })
  const built = await buildApp(env, { limiter, logger, registry, ...(repo ? { repo } : {}), ...(aurapayClient ? { aurapayClient } : {}), ...(certify ? { certify } : {}), ...(baseOpts ? { base: baseOpts } : {}), service: { today: () => today } })
  const server = await new Promise((r) => { const s = built.app.listen(0, '127.0.0.1', () => r(s)) })
  const base = `http://127.0.0.1:${server.address().port}`

  const token = (tenant, o = {}) => signServiceToken({ tenantSlug: tenant, secret: deriveTenantSecret(MASTER, tenant), ...o })
  async function call(method, path, { tenant = 'fastmalhas', body, headers = {}, rawBody, noAuth = false, tok } = {}) {
    const h = { ...headers }
    if (!noAuth) h.Authorization = `Bearer ${tok ?? await token(tenant)}`
    if (body !== undefined) h['Content-Type'] = 'application/json'
    const r = await fetch(base + path, { method, headers: h, body: rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined) })
    const ct = r.headers.get('content-type') ?? ''
    const buf = Buffer.from(await r.arrayBuffer())
    return { status: r.status, headers: r.headers, json: ct.includes('json') ? JSON.parse(buf.toString('utf8') || 'null') : null, buffer: buf }
  }
  const webhook = async (provider, body, { id = crypto.randomUUID(), timestamp = Math.floor(Date.now() / 1000), secret = WH_SECRET, signature, headers = {} } = {}) => {
    const raw = typeof body === 'string' ? body : JSON.stringify(body)
    const sig = signature ?? signWebhook({ id, timestamp, body: Buffer.from(raw), secret })
    const r = await fetch(`${base}/v1/webhooks/${provider}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'webhook-id': id, 'webhook-timestamp': String(timestamp), 'webhook-signature': sig, ...headers }, body: raw })
    return { status: r.status, json: await r.json().catch(() => null), id }
  }
  async function createCompany(tenant = 'fastmalhas', over = {}) {
    const r = await call('POST', '/v1/companies', { tenant, body: companyInput(over) })
    if (r.status !== 201) throw new Error(`createCompany ${r.status} ${JSON.stringify(r.json)}`)
    return r.json
  }
  async function emit(tenant, companyId, { key = crypto.randomUUID(), payload = payloadInput() } = {}) {
    return call('POST', '/v1/invoices', { tenant, headers: { 'Idempotency-Key': key }, body: { companyId, payload } })
  }
  async function close() { await new Promise((r) => { server.closeAllConnections?.(); server.close(r) }); await sim.close(); built.service.stopReconciler() }
  return { sim, clock, sleeps, limiter, lines, config, registry, ...built, baseSvc: built.base, base, call, webhook, token, createCompany, emit, close }
}
