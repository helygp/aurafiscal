/**
 * Máquina de estados, gateway mock, reconciliador periódico, CC-e (trava/sequência) e contrato dos gateways.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, payloadInput, companyInput, cnpj } from './helpers.mjs'
import { canTransition, canReleaseEvent, buildPatch, isLive } from '../src/state.js'
import { createMockGateway } from '../src/gateways/mock.js'
import { createSecondaryGateway } from '../src/gateways/secondary.js'
import { createGatewayRegistry, assertGateway } from '../src/gateways/index.js'
import { createMemoryRepo } from '../src/repo/memory.js'

describe('máquina de estados', () => {
  test('transições permitidas e proibidas', () => {
    assert.ok(canTransition('processing', 'authorized')); assert.ok(canTransition('authorized', 'cancelled'))
    for (const [a, b] of [['authorized', 'processing'], ['cancelled', 'authorized'], ['rejected', 'authorized'], ['error', 'authorized'], ['authorized', 'rejected'], ['cancelled', 'processing']])
      assert.equal(canTransition(a, b), false, `${a}→${b}`)
    assert.ok(isLive('processing') && isLive('authorized') && !isLive('rejected'))
  })
  test('buildPatch: resposta obsoleta não regride; mantém campos já conhecidos; marca denied', () => {
    const inv = { status: 'authorized', externalId: 'e1', number: '10', series: '1', accessKey: 'k', protocol: 'P', providerStatus: 'authorized', uncertain: false, issuedAt: new Date(1), cancelStatus: 'requested' }
    const p = buildPatch(inv, { status: 'processing', providerStatus: 'enqueued' })
    assert.equal(p.status, 'authorized'); assert.equal(p.protocol, 'P'); assert.equal(p.number, '10'); assert.equal(p.cancelStatus, 'requested')
    const c = buildPatch(inv, { status: 'cancelled' }); assert.equal(c.status, 'cancelled'); assert.equal(c.cancelStatus, null); assert.ok(c.cancelledAt)
    const d = buildPatch({ status: 'processing' }, { status: 'rejected', denied: true, providerStatus: 'denied', error: 'x' }); assert.equal(d.denied, true); assert.equal(d.errorMessage, 'x')
    const u = buildPatch({ status: 'processing', uncertain: false }, { status: 'processing', uncertain: true }); assert.equal(u.uncertain, true)
    const u2 = buildPatch({ status: 'processing', uncertain: true }, { status: 'processing', externalId: 'ex' }); assert.equal(u2.uncertain, false)
  })
  test('canReleaseEvent (#356)', () => {
    const ev = (o) => ({ kind: 'correction', status: 'unknown', seq: 3, ...o })
    assert.ok(canReleaseEvent(ev(), 3).ok); assert.ok(canReleaseEvent(ev({ status: 'sent' }), 3).ok)
    for (const st of ['sending', 'confirmed', 'failed']) assert.equal(canReleaseEvent(ev({ status: st }), 3).ok, false)
    assert.equal(canReleaseEvent(ev({ seq: 2 }), 3).ok, false); assert.equal(canReleaseEvent(ev({ kind: 'cancellation' }), 3).ok, false); assert.equal(canReleaseEvent(null, 1).ok, false)
  })
})

describe('contrato dos gateways', () => {
  test('mock e spedy cumprem o contrato; secondary é stub documentado (501)', async () => {
    const env = await makeEnv()
    try {
      for (const n of ['spedy', 'mock', 'secondary']) assert.ok(assertGateway(env.registry.get(n)))
      assert.deepEqual(env.registry.describe().map((g) => [g.name, g.implemented]).sort(), [['mock', true], ['secondary', false], ['spedy', true]])
      await assert.rejects(() => createSecondaryGateway().emit({}, {}), (e) => e.status === 501 && e.code === 'gateway_not_implemented')
      assert.throws(() => createGatewayRegistry({ gateways: { x: { name: 'x' } } }), /sem o método/)
    } finally { await env.close() }
  })
  test('produção sem mock: gateway "mock" não existe', async () => {
    const env = await makeEnv({ enableMock: false })
    try {
      assert.equal(env.registry.get('mock'), null)
      assert.equal((await env.call('POST', '/v1/companies', { body: companyInput({ provider: 'mock' }) })).status, 422)
    } finally { await env.close() }
  })
})

describe('fluxo completo com o gateway mock (sem rede)', () => {
  let env, co
  const ord = (() => { let n = 0; return () => `ped-lc-${++n}` })()
  before(async () => { env = await makeEnv(); co = await env.createCompany('acme', { provider: 'mock', providerApiKey: undefined, cnpj: cnpj('123456780001') }) })
  after(async () => { await env.close() })

  test('empresa mock é provisionada sem chave e emite autorizada na hora', async () => {
    assert.equal(co.provider, 'mock'); assert.equal(co.hasProviderKey, true)
    const r = await env.emit('acme', co.id, { payload: payloadInput({ orderId: ord() }) })
    assert.equal(r.status, 201); assert.equal(r.json.status, 'authorized'); assert.match(r.json.protocol, /^MOCK/)
  })
  test('documento terminado em 000 ⇒ rejeitada (libera o pedido); 111 ⇒ denegada', async () => {
    // o mock decide pelo final do documento; validamos o gateway direto (documentos de teste, sem passar pela validação de CNPJ)
    const gw = createMockGateway()
    assert.equal((await gw.emit({}, { invoiceId: 'a', buyer: { document: '12345678000' } })).status, 'rejected')
    const dn = await gw.emit({}, { invoiceId: 'b', buyer: { document: '12345678111' } })
    assert.equal(dn.status, 'rejected'); assert.equal(dn.denied, true)
    const lazy = await gw.emit({}, { invoiceId: 'c', buyer: { document: '12345678333' } })
    assert.equal(lazy.status, 'processing'); assert.ok(lazy.externalId)
  })
  test('cancelamento síncrono (confirmed) ⇒ 200 e evento confirmado; nota cancelada não aceita CC-e', async () => {
    const inv = (await env.emit('acme', co.id, { payload: payloadInput({ orderId: ord() }) })).json
    const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: 'Cancelamento por erro de cadastro' } })
    assert.equal(r.status, 200); assert.equal(r.json.status, 'cancelled'); assert.ok(r.json.cancelledAt)
    assert.equal((await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: 'Cancelamento por erro de cadastro' } })).status, 409)
    assert.equal((await env.call('POST', `/v1/invoices/${inv.id}/correct`, { tenant: 'acme', body: { text: 'Tentando corrigir nota cancelada aqui' } })).status, 409)
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}/events`, { tenant: 'acme' })).json.events[0].status, 'confirmed')
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}/document?kind=xml`, { tenant: 'acme' })).status, 200)   // cancelada ainda baixa XML
  })
  test('cancelamento duplo clique: só um passa (trava cancel_status)', async () => {
    const inv = (await env.emit('acme', co.id, { payload: payloadInput({ orderId: ord() }) })).json
    const gw = env.registry.get('mock'), orig = gw.cancel
    gw.cancel = async () => { await new Promise((r) => setTimeout(r, 30)); return { ok: true, confirmed: false } }
    try {
      const rs = await Promise.all([1, 2, 3].map(() => env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: 'Cancelamento solicitado em duplicidade' } })))
      assert.deepEqual(rs.map((r) => r.status).sort(), [202, 409, 409])
    } finally { gw.cancel = orig }
  })
  test('recusa definitiva do provedor libera a trava; erro de rede mantém pendente (unknown)', async () => {
    const gw = env.registry.get('mock'), orig = gw.cancel
    const inv = (await env.emit('acme', co.id, { payload: payloadInput({ orderId: ord() }) })).json
    gw.cancel = async () => ({ ok: false, error: 'Prazo de cancelamento expirado' })
    let r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: 'Cancelamento fora do prazo legal' } })
    assert.equal(r.status, 502); assert.match(r.json.error, /Prazo/)
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`, { tenant: 'acme' })).json.cancelStatus, null)
    gw.cancel = async () => ({ ok: false, network: true, error: 'timeout' })
    r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { tenant: 'acme', body: { reason: 'Cancelamento com erro de rede' } })
    assert.equal(r.status, 202); assert.equal(r.json.cancelStatus, 'requested')
    gw.cancel = orig
    const ev = (await env.call('GET', `/v1/invoices/${inv.id}/events`, { tenant: 'acme' })).json.events
    assert.deepEqual(ev.map((e) => e.status).sort(), ['failed', 'unknown'])
  })
  test('CC-e: sequência 1,2,3 e trava de envio simultâneo', async () => {
    const inv = (await env.emit('acme', co.id, { payload: payloadInput({ orderId: ord() }) })).json
    const send = (t) => env.call('POST', `/v1/invoices/${inv.id}/correct`, { tenant: 'acme', body: { text: t } })
    assert.equal((await send('Primeira correção de dados acessórios')).json.event.seq, 1)
    assert.equal((await send('Segunda correção de dados acessórios')).json.event.seq, 2)
    const gw = env.registry.get('mock'), orig = gw.correct
    gw.correct = async () => { await new Promise((r) => setTimeout(r, 40)); return { ok: true, confirmed: true } }
    try {
      const rs = await Promise.all([send('Terceira correção em paralelo A'), send('Terceira correção em paralelo B')])
      assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409])
    } finally { gw.correct = orig }
    gw.correct = async () => ({ ok: false, network: true })
    const unk = await send('Quarta correção sem resposta do provedor'); gw.correct = orig
    assert.equal(unk.status, 202); assert.equal(unk.json.event.status, 'unknown'); assert.equal(unk.json.event.seq, 4)
  })
  test('lista de notas filtra por orderId/status', async () => {
    const o = ord(); await env.emit('acme', co.id, { payload: payloadInput({ orderId: o }) })
    const r = await env.call('GET', `/v1/invoices?orderId=${o}&status=authorized`, { tenant: 'acme' })
    assert.equal(r.json.invoices.length, 1); assert.equal(r.json.invoices[0].orderId, o)
    assert.equal((await env.call('GET', `/v1/invoices?orderId=${o}&status=cancelled`, { tenant: 'acme' })).json.invoices.length, 0)
  })
})

describe('reconciliador periódico', () => {
  test('reconcileDue confere notas em processamento (todas as tenants) com recuo exponencial e estado do próprio tenant', async () => {
    const env = await makeEnv()
    try {
      const coA = await env.createCompany('t1'), coB = await env.createCompany('t2', { cnpj: cnpj('998887770001'), providerApiKey: 'spedy-key-B-123456' })
      env.sim.keys.add('spedy-key-B-123456'); env.sim.emitStatus = 'enqueued'
      const a = (await env.emit('t1', coA.id, { payload: payloadInput({ orderId: 'r1' }) })).json
      const b = (await env.emit('t2', coB.id, { payload: payloadInput({ orderId: 'r1' }) })).json
      env.sim.setStatus(env.sim.byIntegration(a.id).id, 'authorized'); env.sim.setStatus(env.sim.byIntegration(b.id).id, 'rejected', { processingDetail: { status: 'success', message: 'Rejeição 539' } })
      assert.equal(await env.service.reconcileDue(), 2)
      assert.equal((await env.call('GET', `/v1/invoices/${a.id}`, { tenant: 't1' })).json.status, 'authorized')
      const rb = (await env.call('GET', `/v1/invoices/${b.id}`, { tenant: 't2' })).json
      assert.equal(rb.status, 'rejected'); assert.match(rb.error, /539/)
      assert.equal(await env.service.reconcileDue(), 0)       // já finais: nada pendente
    } finally { await env.close() }
  })
  test('recuo: nota pendente conferida agora só volta depois de 2 min, 4 min…', async () => {
    let t = new Date('2026-10-24T10:00:00Z')
    const repo = createMemoryRepo({ now: () => t })
    const mk = (id) => repo.insertInvoice({ id, tenantSlug: 'x', companyId: 'c', idempotencyKey: id, requestHash: 'h', orderRef: id, provider: 'spedy', environment: 'sandbox', total: 1 })
    await mk('n1')
    assert.equal((await repo.sysClaimDue()).length, 1)
    t = new Date(t.getTime() + 30_000); assert.equal((await repo.sysClaimDue()).length, 0)
    t = new Date(t.getTime() + 100_000); assert.equal((await repo.sysClaimDue()).length, 1)      // passou de 2 min
    t = new Date(t.getTime() + 3 * 60_000); assert.equal((await repo.sysClaimDue()).length, 0)
    t = new Date(t.getTime() + 2 * 60_000); assert.equal((await repo.sysClaimDue()).length, 1)   // +5 min > 4 min
  })
})
