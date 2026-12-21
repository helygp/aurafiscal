/**
 * #381 — correções da revisão do F2 no serviço: C1 (cancelamento/CC-e não enviados por limite do provedor liberam a trava),
 * C2 (cofre ilegível não deixa nota presa), S5 (ambiente esperado pelo ERP). Sem rede (gateway mock com métodos substituídos).
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, payloadInput, cnpj } from './helpers.mjs'
import { RateLimitError } from '../src/limiter.js'
import { createSpedyGateway } from '../src/gateways/spedy.js'

const ord = (() => { let n = 0; return () => `ped-381-${++n}` })()
const BIG = 'Cancelamento por erro de digitacao do pedido'
const LETTER = 'Correcao do complemento do endereco do destinatario'

describe('#381 C1 — cancelamento/CC-e não enviados (limite do provedor)', () => {
  let env, co, mock
  before(async () => { env = await makeEnv(); co = await env.createCompany('acme', { provider: 'mock', providerApiKey: undefined, cnpj: cnpj('123456780002') }); mock = env.registry.get('mock') })
  after(async () => { await env.close() })
  const issue = async () => { const r = await env.emit('acme', co.id, { payload: payloadInput({ orderId: ord() }) }); assert.equal(r.status, 201); return r.json }

  test('RateLimitError no cancelamento ⇒ 503 rate_limited, trava liberada, evento "failed", e o reenvio funciona', async () => {
    const inv = await issue()
    const orig = mock.cancel
    mock.cancel = async () => { throw new RateLimitError(3000) }
    try {
      const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: BIG } })
      assert.equal(r.status, 503); assert.equal(r.json.code, 'rate_limited'); assert.ok(Number(r.headers.get('retry-after')) >= 1)
      const cur = await env.call('GET', `/v1/invoices/${inv.id}`, { tenant: 'acme' })
      assert.equal(cur.json.cancelStatus, null, 'trava deve ter sido liberada'); assert.equal(cur.json.status, 'authorized')
      const ev = (await env.call('GET', `/v1/invoices/${inv.id}/events`, { tenant: 'acme' })).json.events
      assert.equal(ev.length, 1); assert.equal(ev[0].status, 'failed')
    } finally { mock.cancel = orig }
    const again = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: BIG } })
    assert.equal(again.status, 200); assert.equal(again.json.status, 'cancelled')
  })

  test('gateway devolve notSent (429 do provedor) no cancelamento ⇒ mesmo tratamento', async () => {
    const inv = await issue(); const orig = mock.cancel
    mock.cancel = async () => ({ ok: false, notSent: true, retryAfterMs: 2000 })
    try {
      const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: BIG } })
      assert.equal(r.status, 503); assert.equal(r.json.code, 'rate_limited')
      assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`, { tenant: 'acme' })).json.cancelStatus, null)
    } finally { mock.cancel = orig }
  })

  test('erro de rede no cancelamento continua pendente (requested) — comportamento anterior preservado', async () => {
    const inv = await issue(); const orig = mock.cancel
    mock.cancel = async () => { throw new Error('boom') }
    try {
      const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: BIG } })
      assert.equal(r.status, 202); assert.equal(r.json.cancelStatus, 'requested')
    } finally { mock.cancel = orig }
  })

  test('CC-e com limite do provedor ⇒ 503, número da carta liberado (próxima carta reaproveita seq 1)', async () => {
    const inv = await issue(); const orig = mock.correct
    mock.correct = async () => { throw new RateLimitError(1500) }
    try {
      const r = await env.call('POST', `/v1/invoices/${inv.id}/correct`, { tenant: 'acme', body: { text: LETTER } })
      assert.equal(r.status, 503); assert.equal(r.json.code, 'rate_limited')
    } finally { mock.correct = orig }
    const ok = await env.call('POST', `/v1/invoices/${inv.id}/correct`, { tenant: 'acme', body: { text: LETTER } })
    assert.equal(ok.status, 201); assert.equal(ok.json.event.seq, 1)
  })

  test('spedy: 429 no DELETE (após as tentativas) devolve notSent, não "network"', async () => {
    const fetchImpl = async () => new Response('{}', { status: 429, headers: { 'retry-after': '2' } })
    const gw = createSpedyGateway({ baseUrls: { sandbox: 'http://x.invalid' }, fetchImpl, titularApiKey: null,
      limiter: { schedule: async (_k, fn) => fn(0), acquire: async () => {} } })
    const ctx = { company: { id: 'c', environment: 'sandbox' }, secrets: { apiKey: 'k-123456' }, environment: 'sandbox' }
    const c = await gw.cancel(ctx, { externalId: 'e1' }, BIG), k = await gw.correct(ctx, { externalId: 'e1' }, LETTER)
    assert.equal(c.notSent, true); assert.equal(c.retryAfterMs, 2000); assert.ok(!c.network)
    assert.equal(k.notSent, true); assert.ok(!k.network)
  })
})

describe('#381 C2 — cofre ilegível não deixa nota presa', () => {
  let env, co
  before(async () => { env = await makeEnv(); co = await env.createCompany('acme', { provider: 'mock', providerApiKey: undefined, cnpj: cnpj('123456780003') }) })
  after(async () => { await env.close() })

  test('emissão com segredos ilegíveis ⇒ 500 vault_error e NENHUMA linha criada (o pedido não fica travado)', async () => {
    const orderId = ord()
    env.repo._dump().companies.get(co.id).secretsEnc = 'v1:lixo:que:nao:decifra'
    const r = await env.emit('acme', co.id, { payload: payloadInput({ orderId }) })
    assert.equal(r.status, 500); assert.equal(r.json.code, 'vault_error')
    const list = await env.call('GET', `/v1/invoices?orderId=${orderId}`, { tenant: 'acme' })
    assert.equal(list.json.invoices.length, 0, 'sem linha processing órfã')
    assert.equal(env.repo._dump().invoices.size, 0)
  })

  test('cancelamento com cofre ilegível não deixa cancel_status=requested', async () => {
    const co2 = await env.createCompany('beta', { provider: 'mock', providerApiKey: undefined, cnpj: cnpj('123456780004') })
    const inv = (await env.emit('beta', co2.id, { payload: payloadInput({ orderId: ord() }) })).json
    const saved = env.repo._dump().companies.get(co2.id).secretsEnc
    env.repo._dump().companies.get(co2.id).secretsEnc = 'v1:lixo'
    const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'beta', body: { reason: BIG } })
    assert.equal(r.status, 500); assert.equal(r.json.code, 'vault_error')
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`, { tenant: 'beta' })).json.cancelStatus, null)
    env.repo._dump().companies.get(co2.id).secretsEnc = saved
  })
})

describe('#381 S5 — ambiente esperado pelo ERP', () => {
  let env, co
  before(async () => { env = await makeEnv(); co = await env.createCompany('acme', { provider: 'mock', providerApiKey: undefined, cnpj: cnpj('123456780005') }) })
  after(async () => { await env.close() })
  const post = (environment, orderId = ord()) => env.call('POST', `/v1/invoices`, { tenant: 'acme', headers: { 'Idempotency-Key': crypto.randomUUID() }, body: { companyId: co.id, payload: payloadInput({ orderId }), ...(environment !== undefined ? { environment } : {}) } })

  test('divergência ⇒ 409 environment_mismatch e nada gravado; coincide ou ausente ⇒ emite', async () => {
    const bad = await post('production')
    assert.equal(bad.status, 409); assert.equal(bad.json.code, 'environment_mismatch'); assert.equal(env.repo._dump().invoices.size, 0)
    assert.equal((await post('sandbox')).status, 201)
    assert.equal((await post(undefined)).status, 201)
  })
})
