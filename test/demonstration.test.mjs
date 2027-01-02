/** Demonstração (condicional): saída, volta e entrada simbólica. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateInvoicePayload } from '../src/validate.js'
import { DEMONSTRATION } from '../src/demonstration.js'
import { createSpedyGateway } from '../src/gateways/spedy.js'

const KEY = '3'.repeat(44), addr = (state = 'SP') => ({ street: 'Rua A', number: '1', district: 'Centro', city: 'Franca', state, zip: '14400000', cityIbge: state === 'SP' ? '3516200' : '3170206' })
const company = (o) => ({ cnpj: '11222333000181', legalName: 'Loja', taxRegime: 'simples', address: { state: 'SP' }, config: {}, ...o })
const run = (o = {}, { date = '2027-01-10', co } = {}) => validateInvoicePayload({ orderId: 'c', purpose: 'demonstration', total: 300, interstate: false, isFinalCustomer: true, note: 'Condicional 7.', buyer: { name: 'Maria', document: '52998224725', ieIndicator: 9, address: addr() },
  items: [{ code: 'A', description: 'Vestido', ncm: '62044300', origin: 0, unit: 'UN', qty: 2, unitPrice: 150, total: 300, cfop: '5102', csosn: '102' }], ...o }, company(co), { date })
const body = (v) => createSpedyGateway({}).buildBody({ company: company() }, { ...v.payload, invoiceId: 'i' })

test('saída: 5.912, CSOSN 400, cBenef, sem pagamento e sem devolução', () => {
  const v = run(); assert.deepEqual(v.problems, []); const i = v.payload.items[0], b = body(v)
  assert.deepEqual([i.cfop, i.csosn, i.benefitCode, v.payload.purpose, v.payload.referencedKeys], ['5912', '400', 'SP053190', 'demonstration', undefined])
  assert.deepEqual([b.operationType, b.purposeType, b.operationNature, b.payments, b.referencedDocuments, b.items[0].taxBenefitCode], ['outgoing', 'normal', 'Remessa para Demonstração', [{ method: 'noPayment', amount: 0 }], undefined, 'SP053190'])
  assert.match(b.additionalInformation, /artigo 319 do RICMS\. Condicional 7\./)
})
test('volta 1.913 e comprada 1.949 são entradas que citam a saída', () => {
  for (const [purpose, cfop] of [['demonstrationReturn', '1913'], ['demonstrationSale', '1949']]) {
    assert.match(run({ purpose }).problems.map((p) => p.message).join(), /sem a chave/)
    const v = run({ purpose, referencedKeys: [KEY] }), b = body(v); assert.deepEqual(v.problems, [])
    assert.deepEqual([v.payload.items[0].cfop, b.operationType, b.purposeType, b.referencedDocuments, b.items[0].taxes.pis], [cfop, 'incoming', 'normal', [{ accessKey: KEY }], { cst: 98 }])
  }
  for (const d of Object.values(DEMONSTRATION)) assert.ok(d.nature.length <= 60, d.nature)
})
test('desde 01/03/2027: CST 410 e 410029, sem alíquota e sem exigir a receita', () => {
  const v = run({}, { date: '2027-03-02' }); assert.deepEqual(v.problems, []); const t = body(v).items[0]
  assert.deepEqual([t.simplesNacionalActivity, t.taxes.ibsCbs, t.taxes.pis], ['nonTaxedOperations', { cst: 410, classification: 410029 }, undefined])
})
test('cliente de outro estado usa 6.912; outro estado de origem e regime normal são recusados', () => {
  const v = run({ interstate: true, buyer: { name: 'Maria', document: '52998224725', ieIndicator: 9, address: addr('MG') } }); assert.deepEqual(v.problems, []); assert.equal(v.payload.items[0].cfop, '6912')
  assert.match(run({}, { co: { address: { state: 'MG' } } }).problems.map((p) => p.message).join(), /São Paulo/)
  assert.match(run({}, { co: { taxRegime: 'presumido', stateRegistration: '1' } }).problems.map((p) => p.message).join(), /Simples ou MEI/)
})
