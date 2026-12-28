/**
 * sources.js — fontes públicas: de onde baixar cada tabela e como ler. Cada parser recebe o arquivo bruto (Buffer) e devolve
 * [{ code, description, data, search, validFrom?, past? }]. O mesmo parser atende o download automático e o envio manual pela tela.
 *
 *   ncm   Classif / Portal Único Siscomex (JSON). Reserva: BrasilAPI, que republica a mesma tabela.
 *   tipi  Receita Federal (.xlsx): alíquota de IPI por NCM e por exceção (EX).
 *   cest  Confaz, Convênio ICMS 142/2018 (HTML): anexos com CEST, NCM e descrição.
 *   cnae  IBGE/Concla (JSON): subclasses, usadas nos perfis por ramo.
 */
import { readXlsx } from './xlsx.js'
import { isDate, addDays } from './versioning.js'

export const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim()
const digits = (s) => String(s ?? '').replace(/\D/g, '')
const HTML_ENT = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ordm: 'º', ordf: 'ª', deg: '°', sect: '§', ndash: '–', mdash: '—', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', frac12: '½', sup2: '²', sup3: '³', micro: 'µ', ccedil: 'ç', Ccedil: 'Ç' }
const ACC = { acute: '\u0301', grave: '\u0300', circ: '\u0302', tilde: '\u0303', uml: '\u0308' }
export const unhtml = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ')
  .replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (m, h, d, n) => {
    if (h || d) { const c = h ? parseInt(h, 16) : Number(d); return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : '' }
    if (HTML_ENT[n]) return HTML_ENT[n]
    const a = /^([a-z])(acute|grave|circ|tilde|uml)$/i.exec(n)
    return a ? (a[1] + ACC[a[2]]).normalize('NFC') : m
  }).replace(/\s+/g, ' ').trim()
const plain = (s) => String(s ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
const brDate = (s) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s ?? '').trim()); const d = m ? `${m[3]}-${m[2]}-${m[1]}` : String(s ?? '').slice(0, 10); return isDate(d) ? d : null }
const json = (buf) => { try { return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')) } catch { throw new Error('O arquivo não é um JSON válido.') } }

export function parseNcm(buf, { today }) {
  const j = json(buf), list = Array.isArray(j) ? j : j?.Nomenclaturas
  if (!Array.isArray(list)) throw new Error('Formato da tabela NCM não reconhecido.')
  const rows = []
  for (const x of list) {
    const code = digits(x.Codigo ?? x.codigo), end = brDate(x.Data_Fim ?? x.data_fim)
    if (!/^\d{2}$|^\d{4,8}$/.test(code) || (end && end < today)) continue
    const n = x.Numero_Ato_Ini ?? x.Numero_Ato ?? x.numero_ato, y = x.Ano_Ato_Ini ?? x.Ano_Ato ?? x.ano_ato, t = x.Tipo_Ato_Ini ?? x.Tipo_Ato ?? x.tipo_ato
    rows.push({ code, description: plain(x.Descricao ?? x.descricao), validFrom: brDate(x.Data_Inicio ?? x.data_inicio) ?? undefined, data: n && y ? { act: `${t} ${Number(n) || n}/${y}` } : {} })
  }
  const by = new Map(rows.map((r) => [r.code, r.description]))
  // "Outros" sozinho não diz nada: a busca inclui a descrição dos níveis acima
  for (const r of rows) r.search = fold([2, 4, 5, 6, 7].filter((l) => l < r.code.length).map((l) => by.get(r.code.slice(0, l))).concat(r.description).filter(Boolean).join(' '))
  return rows
}

export function parseTipi(buf) {
  const table = readXlsx(buf)
  const h = table.findIndex((r) => r.some((c) => fold(c) === 'ncm') && r.some((c) => fold(c).startsWith('aliquota')))
  if (h < 0) throw new Error('Cabeçalho da TIPI não encontrado (NCM, EX, DESCRIÇÃO, ALÍQUOTA).')
  const col = (re) => table[h].findIndex((c) => re.test(fold(c)))
  const cN = col(/^ncm$/), cE = col(/^ex$/), cD = col(/^descricao/), cA = col(/^aliquota/)
  const rows = []; let last = ''
  for (const r of table.slice(h + 1)) {
    const code = digits(r[cN]); if (code) last = code
    const ex = cE >= 0 ? digits(r[cE]) : '', rate = String(r[cA] ?? '').trim().replace('%', '').replace(',', '.')
    const ncm = code || (ex ? last : '')
    if (ncm.length !== 8 || rate === '') continue
    const nt = /^nt$/i.test(rate)
    if (!nt && !Number.isFinite(Number(rate))) throw new Error(`Alíquota não reconhecida na TIPI: NCM ${ncm}, "${rate}".`)
    const description = plain(r[cD])
    rows.push({ code: ex ? `${ncm}#${ex.padStart(2, '0')}` : ncm, description, search: fold(description), data: { rate: nt ? null : Number(rate), nt, ...(ex ? { ex: ex.padStart(2, '0') } : {}) } })
  }
  return rows
}

/**
 * CEST: a página do Confaz traz, na mesma tabela, a redação vigente, as anteriores (em verde), as que nunca valeram e as que
 * ainda vão valer. Uma linha de nota antes diz o período: "efeitos a partir de…", "efeitos de… a…", "efeitos até…", "sem efeitos".
 * Devolve a redação válida em `today` e, em `past`, as já encerradas. O Anexo XXVII (exceções ao regime) repete códigos e não entra.
 */
const CEST_START = '2019-01-01'                                     // início dos efeitos do Convênio 142/2018
const dotDate = (s) => { const m = /(\d{1,2})[./](\d{1,2})[./](\d{2,4})/.exec(s ?? ''); const d = m ? `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null; return isDate(d) ? d : null }
export function cestPeriod(note) {
  if (/sem efeitos/i.test(note)) return null
  const t = /efeitos?\b(.*)$/i.exec(note)?.[1] ?? '', dates = (t.match(/\d{1,2}[./]\d{1,2}[./]\d{2,4}/g) ?? []).map(dotDate)
  if (/at[ée]/i.test(t) && dates.length === 1) return { from: CEST_START, to: dates[0] }
  return { from: dates[0] ?? CEST_START, to: dates[1] ?? null }
}
/** A nota fala deste item? Aceita lista ("21.1, 21.2 e 21.3") e intervalo ("1.0 a 11.0"). */
export function noteCovers(note, item) {
  const n = Number(item), head = note.split(/\bAnexo\b/i)[0].replace(/(\d)\s*(?:ao?|até)\s*(\d)/gi, '$1~$2')
  if (!Number.isFinite(n)) return false
  return (head.match(/\d+(?:\.\d+)?(?:~\d+(?:\.\d+)?)?/g) ?? []).some((x) => { const [a, b] = x.split('~').map(Number); return b == null ? a === n : n >= a && n <= b })
}
export function parseCest(buf, { today }) {
  const html = buf.toString('utf8'), stop = html.search(/ANEXO\s+XXVII\b/), segments = new Map(), codes = new Map()
  let note = '', fresh = false
  for (const tr of html.slice(0, stop < 0 ? undefined : stop).matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => unhtml(m[1]))
    const i = cells.findIndex((c) => /^\d{2}\.\d{3}\.\d{2}$/.test(c))
    if (i < 0) {
      if (!codes.size && cells.length === 3 && /^\d{2}$/.test(cells[2]) && /[a-z]/i.test(cells[1])) segments.set(cells[2], cells[1])
      const text = cells.join(' ').trim(); if (/reda|acresc|revog|efeitos/i.test(text)) { note = text; fresh = true }
      continue
    }
    if (cells.length < i + 3) continue
    const old = /verde/i.test(tr[1]) || (fresh && /reda\S* (anterior|original)/i.test(note)), period = old || fresh || noteCovers(note, cells[i - 1]) ? cestPeriod(note) : { from: CEST_START, to: null }
    fresh = false
    if (!period || (old && !period.to)) continue
    const code = digits(cells[i]), ncms = [...new Set((cells[i + 1].match(/\d[\d.]*/g) ?? []).map(digits).filter((n) => n.length >= 2 && n.length <= 8))]
    if (!codes.has(code)) codes.set(code, [])
    codes.get(code).push({ validFrom: period.from, validTo: period.to, description: cells[i + 2], search: fold(cells[i + 2]), data: { ncms, segment: code.slice(0, 2), segmentName: segments.get(code.slice(0, 2)) ?? null } })
  }
  const rows = []
  for (const [code, all] of codes) {
    const vs = []
    for (const v of all.sort((a, b) => (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0))) {
      const p = vs.at(-1)
      if (p && p.validFrom === v.validFrom) { vs[vs.length - 1] = p.validTo && !v.validTo ? v : p; continue }
      if (p && (!p.validTo || p.validTo >= v.validFrom)) p.validTo = addDays(v.validFrom, -1)
      vs.push(v)
    }
    const now = vs.find((v) => v.validFrom <= today && (!v.validTo || v.validTo >= today)), past = vs.filter((v) => v.validTo && v.validTo < today)
    if (now) { const { validTo, ...cur } = now; rows.push({ code, ...cur, past }) } else if (past.length) rows.push({ code, ended: true, past })
  }
  return rows
}

export function parseCnae(buf) {
  const j = json(buf)
  if (!Array.isArray(j)) throw new Error('Formato da tabela CNAE não reconhecido.')
  return j.map((x) => {
    const g = x.classe?.grupo, division = g?.divisao?.descricao, section = g?.divisao?.secao?.descricao
    return { code: digits(x.id), description: plain(x.descricao), search: fold([section, division, g?.descricao, x.classe?.descricao, x.descricao].filter(Boolean).join(' ')),
      data: { class: x.classe?.descricao ?? null, division: division ?? null, section: section ?? null } }
  }).filter((r) => r.code.length === 7)
}

/** minRows: abaixo disso o arquivo veio incompleto ou mudou de formato, e a carga é recusada. */
export const SOURCES = {
  ncm: { label: 'NCM', owner: 'Siscomex', page: 'https://portalunico.siscomex.gov.br/classif/', minRows: 12000, parse: parseNcm, accept: '.json',
    urls: ['https://portalunico.siscomex.gov.br/classif/api/publico/nomenclatura/download/json?perfil=PUBLICO', 'https://brasilapi.com.br/api/ncm/v1'] },
  tipi: { label: 'TIPI', owner: 'Receita Federal', page: 'https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/legislacao/documentos-e-arquivos/tipi.xlsx/view', minRows: 8000, parse: parseTipi, accept: '.xlsx',
    urls: ['https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/legislacao/documentos-e-arquivos/tipi.xlsx/@@download/file'] },
  cest: { label: 'CEST', owner: 'Confaz', historySince: CEST_START, page: 'https://www.confaz.fazenda.gov.br/legislacao/convenios/2018/CV142_18', minRows: 700, parse: parseCest, accept: '.html,.htm',
    urls: ['https://www.confaz.fazenda.gov.br/legislacao/convenios/2018/CV142_18'] },
  cnae: { label: 'CNAE', owner: 'IBGE', page: 'https://servicodados.ibge.gov.br/api/docs/CNAE', minRows: 1200, parse: parseCnae, accept: '.json',
    urls: ['https://servicodados.ibge.gov.br/api/v2/cnae/subclasses'] },
}

const MAX_FILE = 30 * 1024 * 1024
/** Baixa de URL fixa do código. Só segue redirecionamento https dentro do mesmo host. */
export async function download(url, { fetchImpl = fetch, timeoutMs = 90_000 } = {}) {
  const host = new URL(url).host, signal = AbortSignal.timeout(timeoutMs)
  for (let hop = 0; hop < 5; hop++) {
    const r = await fetchImpl(url, { redirect: 'manual', signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; tabela-fiscal/1.0)', Accept: '*/*' } })
    if (r.status >= 300 && r.status < 400) {
      const next = new URL(r.headers.get('location') ?? '', url)
      if (next.protocol !== 'https:' || next.host !== host) throw new Error('A fonte redirecionou para outro endereço.')
      await r.body?.cancel(); url = next.href; continue
    }
    if (!r.ok) throw new Error(`A fonte respondeu HTTP ${r.status}.`)
    const parts = []; let size = 0
    for await (const c of r.body) { size += c.length; if (size > MAX_FILE) throw new Error('Arquivo maior que o esperado.'); parts.push(c) }
    return Buffer.concat(parts)
  }
  throw new Error('Redirecionamentos demais na fonte.')
}
