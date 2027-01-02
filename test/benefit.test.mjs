/** cBenef: regra por UF, nota e perfil. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { benefitProblem, normBenefit } from '../src/benefit.js'
import { validateInvoicePayload } from '../src/validate.js'
import { approvalProblems, mergeRule, profileSchema } from '../src/base/profiles.js'
import { decideItem } from '../src/base/engine.js'
import { createSpedyGateway } from '../src/gateways/spedy.js'

const D = '2027-01-02', SP = { uf: 'SP', date: D }
const company = { cnpj: '11222333000181', legalName: 'Loja', taxRegime: 'simples', address: { state: 'SP' }, config: { nfce: { tokenId: '1' } } }
const nfce = (o) => validateInvoicePayload({ model: 'nfce', total: 100, payments: [{ method: 'pix', amount: 100 }], items: [{ code: 'A', description: 'Vestido', ncm: '62044300', origin: 0, unit: 'UN', qty: 1, unitPrice: 100, total: 100, cfop: '5102', csosn: '102', ...o }] }, company, { date: D })

test('venda tributada no Simples sai sem o código', () => {
  const r = nfce({}); assert.deepEqual(r.problems, []); assert.equal('benefitCode' in r.payload.items[0], false)
  assert.equal(benefitProblem({ ...SP, csosn: '102' }), null); assert.equal(benefitProblem({ ...SP, csosn: '500' }), null); assert.equal(benefitProblem({ ...SP, cst: '00' }), null)
})
test('sem incidência em SP exige o código; antes de 06/04/2026 e em outra UF, não', () => {
  assert.match(nfce({ csosn: '400' }).problems.map((p) => p.message).join(), /CSOSN 400 em SP exige/)
  assert.match(benefitProblem({ ...SP, cst: '40' }), /CST 40/); assert.match(benefitProblem({ ...SP, cst: '50' }), /cBenef/)
  assert.equal(benefitProblem({ uf: 'SP', date: '2026-04-05', csosn: '400' }), null); assert.equal(benefitProblem({ uf: 'MG', date: D, csosn: '400' }), null)
})
test('código é normalizado, conferido e vai ao provedor em taxBenefitCode', () => {
  const r = nfce({ csosn: '400', benefitCode: ' sp099999 ' }); assert.deepEqual(r.problems, []); assert.equal(r.payload.items[0].benefitCode, 'SP099999')
  const g = createSpedyGateway({ fetch: () => { throw new Error('sem rede') } }), p = { ...r.payload, invoiceId: 'x' }
  assert.equal(g.buildConsumerBody({ company }, p).items[0].taxBenefitCode, 'SP099999')
  assert.equal(JSON.stringify(g.buildConsumerBody({ company }, { ...nfce({}).payload, invoiceId: 'x' })).includes('taxBenefitCode'), false)
  assert.match(benefitProblem({ ...SP, code: 'SEM CBENEF' }), /inválido/); assert.match(benefitProblem({ ...SP, code: 'RJ801001' }), /não é de SP/); assert.equal(normBenefit(''), null)
})
test('perfil: aprovação cobra o código, exceção não herda o da regra geral e o motor o devolve', () => {
  const parse = (rules) => profileSchema.parse({ name: 'Loja', segment: 'Roupas', cnaes: ['4781400'], uf: 'SP', regime: 'simples', validFrom: D, rules: { operations: [{ op: 'venda_revenda', cfopInternal: '5102' }], ...rules } })
  const ok = parse({ nfe: { csosn: '102' }, ncm: [{ ncm: '4901', csosn: '300', benefitCode: 'sp099999' }] })
  assert.deepEqual(approvalProblems(ok, D), []); assert.match(approvalProblems(parse({ nfe: { csosn: '300' } }), D).join(), /cBenef/)
  assert.equal(mergeRule({ csosn: '300', benefitCode: 'SP099999' }, { ncm: '62', csosn: '102' }).benefitCode, undefined)
  const d = (ncm) => decideItem({ item: { code: 'A', ncm, origin: 0, total: 10 }, profile: ok, op: 'venda_revenda', date: D, fromUf: 'SP', toUf: 'SP', nonTaxpayer: true, finalConsumer: true })
  assert.equal(d('49019900').decision.benefitCode, 'SP099999'); assert.equal(d('62044300').decision.benefitCode, null)
})
