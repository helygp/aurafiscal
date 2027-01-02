/**
 * engine.js — motor de regras (F6): recebe os FATOS da venda e devolve CFOP, CST/CSOSN, alíquotas e valores por item.
 * Quem decide é o perfil aprovado do ramo (profiles.js); o cálculo é o mesmo da emissão (taxes.js), então a nota sai com os mesmos centavos.
 *
 * Princípio: o que as regras não cobrem vira problema (422) com o motivo, nunca um imposto suposto. O que foi decidido mas merece
 * conferência (ex.: alíquota diferente da TIPI) vai em `alerts` e não bloqueia.
 *
 * Além do perfil, só entram aqui definições nacionais do próprio CFOP: 6101→6107 e 6102→6108 (não contribuinte de outro estado) e
 * 5102→5405 (mercadoria com ICMS já retido por ST).
 */
import { z } from 'zod'
import { HttpError } from '../service.js'
import { toCents } from '../validate.js'
import { computeItemTaxes, sumTaxes, isNormalRegime, isCharged, periodProblem, DEFAULTS } from '../taxes.js'
import { OPERATIONS, REGIMES, UFS, exceptionFor, mergeRule } from './profiles.js'
import { isDate } from './versioning.js'
import { benefitProblem } from '../benefit.js'

/** Início do IBS/CBS na nota. O fim da janela e as regras da cobrança (01/03/2027) estão em taxes.js. */
const COVERED_FROM = '2026-01-01'
const SALES = ['venda_producao', 'venda_revenda']
const NON_TAXPAYER_CFOP = { 6101: '6107', 6102: '6108' }
const DOOR_TO_DOOR = '28'                                // segmento do CEST que só vale para venda porta a porta

const digits = (s) => String(s ?? '').replace(/\D/g, '')
const uf = (what) => z.string({ message: `${what}: informe a UF.` }).trim().toUpperCase().pipe(z.enum(UFS, { message: `${what}: UF inválida.` }))
const code = (re, message) => z.any().transform(digits).pipe(z.string().regex(re, message))      // ausente vira '' e cai na mesma mensagem
const ORIGIN = 'Informe a origem da mercadoria, de 0 a 8.'
const operation = z.enum(Object.keys(OPERATIONS), { message: `Operação inválida. Use ${Object.keys(OPERATIONS).join(', ')}.` })
export const factsSchema = z.object({
  date: z.string().refine(isDate, 'Data inválida. Use AAAA-MM-DD.').optional(),
  operation: operation.optional(),
  issuer: z.object({ cnae: code(/^\d{7}$/, 'Emitente: informe o CNAE com 7 dígitos.'), uf: uf('Emitente'), regime: z.enum(REGIMES, { message: `Emitente: regime deve ser ${REGIMES.join(', ')}.` }) }).strict(),
  buyer: z.object({ uf: uf('Destinatário'), ieIndicator: z.any().transform(Number).refine((n) => [1, 2, 9].includes(n), 'Destinatário: ieIndicator deve ser 1 (contribuinte), 2 (isento) ou 9 (não contribuinte).'), finalConsumer: z.boolean().optional() }).strict(),
  items: z.array(z.object({
    code: z.union([z.string(), z.number()]).transform(String), ncm: code(/^\d{8}$/, 'NCM deve ter 8 dígitos.'),
    origin: z.any().transform((v) => (/^[0-8]$/.test(String(v ?? '')) ? Number(v) : -1)).pipe(z.number().min(0, ORIGIN)),
    total: z.any().transform((v) => { const c = ['number', 'string'].includes(typeof v) ? toCents(v) : 0; return c > 0 ? c / 100 : 0 }).pipe(z.number().positive('Informe o valor do item, maior que zero.')),
    operation: operation.optional(), cest: z.any().transform((v) => (v == null || v === '' ? undefined : digits(v))).pipe(z.string().regex(/^\d{7}$/, 'CEST deve ter 7 dígitos.').optional()),
  }).strict()).min(1, 'Informe pelo menos um item.').max(990),
}).strict()

const scopeOf = (path) => (path[0] === 'items' && typeof path[1] === 'number' ? { scope: 'itens', item: path[1] + 1 } : { scope: { issuer: 'emitente', buyer: 'destinatario', items: 'itens' }[path[0]] ?? 'operacao' })
const issueText = (i) => (i.code === 'unrecognized_keys' ? `Campo não aceito: ${i.keys.join(', ')}.` : /[.!]$/.test(i.message) ? i.message : `${i.path.join('.')}: não informado ou inválido.`)
const pctText = (n) => `${String(n).replace('.', ',')}%`

/** CFOP da venda, ou { problem }. */
export function resolveCfop({ op, rules, interstate, nonTaxpayer, withheld }) {
  const { label } = OPERATIONS[op], row = rules.operations.find((o) => o.op === op)
  if (!row) return { problem: `O perfil não tem CFOP para "${label}".` }
  const cfop = interstate ? row.cfopInterstate : row.cfopInternal
  if (!cfop) return { problem: `O perfil não tem CFOP ${interstate ? 'interestadual' : 'dentro do estado'} para "${label}".` }
  if (withheld && op === 'venda_producao') return { problem: 'ICMS já retido por substituição tributária não combina com venda de produção própria. Confira o perfil.' }
  if (withheld && interstate) return { problem: 'Venda interestadual de mercadoria com ICMS retido por ST ainda não é coberta.' }
  if (withheld) return { cfop: cfop === '5102' ? '5405' : cfop }
  return { cfop: (interstate && nonTaxpayer && NON_TAXPAYER_CFOP[cfop]) || cfop }
}

/** Decide um item com um perfil já escolhido. Pura: `ref` traz o que a base pública diz do NCM. */
export function decideItem({ item, profile, op, date, fromUf, toUf, nonTaxpayer, finalConsumer, ref = {} }) {
  const problems = [], alerts = [], interstate = fromUf !== toUf, normal = isNormalRegime(profile.regime)
  if (!SALES.includes(op)) return { problems: [`"${OPERATIONS[op].label}" tem tributação própria, que o perfil ainda não descreve. Por enquanto o motor cobre só vendas.`], alerts }
  const x = exceptionFor(profile.rules, item.ncm), r = mergeRule(profile.rules.nfe, x)

  const icmsCst = interstate ? r.icmsCstInterstate ?? (r.icmsCst === '00' ? '00' : null) : r.icmsCst
  if (normal && !icmsCst) problems.push(interstate ? `O perfil usa CST ${r.icmsCst} dentro do estado e não diz qual vale na venda interestadual.` : 'O perfil não informa o CST de ICMS.')
  if (!normal && ['101', '201'].includes(r.csosn)) problems.push(`CSOSN ${r.csosn} exige o percentual de crédito do Simples, que ainda não é coberto.`)
  else if (!normal && ['202', '203'].includes(r.csosn)) problems.push(`CSOSN ${r.csosn} exige o cálculo da substituição tributária, que ainda não é coberto.`)
  if (normal && interstate && nonTaxpayer) problems.push('Venda interestadual a não contribuinte exige DIFAL para o estado de destino, que ainda não é coberto.')
  const withheld = normal ? icmsCst === '60' : r.csosn === '500'
  const c = resolveCfop({ op, rules: profile.rules, interstate, nonTaxpayer, withheld })
  if (c.problem) problems.push(c.problem)

  const candidates = (ref.cest ?? []).filter((e) => e.code.slice(0, 2) !== DOOR_TO_DOOR)
  const cest = item.cest ?? (withheld && candidates.length === 1 ? candidates[0].code : null)
  if (withheld && !cest) problems.push('Mercadoria com ST exige o CEST. Informe o CEST do produto.')
  if (!withheld && candidates.length) alerts.push(`O NCM ${item.ncm} aparece na lista do CEST. Confira se há substituição tributária em ${toUf}.`)

  // venda interestadual tributada (CST 00) não leva o cBenef do tratamento interno
  const benefitCode = (!normal || icmsCst === r.icmsCst || icmsCst !== '00') && r.benefitCode ? r.benefitCode : null
  const bp = benefitProblem({ code: benefitCode, uf: fromUf, date, ...(normal ? { cst: icmsCst } : { csosn: r.csosn }) }); if (bp) problems.push(bp[0].toUpperCase() + bp.slice(1))

  let taxes, computed = null
  if (normal) {
    const ibs = { ...DEFAULTS.ibsCbs, ...r.ibsCbs }
    if (ibs.cst !== '000') problems.push(`IBS/CBS com CST ${ibs.cst} depende da tabela de cClassTrib, que ainda não é coberta.`)
    if (op === 'venda_revenda' && r.ipiCst) alerts.push('O perfil aplica IPI também na revenda. Confira se a empresa é equiparada a industrial.')
    if (r.ipiCst && ref.tipi) {
      const t = ref.tipi, want = r.ipiCst === '50' ? r.ipiRate : r.ipiCst === '51' ? 0 : null
      if (want != null && (t.nt || (t.rate !== want && !t.exRates?.includes(want)))) alerts.push(`IPI do perfil: ${pctText(want)}. Na TIPI, o NCM ${item.ncm} está ${t.nt ? 'como não tributado' : `com ${pctText(t.rate)}`}.`)
    }
    if (!problems.length) {
      const out = computeItemTaxes({ item: { origin: item.origin, ncm: item.ncm, taxes: { icms: { cst: icmsCst, ...(icmsCst === '20' ? { baseReduction: r.icmsBaseReduction } : {}) } } }, baseC: toCents(item.total),
        company: { config: { nfe: r } }, interstate, fromUf, toUf, nm: 'Tributos', date, finalConsumer })
      problems.push(...out.problems); computed = out.taxes
      for (const k of ['pis', 'cofins']) if (computed[k] && r[`${k}Rate`] > 0 && !computed[k].rate) problems.push(`O perfil tem alíquota de ${k.toUpperCase()}, mas o CST ${computed[k].cst} não é calculado.`)
      const { icms, ipi, pis, cofins, ibsCbs } = computed
      // mesmo formato de items[].taxes em POST /v1/invoices
      taxes = { icms: { cst: icms.cst, rate: icms.rate, ...(icms.reduction ? { baseReduction: icms.reduction } : {}), ...(isCharged(date) && icms.base ? { baseIncludesIbsCbs: r.icmsBaseIncludesIbsCbs } : {}) }, ...(ipi ? { ipi: { cst: ipi.cst, rate: ipi.rate, enq: ipi.enq } } : {}),
        ...(pis ? { pis: { cst: pis.cst, rate: pis.rate }, cofins: { cst: cofins.cst, rate: cofins.rate } } : {}),
        ibsCbs: { cst: ibsCbs.cst, classification: ibsCbs.classification, cbsRate: ibsCbs.cbsRate, ibsStateRate: ibsCbs.ibsStateRate, ibsCityRate: ibsCbs.ibsCityRate } }
    }
  } else {
    if (!r.csosn) problems.push('O perfil não informa o CSOSN.')
    if (r.ipiCst) alerts.push('No Simples o IPI vai no DAS: o CST de IPI do perfil não é usado na nota.')
    // desde 01/03/2027 PIS e COFINS não existem; a alíquota efetiva do Simples é da empresa e entra na emissão (simples.js)
    taxes = isCharged(date) ? (profile.regime === 'mei' ? {} : { ibsCbs: { cst: r.ibsCbs?.cst ?? '000', classification: r.ibsCbs?.classification ?? '000001' } }) : { pis: { cst: r.pisCst ?? '49' }, cofins: { cst: r.cofinsCst ?? '49' } }
  }
  if (problems.length) return { problems, alerts }
  return { problems, alerts, computed, decision: { code: item.code, ncm: item.ncm, operation: op, cfop: c.cfop, csosn: normal ? null : r.csosn, cest, benefitCode, taxes, rule: x ? { ncm: x.ncm, note: x.note ?? null } : { ncm: null, note: null } } }
}

export function createEngine({ profiles, base }) {
  const reais = (c) => Math.round(c) / 100
  const amountsOf = (t) => t && ({ icmsBase: reais(t.icms.base), icms: reais(t.icms.amount), ipi: reais(t.ipi?.amount ?? 0), pis: reais(t.pis?.amount ?? 0), cofins: reais(t.cofins?.amount ?? 0),
    ibsCbsBase: reais(t.ibsCbs.base), ibsState: reais(t.ibsCbs.ibsStateAmount), ibsCity: reais(t.ibsCbs.ibsCityAmount), cbs: reais(t.ibsCbs.cbsAmount) })

  /** Situação dos NCM na data: { missing, tipi, cest } por código. Tabela ainda não carregada não bloqueia, só avisa. */
  async function references(codes, date) {
    const st = await base.status(), loaded = (id) => st.find((s) => s.id === id)?.rows > 0, by = (rows) => new Map(rows.map((r) => [r.code, r]))
    const ncm = by(await base.entries('ncm', codes, date)), tipi = by(await base.entries('tipi', codes, date)), out = new Map()
    for (const c of codes) {
      const t = tipi.get(c)
      out.set(c, { missing: loaded('ncm') && !ncm.has(c), cest: (await base.cest({ ncm: c, date })).results,
        tipi: t ? { rate: t.data.rate, nt: t.data.nt, exRates: (await base.prefix('tipi', `${c}#`, date, 50)).map((e) => e.data.rate) } : null })
    }
    return { by: out, alerts: loaded('ncm') ? [] : ['A tabela NCM ainda não foi carregada: a validade dos códigos não foi conferida.'] }
  }

  async function calculate(body) {
    const parsed = factsSchema.safeParse(body ?? {})
    if (!parsed.success) throw new HttpError(422, 'Confira os dados da venda.', { code: 'invalid_facts', problems: parsed.error.issues.slice(0, 50).map((i) => ({ ...scopeOf(i.path), message: issueText(i) })) })
    const f = parsed.data, date = f.date ?? base.today(), { issuer, buyer } = f
    const nonTaxpayer = buyer.ieIndicator === 9, finalConsumer = buyer.finalConsumer ?? nonTaxpayer
    const problems = [], alerts = [], fail = () => { throw new HttpError(422, 'As regras não cobrem esta venda por completo. Nada foi calculado.', { code: 'not_covered', problems }) }
    if (date < COVERED_FROM) problems.push({ scope: 'operacao', message: 'O motor cobre vendas a partir de 01/01/2026.' })
    const period = periodProblem(date); if (period) problems.push({ scope: 'operacao', message: period })
    if (nonTaxpayer && !finalConsumer) problems.push({ scope: 'destinatario', message: 'Venda a não contribuinte é sempre a consumidor final.' })
    f.items.forEach((i, n) => { if (!(i.operation ?? f.operation)) problems.push({ scope: 'itens', item: n + 1, message: 'Informe a operação (na venda ou no item).' }) })
    if (problems.length) fail()

    const { profile, matchedBy } = await profiles.match({ cnae: issuer.cnae, uf: issuer.uf, regime: issuer.regime, date })
    const refs = await references([...new Set(f.items.map((i) => i.ncm))], date); alerts.push(...refs.alerts.map((message) => ({ scope: 'operacao', message })))
    const items = [], all = []
    f.items.forEach((item, n) => {
      const ref = refs.by.get(item.ncm), at = (message) => ({ scope: 'itens', item: n + 1, code: item.code, message })
      if (ref.missing) return problems.push(at(`NCM ${item.ncm} não existe na tabela vigente em ${date.split('-').reverse().join('/')}.`))
      const d = decideItem({ item, profile, op: item.operation ?? f.operation, date, fromUf: issuer.uf, toUf: buyer.uf, nonTaxpayer, finalConsumer, ref })
      problems.push(...d.problems.map(at)); alerts.push(...d.alerts.map(at))
      if (d.decision) { items.push({ ...d.decision, total: item.total, amounts: amountsOf(d.computed) }); all.push({ normalTaxes: d.computed }) }
    })
    if (problems.length) fail()
    const products = f.items.reduce((s, i) => s + toCents(i.total), 0), z = sumTaxes(all), normal = isNormalRegime(issuer.regime)
    return {
      date, interstate: issuer.uf !== buyer.uf, isFinalCustomer: finalConsumer,
      profile: { id: profile.id, profileKey: profile.profileKey, version: profile.version, name: profile.name, approvedAt: profile.approvedAt, matchedBy },
      items,
      totals: { products: reais(products), invoice: reais(products + z.added),                     // IPI e, desde 01/03/2027, IBS e CBS
        taxes: normal ? { icmsBase: reais(z.icmsBase), icms: reais(z.icms), ipi: reais(z.ipi), pis: reais(z.pis), cofins: reais(z.cofins), ibsCbsBase: reais(z.ibsCbsBase), ibsState: reais(z.ibsState), ibsCity: reais(z.ibsCity), cbs: reais(z.cbs) } : null },
      alerts,
    }
  }
  return { calculate }
}
