/**
 * taxes.js — tributos do item na NF-e de emitente do REGIME NORMAL (Lucro Presumido / Lucro Real).
 * No Simples/MEI o item leva CSOSN e o imposto vai no DAS; aqui cada tributo é destacado com base, alíquota e valor.
 *
 * Dinheiro em CENTAVOS inteiros; alíquota em PERCENTUAL (18 = 18%). Valor = arredondamento(base × alíquota / 100).
 * Ordem de resolução de cada campo: item.taxes.<tributo> › company.config.nfe › padrão abaixo.
 *
 *   ICMS   CST 00 (tributada integral) e 20 (com redução de base) calculam; 40/41/50 (isenta, não tributada, suspensão) e
 *          60 (cobrado anteriormente por ST) vão sem base. Alíquota interna vem da empresa (obrigatória — depende do produto/UF);
 *          interestadual: 4% para origem importada (1, 2, 3, 8 — Res. SF 13/2012), 7% de S/SE (exceto ES) para N/NE/CO/ES, senão 12%.
 *   IPI    só vai se a empresa ou o item informar o CST (indústria). CST 50 (saída tributada) e 99 calculam; 51–55 vão com valor zero.
 *          O IPI soma no total da nota (vNF = vProd + vIPI).
 *   PIS/COFINS  Presumido = cumulativo: CST 01, 0,65% e 3%. Lucro Real (não cumulativo: 1,65% e 7,6%) só por configuração.
 *          Venda a consumidor final: o IPI entra na base do ICMS (CF, art. 155, § 2º, XI, só exclui entre contribuintes, para revenda ou indústria).
 *   IBS/CBS (reforma tributária, NT 2025.002): obrigatório no regime normal desde 03/08/2026. Período de teste até 28/02/2027: CST 000,
 *          cClassTrib 000001, só informativo (não soma no vNF). Alíquotas pela data da nota, em ibsCbsRates.
 *          Base (vBC) = vProd − vDesc + vFrete + vSeg + vOutro − vICMS − vPIS − vCOFINS (exclusões da LC 214 na transição).
 *
 * VALIDAR COM O CONTADOR: alíquota interna de ICMS por NCM, IPI da TIPI e cClassTrib de cada produto.
 */
export const NORMAL_REGIMES = ['presumido', 'real']
export const isNormalRegime = (r) => NORMAL_REGIMES.includes(r)

const S_SE = ['SP', 'RJ', 'MG', 'PR', 'SC', 'RS']
const IMPORTED_ORIGINS = [1, 2, 3, 8]
export function interstateIcmsRate(fromUf, toUf, origin) {
  if (IMPORTED_ORIGINS.includes(Number(origin))) return 4
  return S_SE.includes(fromUf) && !S_SE.includes(toUf) ? 7 : 12
}

const pct = (base, rate) => Math.round((base * Number(rate || 0)) / 100 + 1e-7)
const ICMS_CALC = ['00', '20'], ICMS_NO_BASE = ['40', '41', '50', '60']
const IPI_CALC = ['50', '99'], IPI_ZERO = ['51', '52', '53', '54', '55']
const PIS_CALC = ['01', '02']

export const DEFAULTS = {
  pisCst: '01', pisRate: 0.65, cofinsCst: '01', cofinsRate: 3,          // Lucro Presumido (cumulativo)
  ipiEnq: '999',
  ibsCbs: { cst: '000', classification: '000001' },
}

/**
 * Alíquotas de destaque por data. Em 2027 valem as reais: CBS 10,4% (Res. Senado 61/2026, 10,5% menos 0,1) e IBS 0,1% (LC 214/2025, arts. 343, 344 e 347).
 * O adiamento da cobrança para 01/03/2027 não adiou o destaque (comunicado conjunto RFB/CGIBS de 23/12/2026).
 */
export const ibsCbsRates = (date) => (date < '2027-01-01' ? { cbsRate: 0.9, ibsStateRate: 0.1, ibsCityRate: 0 } : { cbsRate: 10.4, ibsStateRate: 0.05, ibsCityRate: 0.05 })

const s2 = (v) => (v == null || v === '' ? undefined : String(v).padStart(2, '0'))

/**
 * Calcula os tributos de um item. `baseC` = valor do item em centavos (vProd − desconto + frete, já rateados).
 * `finalConsumer`: soma o IPI na base do ICMS. `date` (AAAA-MM-DD): escolhe as alíquotas de IBS/CBS.
 * @returns { taxes, problems[] }
 */
export function computeItemTaxes({ item, baseC, company, interstate, fromUf, toUf, nm, date, finalConsumer = false }) {
  const cfg = company?.config?.nfe ?? {}
  const t = item.taxes ?? {}
  const problems = []
  const add = (m) => problems.push(`${nm}: ${m}`)

  /* IPI (só indústria/equiparado); antes do ICMS porque pode entrar na base dele */
  const ipiCst = s2(t.ipi?.cst ?? cfg.ipiCst)
  let ipi = null
  if (ipiCst) {
    if (IPI_CALC.includes(ipiCst)) {
      const rate = Number(t.ipi?.rate ?? cfg.ipiRate ?? 0)
      ipi = { cst: ipiCst, enq: String(t.ipi?.enq ?? cfg.ipiEnq ?? DEFAULTS.ipiEnq), base: baseC, rate, amount: pct(baseC, rate) }
    } else if (IPI_ZERO.includes(ipiCst)) ipi = { cst: ipiCst, enq: String(t.ipi?.enq ?? cfg.ipiEnq ?? DEFAULTS.ipiEnq), base: 0, rate: 0, amount: 0 }
    else add(`CST de IPI ${ipiCst} inválido para saída (use 50–55 ou 99).`)
  }

  /* ICMS */
  const icmsCst = s2(t.icms?.cst ?? cfg.icmsCst ?? '00')
  let icms = { cst: icmsCst, base: 0, rate: 0, amount: 0, reduction: 0 }
  if (ICMS_CALC.includes(icmsCst)) {
    const rate = t.icms?.rate ?? (interstate ? (cfg.icmsRateInterstate ?? interstateIcmsRate(fromUf, toUf, item.origin)) : cfg.icmsRate)
    if (rate == null) add('alíquota interna de ICMS não configurada (config.nfe.icmsRate da empresa ou taxes.icms.rate do item).')
    const reduction = icmsCst === '20' ? Number(t.icms?.baseReduction ?? cfg.icmsBaseReduction ?? 0) : 0
    if (icmsCst === '20' && !(reduction > 0 && reduction < 100)) add('CST 20 exige percentual de redução da base (baseReduction).')
    const base = Math.round((baseC + (finalConsumer ? ipi?.amount ?? 0 : 0)) * (1 - reduction / 100) + 1e-7)
    icms = { cst: icmsCst, base, rate: Number(rate ?? 0), amount: pct(base, rate), reduction }
  } else if (!ICMS_NO_BASE.includes(icmsCst)) add(`CST de ICMS ${icmsCst} ainda não suportado (use 00, 20, 40, 41, 50 ou 60).`)

  /* PIS / COFINS */
  const pc = (kind) => {
    const cst = s2(t[kind]?.cst ?? cfg[`${kind}Cst`] ?? company?.config?.[`${kind}Cst`] ?? DEFAULTS[`${kind}Cst`])
    const rate = PIS_CALC.includes(cst) ? Number(t[kind]?.rate ?? cfg[`${kind}Rate`] ?? DEFAULTS[`${kind}Rate`]) : 0
    const base = PIS_CALC.includes(cst) ? baseC : 0
    return { cst, base, rate, amount: pct(base, rate) }
  }
  const pis = pc('pis'), cofins = pc('cofins')

  /* IBS / CBS */
  const ic = { ...DEFAULTS.ibsCbs, ...ibsCbsRates(date), ...(cfg.ibsCbs ?? {}), ...(t.ibsCbs ?? {}) }
  if (!/^\d{3}$/.test(String(ic.cst))) add('CST de IBS/CBS deve ter 3 dígitos.')
  if (!/^\d{6}$/.test(String(ic.classification))) add('cClassTrib de IBS/CBS deve ter 6 dígitos.')
  const ibsBase = Math.max(0, baseC - icms.amount - pis.amount - cofins.amount)
  const ibsState = pct(ibsBase, ic.ibsStateRate), ibsCity = pct(ibsBase, ic.ibsCityRate), cbs = pct(ibsBase, ic.cbsRate)
  const ibsCbs = { cst: String(ic.cst), classification: String(ic.classification), base: ibsBase,
    ibsStateRate: Number(ic.ibsStateRate), ibsStateAmount: ibsState, ibsCityRate: Number(ic.ibsCityRate), ibsCityAmount: ibsCity,
    ibsAmount: ibsState + ibsCity, cbsRate: Number(ic.cbsRate), cbsAmount: cbs }

  return { taxes: { icms, ipi, pis, cofins, ibsCbs }, problems }
}

/** Soma dos tributos dos itens (centavos). */
export function sumTaxes(items) {
  const z = { icmsBase: 0, icms: 0, ipi: 0, pis: 0, cofins: 0, ibsCbsBase: 0, ibsState: 0, ibsCity: 0, ibs: 0, cbs: 0 }
  for (const i of items) {
    const t = i.normalTaxes; if (!t) continue
    z.icmsBase += t.icms.base; z.icms += t.icms.amount; z.ipi += t.ipi?.amount ?? 0; z.pis += t.pis.amount; z.cofins += t.cofins.amount
    z.ibsCbsBase += t.ibsCbs.base; z.ibsState += t.ibsCbs.ibsStateAmount; z.ibsCity += t.ibsCbs.ibsCityAmount; z.ibs += t.ibsCbs.ibsAmount; z.cbs += t.ibsCbs.cbsAmount
  }
  return z
}
