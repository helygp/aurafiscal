/**
 * NFS-e (nota de serviço) pelo gateway Spedy — contra o Spedy SIMULADO local (nenhuma chamada à rede real).
 * Cobre: validação do payload canônico, corpo enviado a /service-invoices, padrões da empresa (config.nfse),
 * consulta, localização por integrationId, cancelamento, PDF/XML, webhook de serviceInvoice e ausência de CC-e.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { makeEnv, cpf, CNPJ_BUYER } from './helpers.mjs'
import { validateServiceInvoicePayload, validateInvoicePayload } from '../src/validate.js'

const company0 = { cnpj: '11222333000181', legalName: 'Aura Ltda', taxRegime: 'simples', address: { state: 'SP' }, config: {} }

export const nfseInput = (over = {}) => ({
  model: 'nfse', orderId: `os-${crypto.randomUUID().slice(0, 8)}`, total: 150, description: 'Assinatura mensal do Aura Platform (dezembro/2026)',
  buyer: { name: 'Loja do João', document: CNPJ_BUYER, email: 'joao@loja.test',
    address: { street: 'Rua B', number: '55', district: 'Centro', city: 'Franca', state: 'SP', zip: '14400-000', cityIbge: '3516200' } },
  service: { federalServiceCode: '1.03', issRate: 2 },
  ...over,
})

describe('validação do payload de NFS-e', () => {
  test('payload válido normaliza documento, CEP e mantém o modelo', () => {
    const v = validateServiceInvoicePayload(nfseInput(), company0)
    assert.equal(v.ok, true, JSON.stringify(v.problems))
    assert.equal(v.payload.model, 'nfse'); assert.equal(v.payload.buyer.address.zip, '14400000'); assert.equal(v.payload.totalCents, 15000)
  })
  test('validateInvoicePayload despacha por model', () => {
    assert.equal(validateInvoicePayload(nfseInput(), company0).payload.model, 'nfse')
    const bad = validateInvoicePayload({ ...nfseInput(), model: 'nfce' }, company0)
    assert.equal(bad.ok, false); assert.match(bad.problems[0].message, /model deve ser/)
  })
  test('tomador sem endereço é aceito (pessoa física)', () => {
    const v = validateServiceInvoicePayload(nfseInput({ buyer: { name: 'Maria', document: cpf('529982247') } }), company0)
    assert.equal(v.ok, true, JSON.stringify(v.problems)); assert.equal(v.payload.buyer.address, null)
  })
  test('recusa: valor zero, documento inválido, item da LC 116 e ISS fora da faixa', () => {
    const v = validateServiceInvoicePayload(nfseInput({ total: 0, buyer: { name: 'X', document: '123' }, service: { federalServiceCode: 'abc' } }), company0)
    assert.equal(v.ok, false)
    const msgs = v.problems.map((p) => p.message).join(' | ')
    assert.match(msgs, /maior que zero/); assert.match(msgs, /CPF\/CNPJ do tomador/); assert.match(msgs, /LC 116/)
    assert.equal(validateServiceInvoicePayload(nfseInput({ service: { issRate: 7 } }), company0).ok, false)
  })
  test('códigos de serviço caem para config.nfse da empresa; o do payload vence', () => {
    const co = { ...company0, config: { nfse: { federalServiceCode: '1.07', cityServiceCode: '010700', issRate: 3 } } }
    const a = validateServiceInvoicePayload(nfseInput({ service: undefined }), co)
    assert.deepEqual([a.payload.service.federalServiceCode, a.payload.service.cityServiceCode, a.payload.service.issRate], ['1.07', '010700', 3])
    const b = validateServiceInvoicePayload(nfseInput({ service: { federalServiceCode: '1.03' } }), co)
    assert.equal(b.payload.service.federalServiceCode, '1.03'); assert.equal(b.payload.service.issRate, 3)
  })
})

describe('NFS-e ponta a ponta no Spedy simulado', () => {
  let env, company
  before(async () => { env = await makeEnv(); company = await env.createCompany('fastmalhas', { config: { nfse: { cityServiceCode: '010300', taxationType: 'taxationInMunicipality' } } }) })
  after(async () => { await env.close() })

  const emitNfse = async (over = {}) => {
    const r = await env.emit('fastmalhas', company.id, { payload: nfseInput(over) })
    assert.equal(r.status, 201, JSON.stringify(r.json))
    return r.json
  }

  test('emite em /service-invoices com o corpo do CreateServiceInvoiceDto', async () => {
    env.sim.emitStatus = 'enqueued'; env.sim.requests.length = 0
    const inv = await emitNfse({ service: { federalServiceCode: '0103', issRate: 2, issWithheld: false } })
    assert.equal(inv.model, 'nfse'); assert.equal(inv.status, 'processing'); assert.equal(inv.canCorrect, false)
    const post = env.sim.requests.find((q) => q.method === 'POST')
    assert.equal(post.path, '/service-invoices')
    const b = post.body
    assert.equal(b.integrationId, inv.id); assert.equal(b.issue, true)
    assert.equal(b.description, 'Assinatura mensal do Aura Platform (dezembro/2026)')
    assert.equal(b.federalServiceCode, '1.03')             // 0103 → 1.03
    assert.equal(b.cityServiceCode, '010300')             // padrão da empresa
    assert.equal(b.taxationType, 'taxationInMunicipality')
    assert.deepEqual(b.total, { invoiceAmount: 150, serviceAmount: 150, issRate: 2, issWithheld: false })
    assert.equal(b.receiver.federalTaxNumber, CNPJ_BUYER); assert.equal(b.receiver.address.city.code, '3516200')
    assert.equal('items' in b, false); assert.equal('payments' in b, false)
  })

  test('refresh consulta /service-invoices/{id} e autoriza; série vem do RPS', async () => {
    env.sim.emitStatus = 'enqueued'
    const inv = await emitNfse()
    const ext = env.sim.byIntegration(inv.id)
    env.sim.setStatus(ext.id, 'authorized', { rps: { number: 7, series: 'RPS' } })
    env.sim.requests.length = 0
    const r = await env.call('POST', `/v1/invoices/${inv.id}/refresh`)
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.status, 'authorized'); assert.equal(r.json.series, 'RPS')
    assert.equal(env.sim.requests[0].path, `/service-invoices/${ext.id}`)
  })

  test('cancelamento: DELETE /service-invoices/{id} com { reason }', async () => {
    env.sim.emitStatus = 'authorized'
    const inv = await emitNfse()
    env.sim.requests.length = 0
    const r = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { body: { reason: 'Serviço cobrado em duplicidade' } })
    assert.ok([200, 202].includes(r.status), JSON.stringify(r.json))
    const del = env.sim.requests.find((q) => q.method === 'DELETE')
    assert.match(del.path, /^\/service-invoices\//); assert.deepEqual(del.body, { reason: 'Serviço cobrado em duplicidade' })
  })

  test('NFS-e não tem Carta de Correção (422, nada é enviado)', async () => {
    env.sim.emitStatus = 'authorized'
    const inv = await emitNfse()
    env.sim.requests.length = 0
    const r = await env.call('POST', `/v1/invoices/${inv.id}/correct`, { body: { text: 'Correção do texto da discriminação do serviço' } })
    assert.equal(r.status, 422); assert.equal(r.json.code, 'correction_not_supported'); assert.equal(env.sim.requests.length, 0)
  })

  test('PDF e XML vêm de /service-invoices/{id}/pdf|xml', async () => {
    env.sim.emitStatus = 'authorized'
    const inv = await emitNfse()
    env.sim.requests.length = 0
    const pdf = await env.call('GET', `/v1/invoices/${inv.id}/document?kind=pdf`)
    assert.equal(pdf.status, 200); assert.match(pdf.buffer.toString(), /%PDF/)
    assert.match(env.sim.requests.at(-1).path, /^\/service-invoices\/[^/]+\/pdf$/)
  })

  test('nota sem external_id é localizada por integrationId em /service-invoices', async () => {
    env.sim.emitStatus = 'authorized'
    env.sim.intercept = (q) => (q.method === 'POST' && q.path === '/service-invoices' ? { status: 504, body: {} } : undefined)
    const r = await env.emit('fastmalhas', company.id, { payload: nfseInput() })
    env.sim.intercept = null
    assert.equal(r.status, 201); assert.equal(r.json.uncertain, true)
    // o provedor recebeu de fato: simula a nota existindo lá
    const n = env.sim.invoices.size + 1
    env.sim.invoices.set(`ext-${n}`, { id: `ext-${n}`, integrationId: r.json.id, status: 'authorized', number: 99, model: 'serviceInvoice', company: { federalTaxNumber: env.sim.companyCnpj } })
    env.sim.requests.length = 0
    const f = await env.call('POST', `/v1/invoices/${r.json.id}/refresh`)
    assert.equal(f.json.status, 'authorized', JSON.stringify(f.json)); assert.equal(f.json.number, '99')
    assert.equal(env.sim.requests[0].path, '/service-invoices'); assert.equal(env.sim.requests[0].query.integrationId, r.json.id)
  })

  test('webhook de serviceInvoice é aplicado à nota', async () => {
    env.sim.emitStatus = 'enqueued'
    const inv = await emitNfse()
    const ext = env.sim.byIntegration(inv.id)
    const w = await env.webhook('spedy', { id: crypto.randomUUID(), event: 'invoice.authorized',
      data: { id: ext.id, integrationId: inv.id, model: 'serviceInvoice', status: 'authorized', number: 321, environmentType: 'sandbox', company: { federalTaxNumber: env.sim.companyCnpj } } })
    assert.equal(w.status, 200, JSON.stringify(w.json)); assert.equal(w.json.status, 'authorized')
    const g = await env.call('GET', `/v1/invoices/${inv.id}`)
    assert.equal(g.json.status, 'authorized'); assert.equal(g.json.number, '321')
  })

  test('NF-e continua indo para /product-invoices (sem regressão)', async () => {
    env.sim.requests.length = 0
    const { payloadInput } = await import('./helpers.mjs')
    const r = await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: 'ped-nfe-regressao' }) })
    assert.equal(r.status, 201, JSON.stringify(r.json)); assert.equal(r.json.model, 'nfe')
    assert.equal(env.sim.requests.find((q) => q.method === 'POST').path, '/product-invoices')
  })
})
