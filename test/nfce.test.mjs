/** NFC-e (cupom do balcão), devolução de venda e alíquota efetiva do Simples. */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, companyInput, cpf, CNPJ_EMIT } from './helpers.mjs'
import { validateInvoicePayload } from '../src/validate.js'
import { effectiveRates, isOutdated } from '../src/simples.js'

const item = (o = {}) => ({ code: 'SKU1', description: 'Camiseta', ncm: '61091000', origin: 0, unit: 'UN', qty: 2, unitPrice: 50, total: 100, cfop: '5102', csosn: '102', ...o })
const sale = (o = {}) => ({ model: 'nfce', orderId: 'v-1', total: 100, items: [item()], payments: [{ method: 'money', amount: 40 }, { method: 'pix', amount: 60 }], ...o })
const co = (o = {}) => ({ ...companyInput(), cnpj: CNPJ_EMIT, config: { nfce: { tokenId: '1' } }, ...o }), FEB = '2027-02-10', MARCH = '2027-03-10'
const msg = (v) => v.problems.map((p) => p.message).join(' | '), check = (p, c = co(), date = FEB) => validateInvoicePayload(p, c, { date })
const CPF = cpf('529982247'), endingIn = (s) => { for (let n = 1e8; ; n++) { const c = cpf(String(n)); if (c.endsWith(s)) return c } }

describe('validação da NFC-e', () => {
  test('sem comprador é aceita; CPF na nota também', () => { const v = check(sale()); assert.equal(v.ok, true, msg(v)); assert.equal(v.payload.buyer, null); assert.equal(check(sale({ buyer: { document: CPF } })).payload.buyer.document, CPF) })
  test('pagamentos têm de somar a nota', () => { assert.match(msg(check(sale({ payments: [{ method: 'money', amount: 120 }] }))), /diferem do total/); assert.equal(check(sale({ payments: [] })).ok, false) })
  test('recusa CPF errado, falta de CSC, operação interestadual e item sem NCM', () => {
    assert.match(msg(check(sale({ buyer: { document: '12345678900' } }))), /CPF/); assert.match(msg(check(sale(), co({ config: {} }))), /CSC/); assert.match(msg(check(sale({ items: [item({ cfop: '6102' })] }))), /começar com 5/); assert.match(msg(check(sale({ items: [item({ ncm: '' })] }))), /NCM/)
  })
  test('a partir de R$ 10.000,00 exige identificar o cliente', () => {
    const big = (o) => sale({ total: 10000, items: [item({ qty: 200, total: 10000 })], payments: [{ method: 'creditCard', amount: 10000 }], ...o })
    assert.match(msg(check(big())), /10\.000/); assert.equal(check(big({ buyer: { document: CPF } })).ok, true)
  })
  test('março de 2027: Simples com alíquota efetiva; regime normal é recusado', () => {
    assert.match(msg(check(sale(), co(), MARCH)), /12 meses/); const v = check(sale(), co({ config: { nfce: { tokenId: '1' }, simples: { rbt12: 600000 } } }), MARCH); assert.equal(v.ok, true, msg(v)); assert.equal(v.payload.items[0].simples.cbsAmount, Math.round(100 * v.payload.items[0].simples.cbsRate))
    assert.match(msg(check(sale(), co({ taxRegime: 'presumido', config: { nfce: { tokenId: '1' }, nfe: { icmsRate: 18 } } }), MARCH)), /ainda não calcula/)
  })
})

describe('alíquota efetiva do Simples', () => {
  test('contas da tabela de 2027/2028', () => {
    assert.deepEqual(effectiveRates({ rbt12: 100000, annex: 'I' }), { effective: 4, cbsRate: 0.6132, ibsRate: 0.0068 })
    const r = effectiveRates({ rbt12: 600000, annex: 'I' }); assert.equal(r.effective, 7.19); assert.equal(r.cbsRate, 1.1022)          // (600.000 × 9,5% − 13.860) ÷ 600.000
    assert.equal(effectiveRates({ rbt12: 600000, annex: 'II' }).effective, 7.69); assert.equal(effectiveRates({ rbt12: 0, annex: 'II' }).effective, 4.5); assert.equal(effectiveRates({ rbt12: 3_700_000, annex: 'I' }), null)
  })
  test('cada faixa começa onde a anterior termina', () => { for (const annex of ['I', 'II']) for (const e of [180e3, 360e3, 720e3, 1.8e6]) assert.ok(Math.abs(effectiveRates({ rbt12: e, annex }).effective - effectiveRates({ rbt12: e + 0.01, annex }).effective) < 0.01, `${annex} ${e}`) })
  test('produção própria usa a tabela da indústria; alíquota do contador vale acima da tabela', () => {
    const at = (simples, cfop) => check(sale({ items: [item({ cfop })] }), co({ config: { nfce: { tokenId: '1' }, simples } }), MARCH).payload.items[0].simples
    assert.ok(at({ rbt12: 1e6 }, '5101').cbsRate !== at({ rbt12: 1e6 }, '5102').cbsRate); assert.equal(at({ cbsRate: 1.5, ibsRate: 0.02, rbt12: 1 }, '5102').cbsRate, 1.5)
  })
  test('receita de mês passado é sinalizada', () => { assert.equal(isOutdated({ month: '2027-02' }, MARCH), true); assert.equal(isOutdated({ month: '2027-03' }, MARCH), false) })
})

describe('emissão pelo Spedy', () => {
  let x, c
  before(async () => { x = await makeEnv({ envVars: { SPEDY_TITULAR_API_KEY: 'titular-key-123456' } }); x.sim.keys.add('titular-key-123456'); c = await x.createCompany() })
  after(() => x.close())
  const nfce = (body) => x.call('PUT', `/v1/companies/${c.id}/nfce`, { body })
  test('sem configurar recusa; configurar preserva o resto do Spedy e não devolve o CSC', async () => {
    assert.equal((await x.emit('fastmalhas', c.id, { payload: sale() })).status, 422); assert.equal((await nfce({ series: 2, tokenId: '1' })).status, 422)
    const r = await nfce({ series: 2, tokenId: '000001', csc: 'CSC-SECRETO-123' }); assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.config.nfce.series, 2); assert.ok(!JSON.stringify([r.json, x.lines]).includes('CSC-SECRETO'))
    assert.deepEqual(x.sim.settings.productInvoice, { series: '1' }); assert.deepEqual(x.sim.settings.consumerInvoice, { series: '2', tokenId: '000001', csc: 'CSC-SECRETO-123', allowOfflineContingency: true, environmentType: 'development' })
    assert.equal((await nfce({ series: 3, tokenId: '000001', allowOfflineContingency: false })).status, 200); assert.equal(x.sim.settings.consumerInvoice.csc, 'CSC-SECRETO-123')
  })
  test('corpo certo, contingência com download e sem cancelamento, depois autoriza e cancela', async () => {
    const e = await x.emit('fastmalhas', c.id, { payload: sale() }); assert.equal(e.status, 201, JSON.stringify(e.json))
    const q = x.sim.requests.findLast((r) => r.method === 'POST' && r.path === '/consumer-invoices').body
    assert.equal(q.receiver, undefined); assert.equal(q.presenceType, 'presence'); assert.deepEqual(q.payments, [{ method: 'money', amount: 40 }, { method: 'pix', amount: 60 }]); assert.deepEqual(q.items[0].taxes, { icms: { origin: 0, csosn: 102 }, pis: { cst: 49 }, cofins: { cst: 49 } })
    const ext = x.sim.byIntegration(e.json.id).id; x.sim.setStatus(ext, 'inContingent')
    let v = (await x.call('POST', `/v1/invoices/${e.json.id}/refresh`)).json; assert.deepEqual([v.model, v.status, v.contingency, v.canDownload, v.stuck], ['nfce', 'processing', true, true, false])
    assert.equal((await x.call('GET', `/v1/invoices/${e.json.id}/document?kind=pdf`)).status, 200)
    const no = await x.call('POST', `/v1/invoices/${e.json.id}/cancel`, { body: { reason: 'Cliente desistiu da compra' } }); assert.equal(no.status, 409); assert.match(no.json.error, /contingência/)
    const wh = await x.webhook('spedy', { id: 'ev1', event: 'invoice.authorized', data: { id: ext, integrationId: e.json.id, status: 'authorized', model: 'consumerInvoice', number: 9, company: { federalTaxNumber: CNPJ_EMIT }, environmentType: 'sandbox' } }); assert.equal(wh.json.status, 'authorized')
    assert.equal((await x.call('POST', `/v1/invoices/${e.json.id}/correct`, { body: { text: 'texto de correção qualquer' } })).status, 422)
    x.sim.cancelSync = true; v = await x.call('POST', `/v1/invoices/${e.json.id}/cancel`, { body: { reason: 'Cliente desistiu da compra' } }); assert.equal(v.status, 200); assert.equal(v.json.status, 'cancelled')
  })
  test('devolução: nota de entrada com a chave da origem, sem pagamento', async () => {
    const addr = companyInput().address, dev = (o) => ({ orderId: 'v-1:dev', purpose: 'devolution', referencedKeys: ['3'.repeat(44)], total: 100, interstate: false, isFinalCustomer: true, buyer: { name: 'Loja', document: CNPJ_EMIT, ieIndicator: 1, stateRegistration: '123', address: addr }, items: [item({ cfop: '1202' })], ...o })
    const r = await x.emit('fastmalhas', c.id, { payload: dev() }); assert.equal(r.status, 201, JSON.stringify(r.json)); const q = x.sim.requests.findLast((i) => i.method === 'POST' && i.path === '/product-invoices').body
    assert.deepEqual([q.operationType, q.purposeType, q.referencedDocuments, q.payments], ['incoming', 'devolution', [{ accessKey: '3'.repeat(44) }], [{ method: 'noPayment', amount: 0 }]])
    assert.equal((await x.emit('fastmalhas', c.id, { payload: dev({ orderId: 'z', referencedKeys: [] }) })).status, 422); assert.equal((await x.emit('fastmalhas', c.id, { payload: dev({ orderId: 'y', items: [item()] }) })).status, 422)
  })
  test('Simples: grava a receita, recusa dado pela metade', async () => {
    assert.equal((await x.call('PUT', `/v1/companies/${c.id}/simples`, { body: { rbt12: 500000, month: '2026-11' } })).json.simplesOutdated, true); assert.equal((await x.call('PUT', `/v1/companies/${c.id}/simples`, { body: { cbsRate: 1 } })).status, 422)
  })
})

test('simulador: contingência e QR Code no XML', async () => {
  const x = await makeEnv()
  try {
    const c = await x.createCompany('fastmalhas', { provider: 'mock' }); await x.call('PUT', `/v1/companies/${c.id}/nfce`, { body: { series: 1, tokenId: '1', csc: 'csc-de-teste' } })
    const e = await x.emit('fastmalhas', c.id, { payload: sale({ buyer: { document: endingIn('444') } }) }); assert.equal(e.json.contingency, true)
    assert.match((await x.call('GET', `/v1/invoices/${e.json.id}/document?kind=xml`)).buffer.toString(), /<qrCode>/); await x.call('POST', `/v1/invoices/${e.json.id}/refresh`); assert.equal((await x.call('POST', `/v1/invoices/${e.json.id}/refresh`)).json.status, 'authorized')
  } finally { await x.close() }
})
