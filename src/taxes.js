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
 * A partir de 01/03/2027 (CHARGE_START, comunicado conjunto RFB/CGIBS de 23/12/2026):
 *   IBS/CBS são cobrados e somam no total da nota. O preço do item (vProd) vai sem eles e com o ICMS (NT 2026.008 v1.01).
 *   PIS/COFINS acabam: o grupo não vai na nota nem zerado (o Spedy recusa com SPD008).
 *   ICMS   se IBS e CBS entram na base depende do estado (SP entende que sim: RC 33.083/2026 e 40.123/2026) e é discutido na Justiça. Sem essa
 *          resposta (icmsBaseIncludesIbsCbs) a nota é recusada. Quando entram, um imposto depende do outro: ver chargedTaxes.
 *   IPI    vai a zero, menos nos produtos da lista da Zona Franca de Manaus, ainda não definitiva: alíquota maior que zero é recusada.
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

/** Primeiro dia da cobrança de CBS e IBS e do fim de PIS/COFINS. */
export const CHARGE_START = '2027-03-01'
/** Último dia com alíquota de CBS conhecida: a de referência é fixada pelo Senado ano a ano (a Res. 61/2026 vale para 2027). */
export const RATES_UNTIL = '2027-12-31'
export const isCharged = (date) => date >= CHARGE_START

/** Motivo para recusar a data por inteiro, ou null. O mesmo no motor e na emissão de NF-e. */
export function periodProblem(date, regime) {
  if (date > RATES_UNTIL) return 'As alíquotas de CBS e IBS conhecidas valem até 31/12/2027. As de 2028 ainda não estão no AuraFiscal.'
  if (isCharged(date) && !isNormalRegime(regime)) return 'A partir de 01/03/2027 a nota do Simples leva o CBS e o IBS pela alíquota efetiva da empresa no Simples, que o AuraFiscal ainda não calcula.'
  return null
}

/** Posições do Anexo XVII e do art. 409 da LC 214/2025 (Imposto Seletivo). Na dúvida recusa: a posição pode ter códigos fora da lista. */
const SELECTIVE = ['2202100', '2203', '2204', '2205', '2206', '2208', '2401', '2402', '2403', '2404', '2601', '2701', '2709001', '2711110', '2711210', '8703', '8704', '8802', '8903']

const s2 = (v) => (v == null || v === '' ? undefined : String(v).padStart(2, '0'))

/**
 * Calcula os tributos de um item. `baseC` = valor do item em centavos (vProd − desconto + frete, já rateados).
 * `finalConsumer`: soma o IPI na base do ICMS. `date` (AAAA-MM-DD): escolhe as alíquotas de IBS/CBS e as regras do período.
 * A partir de CHARGE_START, `taxes.pis` e `taxes.cofins` são null.
 * @returns { taxes, problems[] }
 */
export function computeItemTaxes({ item, baseC, company, interstate, fromUf, toUf, nm, date, finalConsumer = false }) {
  const cfg = company?.config?.nfe ?? {}
  const t = item.taxes ?? {}
  const problems = []
  const add = (m) => problems.push(`${nm}: ${m}`)
  const charged = isCharged(date)
  if (charged && SELECTIVE.some((p) => String(item.ncm ?? '').replace(/\D/g, '').startsWith(p))) add('este NCM pode ter Imposto Seletivo a partir de 01/03/2027, que ainda não é coberto.')

  /* IPI (só indústria/equiparado); antes do ICMS porque pode entrar na base dele */
  const ipiCst = s2(t.ipi?.cst ?? cfg.ipiCst)
  let ipi = null
  if (ipiCst) {
    if (IPI_CALC.includes(ipiCst)) {
      const rate = Number(t.ipi?.rate ?? cfg.ipiRate ?? 0)
      ipi = { cst: ipiCst, enq: String(t.ipi?.enq ?? cfg.ipiEnq ?? DEFAULTS.ipiEnq), base: baseC, rate, amount: pct(baseC, rate) }
    } else if (IPI_ZERO.includes(ipiCst)) ipi = { cst: ipiCst, enq: String(t.ipi?.enq ?? cfg.ipiEnq ?? DEFAULTS.ipiEnq), base: 0, rate: 0, amount: 0 }
    else add(`CST de IPI ${ipiCst} inválido para saída (use 50–55 ou 99).`)
    if (charged && ipi?.rate > 0) add('a partir de 01/03/2027 o IPI vai a zero, menos nos produtos da lista da Zona Franca de Manaus, que ainda não é definitiva. Use o CST 51 ou confirme o produto na lista.')
  }

  /* IBS / CBS: códigos e alíquotas (o valor vem depois do ICMS) */
  const ic = { ...DEFAULTS.ibsCbs, ...ibsCbsRates(date), ...(cfg.ibsCbs ?? {}), ...(t.ibsCbs ?? {}) }
  if (!/^\d{3}$/.test(String(ic.cst))) add('CST de IBS/CBS deve ter 3 dígitos.')
  else if (charged && String(ic.cst) !== '000') add(`IBS/CBS com CST ${ic.cst} depende da tabela de cClassTrib, que ainda não é coberta.`)
  if (!/^\d{6}$/.test(String(ic.classification))) add('cClassTrib de IBS/CBS deve ter 6 dígitos.')
  const ibsCbsOn = (base) => {
    const ibsState = pct(base, ic.ibsStateRate), ibsCity = pct(base, ic.ibsCityRate)
    return { cst: String(ic.cst), classification: String(ic.classification), base, ibsStateRate: Number(ic.ibsStateRate), ibsStateAmount: ibsState, ibsCityRate: Number(ic.ibsCityRate), ibsCityAmount: ibsCity,
      ibsAmount: ibsState + ibsCity, cbsRate: Number(ic.cbsRate), cbsAmount: pct(base, ic.cbsRate) }
  }

  /* ICMS */
  const icmsCst = s2(t.icms?.cst ?? cfg.icmsCst ?? '00')
  let icms = { cst: icmsCst, base: 0, rate: 0, amount: 0, reduction: 0 }
  if (ICMS_CALC.includes(icmsCst)) {
    const rate = t.icms?.rate ?? (interstate ? (cfg.icmsRateInterstate ?? interstateIcmsRate(fromUf, toUf, item.origin)) : cfg.icmsRate)
    if (rate == null) add('alíquota interna de ICMS não configurada (config.nfe.icmsRate da empresa ou taxes.icms.rate do item).')
    const reduction = icmsCst === '20' ? Number(t.icms?.baseReduction ?? cfg.icmsBaseReduction ?? 0) : 0
    if (icmsCst === '20' && !(reduction > 0 && reduction < 100)) add('CST 20 exige percentual de redução da base (baseReduction).')
    const icmsOn = (extra) => {
      const base = Math.round((baseC + (finalConsumer ? ipi?.amount ?? 0 : 0) + extra) * (1 - reduction / 100) + 1e-7)
      return { cst: icmsCst, base, rate: Number(rate ?? 0), amount: pct(base, rate), reduction }
    }
    icms = icmsOn(0)
    if (charged) {
      const include = t.icms?.baseIncludesIbsCbs ?? cfg.icmsBaseIncludesIbsCbs
      if (typeof include !== 'boolean') add('falta dizer se CBS e IBS entram na base do ICMS, o que vale a partir de 01/03/2027. O contador responde no perfil fiscal.')
      else if (include) icms = chargedIcms(icms, icmsOn, (amount) => ibsCbsOn(Math.max(0, baseC - amount)))
    }
  } else if (!ICMS_NO_BASE.includes(icmsCst)) add(`CST de ICMS ${icmsCst} ainda não suportado (use 00, 20, 40, 41, 50 ou 60).`)

  /* PIS / COFINS: acabam em 28/02/2027 */
  const pc = (kind) => {
    const cst = s2(t[kind]?.cst ?? cfg[`${kind}Cst`] ?? company?.config?.[`${kind}Cst`] ?? DEFAULTS[`${kind}Cst`])
    const rate = PIS_CALC.includes(cst) ? Number(t[kind]?.rate ?? cfg[`${kind}Rate`] ?? DEFAULTS[`${kind}Rate`]) : 0
    const base = PIS_CALC.includes(cst) ? baseC : 0
    return { cst, base, rate, amount: pct(base, rate) }
  }
  const pis = charged ? null : pc('pis'), cofins = charged ? null : pc('cofins')
  const ibsCbs = { ...ibsCbsOn(Math.max(0, baseC - icms.amount - (pis?.amount ?? 0) - (cofins?.amount ?? 0))), charged }

  return { taxes: { icms, ipi, pis, cofins, ibsCbs }, problems }
}

/**
 * ICMS com CBS e IBS na base. A base da CBS desconta o ICMS e a do ICMS soma a CBS, então o valor é o ponto em que os dois fecham:
 * repete até o ICMS não mudar (cada volta reduz a diferença a menos de 5%, então bastam poucas). É a mesma conta do Boletim SEFAZ/PR 28/2026,
 * que parte do preço sem imposto e divide por (1 − alíquota).
 */
function chargedIcms(start, icmsOn, ibsCbsFor) {
  let icms = start
  for (let n = 0; n < 12; n++) {
    const x = ibsCbsFor(icms.amount), next = icmsOn(x.ibsAmount + x.cbsAmount), done = next.amount === icms.amount
    icms = next
    if (done) break
  }
  return icms
}

/** Soma dos tributos dos itens (centavos). `added` é o que entra no total da nota além dos produtos: IPI e, quando cobrados, IBS e CBS. */
export function sumTaxes(items) {
  const z = { icmsBase: 0, icms: 0, ipi: 0, pis: 0, cofins: 0, ibsCbsBase: 0, ibsState: 0, ibsCity: 0, ibs: 0, cbs: 0, added: 0 }
  for (const i of items) {
    const t = i.normalTaxes; if (!t) continue
    z.icmsBase += t.icms.base; z.icms += t.icms.amount; z.ipi += t.ipi?.amount ?? 0; z.pis += t.pis?.amount ?? 0; z.cofins += t.cofins?.amount ?? 0
    z.ibsCbsBase += t.ibsCbs.base; z.ibsState += t.ibsCbs.ibsStateAmount; z.ibsCity += t.ibsCbs.ibsCityAmount; z.ibs += t.ibsCbs.ibsAmount; z.cbs += t.ibsCbs.cbsAmount
    z.added += (t.ibsCbs.charged ? t.ibsCbs.ibsAmount + t.ibsCbs.cbsAmount : 0) + (t.ipi?.amount ?? 0)
  }
  return z
}
