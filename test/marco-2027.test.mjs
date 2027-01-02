/** Regras a partir de 01/03/2027: CBS e IBS cobrados, PIS/COFINS extintos, ICMS com ou sem CBS/IBS na base. Motor e emissão. */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { computeItemTaxes, periodProblem } from '../src/taxes.js'
import { createEngine } from '../src/base/engine.js'
import { createProfileService } from '../src/base/profiles.js'
import { createMemoryBaseRepo } from '../src/base/repo-memory.js'
import { createBaseService } from '../src/base/service.js'
import { createSpedyGateway } from '../src/gateways/spedy.js'
import { createLimiter } from '../src/limiter.js'
import { validateInvoicePayload, validateServiceInvoicePayload } from '../src/validate.js'
import { CNPJ_BUYER, makeEnv, payloadInput } from './helpers.mjs'

const MARCH = '2027-03-01', FEB = '2027-02-28'
const NFE = { icmsCst: '00', icmsRate: 18, ipiCst: '51', pisCst: '01', pisRate: 0.65, cofinsCst: '01', cofinsRate: 3, icmsBaseIncludesIbsCbs: true }
const company = (nfe = NFE, o = {}) => ({ cnpj: '54861826000174', legalName: 'PDK', taxRegime: 'presumido', stateRegistration: '1', address: { state: 'SP' }, config: { nfe }, ...o })
const payload = (item = {}, over = {}) => ({ total: 300, interstate: false, isFinalCustomer: false,
  buyer: { name: 'Loja', document: CNPJ_BUYER, ieIndicator: 1, stateRegistration: '1', address: { street: 'R', district: 'C', city: 'Franca', state: 'SP', zip: '14400000', cityIbge: '3516200' } },
  items: [{ code: 'A', description: 'Bota', ncm: '64039990', origin: 0, unit: 'PAR', qty: 2, unitPrice: 150, total: 300, cfop: '5101', ...item }], ...over })
const emit = (date, nfe, item) => validateInvoicePayload(payload(item), company(nfe), { date })
const messages = (v) => v.problems.map((p) => p.message).join(' ')
const compute = (baseC, nfe, o = {}) => computeItemTaxes({ item: { origin: 0, ncm: '64039990' }, baseC, company: company({ ...NFE, ...nfe }), interstate: false, fromUf: 'SP', toUf: 'SP', nm: 'x', date: MARCH, ...o })

describe('cálculo a partir de 01/03/2027', () => {
  test('véspera: tudo como antes, com PIS/COFINS e CBS fora do total', () => {
    const v = emit(FEB), z = v.payload.taxTotals; assert.deepEqual(v.problems, [])
    assert.deepEqual([z.icms, z.pis, z.cofins, z.ibsCbsBase, z.cbs, z.ibs, z.added], [5400, 195, 900, 23505, 2445, 24, 0])
  })
  test('com CBS e IBS na base do ICMS: R$ 300 viram R$ 325,35', () => {
    const v = emit(MARCH), z = v.payload.taxTotals, t = v.payload.items[0].normalTaxes; assert.deepEqual(v.problems, [])
    assert.deepEqual([z.icmsBase, z.icms, z.ibsCbsBase, z.cbs, z.ibsState, z.ibsCity, z.added], [32535, 5856, 24144, 2511, 12, 12, 2535])
    assert.deepEqual([t.pis, t.cofins, z.pis, z.cofins], [null, null, 0, 0])
  })
  test('sem CBS e IBS na base do ICMS: R$ 325,82', () => {
    const z = emit(MARCH, { ...NFE, icmsBaseIncludesIbsCbs: false }).payload.taxTotals
    assert.deepEqual([z.icmsBase, z.icms, z.ibsCbsBase, z.cbs, z.ibs, z.added], [30000, 5400, 24600, 2558, 24, 2582])
  })
  test('reproduz o exemplo do Boletim SEFAZ/PR 28/2026 (líquido de R$ 100, ICMS 12%, CBS 8,7%, IBS 0,1%)', () => {
    const t = compute(11484, { icmsRate: 12, ibsCbs: { cbsRate: 8.7, ibsStateRate: 0.05, ibsCityRate: 0.05 } }).taxes
    assert.deepEqual([t.icms.base, t.icms.amount, t.ibsCbs.base, t.ibsCbs.cbsAmount, t.ibsCbs.ibsAmount], [12364, 1484, 10000, 870, 10])
  })
  test('os valores fecham entre si em qualquer preço, alíquota, redução e consumidor final', () => {
    for (const icmsRate of [4, 7, 12, 18, 25]) for (const red of [0, 33.33]) for (let c = 1; c < 400000; c = Math.ceil(c * 1.37) + 1) {
      const nfe = red ? { icmsRate, icmsCst: '20', icmsBaseReduction: red } : { icmsRate }, { taxes: t, problems } = compute(c, nfe, { finalConsumer: true })
      const added = t.ibsCbs.ibsAmount + t.ibsCbs.cbsAmount, k = (icmsRate / 100) * (1 - red / 100), exact = (k * c * 1.105) / (1 + k * 0.105)
      assert.deepEqual(problems, []); assert.equal(t.ibsCbs.base, c - t.icms.amount)
      assert.ok(Math.abs(t.icms.base - (c + added) * (1 - red / 100)) <= 1.01, `${c} ${icmsRate} ${red}`); assert.ok(Math.abs(t.icms.amount - exact) <= 1.5, `${c} ${icmsRate} ${red}`)
    }
  })
  test('ICMS isento: CBS sobre o preço cheio, sem precisar da resposta sobre a base', () => {
    const { taxes: t, problems } = compute(30000, { icmsCst: '40', icmsBaseIncludesIbsCbs: undefined }); assert.deepEqual(problems, []); assert.deepEqual([t.icms.amount, t.ibsCbs.base, t.ibsCbs.cbsAmount], [0, 30000, 3120])
  })
})

describe('emissão: trava e corpo enviado ao Spedy', () => {
  test('recusa o que não sabe calcular, em vez de emitir com a regra antiga', () => {
    const refuse = (re, nfe, item) => { const v = emit(MARCH, nfe, item); assert.equal(v.ok, false); assert.match(messages(v), re) }
    refuse(/entram na base do ICMS/, { ...NFE, icmsBaseIncludesIbsCbs: undefined }); refuse(/Zona Franca de Manaus/, { ...NFE, ipiCst: '50', ipiRate: 5 })
    refuse(/CST 200/, { ...NFE, ibsCbs: { cst: '200', classification: '200001' } }); for (const ncm of ['22021000', '2203.00.00', '87032310']) refuse(/Imposto Seletivo/, NFE, { ncm })
    assert.equal(emit(FEB, NFE, { ncm: '22021000' }).ok, true); assert.equal(emit(MARCH, NFE, { ncm: '22021000' }).ok, false); assert.equal(emit(MARCH, NFE, { ncm: '22029900' }).ok, true)
    assert.match(messages(emit('2028-01-01')), /2028/); assert.equal(emit('2027-12-31').ok, true)
  })
  test('Simples: até 28/02/2027 nada muda; depois leva a alíquota efetiva, sem PIS/COFINS, e o total não muda', () => {
    const at = (date, config = {}, taxRegime = 'simples') => validateInvoicePayload(payload({ csosn: '102' }), company({}, { taxRegime, config }), { date })
    assert.equal(at(FEB).payload.items[0].simples, undefined); assert.equal(at(FEB).payload.items[0].pisCst, '49')
    assert.match(messages(at(MARCH)), /receita dos últimos 12 meses/); assert.match(messages(at(MARCH, { simples: { rbt12: 4_000_000 } })), /sublimite/); assert.match(messages(at(MARCH, { simples: { rbt12: 1, regularRegime: true } })), /fora do Simples/)
    const v = at(MARCH, { simples: { rbt12: 180_000 } }), i = v.payload.items[0]
    assert.equal(v.ok, true, messages(v)); assert.equal(i.pisCst, null); assert.equal(i.simples.activity, 'resaleOrIndustrializationAnnexI')
    const gw = createSpedyGateway({ baseUrls: { sandbox: 'http://x' }, limiter: createLimiter({}) }), b = gw.buildBody({ company: company({}, { taxRegime: 'simples' }) }, { ...v.payload, invoiceId: crypto.randomUUID() }), t = b.items[0].taxes
    assert.equal(t.pis, undefined); assert.equal(t.cofins, undefined); assert.equal(t.ibsCbs.cst, 0); assert.equal(t.ibsCbs.simplesNacionalCbsRate, i.simples.cbsRate); assert.equal(b.items[0].simplesNacionalActivity, 'resaleOrIndustrializationAnnexI')
    assert.equal(b.total.invoiceAmount, v.payload.total); assert.equal(b.payments[0].amount, v.payload.total)
    const mei = at(MARCH, {}, 'mei'); assert.equal(mei.ok, true); assert.equal(mei.payload.items[0].simples, undefined); assert.equal(mei.payload.items[0].pisCst, null)
  })
  test('NFS-e: regime normal recusado pela competência; Simples segue', () => {
    const nfse = (taxRegime, o, date) => validateServiceInvoicePayload({ model: 'nfse', total: 100, description: 'x', buyer: { name: 'C', document: CNPJ_BUYER }, ...o }, company({}, { taxRegime }), { date })
    assert.equal(nfse('presumido', {}, FEB).ok, true); assert.match(messages(nfse('presumido', {}, MARCH)), /NFS-e/); assert.equal(nfse('simples', {}, MARCH).ok, true)
    assert.equal(nfse('presumido', { effectiveDate: '2027-02-28T22:00:00-03:00' }, MARCH).ok, true); assert.equal(nfse('presumido', { effectiveDate: '2027-03-01T00:00:00-03:00' }, FEB).ok, false)
  })
  test('corpo do Spedy: sem PIS/COFINS, IBS e CBS no total e no pagamento', () => {
    const gw = createSpedyGateway({ baseUrls: { sandbox: 'http://x' }, limiter: createLimiter({}) }), body = (date) => gw.buildBody({ company: company() }, { ...emit(date).payload, invoiceId: crypto.randomUUID() })
    const b = body(MARCH), t = b.items[0].taxes
    assert.ok(!('pis' in t) && !('cofins' in t) && !('pisAmount' in b.total) && !('cofinsAmount' in b.total))
    assert.deepEqual([b.items[0].totalAmount, b.total.productAmount, b.total.invoiceAmount, b.payments[0].amount, b.total.amountIncludesIbsCbs], [300, 300, 325.35, 325.35, false])
    assert.deepEqual([t.icms.baseTax, t.icms.amount, t.ibsCbs.baseTax, t.ibsCbs.cbsRate, t.ibsCbs.cbsAmount, t.ibsCbs.ibsAmount], [325.35, 58.56, 241.44, 10.4, 25.11, 0.24])
    const f = body(FEB); assert.equal(f.items[0].taxes.pis.amount, 1.95); assert.equal(f.total.cofinsAmount, 9); assert.equal(f.total.invoiceAmount, 300)
  })
  describe('pela API', () => {
    let e; before(async () => { e = await makeEnv({ today: MARCH }) }); after(() => e.close())
    test('a data da emissão vale, e nada é gravado quando recusa', async () => {
      const co = await e.createCompany('fastmalhas'), r = await e.emit('fastmalhas', co.id, { payload: payloadInput() })
      assert.equal(r.status, 422); assert.match(messages(r.json), /01\/03\/2027/); assert.deepEqual((await e.call('GET', '/v1/invoices')).json.invoices, [])
    })
  })
})

describe('motor a partir de 01/03/2027', () => {
  const sale = (o = {}) => ({ date: MARCH, operation: 'venda_producao', issuer: { cnae: '1539400', uf: 'SP', regime: 'presumido' }, buyer: { uf: 'SP', ieIndicator: 1 }, items: [{ code: 'A', ncm: '64039990', origin: 0, total: 300 }], ...o })
  async function setup(nfe = NFE, regime = 'presumido') {
    const repo = createMemoryBaseRepo(), base = createBaseService({ repo, today: () => FEB }), profiles = createProfileService({ repo, base, today: () => FEB })
    const p = await profiles.create({ name: 'Calçados', segment: 'Calçados', cnaes: ['15'], uf: 'SP', regime, validFrom: '2026-01-01', rules: { operations: [{ op: 'venda_producao', cfopInternal: '5101', cfopInterstate: '6101' }], nfe, ncm: [] } }, 'eu')
    await profiles.approve(p.id, 'contador'); return createEngine({ profiles, base })
  }
  const denied = async (engine, f, re) => assert.rejects(engine.calculate(f), (e) => { assert.equal(e.code, 'not_covered', e.message); assert.match(messages(e), re); return true })
  test('devolve o total com CBS e IBS e a emissão sai com os mesmos centavos', async () => {
    for (const include of [true, false]) for (const uf of ['SP', 'PR']) {
      const r = await (await setup({ ...NFE, icmsBaseIncludesIbsCbs: include })).calculate(sale({ buyer: { uf, ieIndicator: 1 }, items: [{ code: 'A', ncm: '64039990', origin: 0, total: 123.45 }, { code: 'B', ncm: '64039990', origin: 0, total: 77.77 }] }))
      assert.ok(!('pis' in r.items[0].taxes)); assert.equal(r.items[0].taxes.icms.baseIncludesIbsCbs, include); assert.equal(r.totals.taxes.pis, 0)
      const pl = payload(); pl.buyer.address = { ...pl.buyer.address, state: uf, cityIbge: uf === 'PR' ? '4106902' : '3516200' }
      const v = validateInvoicePayload({ ...pl, total: r.totals.products, interstate: r.interstate, items: r.items.map((i) => ({ ...pl.items[0], code: i.code, qty: 1, unitPrice: i.total, total: i.total, cfop: i.cfop, taxes: i.taxes })) }, company({ icmsRate: 7, icmsBaseIncludesIbsCbs: !include }), { date: MARCH })
      assert.deepEqual(v.problems, []); const z = v.payload.taxTotals, t = r.totals.taxes
      assert.deepEqual([z.icmsBase, z.icms, z.ibsCbsBase, z.ibsState, z.ibsCity, z.cbs], [t.icmsBase, t.icms, t.ibsCbsBase, t.ibsState, t.ibsCity, t.cbs].map((x) => Math.round(x * 100)))
      assert.equal(Math.round(r.totals.invoice * 100), v.payload.totalCents + z.added); assert.ok(z.added > 0)
    }
  })
  test('perfil sem a resposta calcula até fevereiro e é recusado em março', async () => {
    const { icmsBaseIncludesIbsCbs: _x, ...nfe } = NFE, engine = await setup(nfe)
    assert.equal((await engine.calculate(sale({ date: FEB }))).totals.invoice, 300); await denied(engine, sale(), /perfil fiscal/)
  })
  test('Simples em março calcula sem PIS/COFINS; datas de 2028 são recusadas', async () => {
    const r = await (await setup({ csosn: '102' }, 'simples')).calculate(sale({ issuer: { cnae: '1539400', uf: 'SP', regime: 'simples' } }))
    assert.deepEqual(r.items[0].taxes, { ibsCbs: { cst: '000', classification: '000001' } }); assert.equal(r.totals.invoice, r.totals.products)
    await denied(await setup(), sale({ date: '2028-01-01' }), /2028/)
  })
})
