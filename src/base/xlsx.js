/**
 * xlsx.js — leitor mínimo de planilha .xlsx (só valores da 1ª aba, como matriz de textos). Sem dependência externa: a TIPI é a
 * única planilha que lemos. Limites de tamanho protegem contra arquivo malicioso (zip bomb).
 */
import zlib from 'node:zlib'

const MAX_ENTRY = 80 * 1024 * 1024
function unzip(buf) {
  let e = buf.length - 22
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--
  if (e < 0) throw new Error('Arquivo .xlsx inválido.')
  const files = new Map()
  let p = buf.readUInt32LE(e + 16)
  for (let i = 0, n = buf.readUInt16LE(e + 10); i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Arquivo .xlsx corrompido.')
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), nl = buf.readUInt16LE(p + 28)
    const off = buf.readUInt32LE(p + 42), name = buf.toString('utf8', p + 46, p + 46 + nl)
    files.set(name, () => {
      const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28)
      const raw = buf.subarray(start, start + csize)
      if (method === 0) return raw.toString('utf8')
      if (method !== 8) throw new Error('Compressão não suportada no .xlsx.')
      return zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY }).toString('utf8')
    })
    p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32)
  }
  return files
}
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const cp = (n) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '')
const unxml = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (m, h, d, n) => (h ? cp(parseInt(h, 16)) : d ? cp(Number(d)) : ENT[n] ?? m))
// <rPh> é guia fonética, não faz parte do texto
const texts = (xml) => [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unxml(m[1])).join('')
const colIndex = (ref) => [...ref.replace(/\d+/g, '')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1

export function readXlsx(buf) {
  const files = unzip(buf)
  const shared = files.has('xl/sharedStrings.xml') ? [...files.get('xl/sharedStrings.xml')().matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>|<si\s*\/>/g)].map((m) => texts(m[1] ?? '')) : []
  const sheet = [...files.keys()].filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => a.length - b.length || a.localeCompare(b))[0]
  if (!sheet) throw new Error('O .xlsx não tem planilha.')
  const rows = []
  for (const r of files.get(sheet)().matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const row = []
    for (const c of (r[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /\br="([A-Z]+\d+)"/.exec(c[1])?.[1], type = /\bt="(\w+)"/.exec(c[1])?.[1], body = c[2] ?? ''
      const v = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body)?.[1]
      row[ref ? colIndex(ref) : row.length] = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? texts(body) : v == null ? '' : unxml(v)
    }
    rows.push(Array.from(row, (x) => x ?? ''))
  }
  return rows
}
