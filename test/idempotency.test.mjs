/**
 * Idempotência e reenvio: mesma Idempotency-Key ⇒ mesma nota, uma única chamada ao provedor; desfecho desconhecido ⇒
 * processing/uncertain (nunca "error") e reconciliação por integrationId; 429 ⇒ nada gravado, reenvio seguro.
 */
import { test, describe, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, payloadInput } from './helpers.mjs'

let env, company
const ord = (() => { let n = 0; return () => `ped-id-${++n}` })()
before(async () => { env = await makeEnv(); company = await env.createCompany() })
after(async () => { await env.close() })
beforeEach(() => { env.sim.reset(); env.sim.emitStatus = 'enqueued'; env.clock.t += 120_000 })
const posts = () => env.sim.requests.filter((q) => q.method === 'POST' && q.path === '/product-invoices')

describe('Idempotency-Key', () => {
  test('mesma chave + mesmo pedido ⇒ mesma nota (200, Idempotent-Replay) e UMA chamada ao provedor', async () => {
    const payload = payloadInput({ orderId: ord() })
    const a = await env.emit('fastmalhas', company.id, { key: 'k-1', payload })
    const b = await env.emit('fastmalhas', company.id, { key: 'k-1', payload })
    assert.equal(a.status, 201); assert.equal(b.status, 200)
    assert.equal(b.headers.get('idempotent-replay'), 'true')
    assert.equal(a.json.id, b.json.id); assert.equal(posts().length, 1)
  })
  test('mesma chave com pedido DIFERENTE ⇒ 409 idempotency_conflict (não emite nada)', async () => {
    const a = await env.emit('fastmalhas', company.id, { key: 'k-2', payload: payloadInput({ orderId: ord() }) })
    const b = await env.emit('fastmalhas', company.id, { key: 'k-2', payload: payloadInput({ orderId: ord(), total: 200, note: 'outra nota' }) })
    assert.equal(b.status, 409); assert.equal(b.json.code, 'idempotency_conflict'); assert.equal(b.json.invoiceId, a.json.id); assert.equal(posts().length, 1)
  })
  test('requisições SIMULTÂNEAS com a mesma chave ⇒ uma nota, uma chamada ao provedor', async () => {
    const payload = payloadInput({ orderId: ord() })
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => env.emit('fastmalhas', company.id, { key: 'k-par', payload })))
    const ids = new Set(rs.map((r) => r.json.id)); assert.equal(ids.size, 1, JSON.stringify(rs.map((r) => r.status)))
    assert.equal(rs.filter((r) => r.status === 201).length, 1); assert.equal(posts().length, 1)
  })
  test('body.integrationId funciona como chave quando o cabeçalho não vem', async () => {
    const payload = payloadInput({ orderId: ord() })
    const send = () => env.call('POST', '/v1/invoices', { body: { companyId: company.id, integrationId: 'int-77', payload } })
    const a = await send(), b = await send()
    assert.equal(a.status, 201); assert.equal(b.status, 200); assert.equal(a.json.id, b.json.id)
  })
  test('sem chave ⇒ 400; chave inválida ⇒ 400', async () => {
    const r = await env.call('POST', '/v1/invoices', { body: { companyId: company.id, payload: payloadInput({ orderId: ord() }) } })
    assert.equal(r.status, 400); assert.equal(r.json.code, 'idempotency_key_required')
    assert.equal((await env.emit('fastmalhas', company.id, { key: 'tem espaço!', payload: payloadInput({ orderId: ord() }) })).status, 400)
  })
  test('uma nota viva por pedido: outra chave para o MESMO pedido ⇒ 409 order_has_live_invoice', async () => {
    const o = ord()
    const a = await env.emit('fastmalhas', company.id, { key: 'k-a', payload: payloadInput({ orderId: o }) })
    const b = await env.emit('fastmalhas', company.id, { key: 'k-b', payload: payloadInput({ orderId: o }) })
    assert.equal(b.status, 409); assert.equal(b.json.code, 'order_has_live_invoice'); assert.equal(b.json.invoiceId, a.json.id)
  })
  test('nota rejeitada libera o pedido para nova emissão com nova chave', async () => {
    const o = ord()
    const bad = payloadInput({ orderId: o }); bad.buyer.document = '44555666000103'.slice(0, 11) + '000'   // CNPJ inválido → 422, não grava nada
    assert.equal((await env.emit('fastmalhas', company.id, { key: 'k-bad', payload: bad })).status, 422)
    env.sim.emitStatus = 'rejected'
    const a = await env.emit('fastmalhas', company.id, { key: 'k-r1', payload: payloadInput({ orderId: o }) })
    assert.equal(a.json.status, 'rejected')
    env.sim.emitStatus = 'authorized'
    const b = await env.emit('fastmalhas', company.id, { key: 'k-r2', payload: payloadInput({ orderId: o }) })
    assert.equal(b.status, 201); assert.equal(b.json.status, 'authorized')
  })
  test('a chamada ao provedor usa integrationId = id da nota (idempotência também no provedor)', async () => {
    const r = await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })
    assert.equal(posts()[0].body.integrationId, r.json.id)
    assert.equal(posts()[0].headers['x-api-key'], 'spedy-key-A-123456')
  })
})

describe('desfecho desconhecido (timeout / 5xx / sem id) — nunca vira "error"', () => {
  for (const [nome, intercept] of [
    ['500', () => ({ status: 500, body: { message: 'boom' } })],
    ['503', () => ({ status: 503, body: {} })],
    ['408', () => ({ status: 408, body: {} })],
    ['200 sem id', () => ({ status: 200, body: { status: 'enqueued' } })],
  ]) {
    test(`${nome} ⇒ processing + uncertain; reenvio com a mesma chave NÃO reemite; reconciliação acha a nota pelo integrationId`, async () => {
      const payload = payloadInput({ orderId: ord() }), key = `k-unc-${nome.replace(/ /g, "_")}`
      // o Spedy chega a gravar a nota, mas a resposta se perde
      env.sim.intercept = (q) => {
        if (q.method === 'POST' && q.path === '/product-invoices') {
          env.sim.intercept = null
          env.sim.emitStatus = 'authorized'
          fetch(env.sim.url + '/product-invoices', { method: 'POST', headers: { 'x-api-key': 'spedy-key-A-123456', 'content-type': 'application/json' }, body: JSON.stringify(q.body) })
          return intercept()
        }
      }
      const a = await env.emit('fastmalhas', company.id, { key, payload })
      assert.equal(a.status, 201); assert.equal(a.json.status, 'processing'); assert.equal(a.json.uncertain, true); assert.notEqual(a.json.status, 'error')
      await new Promise((r) => setTimeout(r, 50))
      const replay = await env.emit('fastmalhas', company.id, { key, payload })
      assert.equal(replay.status, 200); assert.equal(replay.json.id, a.json.id); assert.equal(posts().length, 1 + 1)   // 1 tentativa original + 1 "fantasma" do teste
      const r = await env.call('POST', `/v1/invoices/${a.json.id}/refresh`)
      assert.equal(r.json.status, 'authorized', JSON.stringify(r.json)); assert.equal(r.json.uncertain, false); assert.ok(r.json.number)
    })
  }
  test('exceção no gateway (ex.: bug) também deixa processing/uncertain', async () => {
    const gw = env.registry.get('spedy'), orig = gw.emit
    gw.emit = async () => { throw new Error('kaboom') }
    try {
      const a = await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })
      assert.equal(a.json.status, 'processing'); assert.equal(a.json.uncertain, true)
    } finally { gw.emit = orig }
  })
  test('provedor garante que não conhece a nota (lista vazia) após 10 min ⇒ error definitivo e libera o pedido', async () => {
    const o = ord()
    env.sim.intercept = (q) => (q.method === 'POST' ? { status: 500, body: {} } : undefined)
    const a = (await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: o }) })).json
    env.sim.intercept = null
    assert.equal((await env.call('POST', `/v1/invoices/${a.id}/refresh`)).json.status, 'processing')   // cedo demais: continua aguardando
    const rec = env.repo._dump().invoices.get(a.id); rec.createdAt = new Date(Date.now() - 11 * 60_000)
    const r = await env.call('POST', `/v1/invoices/${a.id}/refresh`)
    assert.equal(r.json.status, 'error'); assert.match(r.json.error, /não recebeu/)
    assert.equal((await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: o }) })).status, 201)
  })
})

describe('429 do provedor', () => {
  test('429 persistente ⇒ 503 + Retry-After, NADA fica gravado e a mesma chave pode reenviar', async () => {
    const o = ord(), key = 'k-429'
    env.sim.intercept = (q) => (q.method === 'POST' ? { status: 429, body: {}, headers: { 'Retry-After': '1' } } : undefined)
    const a = await env.emit('fastmalhas', company.id, { key, payload: payloadInput({ orderId: o }) })
    assert.equal(a.status, 503); assert.equal(a.json.code, 'rate_limited'); assert.ok(Number(a.headers.get('retry-after')) >= 1)
    assert.equal(posts().length, 4)   // 1 + 3 retentativas
    assert.equal((await env.call('GET', `/v1/invoices?orderId=${o}`)).json.invoices.length, 0)
    env.sim.intercept = null
    const b = await env.emit('fastmalhas', company.id, { key, payload: payloadInput({ orderId: o }) })
    assert.equal(b.status, 201)
  })
  test('429 transitório ⇒ o serviço espera (Retry-After) e conclui sozinho', async () => {
    let n = 0
    env.sim.intercept = (q) => (q.method === 'POST' && n++ < 2 ? { status: 429, body: {}, headers: { 'Retry-After': '2' } } : undefined)
    const t0 = env.clock.t
    const a = await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })
    assert.equal(a.status, 201); assert.equal(posts().length, 3)
    assert.ok(env.clock.t - t0 >= 4000, 'esperou o Retry-After (tempo falso)')
  })
})
