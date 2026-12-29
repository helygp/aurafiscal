/**
 * NF-e de emitente do regime normal (Lucro Presumido/Real): ICMS destacado, IPI, PIS/COFINS cumulativo e IBS/CBS (reforma).
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { validateInvoicePayload, validateCompanyInput } from '../src/validate.js'
import { interstateIcmsRate } from '../src/taxes.js'
import { createSpedyGateway } from '../src/gateways/spedy.js'
import { createLimiter } from '../src/limiter.js'
import { CNPJ_BUYER } from './helpers.mjs'

const company = { cnpj: '54861826000174', legalName: 'PDK', taxRegime: 'presumido', stateRegistration: '137123436116', address: { state: 'SP' },
  config: { nfe: { icmsCst: '00', icmsRate: 18, ipiCst: '51' } } }
const payload = (over = {}, item = {}) => ({ model: 'nfe', orderId: 'p1', total: 300, interstate: false,
  buyer: { name: 'Loja', document: CNPJ_BUYER, ieIndicator: 9, address: { street: 'R', number: '1', district: 'C', city: 'Franca', state: 'SP', zip: '14400000', cityIbge: '3516200' } },
  items: [{ code: 'A', description: 'Bota', ncm: '64039990', origin: 0, unit: 'PAR', qty: 2, unitPrice: 150, total: 300, cfop: '5101', ...item }], ...over })

describe('regime normal', () => {
  test('cadastro aceita presumido e real e a configuração de NF-e', () => {
    const r = validateCompanyInput({ cnpj: '54861826000174', legalName: 'PDK', taxRegime: 'presumido', address: { street: 'R', district: 'C', city: 'Franca', state: 'SP', zip: '14400000', cityIbge: '3516200' }, providerApiKey: 'k'.repeat(10), config: { nfe: { icmsRate: 18, ibsCbs: { cst: '000' } } } })
    assert.equal(r.ok, true, JSON.stringify(r.problems))
  })
  test('item sem CSOSN calcula ICMS 18%, PIS 0,65%, COFINS 3% e IBS/CBS sobre a base líquida', () => {
    const v = validateInvoicePayload(payload(), company, { date: '2026-12-28' })
    assert.equal(v.ok, true, JSON.stringify(v.problems))
    const t = v.payload.items[0].normalTaxes
    assert.deepEqual([t.icms.cst, t.icms.base, t.icms.amount], ['00', 30000, 5400])
    assert.deepEqual([t.pis.amount, t.cofins.amount], [195, 900])
    assert.equal(t.ibsCbs.base, 30000 - 5400 - 195 - 900)
    assert.equal(t.ibsCbs.cbsAmount, Math.round(23505 * 0.009)); assert.equal(t.ipi.cst, '51')
    assert.equal(v.payload.taxTotals.icms, 5400)
  })
  test('sem alíquota interna de ICMS configurada: recusa com mensagem clara', () => {
    const v = validateInvoicePayload(payload(), { ...company, config: {} }, { date: '2026-12-28' })
    assert.equal(v.ok, false); assert.match(v.problems.map((p) => p.message).join(), /alíquota interna de ICMS/)
  })
  test('interestadual: 4% importado, 7% de SP para o NE, 12% de SP para o PR', () => {
    assert.equal(interstateIcmsRate('SP', 'BA', 1), 4); assert.equal(interstateIcmsRate('SP', 'BA', 0), 7); assert.equal(interstateIcmsRate('SP', 'PR', 0), 12)
  })
  test('IPI tributado soma no total da nota; IBS/CBS não', () => {
    const co = { ...company, config: { nfe: { icmsRate: 18, ipiCst: '50', ipiRate: 10 } } }
    const v = validateInvoicePayload(payload(), co, { date: '2026-12-28' })
    assert.equal(v.ok, true, JSON.stringify(v.problems))
    const gw = createSpedyGateway({ baseUrls: { sandbox: 'http://x' }, limiter: createLimiter({}) })
    const b = gw.buildBody({ company: co }, { ...v.payload, invoiceId: crypto.randomUUID() })
    assert.equal(b.total.invoiceAmount, 330); assert.equal(b.total.productAmount, 300); assert.equal(b.total.ipiAmount, 30)
    assert.equal(b.payments[0].amount, 330); assert.equal(b.total.amountIncludesIbsCbs, false)
    assert.equal(b.items[0].taxes.icms.cst, 0); assert.equal(b.items[0].taxes.icms.amount, 59.4)      // consumidor final: IPI na base do ICMS (330 × 18%)
   ; assert.equal(b.items[0].taxes.ibsCbs.classification, 1)
    assert.equal(b.items[0].taxes.icms.csosn, undefined)
  })
  test('IPI fica fora da base do ICMS na venda para revenda', () => {
    const co = { ...company, config: { nfe: { icmsRate: 18, ipiCst: '50', ipiRate: 10 } } }, icms = (o) => validateInvoicePayload(payload(o), co, { date: '2026-12-28' }).payload.items[0].normalTaxes.icms.amount
    assert.equal(icms({ isFinalCustomer: false }), 5400); assert.equal(icms({ isFinalCustomer: true }), 5940)
  })
  test('IBS/CBS: 0,9% e 0,1% em 2026; 10,4% e 0,1% a partir de 01/01/2027, sem somar no total', () => {
    const at = (date) => { const p = validateInvoicePayload(payload(), company, { date }).payload, t = p.items[0].normalTaxes.ibsCbs; return [t.cbsRate, t.ibsStateRate, t.ibsCityRate, t.cbsAmount, t.ibsAmount, p.total] }
    assert.deepEqual(at('2026-12-31'), [0.9, 0.1, 0, 212, 24, 300]); assert.deepEqual(at('2027-01-01'), [10.4, 0.05, 0.05, 2445, 24, 300])
  })
  test('Simples continua igual (CSOSN, sem grupo de tributos destacados)', () => {
    const v = validateInvoicePayload(payload({}, { csosn: '102' }), { ...company, taxRegime: 'simples' }, { date: '2026-12-28' })
    assert.equal(v.ok, true); assert.equal(v.payload.items[0].normalTaxes, null); assert.equal(v.payload.taxTotals, undefined)
  })
})
