/**
 * simples.js — IBS e CBS do Simples Nacional na NF-e e na NFC-e a partir de 01/03/2027 (NT 2026.005; Ato Conjunto RFB/CGIBS 7/2026).
 *
 * A empresa recolhe tudo no DAS: o total da nota NÃO muda. O item leva a atividade (cAtivSN), CST/cClassTrib e, no grupo gTribSN, a alíquota
 * efetiva e o valor de cada tributo, que dão crédito ao comprador.
 *   efetiva = (RBT12 × nominal − parcela a deduzir) ÷ RBT12 × parte do tributo na partilha
 * Tabelas de 2027 e 2028 (Res. CGSN 140, na redação da 196/2026): Anexo I (comércio) e Anexo II (indústria), escolhidos pelo CFOP.
 * Conferidas em 01/01/2027: Anexo II no texto do Senado (LC 214/2025); Anexo I em duas publicações. O contador pode informar as alíquotas direto
 * (ibsRate e cbsRate), e aí a tabela não é usada.
 *
 * Recusado, sem supor: receita acima do sublimite (o IBS sai do Simples) e opção pelo regime regular.
 */
const BANDS = {
  I: [[180_000, 4, 0], [360_000, 7.3, 5_940], [720_000, 9.5, 13_860], [1_800_000, 10.7, 22_500], [3_600_000, 14.3, 87_300]],
  II: [[180_000, 4.5, 0], [360_000, 7.8, 5_940], [720_000, 10, 13_860], [1_800_000, 11.2, 22_500], [3_600_000, 14.7, 85_500]],
}
const SHARE = { I: { cbs: 15.33, ibs: 0.17 }, II: { cbs: 13.85, ibs: 0.15 } }
export const SUBLIMIT = 3_600_000
export const ACTIVITIES = ['resaleOrIndustrializationAnnexI', 'otherGoodsWithoutIcmsAnnexI', 'zfmIndustrializationAnnexII', 'zfmOtherGoodsAnnexII', 'nonTaxedOperations']
/** CFOP de venda de produção própria ⇒ tabela da indústria. */
const OWN_PRODUCTION = /^[56](101|103|105|107|109|111|113|116|118|122|124|125|401|402)$/
const round4 = (n) => Math.round(n * 1e4 + 1e-7) / 1e4

export function effectiveRates({ rbt12, annex }) {
  const r = Number(rbt12), t = BANDS[annex]
  if (!t || !(r >= 0) || r > SUBLIMIT) return null
  const [, nominal, deduct] = t.find(([max]) => r <= max)
  const eff = r > 0 ? ((r * nominal) / 100 - deduct) / r * 100 : nominal          // início de atividade: a nominal da 1ª faixa
  return { effective: round4(eff), cbsRate: round4((eff * SHARE[annex].cbs) / 100), ibsRate: round4((eff * SHARE[annex].ibs) / 100) }
}

/** Alíquotas do item, ou { problem }. `cfg` = company.config.simples. */
export function simplesRates(cfg, cfop) {
  if (cfg?.regularRegime) return { problem: 'A empresa optou por recolher IBS e CBS fora do Simples, o que o AuraFiscal ainda não calcula.' }
  if (cfg?.cbsRate != null && cfg?.ibsRate != null) return { cbsRate: Number(cfg.cbsRate), ibsRate: Number(cfg.ibsRate) }
  if (cfg?.rbt12 == null) return { problem: 'A partir de 01/03/2027 a nota do Simples leva a alíquota efetiva de IBS e CBS. Informe a receita dos últimos 12 meses da empresa, ou as duas alíquotas dadas pelo contador.' }
  if (Number(cfg.rbt12) > SUBLIMIT) return { problem: 'Receita acima do sublimite de R$ 3,6 milhões: o IBS é recolhido fora do Simples, o que o AuraFiscal ainda não calcula.' }
  return effectiveRates({ rbt12: cfg.rbt12, annex: OWN_PRODUCTION.test(String(cfop)) ? 'II' : 'I' })
}

/** Tributos do item do Simples desde 01/03/2027. Valores em centavos; não entram no total da nota. */
export function simplesItem({ company, item, cfop, totalC }) {
  const cfg = company?.config?.simples ?? {}, r = simplesRates(cfg, cfop)
  if (r.problem) return { problem: r.problem }
  const own = item.taxes?.ibsCbs ?? {}, pct = (rate) => Math.round((totalC * rate) / 100 + 1e-7)
  return { simples: { activity: item.simplesActivity ?? cfg.activity ?? ACTIVITIES[0], cst: String(own.cst ?? '000'), classification: String(own.classification ?? '000001'),
    ibsRate: r.ibsRate, ibsAmount: pct(r.ibsRate), cbsRate: r.cbsRate, cbsAmount: pct(r.cbsRate) } }
}

/** A receita de 12 meses muda todo mês: true quando a informada é de um mês anterior ao da data. */
export const isOutdated = (cfg, date) => Boolean(cfg?.month) && cfg.month < String(date).slice(0, 7)
