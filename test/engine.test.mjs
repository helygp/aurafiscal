/** Motor de regras: fatos da venda → CFOP, CST/CSOSN, alíquotas e valores. Perfis e tabelas pequenos, nenhuma chamada à rede. */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createEngine } from '../src/base/engine.js'
import { createProfileService, approvalProblems } from '../src/base/profiles.js'
import { createMemoryBaseRepo } from '../src/base/repo-memory.js'
import { createBaseService } from '../src/base/service.js'
import { validateInvoicePayload } from '../src/validate.js'
import { CNPJ_BUYER, makeEnv } from './helpers.mjs'

const TODAY = '2026-12-28'
const issuer = { cnae: '1539400', uf: 'SP', regime: 'presumido' }
const item = (o = {}) => ({ code: 'BOTA', ncm: '64039990', origin: 0, total: 300, ...o })
const sale = ({ buyer, ...o } = {}) => ({ operation: 'venda_producao', issuer, buyer: { uf: 'SP', ieIndicator: 1, ...buyer }, items: [item()], ...o })
const OPS = [{ op: 'venda_producao', cfopInternal: '5101', cfopInterstate: '6101' }, { op: 'venda_revenda', cfopInternal: '5102', cfopInterstate: '6102' }]
const NFE = { icmsCst: '00', icmsRate: 18, ipiCst: '51', pisCst: '01', pisRate: 0.65, cofinsCst: '01', cofinsRate: 3 }

/** Motor com um perfil aprovado (e, se pedido, tabelas carregadas direto no repositório). */
async function setup({ nfe = NFE, ncm = [], operations = OPS, regime = 'presumido', tables = {} } = {}) {
  const repo = createMemoryBaseRepo(), base = createBaseService({ repo, today: () => TODAY }), profiles = createProfileService({ repo, base, today: () => TODAY })
  for (const [source, rows] of Object.entries(tables)) await repo.mergeBase({ source, effectiveDate: '2026-01-01', rowsTotal: rows.length }, () => ({ insert: rows.map((r) => ({ validFrom: '2026-01-01', description: 'x', ...r })), close: [], replace: [], remove: [], added: rows.length, changed: 0, removed: 0 }))
  const p = await profiles.create({ name: 'Calçados', segment: 'Calçados', cnaes: ['15'], uf: null, regime, validFrom: '2026-01-01', rules: { operations, nfe, ncm } }, 'eu')
  await profiles.approve(p.id, 'contador')
  const engine = createEngine({ profiles, base })
  return { calc: (f) => engine.calculate(f), denied: async (f, re, code = 'not_covered') => assert.rejects(engine.calculate(f), (e) => { assert.equal(e.code, code, e.message); assert.match(e.problems.map((p) => p.message).join(' '), re); return true }) }
}
const simples = (o) => sale({ issuer: { ...issuer, regime: 'simples' }, ...o })

describe('venda de calçados, Lucro Presumido', () => {
  let m; before(async () => { m = await setup() })
  test('o rascunho modelo, depois de aprovado, reproduz a NF-e de teste da PDK (R$ 300, SP para SP)', async () => {
    const repo = createMemoryBaseRepo(), base = createBaseService({ repo, today: () => TODAY }), profiles = createProfileService({ repo, base, today: () => TODAY }), engine = createEngine({ profiles, base })
    await profiles.seed(); await assert.rejects(engine.calculate(sale()), (e) => e.status === 404 && e.code === 'no_profile')      // rascunho nunca calcula
    await profiles.approve((await profiles.list())[0].id, 'contador')
    const r = await engine.calculate(sale()), i = r.items[0]
    assert.deepEqual([i.cfop, i.csosn, i.taxes.icms, i.taxes.ipi.cst, i.taxes.pis, i.taxes.cofins], ['5101', null, { cst: '00', rate: 18 }, '51', { cst: '01', rate: 0.65 }, { cst: '01', rate: 3 }])
    assert.deepEqual(r.totals, { products: 300, invoice: 300, taxes: { icmsBase: 300, icms: 54, ipi: 0, pis: 1.95, cofins: 9, ibsCbsBase: 235.05, ibsState: 0.24, ibsCity: 0, cbs: 2.12 } })
    assert.equal(r.profile.version, 1); assert.equal(r.interstate, false); assert.equal(r.date, TODAY)
  })
  test('interestadual: CFOP 6101 e ICMS de 12%, 7% ou 4% conforme destino e origem', async () => {
    const rate = async (uf, origin) => { const i = (await m.calc(sale({ buyer: { uf }, items: [item({ origin })] }))).items[0]; return [i.cfop, i.taxes.icms.rate] }
    assert.deepEqual(await rate('PR', 0), ['6101', 12]); assert.deepEqual(await rate('BA', 0), ['6101', 7]); assert.deepEqual(await rate('ES', 0), ['6101', 7]); assert.deepEqual(await rate('BA', 1), ['6101', 4])
  })
  test('operação por item prevalece sobre a da venda', async () => {
    const r = await m.calc(sale({ items: [item(), item({ code: 'CINTO', operation: 'venda_revenda' })] })); assert.deepEqual(r.items.map((i) => i.cfop), ['5101', '5102']); assert.equal(r.totals.products, 600)
    assert.match(r.alerts.map((a) => a.message).join(), /equiparada a industrial/)
  })
  test('virada: CBS a 10,4% em 01/01/2027; a partir de 01/03/2027 recusa', async () => {
    const r = await m.calc(sale({ date: '2027-01-01' })); assert.deepEqual([r.items[0].taxes.ibsCbs.cbsRate, r.totals.taxes.cbs, r.totals.taxes.pis, r.totals.invoice], [10.4, 24.45, 1.95, 300])
    assert.equal((await m.calc(sale({ date: '2027-02-28' }))).items.length, 1); await m.denied(sale({ date: '2027-03-01' }), /01\/03\/2027/); await m.denied(sale({ date: '2025-12-31' }), /01\/01\/2026/)
  })
  test('a emissão com a resposta do motor sai com os mesmos centavos, mesmo com outra configuração na empresa', async () => {
    const { calc } = await setup({ nfe: { ...NFE, icmsCst: '20', benefitCode: 'SP099999', icmsCstInterstate: '00', icmsBaseReduction: 33.33, ipiCst: '50', ipiRate: 3.25 } })
    for (const buyer of [{ uf: 'SP', ieIndicator: 9 }, { uf: 'SP', ieIndicator: 1, finalConsumer: true }, { uf: 'SP', ieIndicator: 1 }, { uf: 'PR', ieIndicator: 1 }]) for (const date of ['2026-12-31', '2027-01-15']) {
      const r = await calc(sale({ date, buyer, items: [item({ total: 123.45 }), item({ code: 'B', total: 77.77 })] })), pr = buyer.uf === 'PR'
      const v = validateInvoicePayload({ total: r.totals.products, interstate: r.interstate, isFinalCustomer: r.isFinalCustomer,
        buyer: { name: 'Loja', document: CNPJ_BUYER, ieIndicator: buyer.ieIndicator, stateRegistration: '1', address: { street: 'R', district: 'C', city: 'X', state: buyer.uf, zip: '14400000', cityIbge: pr ? '4106902' : '3516200' } },
        items: r.items.map((i) => ({ code: i.code, description: 'x', ncm: i.ncm, origin: 0, unit: 'PAR', qty: 1, unitPrice: i.total, total: i.total, cfop: i.cfop, benefitCode: i.benefitCode, taxes: i.taxes })) },
      { taxRegime: 'presumido', stateRegistration: '1', address: { state: 'SP' }, config: { nfe: { icmsRate: 7, pisRate: 9 } } }, { date })
      assert.deepEqual(v.problems, []); const z = v.payload.taxTotals, t = r.totals.taxes
      assert.deepEqual([z.icmsBase, z.icms, z.ipi, z.pis, z.cofins, z.ibsCbsBase, z.ibsState, z.ibsCity, z.cbs], [t.icmsBase, t.icms, t.ipi, t.pis, t.cofins, t.ibsCbsBase, t.ibsState, t.ibsCity, t.cbs].map((x) => Math.round(x * 100)))
      assert.equal(Math.round(r.totals.invoice * 100), v.payload.totalCents + z.ipi)
    }
  })
  test('IPI entra na base do ICMS só para consumidor final', async () => {
    const { calc } = await setup({ nfe: { ...NFE, ipiCst: '50', ipiRate: 10 } }), base = async (buyer) => (await calc(sale({ buyer }))).totals.taxes.icmsBase
    assert.equal(await base({ ieIndicator: 1 }), 300); assert.equal(await base({ ieIndicator: 9 }), 330)
  })
})

describe('o que as regras não cobrem é recusado', () => {
  let m; before(async () => { m = await setup() })
  test('DIFAL, operações que não são venda e operação sem CFOP', async () => {
    await m.denied(sale({ buyer: { uf: 'PR', ieIndicator: 9 } }), /DIFAL/); await m.denied(sale({ operation: 'bonificacao' }), /tributação própria/)
    await m.denied(sale({ operation: undefined }), /Informe a operação/); await m.denied(sale({ buyer: { ieIndicator: 9, finalConsumer: false } }), /consumidor final/)
    await (await setup({ operations: [{ op: 'venda_producao', cfopInternal: '5101' }] })).denied(sale({ buyer: { uf: 'PR' } }), /CFOP interestadual/)
  })
  test('cClassTrib reduzido e alíquota em CST que não calcula', async () => {
    await (await setup({ nfe: { ...NFE, ibsCbs: { cst: '200', classification: '200001' } } })).denied(sale(), /cClassTrib/); await (await setup({ nfe: { ...NFE, pisCst: '49' } })).denied(sale(), /PIS.*49/)
  })
  test('dados incompletos ou desconhecidos dizem qual item corrigir', async () => {
    await assert.rejects(m.calc(sale({ items: [item(), item({ ncm: '6403', desconto: 5 })] })), (e) => { assert.equal(e.code, 'invalid_facts'); assert.ok(e.problems.every((p) => p.item === 2 && p.scope === 'itens')); assert.match(e.problems.map((p) => p.message).join(), /NCM deve ter 8.*desconto|desconto.*NCM deve ter 8/); return true })
    await m.denied({}, /./, 'invalid_facts'); await m.denied(sale({ buyer: { uf: 'EX' } }), /UF inválida/, 'invalid_facts'); await m.denied(sale({ items: [item({ total: 0 })] }), /maior que zero/, 'invalid_facts')
    await m.denied(sale({ items: [item({ origin: undefined })] }), /origem/, 'invalid_facts'); await m.denied(sale({ items: [item({ origin: null })] }), /origem/, 'invalid_facts')
  })
})

describe('exceções, substituição tributária e base pública', () => {
  test('exceção com mais dígitos vence e não herda o CST interestadual da regra geral', async () => {
    const m = await setup({ nfe: { ...NFE, icmsCst: '20', benefitCode: 'SP010190', icmsBaseReduction: 50, icmsCstInterstate: '00' }, ncm: [{ ncm: '64', icmsRate: 12 }, { ncm: '640399', icmsCst: '40', benefitCode: 'SP099999', icmsCstInterstate: '41', note: 'isento' }] })
    const i = async (ncm, uf) => (await m.calc(sale({ buyer: { uf }, items: [item({ ncm })] }))).items[0], a = await i('64039990', 'SP')
    assert.deepEqual([a.taxes.icms.cst, a.amounts.icms, a.rule], ['40', 0, { ncm: '640399', note: 'isento' }]); assert.equal((await i('64039990', 'PR')).taxes.icms.cst, '41')
    assert.deepEqual((await i('64041100', 'SP')).taxes.icms, { cst: '20', rate: 12, baseReduction: 50 }); assert.deepEqual((await i('64041100', 'PR')).taxes.icms, { cst: '00', rate: 12 }); assert.deepEqual([(await i('64041100', 'SP')).benefitCode, (await i('64041100', 'PR')).benefitCode, (await i('64039990', 'PR')).benefitCode], ['SP010190', null, 'SP099999']); assert.equal((await i('42033000', 'SP')).taxes.icms.rate, 18)
    const p = approvalProblems({ regime: 'presumido', rules: { operations: OPS, nfe: { ...NFE, icmsCstInterstate: '00' }, ncm: [{ ncm: '64', icmsCst: '40' }] } }); assert.match(p.join(), /NCM 64: informe o CST de ICMS interestadual/)
    assert.match(approvalProblems({ regime: 'real', rules: { operations: OPS, nfe: { icmsCst: '00', icmsRate: 18 }, ncm: [] } }).join(), /Lucro Real/)
  })
  test('ICMS já retido por ST: 5405 com CEST; interestadual e produção própria são recusados', async () => {
    const cest = [{ code: '1000100', data: { ncms: ['6403'] } }, { code: '2805900', data: { ncms: ['64'] } }]
    const m = await setup({ regime: 'simples', nfe: { csosn: '102' }, ncm: [{ ncm: '6403', csosn: '500' }], tables: { cest } }), rev = (o) => simples({ operation: 'venda_revenda', ...o })
    const r = await m.calc(rev()); assert.deepEqual([r.items[0].cfop, r.items[0].csosn, r.items[0].cest, r.totals.taxes], ['5405', '500', '1000100', null])
    await m.denied(rev({ buyer: { uf: 'PR' } }), /retido por ST/); await m.denied(simples(), /produção própria/); await m.denied(rev({ items: [item({ ncm: '64039990' })], date: '2026-01-01', buyer: { uf: 'MG' } }), /retido por ST/)
    const two = await setup({ regime: 'simples', nfe: { csosn: '500' }, tables: { cest: [...cest, { code: '1000200', data: { ncms: ['64039990'] } }] } })
    await two.denied(rev(), /Informe o CEST/); assert.equal((await two.calc(rev({ items: [item({ cest: '10.002.00' })] }))).items[0].cest, '1000200')
  })
  test('Simples: 6108 e 6107 para não contribuinte de outro estado, sem DIFAL; CSOSN com crédito é recusado', async () => {
    const m = await setup({ regime: 'simples', nfe: { csosn: '102' } }), far = { uf: 'BA', ieIndicator: 9 }
    const r = await m.calc(simples({ buyer: far, items: [item(), item({ operation: 'venda_revenda' })] })); assert.deepEqual(r.items.map((i) => i.cfop), ['6107', '6108']); assert.deepEqual(r.items[0].taxes, { pis: { cst: '49' }, cofins: { cst: '49' } })
    await (await setup({ regime: 'simples', nfe: { csosn: '101' } })).denied(simples(), /crédito do Simples/); await (await setup({ regime: 'simples', nfe: { csosn: '202' } })).denied(simples(), /substituição/)
  })
  test('NCM fora da tabela bloqueia; IPI diferente da TIPI e CEST só avisam', async () => {
    const tables = { ncm: [{ code: '64039990' }], tipi: [{ code: '64039990', data: { rate: 5, nt: false } }, { code: '64039990#01', data: { rate: 3, nt: false } }], cest: [{ code: '2805900', data: { ncms: ['64'] } }, { code: '0100100', data: { ncms: ['64039990'] } }] }
    const m = await setup({ tables }), r = await m.calc(sale()), txt = r.alerts.map((a) => a.message).join(' ')
    assert.match(txt, /perfil: 0%.*com 5%/); assert.match(txt, /substituição tributária em SP/); assert.doesNotMatch(txt, /não foi carregada/); await m.denied(sale({ items: [item({ ncm: '64039999' })] }), /não existe na tabela/)
    const ok = await (await setup({ tables, nfe: { ...NFE, ipiCst: '50', ipiRate: 3 } })).calc(sale()); assert.doesNotMatch(ok.alerts.map((a) => a.message).join(), /TIPI/)      // bate com a exceção EX 01
    assert.match((await (await setup()).calc(sale())).alerts[0].message, /não foi carregada/)
  })
})

describe('POST /v1/taxes/calculate', () => {
  let env; before(async () => { env = await makeEnv({ baseOpts: { today: () => TODAY } }) }); after(() => env.close())
  test('exige token; 404 sem perfil aprovado; 422 com problemas; 200 com a decisão', async () => {
    const call = (body, o) => env.call('POST', '/v1/taxes/calculate', { body, ...o })
    assert.equal((await call(sale(), { noAuth: true })).status, 401); assert.equal((await call(sale())).json.code, 'no_profile')
    await env.profiles.seed(); await env.profiles.approve((await env.profiles.list())[0].id, 'contador')
    const r = await call(sale()); assert.equal(r.status, 200); assert.equal(r.json.items[0].cfop, '5101'); assert.equal(r.json.profile.approvedBy, undefined)
    const bad = await call(sale({ buyer: { uf: 'PR', ieIndicator: 9 } })); assert.equal(bad.status, 422); assert.deepEqual([bad.json.code, bad.json.problems[0].item, bad.json.problems[0].code], ['not_covered', 1, 'BOTA'])
  })
})
