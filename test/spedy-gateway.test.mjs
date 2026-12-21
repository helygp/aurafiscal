/**
 * Cobre os 8 bugs conhecidos do adapter Spedy do ERP, agora corrigidos no gateway novo — contra um Spedy SIMULADO local.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, payloadInput, API_KEY_A, cnpj } from './helpers.mjs'
import { mapSpedy, SPEDY_STATUS } from '../src/gateways/spedy.js'

let env, company
const ord = (() => { let n = 0; return () => `ped-gw-${++n}` })()
before(async () => { env = await makeEnv(); company = await env.createCompany() })
after(async () => { await env.close() })

const emitAuthorized = async () => {
  env.sim.emitStatus = 'authorized'
  const r = await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })
  assert.equal(r.status, 201, JSON.stringify(r.json))
  return r.json
}

describe('bug 1 — cancelamento usa `reason` (não `justification`)', () => {
  test('DELETE leva exatamente { reason }', async () => {
    const inv = await emitAuthorized()
    env.sim.requests.length = 0
    const reason = 'Cancelamento por erro de digitação no pedido'
    const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { body: { reason } })
    assert.equal(r.status, 202, JSON.stringify(r.json))      // assíncrono: o Spedy ainda não devolveu "canceled"
    assert.equal(r.json.cancelStatus, 'requested')
    assert.equal(r.json.status, 'authorized')
    const del = env.sim.requests.find((q) => q.method === 'DELETE')
    assert.deepEqual(del.body, { reason })
    assert.equal('justification' in del.body, false)
  })
  test('provedor que confirma na hora (canceled) ⇒ 200 e nota cancelada', async () => {
    const inv = await emitAuthorized()
    env.sim.cancelSync = true
    const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { body: { reason: 'Cancelamento por duplicidade de emissão' } })
    env.sim.cancelSync = false
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.status, 'cancelled'); assert.equal(r.json.cancelStatus, null)
  })
  test('justificativa curta é recusada antes de chamar o provedor', async () => {
    const inv = await emitAuthorized(); env.sim.requests.length = 0
    const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { body: { reason: 'curta' } })
    assert.equal(r.status, 422); assert.equal(env.sim.requests.filter((q) => q.method === 'DELETE').length, 0)
  })
  test('cancelamento pendente é confirmado pela reconciliação (refresh → canceled)', async () => {
    const inv = await emitAuthorized()
    await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { body: { reason: 'Cancelamento solicitado pelo cliente' } })
    const ext = [...env.sim.invoices.values()].find((i) => i.integrationId === inv.id)
    env.sim.setStatus(ext.id, 'canceled')
    const r = await env.call('POST', `/v1/invoices/${inv.id}/refresh`)
    assert.equal(r.json.status, 'cancelled'); assert.equal(r.json.cancelStatus, null)
    const ev = await env.call('GET', `/v1/invoices/${inv.id}/events`)
    assert.equal(ev.json.events[0].kind, 'cancellation'); assert.equal(ev.json.events[0].status, 'confirmed')
  })
})

describe('bug 2 e 3 e 7 — corpo da emissão: pagamento do enum, impostos completos, CST não fixo', () => {
  test('payments.method pertence ao enum do Spedy (nunca "99") e itens têm todos os campos fiscais', async () => {
    env.sim.emitStatus = 'enqueued'
    const inv = (await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord(), payment: { method: 'billetBanking' } }) })).json
    const body = env.sim.byIntegration(inv.id).requestBody
    assert.equal(body.payments[0].method, 'billetBanking'); assert.notEqual(body.payments[0].method, '99')
    assert.equal(body.payments[0].amount, 200)
    const it = body.items[0]
    for (const k of ['code', 'description', 'ncm', 'cfop', 'unit', 'quantity', 'unitAmount', 'totalAmount', 'unitTax', 'quantityTax', 'unitTaxAmount']) assert.ok(it[k] !== undefined, `item sem ${k}`)
    assert.equal(it.cfop, 5102); assert.equal(it.ncm, '61159500')
    assert.deepEqual(it.taxes.icms, { origin: 0, csosn: 102 })
    assert.deepEqual(it.taxes.pis, { cst: 49 }); assert.deepEqual(it.taxes.cofins, { cst: 49 })
    assert.equal(body.integrationId, inv.id); assert.equal(body.integrationId.length <= 36, true)
    assert.equal(body.destination, 'internal'); assert.equal(body.operationType, 'outgoing')
    assert.equal(body.receiver.address.postalCode, '14400000')
    assert.equal(body.total.invoiceAmount, 200)
  })
  test('sem forma de pagamento informada ⇒ padrão "other" (enum), configurável por empresa', async () => {
    const inv = (await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })).json
    assert.equal(env.sim.byIntegration(inv.id).requestBody.payments[0].method, 'other')
  })
  test('forma de pagamento fora do enum é recusada (422)', async () => {
    const r = await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord(), payment: { method: '99' } }) })
    assert.equal(r.status, 422)
  })
  test('CST de PIS/COFINS vem do item, depois da empresa, depois do padrão 49 (nunca hardcoded 7)', async () => {
    const gw = env.registry.get('spedy')
    const base = { company: { config: {} }, secrets: {}, environment: 'sandbox' }
    const p = { invoiceId: 'x', interstate: false, total: 10, buyer: { name: 'n', document: '1', ieIndicator: 9, address: { street: 's', district: 'd', zip: '14400000', city: 'c', state: 'SP', cityIbge: '3516200' } },
      items: [{ code: 'a', description: 'd', ncm: '61159500', origin: 0, unit: 'UN', qty: 1, unitPrice: 10, total: 10, cfop: '5102', csosn: '102' }] }
    assert.equal(gw.buildBody(base, p).items[0].taxes.pis.cst, 49)
    assert.equal(gw.buildBody({ ...base, company: { config: { pisCst: '07', cofinsCst: '08' } } }, p).items[0].taxes.cofins.cst, 8)
    assert.equal(gw.buildBody(base, { ...p, items: [{ ...p.items[0], pisCst: '99', cofinsCst: '99' }] }).items[0].taxes.pis.cst, 99)
    assert.equal(gw.buildBody(base, p).isFinalCustomer, true)   // ieIndicator 9
  })
  test('dados fiscais incompletos são recusados no serviço (NCM, CFOP×operação, total×soma)', async () => {
    const bad = payloadInput({ orderId: ord() }); bad.items[0].ncm = '123'; bad.items[1].cfop = '6102'; bad.total = 199
    const r = await env.emit('fastmalhas', company.id, { payload: bad })
    assert.equal(r.status, 422)
    const msgs = r.json.problems.map((p) => p.message).join(' | ')
    assert.match(msgs, /NCM/); assert.match(msgs, /CFOP 6102/); assert.match(msgs, /difere da soma/)
  })
})

describe('bug 4 — todos os status do Spedy mapeados', () => {
  const expected = { created: 'processing', enqueued: 'processing', received: 'processing', inContingent: 'processing', authorized: 'authorized',
    rejected: 'rejected', denied: 'rejected', canceled: 'cancelled', removed: 'cancelled', disabled: 'cancelled' }
  for (const [spedy, ours] of Object.entries(expected)) {
    test(`${spedy} ⇒ ${ours}`, () => { assert.equal(SPEDY_STATUS[spedy], ours); assert.equal(mapSpedy({ status: spedy }).status, ours) })
  }
  test('denied ⇒ rejected + denied:true + mensagem de denegação (terminal)', () => {
    const m = mapSpedy({ status: 'denied', processingDetail: { status: 'success', message: 'Uso denegado' } })
    assert.equal(m.status, 'rejected'); assert.equal(m.denied, true); assert.equal(m.providerStatus, 'denied'); assert.match(m.error, /denegada/i)
  })
  test('status desconhecido não derruba: fica processing com o providerStatus cru', () => {
    const m = mapSpedy({ status: 'algoNovo' }); assert.equal(m.status, 'processing'); assert.equal(m.providerStatus, 'algoNovo')
  })
  test('ponta a ponta: refresh leva processing → denied e a nota denegada não aceita CC-e', async () => {
    env.sim.emitStatus = 'enqueued'
    const inv = (await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })).json
    assert.equal(inv.status, 'processing')
    const ext = env.sim.byIntegration(inv.id)
    env.sim.setStatus(ext.id, 'denied', { processingDetail: { status: 'success', message: 'Irregularidade fiscal do destinatário' } })
    const r = await env.call('POST', `/v1/invoices/${inv.id}/refresh`)
    assert.equal(r.json.status, 'rejected'); assert.equal(r.json.denied, true); assert.equal(r.json.canCorrect, false)
    const c = await env.call('POST', `/v1/invoices/${inv.id}/correct`, { body: { text: 'Texto de correção qualquer com mais de 15' } })
    assert.equal(c.status, 409)
  })
  test('removed/disabled liberam o pedido (nota sem validade)', async () => {
    const o = ord()
    const inv = (await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: o }) })).json
    env.sim.setStatus(env.sim.byIntegration(inv.id).id, 'disabled')
    assert.equal((await env.call('POST', `/v1/invoices/${inv.id}/refresh`)).json.status, 'cancelled')
    assert.equal((await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: o }) })).status, 201)
  })
})

describe('bug 5 — protocolo em authorization.protocol', () => {
  test('mapSpedy lê authorization.protocol e ignora um "protocol" no topo', () => {
    const m = mapSpedy({ status: 'authorized', protocol: 'ERRADO', authorization: { protocol: '135260000012345', date: '2026-10-01T10:00:00Z' } })
    assert.equal(m.protocol, '135260000012345'); assert.equal(m.authorizedAt, '2026-10-01T10:00:00Z')
    assert.equal(mapSpedy({ status: 'authorized', protocol: 'ERRADO' }).protocol, undefined)
  })
  test('ponta a ponta: o protocolo chega à nota', async () => {
    const inv = await emitAuthorized()
    assert.match(inv.protocol, /^PROTO\d+$/); assert.equal(inv.status, 'authorized'); assert.ok(inv.number)
  })
})

describe('bug 6 — find por integrationId (sem chute)', () => {
  const ctx = () => ({ company: { id: 'c1' }, secrets: { apiKey: API_KEY_A }, environment: 'sandbox' })
  test('acha a nota certa pelo integrationId', async () => {
    env.sim.emitStatus = 'authorized'
    const inv = (await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })).json
    const f = await env.registry.get('spedy').find(ctx(), { id: inv.id })
    assert.equal(f.status, 'authorized'); assert.equal(f.externalId, env.sim.byIntegration(inv.id).id)
  })
  test('lista vazia ⇒ notFound', async () => {
    const f = await env.registry.get('spedy').find(ctx(), { id: 'nao-existe-00000000-0000-0000-0000' })
    assert.deepEqual(f, { notFound: true })
  })
  test('lista com outras notas (filtro ignorado pelo provedor) ⇒ inconclusive, nunca pega a primeira', async () => {
    env.sim.listIgnoresFilter = true
    const f = await env.registry.get('spedy').find(ctx(), { id: 'nao-existe-00000000-0000-0000-0000' })
    env.sim.listIgnoresFilter = false
    assert.deepEqual(f, { inconclusive: true })
  })
  test('erro HTTP na consulta ⇒ inconclusive', async () => {
    env.sim.intercept = (q) => (q.method === 'GET' ? { status: 500, body: {} } : undefined)
    const f = await env.registry.get('spedy').find(ctx(), { id: 'x' })
    env.sim.intercept = null
    assert.deepEqual(f, { inconclusive: true })
  })
})

describe('documentos (PDF/XML) com download endurecido', () => {
  test('download direto do provedor', async () => {
    const inv = await emitAuthorized()
    const pdf = await env.call('GET', `/v1/invoices/${inv.id}/document?kind=pdf`)
    assert.equal(pdf.status, 200); assert.equal(pdf.headers.get('content-type'), 'application/pdf'); assert.equal(pdf.buffer.subarray(0, 5).toString(), '%PDF-')
    const xml = await env.call('GET', `/v1/invoices/${inv.id}/document?kind=xml`)
    assert.equal(xml.status, 200); assert.match(xml.headers.get('content-type'), /xml/)
    assert.match(xml.headers.get('content-disposition'), /nfe-\d+\.xml/)
  })
  for (const mode of ['link-private', 'link-http', 'link-localhost', 'redirect-private']) {
    test(`recusa destino perigoso (${mode}) — SSRF`, async () => {
      const inv = await emitAuthorized()
      env.sim.docMode = mode
      const r = await env.call('GET', `/v1/invoices/${inv.id}/document?kind=pdf`)
      env.sim.docMode = 'direct'
      assert.equal(r.status, 502, JSON.stringify(r.json))
    })
  }
  test('kind inválido ⇒ 400; nota não autorizada ⇒ 409', async () => {
    const inv = await emitAuthorized()
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}/document?kind=exe`)).status, 400)
    env.sim.emitStatus = 'enqueued'
    const p = (await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })).json
    assert.equal((await env.call('GET', `/v1/invoices/${p.id}/document?kind=pdf`)).status, 409)
  })
})

describe('Carta de Correção', () => {
  test('envia { letter } e registra o evento com número sequencial', async () => {
    const inv = await emitAuthorized(); env.sim.requests.length = 0
    const r = await env.call('POST', `/v1/invoices/${inv.id}/correct`, { body: { text: 'Corrige a informação complementar do pedido' } })
    assert.equal(r.status, 201, JSON.stringify(r.json))   // evento enviado (confirmação é assíncrona: status 'sent')
    const post = env.sim.requests.find((q) => q.path.endsWith('/corrections'))
    assert.equal(post.body.letter, 'Corrige a informação complementar do pedido')
    assert.equal(r.json.event.seq, 1); assert.equal(r.json.event.status, 'sent')
    const r2 = await env.call('POST', `/v1/invoices/${inv.id}/correct`, { body: { text: 'Segunda correção com texto suficiente' } })
    assert.equal(r2.json.event.seq, 2)
  })
  test('texto curto ⇒ 422', async () => {
    const inv = await emitAuthorized()
    assert.equal((await env.call('POST', `/v1/invoices/${inv.id}/correct`, { body: { text: 'curto' } })).status, 422)
  })
})
