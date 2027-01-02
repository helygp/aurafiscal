/**
 * benefit.js — código de benefício fiscal do item (cBenef), por UF.
 * SP (Portaria SRE 70/2025): obrigatório desde 06/04/2026 quando o ICMS tem isenção, não incidência, redução, suspensão ou diferimento,
 * inclusive no Simples (RC 33424M1/2026 e 34081/2026). Venda tributada não leva código; "SEM CBENEF" saiu da tabela em 01/07/2026.
 * Conferir se o código existe e combina com o CST é da SEFAZ: a tabela muda várias vezes por ano e não fica copiada aqui.
 */
export const BENEFIT_RE = /^[A-Z]{2}(\d{6}|\d{8})$/
const REQUIRED = { SP: { from: '2026-04-06', cst: ['20', '30', '40', '41', '50', '51', '70'], csosn: ['103', '203', '300', '400'] } }

export const normBenefit = (v) => String(v ?? '').trim().toUpperCase().replace(/[\s.-]/g, '') || null

/** Motivo para recusar, ou null. `taxed` = { cst } no regime normal, { csosn } no Simples. */
export function benefitProblem({ code, uf, date, cst, csosn }) {
  const c = normBenefit(code), state = String(uf ?? '').toUpperCase()
  if (c) {
    if (!BENEFIT_RE.test(c)) return 'código de benefício fiscal (cBenef) inválido. Use a sigla do estado e os números, como SP099999.'
    return state && c.slice(0, 2) !== state ? `o código de benefício fiscal ${c} não é de ${state}, o estado do emitente.` : null
  }
  const r = REQUIRED[state]; if (!r || String(date) < r.from) return null
  const hit = csosn ? r.csosn.includes(String(csosn)) && `CSOSN ${csosn}` : cst ? r.cst.includes(String(cst).padStart(2, '0')) && `CST ${String(cst).padStart(2, '0')}` : null
  return hit ? `${hit} em ${state} exige o código de benefício fiscal (cBenef). Peça o código ao contador.` : null
}
