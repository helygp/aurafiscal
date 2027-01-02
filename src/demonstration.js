/**
 * demonstration.js — mercadoria que sai para o cliente conhecer e volta ou é comprada (a "condicional" do varejo de roupas). Só SP e Simples/MEI.
 * RICMS/SP art. 319: imposto suspenso, inclusive para consumidor final, se voltar ou for vendida em 60 dias. Notas pelo Anexo III da Portaria SRE 41/2023
 * (texto conferido na Portaria SRE 56/2022, que ela substituiu): saída 5.912; volta de quem não emite nota 1.913; comprada sem voltar, entrada
 * simbólica 1.949 mais a nota de venda. Não é devolução (finNFe 4): as três são notas normais, e as de entrada citam a de saída.
 * CSOSN 400 (não gera receita) e cBenef SP053190. Desde 01/03/2027, CST 410 e cClassTrib 410029, sem base nem valor.
 */
const LAW = 'Imposto suspenso nos termos do artigo 319 do RICMS.'
export const DEMONSTRATION = {
  demonstration: { inbound: false, cfop: '912', nature: 'Remessa para Demonstração', note: `Mercadoria remetida para demonstração. ${LAW}` },
  demonstrationReturn: { inbound: true, cfop: '913', nature: 'Retorno de mercadoria remetida para Demonstração', note: LAW },
  // a natureza oficial passa dos 60 caracteres do leiaute: vai por extenso nas informações adicionais
  demonstrationSale: { inbound: true, cfop: '949', nature: 'Entrada Simbólica Retorno Merc. remetida p/ Demonstração', note: `Entrada Simbólica em Retorno de Mercadoria remetida para Demonstração. ${LAW}` },
}
export const DEMONSTRATION_IBSCBS = { cst: '410', classification: '410029' }

/** Coloca os códigos da operação em cada item, no lugar do que tiver vindo. */
export function prepareDemonstration(input) {
  const d = DEMONSTRATION[input?.purpose]; if (!d || !Array.isArray(input.items)) return input
  const cfop = `${d.inbound ? (input.interstate ? 2 : 1) : input.interstate ? 6 : 5}${d.cfop}`
  return { ...input, note: [d.note, input.note].filter(Boolean).join(' '), items: input.items.map((i) => ({ ...i, cfop, csosn: '400', benefitCode: 'SP053190', cest: undefined, simplesActivity: 'nonTaxedOperations',
    taxes: d.inbound ? { pis: { cst: '98' }, cofins: { cst: '98' } } : undefined })) }
}
