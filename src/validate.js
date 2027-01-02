/**
 * validate.js — contrato canônico de emissão (o MESMO payload que o ERP monta em lib-payload.js#buildPayload) e validação
 * fiscal no serviço. O ERP valida para guiar o usuário; o AuraFiscal valida de novo (não confia no chamador) e devolve
 * problemas no formato { scope, message } — o mesmo do ERP.
 * Dinheiro em CENTAVOS inteiros na conferência (#331): soma dos itens == total da nota.
 */
import { z } from 'zod'
import { isNormalRegime, isCharged, periodProblem, computeItemTaxes, sumTaxes } from './taxes.js'
import { simplesItem, ACTIVITIES } from './simples.js'
import { todaySP } from './base/versioning.js'
import { benefitProblem, normBenefit } from './benefit.js'
import { DEMONSTRATION, DEMONSTRATION_IBSCBS, prepareDemonstration } from './demonstration.js'

const digits = (v) => String(v ?? '').replace(/\D/g, '')
export const toCents = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100 + (n >= 0 ? 1e-7 : -1e-7)) : NaN }
const brl = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

export const UF_IBGE = { RO: 11, AC: 12, AM: 13, RR: 14, PA: 15, AP: 16, TO: 17, MA: 21, PI: 22, CE: 23, RN: 24, PB: 25, PE: 26, AL: 27, SE: 28, BA: 29,
  MG: 31, ES: 32, RJ: 33, SP: 35, PR: 41, SC: 42, RS: 43, MS: 50, MT: 51, GO: 52, DF: 53 }
const CSOSN_OK = ['101', '102', '103', '201', '202', '203', '300', '400', '500', '900']
/** Formas de pagamento canônicas = enum de payments.method do Spedy (nunca o '99' genérico). */
export const PAYMENT_METHODS = ['money', 'check', 'creditCard', 'debitCard', 'storeCredit', 'foodVoucher', 'mealVoucher', 'giftVoucher', 'fuelVoucher',
  'commercialDuplicate', 'billetBanking', 'bankDeposit', 'dynamicPix', 'bankTransfer', 'fidelityProgram', 'pix', 'storeBalance', 'noPayment', 'other']
export const DEFAULT_PIS_COFINS_CST = '49'   // "outras operações de saída" (exemplo oficial do Spedy para Simples); configurável por empresa/item

/* ── CPF/CNPJ (mesmas regras do brDocs do ERP) ── */
export function validCnpj(v) {
  const d = digits(v); if (d.length !== 14 || /^(\d)\1+$/.test(d)) return false
  const calc = (len) => { let s = 0, p = len - 7; for (let i = 0; i < len; i++) { s += Number(d[i]) * p--; if (p < 2) p = 9 } const r = s % 11; return r < 2 ? 0 : 11 - r }
  return calc(12) === Number(d[12]) && calc(13) === Number(d[13])
}
export function validCpf(v) {
  const d = digits(v); if (d.length !== 11 || /^(\d)\1+$/.test(d)) return false
  const calc = (len) => { let s = 0; for (let i = 0; i < len; i++) s += Number(d[i]) * (len + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r }
  return calc(9) === Number(d[9]) && calc(10) === Number(d[10])
}

const addressSchema = z.object({
  street: z.string().trim().min(1), number: z.string().trim().optional().nullable(), district: z.string().trim().min(1),
  city: z.string().trim().min(1), state: z.string().trim().min(2).max(2), zip: z.union([z.string(), z.number()]), cityIbge: z.union([z.string(), z.number()]),
  complement: z.string().trim().optional().nullable(),
}).passthrough()

const itemSchema = z.object({
  code: z.union([z.string(), z.number()]), description: z.string().trim().min(1), ncm: z.union([z.string(), z.number()]),
  origin: z.coerce.number().int().min(0).max(8), ean: z.string().optional().nullable(), unit: z.string().trim().min(1).max(6),
  qty: z.coerce.number(), unitPrice: z.coerce.number(), total: z.coerce.number(), cfop: z.union([z.string(), z.number()]), csosn: z.union([z.string(), z.number()]).optional().nullable(),
  cest: z.union([z.string(), z.number()]).optional().nullable(), benefitCode: z.string().max(20).optional().nullable(),   // cBenef (benefit.js)
  // regime normal: taxes.icms{cst,rate,baseReduction} · ipi{cst,rate,enq} · pis/cofins{cst,rate} · ibsCbs{cst,classification,…} (ver taxes.js)
  taxes: z.object({ pis: z.object({ cst: z.union([z.string(), z.number()]) }).passthrough().optional(), cofins: z.object({ cst: z.union([z.string(), z.number()]) }).passthrough().optional() }).passthrough().optional(),
}).passthrough()

const payloadSchema = z.object({
  orderId: z.union([z.string(), z.number()]).optional().nullable(),
  total: z.coerce.number(), interstate: z.boolean(), note: z.string().max(2000).optional().nullable(),
  issuer: z.object({ cnpj: z.union([z.string(), z.number()]).optional() }).passthrough().optional().nullable(),
  buyer: z.object({ name: z.string().trim().min(1), document: z.union([z.string(), z.number()]), email: z.string().optional().nullable(),
    ieIndicator: z.coerce.number().int(), stateRegistration: z.string().optional().nullable(), address: addressSchema }).passthrough(),
  items: z.array(itemSchema).min(1).max(990),
  payment: z.object({ method: z.enum(PAYMENT_METHODS) }).optional().nullable(),
  isFinalCustomer: z.boolean().optional(),                      // padrão: só o não contribuinte (ieIndicator 9)
  purpose: z.enum(['normal', 'devolution', ...Object.keys(DEMONSTRATION)]).optional(),   // devolution = nota de ENTRADA que desfaz uma venda (finNFe 4); demonstration* = demonstration.js
  referencedKeys: z.array(z.string().regex(/^\d{44}$/, 'chave de acesso deve ter 44 dígitos')).max(50).optional(),
}).passthrough()

const path = (p) => p.map((x) => (typeof x === 'number' ? `[${x + 1}]` : x)).join('.')

/** Regras do emitente comuns à NF-e e à NFC-e. */
function checkIssuer(p, company, date, add) {
  if (!company) add('empresa', 'Empresa emitente não encontrada.')
  else {
    if (!['simples', 'mei', 'presumido', 'real'].includes(company.taxRegime)) add('empresa', `Regime "${company.taxRegime}" não suportado.`)
    if (isNormalRegime(company.taxRegime) && !company.stateRegistration) add('empresa', 'Emitente do regime normal sem inscrição estadual.')
    const issuer = digits(p.issuer?.cnpj)
    if (issuer && issuer !== digits(company.cnpj)) add('empresa', 'O CNPJ emitente do payload difere da empresa selecionada.')
  }
  const normal = isNormalRegime(company?.taxRegime)
  const period = company && periodProblem(date); if (period) add('operacao', period)
  const coState = String(company?.address?.state ?? '').toUpperCase()

  return { normal, coState }
}

/** Itens da nota, conferidos e com os tributos resolvidos. `inbound` = devolução (CFOP de entrada). */
function mapItems(list, { company, normal, interstate, inbound = false, demo = false, coState, toUf, date, finalConsumer, add }) {
  const first = inbound ? (interstate ? '2' : '1') : interstate ? '6' : '5'
  const pisDefault = String(company?.config?.pisCst ?? DEFAULT_PIS_COFINS_CST)
  const cofinsDefault = String(company?.config?.cofinsCst ?? DEFAULT_PIS_COFINS_CST)
  return list.map((i, idx) => {
    const nm = `Item ${idx + 1} ("${i.description}")`
    const ncm = digits(i.ncm), cfop = digits(i.cfop), csosn = digits(i.csosn)
    if (!/^\d{8}$/.test(ncm)) add('itens', `${nm}: NCM deve ter 8 dígitos.`)
    if (!/^[1-7]\d{3}$/.test(cfop) || cfop[0] !== first) add('itens', `${nm}: CFOP ${cfop || '(vazio)'} incompatível com operação ${inbound ? 'de entrada ' : ''}${interstate ? 'interestadual' : 'interna'} (deve começar com ${first}).`)
    if (!normal && !CSOSN_OK.includes(csosn)) add('itens', `${nm}: CSOSN ${csosn || '(vazio)'} inválido.`)
    const cest = i.cest == null || i.cest === '' ? null : digits(i.cest)
    if (cest && cest.length !== 7) add('itens', `${nm}: CEST deve ter 7 dígitos.`)
    const pis = String(i.taxes?.pis?.cst ?? pisDefault).padStart(2, '0'), cofins = String(i.taxes?.cofins?.cst ?? cofinsDefault).padStart(2, '0')
    if (!/^\d{2}$/.test(pis)) add('itens', `${nm}: CST de PIS inválido.`)
    if (!/^\d{2}$/.test(cofins)) add('itens', `${nm}: CST de COFINS inválido.`)
    const qty = Number(Number(i.qty).toFixed(4))
    if (!(qty > 0)) add('itens', `${nm}: quantidade deve ser maior que zero.`)
    const priceC = toCents(i.unitPrice), totalC = toCents(i.total)
    if (!(priceC > 0)) add('itens', `${nm}: preço zerado.`)
    else if (qty > 0 && totalC !== Math.round(qty * priceC + 1e-7)) add('itens', `${nm}: total (${brl(totalC)}) difere de quantidade × preço (${brl(Math.round(qty * priceC + 1e-7))}).`)
    let normalTaxes = null
    if (normal && Number.isFinite(totalC) && totalC > 0) {
      const r = computeItemTaxes({ item: i, baseC: totalC, company, interstate, fromUf: coState, toUf, nm, date, finalConsumer })
      for (const m of r.problems) add('itens', m)
      normalTaxes = r.taxes
    }
    let simples = null
    if (demo) simples = company?.taxRegime === 'simples' && isCharged(date) ? { activity: i.simplesActivity, ...DEMONSTRATION_IBSCBS } : null
    else if (company?.taxRegime === 'simples' && isCharged(date) && totalC > 0) {
      const r = simplesItem({ company, item: i, cfop, totalC })
      if (r.problem) { if (idx === 0) add('empresa', r.problem) } else simples = r.simples
      if (i.simplesActivity && !ACTIVITIES.includes(i.simplesActivity)) add('itens', `${nm}: atividade do Simples inválida.`)
    }
    const benefitCode = normBenefit(i.benefitCode), bp = benefitProblem({ code: benefitCode, uf: coState, date, ...(normal ? { cst: normalTaxes?.icms?.cst } : { csosn }) })
    if (bp) add('itens', `${nm}: ${bp}`)
    const noPisCofins = !normal && isCharged(date)                  // extintos em 01/03/2027
    return { code: String(i.code), description: i.description, ncm, cest, ...(benefitCode ? { benefitCode } : {}), origin: i.origin, ean: i.ean || null, unit: String(i.unit).toUpperCase().replace(/[^A-Z0-9]/g, '') || 'UN',
      qty, unitPrice: priceC / 100, total: totalC / 100, totalCents: totalC, cfop, csosn: normal ? null : csosn,
      pisCst: normalTaxes ? normalTaxes.pis?.cst ?? null : noPisCofins ? null : pis, cofinsCst: normalTaxes ? normalTaxes.cofins?.cst ?? null : noPisCofins ? null : cofins, normalTaxes, ...(simples ? { simples } : {}) }
  })
}

function checkTotal(items, total, add) {
  const sumC = items.reduce((s, i) => s + (Number.isFinite(i.totalCents) ? i.totalCents : 0), 0)
  const totalC = toCents(total)
  if (sumC <= 0) add('itens', 'O total dos itens é zero.')
  else if (totalC !== sumC) add('itens', `O total da nota (${brl(totalC)}) difere da soma dos itens (${brl(sumC)}).`)
  return sumC
}

/**
 * Valida o payload canônico contra a empresa emitente. Devolve { ok, problems, payload }.
 * `payload` normalizado (dígitos, UF maiúscula, CST de PIS/COFINS resolvido por item) — é ele que vai ao gateway.
 */
export function validateInvoicePayload(input, company, { date = todaySP() } = {}) {
  if (input && typeof input === 'object' && input.model != null && input.model !== 'nfe') {
    if (input.model === 'nfse') return validateServiceInvoicePayload(input, company, { date })
    if (input.model === 'nfce') return validateConsumerInvoicePayload(input, company, { date })
    return { ok: false, problems: [{ scope: 'payload', message: `model deve ser "nfe", "nfce" ou "nfse" (veio "${String(input.model).slice(0, 20)}").` }], payload: null }
  }
  const problems = []
  const add = (scope, message) => problems.push({ scope, message })

  const parsed = payloadSchema.safeParse(prepareDemonstration(input ?? {}))
  if (!parsed.success) {
    for (const i of parsed.error.issues.slice(0, 20)) add(i.path[0] === 'items' ? 'itens' : i.path[0] === 'buyer' ? 'cliente' : 'payload', `${path(i.path)}: ${i.message}`)
    return { ok: false, problems, payload: null }
  }
  const p = parsed.data

  const { normal, coState } = checkIssuer(p, company, date, add)
  const devolution = p.purpose === 'devolution', demo = DEMONSTRATION[p.purpose] ?? null, inbound = devolution || Boolean(demo?.inbound)
  if (demo && normal) add('empresa', 'A nota de demonstração ainda só é coberta para empresa do Simples ou MEI.')
  if (demo && coState !== 'SP') add('empresa', 'A nota de demonstração ainda só é coberta para empresa de São Paulo.')
  if (demo?.inbound && !p.referencedKeys?.length) add('operacao', 'Nota de volta da demonstração sem a chave da nota de saída.')
  if (devolution && !p.referencedKeys?.length) add('operacao', 'Nota de devolução sem a chave da nota de origem.')
  const raw = p.buyer.address
  const addr = { ...raw, state: String(raw.state).toUpperCase(), zip: digits(raw.zip), cityIbge: digits(raw.cityIbge), number: raw.number || 'S/N' }
  const doc = digits(p.buyer.document)
  if (doc.length === 11 ? !validCpf(doc) : doc.length === 14 ? !validCnpj(doc) : true) add('cliente', 'CPF/CNPJ do cliente inválido (confira os dígitos).')
  if (!UF_IBGE[addr.state]) add('cliente', `UF do cliente inválida ("${raw.state}").`)
  if (addr.zip.length !== 8) add('cliente', 'CEP do cliente deve ter 8 dígitos.')
  if (addr.cityIbge.length !== 7) add('cliente', 'Código IBGE do município deve ter 7 dígitos.')
  else if (UF_IBGE[addr.state] && Number(addr.cityIbge.slice(0, 2)) !== UF_IBGE[addr.state]) add('cliente', 'Código IBGE do município não pertence à UF do endereço do cliente.')
  const ie = p.buyer.ieIndicator
  if (![1, 2, 9].includes(ie)) add('cliente', 'Indicador de inscrição estadual deve ser 1 (contribuinte), 2 (isento) ou 9 (não contribuinte).')
  else {
    if (ie === 1 && !p.buyer.stateRegistration) add('cliente', 'Cliente contribuinte de ICMS sem inscrição estadual.')
    if (doc.length === 11 && ie === 1) add('cliente', 'Pessoa física não pode ser contribuinte de ICMS.')
  }

  const interstate = Boolean(p.interstate)
  if (coState && addr.state && interstate !== (coState !== addr.state)) add('operacao', `Operação marcada como ${interstate ? 'interestadual' : 'interna'}, mas UF emitente (${coState}) e UF do cliente (${addr.state}) indicam o contrário.`)

  const items = mapItems(p.items, { company, normal, interstate, inbound, demo: Boolean(demo), coState, toUf: addr.state, date, finalConsumer: p.isFinalCustomer ?? ie === 9, add })
  const sumC = checkTotal(items, p.total, add)

  const payload = {
    model: 'nfe',
    orderId: p.orderId == null ? null : String(p.orderId), total: sumC / 100, totalCents: sumC, interstate, note: p.note || '',
    payment: p.payment ?? null,
    ...(p.isFinalCustomer === undefined ? {} : { isFinalCustomer: p.isFinalCustomer }),
    ...(devolution || demo ? { purpose: p.purpose } : {}), ...(inbound ? { referencedKeys: p.referencedKeys } : {}),
    ...(normal ? { taxTotals: sumTaxes(items) } : {}),     // centavos; total da nota = produtos + taxTotals.added
    issuer: company ? { cnpj: digits(company.cnpj), name: company.legalName, regime: company.taxRegime } : null,
    buyer: { name: p.buyer.name, document: doc, email: p.buyer.email || null, ieIndicator: ie, stateRegistration: p.buyer.stateRegistration || null, address: addr },
    items,
  }
  return { ok: problems.length === 0, problems, payload }
}

/* ── NFC-e (cupom da venda no balcão, modelo 65) ──
 * Payload: { model:'nfce', orderId?, total, buyer?: { document?, name?, email? }, payments: [{ method, amount }], note?, items: [iguais aos da NF-e] }
 * Sempre interna, presencial e a consumidor final. `payments` é a parte de cada forma na venda (sem o troco) e soma o total.
 */
/** Ajuste SINIEF 19/2016: a partir deste valor o consumidor tem de ser identificado. */
export const NFCE_IDENTIFY_FROM = 1_000_000, NFCE_MAX = 20_000_000
const nfceSchema = z.object({
  model: z.literal('nfce'), orderId: z.union([z.string(), z.number()]).optional().nullable(), total: z.coerce.number(), note: z.string().max(2000).optional().nullable(),
  issuer: z.object({ cnpj: z.union([z.string(), z.number()]).optional() }).passthrough().optional().nullable(),
  buyer: z.object({ document: z.union([z.string(), z.number()]).optional().nullable(), name: z.string().trim().max(60).optional().nullable(), email: z.string().trim().max(60).optional().nullable() }).optional().nullable(),
  items: z.array(itemSchema).min(1).max(990),
  payments: z.array(z.object({ method: z.enum(PAYMENT_METHODS), amount: z.coerce.number() })).min(1).max(20),
}).passthrough()

export function validateConsumerInvoicePayload(input, company, { date = todaySP() } = {}) {
  const problems = [], add = (scope, message) => problems.push({ scope, message })
  const parsed = nfceSchema.safeParse(input ?? {})
  if (!parsed.success) {
    for (const i of parsed.error.issues.slice(0, 20)) add({ items: 'itens', buyer: 'cliente', payments: 'pagamento' }[i.path[0]] ?? 'payload', `${path(i.path)}: ${i.message}`)
    return { ok: false, problems, payload: null }
  }
  const p = parsed.data, { normal, coState } = checkIssuer(p, company, date, add)
  if (company && !company.config?.nfce?.tokenId) add('empresa', 'NFC-e não configurada: informe a série e o código de segurança (CSC) da empresa.')
  // o preço da loja é o preço final: somar CBS e IBS por fora faria a nota passar do valor pago
  if (normal && isCharged(date)) add('operacao', 'A partir de 01/03/2027 a NFC-e do Lucro Presumido e do Lucro Real soma CBS e IBS ao preço, o que o AuraFiscal ainda não calcula.')
  const doc = digits(p.buyer?.document)
  if (doc && (doc.length === 11 ? !validCpf(doc) : doc.length === 14 ? !validCnpj(doc) : true)) add('cliente', 'CPF/CNPJ do cliente inválido (confira os dígitos).')
  const items = mapItems(p.items, { company, normal, interstate: false, coState, toUf: coState, date, finalConsumer: true, add })
  const sumC = checkTotal(items, p.total, add)
  if (sumC >= NFCE_IDENTIFY_FROM && !doc) add('cliente', 'Venda a partir de R$ 10.000,00 exige o CPF ou CNPJ do cliente na NFC-e.')
  if (sumC > NFCE_MAX) add('operacao', 'Venda acima de R$ 200.000,00 não sai em NFC-e: emita a NF-e.')
  const payments = p.payments.map((x) => ({ method: x.method, amountCents: toCents(x.amount) }))
  if (payments.some((x) => !(x.amountCents > 0))) add('pagamento', 'Pagamento com valor zerado.')
  const taxTotals = normal ? sumTaxes(items) : null, dueC = sumC + (taxTotals?.added ?? 0), paidC = payments.reduce((a, x) => a + (x.amountCents || 0), 0)
  if (sumC > 0 && paidC !== dueC) add('pagamento', `Os pagamentos (${brl(paidC)}) diferem do total da nota (${brl(dueC)}).`)
  return { ok: problems.length === 0, problems, payload: {
    model: 'nfce', orderId: p.orderId == null ? null : String(p.orderId), total: sumC / 100, totalCents: sumC, interstate: false, isFinalCustomer: true, note: p.note || '',
    ...(taxTotals ? { taxTotals } : {}), issuer: company ? { cnpj: digits(company.cnpj), name: company.legalName, regime: company.taxRegime } : null,
    buyer: doc ? { document: doc, name: p.buyer.name || null, email: p.buyer.email || null } : null, items, payments: payments.map((x) => ({ method: x.method, amount: x.amountCents / 100 })) } }
}

/* ── NFS-e (nota de serviço) ──
 * Payload canônico: { model:'nfse', orderId?, total, description, effectiveDate?, note?, sendEmailToCustomer?,
 *   buyer: { name, document, email?, cityTaxNumber?, address? },
 *   service?: { federalServiceCode?, cityServiceCode?, nationalTaxationCode?, nbsCode?, cnaeCode?, taxationType?, issRate?, issWithheld? } }
 * Os códigos de serviço caem para config.nfse da empresa e, na falta, para a regra de tributação cadastrada no provedor.
 * Não há itens nem CFOP/NCM: o imposto é ISS (municipal). Alíquotas em PERCENTUAL (3 = 3%).
 */
export const NFSE_TAXATION_TYPES = ['taxationInMunicipality', 'taxationOutsideMunicipality', 'exemption', 'immune', 'suspendedByCourt',
  'suspendedByAdministrativeProcedure', 'exportation', 'nonIncidence']
const codeStr = z.union([z.string(), z.number()]).transform((v) => String(v).trim())
export const nfseServiceSchema = z.object({
  federalServiceCode: codeStr.optional().nullable(), cityServiceCode: codeStr.optional().nullable(), nationalTaxationCode: codeStr.optional().nullable(),
  nbsCode: codeStr.optional().nullable(), cnaeCode: codeStr.optional().nullable(),
  taxationType: z.enum(NFSE_TAXATION_TYPES).optional().nullable(),
  issRate: z.coerce.number().min(0).max(5).optional().nullable(), issWithheld: z.boolean().optional().nullable(),
}).strict()
const nfseSchema = z.object({
  model: z.literal('nfse'),
  orderId: z.union([z.string(), z.number()]).optional().nullable(),
  total: z.coerce.number(), description: z.string().trim().min(1).max(2000), note: z.string().max(5000).optional().nullable(),
  effectiveDate: z.string().datetime({ offset: true }).optional().nullable(), sendEmailToCustomer: z.boolean().optional(),
  issuer: z.object({ cnpj: z.union([z.string(), z.number()]).optional() }).passthrough().optional().nullable(),
  buyer: z.object({ name: z.string().trim().min(1), document: z.union([z.string(), z.number()]), email: z.string().optional().nullable(),
    cityTaxNumber: z.string().trim().max(30).optional().nullable(), address: addressSchema.optional().nullable() }).passthrough(),
  service: nfseServiceSchema.optional().nullable(),
}).passthrough()

export function validateServiceInvoicePayload(input, company, { date = todaySP() } = {}) {
  const problems = []
  const add = (scope, message) => problems.push({ scope, message })
  const parsed = nfseSchema.safeParse(input ?? {})
  if (!parsed.success) {
    for (const i of parsed.error.issues.slice(0, 20)) add(i.path[0] === 'buyer' ? 'cliente' : i.path[0] === 'service' ? 'servico' : 'payload', `${path(i.path)}: ${i.message}`)
    return { ok: false, problems, payload: null }
  }
  const p = parsed.data
  if (!company) add('empresa', 'Empresa emitente não encontrada.')
  else {
    if (!['simples', 'mei', 'presumido', 'real'].includes(company.taxRegime)) add('empresa', `Regime "${company.taxRegime}" não suportado.`)
    const issuer = digits(p.issuer?.cnpj)
    if (issuer && issuer !== digits(company.cnpj)) add('empresa', 'O CNPJ emitente do payload difere da empresa selecionada.')
  }
  // vale a competência; o Simples segue igual, porque o provedor apura IBS e CBS dentro do regime
  if (company && isNormalRegime(company.taxRegime) && isCharged(p.effectiveDate ? todaySP(new Date(p.effectiveDate)) : date)) add('operacao', 'A partir de 01/03/2027 a NFS-e do Lucro Presumido e do Lucro Real soma CBS e IBS ao valor do serviço, o que o AuraFiscal ainda não calcula.')
  const doc = digits(p.buyer.document)
  if (doc.length === 11 ? !validCpf(doc) : doc.length === 14 ? !validCnpj(doc) : true) add('cliente', 'CPF/CNPJ do tomador inválido (confira os dígitos).')
  let addr = null
  if (p.buyer.address) {
    const raw = p.buyer.address
    addr = { ...raw, state: String(raw.state).toUpperCase(), zip: digits(raw.zip), cityIbge: digits(raw.cityIbge), number: raw.number || 'S/N' }
    if (!UF_IBGE[addr.state]) add('cliente', `UF do tomador inválida ("${raw.state}").`)
    if (addr.zip.length !== 8) add('cliente', 'CEP do tomador deve ter 8 dígitos.')
    if (addr.cityIbge.length !== 7) add('cliente', 'Código IBGE do município do tomador deve ter 7 dígitos.')
    else if (UF_IBGE[addr.state] && Number(addr.cityIbge.slice(0, 2)) !== UF_IBGE[addr.state]) add('cliente', 'Código IBGE do município não pertence à UF do endereço do tomador.')
  }
  const def = company?.config?.nfse ?? {}
  const pick = (k) => { const v = p.service?.[k]; return v != null && v !== '' ? v : (def[k] != null && def[k] !== '' ? def[k] : null) }
  const service = {
    federalServiceCode: pick('federalServiceCode'), cityServiceCode: pick('cityServiceCode'), nationalTaxationCode: pick('nationalTaxationCode'),
    nbsCode: pick('nbsCode'), cnaeCode: pick('cnaeCode'), taxationType: pick('taxationType'),
    issRate: pick('issRate') == null ? null : Number(pick('issRate')), issWithheld: pick('issWithheld') == null ? null : Boolean(pick('issWithheld')),
  }
  if (service.federalServiceCode && !/^\d{1,2}\.?\d{2}$/.test(service.federalServiceCode)) add('servico', `Item da LC 116 "${service.federalServiceCode}" inválido (formato 1.03 ou 0103).`)
  if (service.nationalTaxationCode && !/^\d{6}$/.test(digits(service.nationalTaxationCode))) add('servico', 'Código de Tributação Nacional deve ter 6 dígitos.')
  if (service.cnaeCode && !/^\d{7}$/.test(digits(service.cnaeCode))) add('servico', 'CNAE deve ter 7 dígitos.')
  const totalC = toCents(p.total)
  if (!(totalC > 0)) add('payload', 'O valor do serviço deve ser maior que zero.')

  const payload = {
    model: 'nfse', orderId: p.orderId == null ? null : String(p.orderId), total: totalC / 100, totalCents: totalC,
    description: p.description, note: p.note || '', effectiveDate: p.effectiveDate || null, sendEmailToCustomer: Boolean(p.sendEmailToCustomer),
    issuer: company ? { cnpj: digits(company.cnpj), name: company.legalName, regime: company.taxRegime } : null,
    buyer: { name: p.buyer.name, document: doc, email: p.buyer.email || null, cityTaxNumber: p.buyer.cityTaxNumber || null, address: addr },
    service,
  }
  return { ok: problems.length === 0, problems, payload }
}

/* ── cadastro de empresa ── */
const cst2 = z.string().regex(/^\d{2}$/)
const nfeNormalSchema = z.object({
  icmsCst: cst2.optional(), icmsRate: z.coerce.number().min(0).max(40).optional(), icmsRateInterstate: z.coerce.number().min(0).max(25).optional(),
  icmsBaseReduction: z.coerce.number().min(0).max(100).optional(),
  icmsBaseIncludesIbsCbs: z.boolean().optional(),                 // CBS e IBS na base do ICMS, a partir de 01/03/2027
  ipiCst: cst2.optional(), ipiRate: z.coerce.number().min(0).max(400).optional(), ipiEnq: z.string().regex(/^\d{3}$/).optional(),
  pisCst: cst2.optional(), pisRate: z.coerce.number().min(0).max(10).optional(), cofinsCst: cst2.optional(), cofinsRate: z.coerce.number().min(0).max(20).optional(),
  ibsCbs: z.object({ cst: z.string().regex(/^\d{3}$/).optional(), classification: z.string().regex(/^\d{6}$/).optional(),
    cbsRate: z.coerce.number().min(0).max(30).optional(), ibsStateRate: z.coerce.number().min(0).max(30).optional(), ibsCityRate: z.coerce.number().min(0).max(30).optional() }).strict().optional(),
}).strict()

/** Simples Nacional desde 01/03/2027 (simples.js): receita de 12 meses ou alíquotas do contador. */
export const simplesSchema = z.object({
  rbt12: z.coerce.number().min(0).max(4_800_000).optional().nullable(), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'mês no formato AAAA-MM').optional().nullable(),
  cbsRate: z.coerce.number().min(0).max(20).optional().nullable(), ibsRate: z.coerce.number().min(0).max(20).optional().nullable(),
  activity: z.enum(ACTIVITIES).optional().nullable(), regularRegime: z.boolean().optional(),
}).strict().refine((v) => (v.cbsRate == null) === (v.ibsRate == null), 'informe as duas alíquotas (CBS e IBS) ou nenhuma')
/** NFC-e da empresa. O CSC é segredo: entra, vai cifrado para o cofre e nunca volta. */
export const nfceConfigSchema = z.object({
  series: z.coerce.number().int().min(1).max(899), nextNumber: z.coerce.number().int().min(1).max(999_999_999).optional().nullable(),
  tokenId: z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().regex(/^\d{1,6}$/, 'identificador do CSC deve ter de 1 a 6 números')),
  csc: z.string().trim().min(8, 'CSC curto demais').max(80).optional().nullable(), allowOfflineContingency: z.boolean().default(true),
}).strict()

const companySchema = z.object({
  cnpj: z.union([z.string(), z.number()]), legalName: z.string().trim().min(2).max(200), tradeName: z.string().trim().max(200).optional().nullable(),
  taxRegime: z.enum(['simples', 'mei', 'presumido', 'real']).default('simples'),
  stateRegistration: z.string().trim().max(30).optional().nullable(), email: z.string().trim().max(200).optional().nullable(),
  address: addressSchema.partial({ number: true, complement: true }).optional(),
  provider: z.string().trim().min(1).max(30).default('spedy'),
  environment: z.string().default('sandbox'),
  providerApiKey: z.string().trim().min(8).max(300).optional(),    // chave de API da empresa no provedor (Spedy: por empresa)
  webhookSecret: z.string().trim().min(8).max(300).optional(),     // segredo de assinatura (whsec_…) se for específico desta empresa
  productionEnabled: z.boolean().default(false),
  config: z.object({ pisCst: z.string().regex(/^\d{2}$/).optional(), cofinsCst: z.string().regex(/^\d{2}$/).optional(),
    defaultPaymentMethod: z.enum(PAYMENT_METHODS).optional(),
    nfse: nfseServiceSchema.optional(),
    simples: simplesSchema.optional(),
    nfe: nfeNormalSchema.optional() }).default({}),          // padrões da NF-e no regime normal (ICMS, IPI, PIS/COFINS, IBS/CBS) — ver taxes.js          // padrões da NFS-e (item LC 116, código municipal, ISS…)
})

export const issuesText = (e) => e.issues.slice(0, 20).map((i) => ({ scope: 'empresa', message: `${path(i.path)}${i.path.length ? ': ' : ''}${i.message}` }))

export const normEnvironment = (e) => {
  const v = String(e ?? '').toLowerCase()
  if (['sandbox', 'homologacao', 'homologação', 'homologation', 'staging', 'test'].includes(v)) return 'sandbox'
  if (['production', 'producao', 'produção', 'prod'].includes(v)) return 'production'
  return null
}

export function validateCompanyInput(input) {
  const r = companySchema.safeParse(input ?? {})
  if (!r.success) return { ok: false, problems: r.error.issues.slice(0, 20).map((i) => ({ scope: 'empresa', message: `${path(i.path)}: ${i.message}` })) }
  const c = r.data; const problems = []
  const environment = normEnvironment(c.environment)
  if (!environment) problems.push({ scope: 'empresa', message: 'environment deve ser sandbox ou production.' })
  if (!validCnpj(c.cnpj)) problems.push({ scope: 'empresa', message: 'CNPJ da empresa emitente inválido.' })
  if (c.address?.state && !UF_IBGE[String(c.address.state).toUpperCase()]) problems.push({ scope: 'empresa', message: 'UF da empresa inválida.' })
  if (!c.address?.state) problems.push({ scope: 'empresa', message: 'Endereço da empresa sem UF.' })
  if (problems.length) return { ok: false, problems }
  return { ok: true, problems: [], company: { ...c, environment, cnpj: digits(c.cnpj),
    address: c.address ? { ...c.address, state: String(c.address.state).toUpperCase(), zip: digits(c.address.zip), cityIbge: digits(c.address.cityIbge) } : undefined } }
}
