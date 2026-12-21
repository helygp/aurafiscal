/**
 * safe-fetch.js — download de documentos (PDF/XML) do provedor, endurecido contra SSRF (evolução do fetchFile do ERP, #360).
 *
 * Modelo de ameaça: o provedor (ou quem se passa por ele) responde com um link/redirect para um destino interno
 * (metadata da cloud, rede Docker, localhost) e o serviço baixaria por nós. Defesas:
 *  1. o PRIMEIRO salto vai à URL base configurada do provedor (origem confiável, vem de env, não de resposta);
 *  2. todo salto seguinte (redirect ou link em JSON) exige https, porta 443, sem credenciais na URL, no máx. 2 saltos;
 *  3. host: nome com ponto e fora de sufixos internos, IP literal público, ou nome que resolve SÓ para IPs públicos;
 *  4. a conexão dos saltos não confiáveis usa um `lookup` que valida o IP NO MOMENTO de conectar (fecha o DNS rebinding,
 *     resíduo do ERP) e NÃO envia credenciais do tenant;
 *  5. tamanho máximo (10 MB) checado durante o download; tempo limite; sem seguir redirect automático.
 */
import net from 'node:net'
import dns from 'node:dns'
import https from 'node:https'
import { sanitizeMessage } from './log.js'

export const MAX_DOC = 10 * 1024 * 1024
const TIMEOUT_MS = 20_000
const MAX_HOPS = 2
const refuse = (msg = 'O provedor não devolveu o arquivo.') => Object.assign(new Error(msg), { status: 502 })

/** IP que nunca pode ser destino de um download feito a pedido do provedor. */
export function isPrivateIp(ip) {
  const v = net.isIP(ip)
  if (v === 4) {
    const [a, b, c] = ip.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19))
  }
  if (v === 6) {
    const x = ip.toLowerCase()
    const m = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) return isPrivateIp(m[1])
    return x === '::' || x === '::1' || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || x.startsWith('ff') || x.startsWith('64:ff9b:') || x.startsWith('2001:db8')
  }
  return true   // não é IP válido: trata como inseguro
}

/** Exige host público. `resolve` é injetável (testes): (hostname) => Promise<[{address}]>. */
export async function assertPublicHost(hostname, resolve = (h) => dns.promises.lookup(h, { all: true, verbatim: true })) {
  const h = String(hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!h) throw refuse()
  if (net.isIP(h)) { if (isPrivateIp(h)) throw refuse(); return }
  if (!h.includes('.') || /\.(local|localhost|internal|lan|home|corp|intranet)$/.test(h)) throw refuse()
  let addrs
  try { addrs = await resolve(h) } catch { throw refuse() }
  if (!addrs?.length || addrs.some((a) => isPrivateIp(a.address))) throw refuse()
}

/** `lookup` para net.connect: resolve e RECUSA se algum endereço for privado (valida no instante da conexão). */
export function guardedLookup(resolve = (h) => dns.promises.lookup(h, { all: true, verbatim: true })) {
  return (hostname, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {} }
    resolve(hostname).then((addrs) => {
      if (!addrs?.length || addrs.some((a) => isPrivateIp(a.address))) return cb(Object.assign(new Error('destino não permitido'), { code: 'EBLOCKED' }))
      if (opts?.all) return cb(null, addrs.map((a) => ({ address: a.address, family: a.family ?? net.isIP(a.address) })))
      cb(null, addrs[0].address, addrs[0].family ?? net.isIP(addrs[0].address))
    }, (e) => cb(e))
  }
}

/** GET https sem credenciais, com lookup guardado, limite de tamanho e tempo. Retorna { status, headers, body }. */
export function httpsGet(url, { lookup = guardedLookup(), timeoutMs = TIMEOUT_MS, maxBytes = MAX_DOC } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = https.request({ method: 'GET', protocol: 'https:', hostname: u.hostname.replace(/^\[|\]$/g, ''), port: 443, path: u.pathname + u.search,
      headers: { Accept: '*/*', 'User-Agent': 'aurafiscal' }, lookup, timeout: timeoutMs }, (res) => {
      const chunks = []; let n = 0
      res.on('data', (c) => { n += c.length; if (n > maxBytes) { req.destroy(Object.assign(new Error('Documento grande demais.'), { status: 502 })); return } chunks.push(c) })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('tempo esgotado')))
    req.on('error', reject)
    req.end()
  })
}

const nextUrl = (link, base) => {
  let u; try { u = new URL(String(link), base) } catch { throw refuse() }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) throw refuse()
  return u.href
}

/**
 * Baixa um arquivo do provedor.
 *  url            primeiro salto (URL da API do provedor, origem confiável = `trustedOrigin`)
 *  headers        credenciais — enviados SÓ no primeiro salto
 *  fetchImpl      fetch do primeiro salto (injetável)
 *  getUntrusted   (url) => { status, headers(get), body } dos saltos seguintes (injetável; padrão: httpsGet guardado)
 *  resolve        resolvedor de DNS injetável (pré-checagem do host)
 */
export async function safeDownload(url, { headers = {}, trustedOrigin, fetchImpl = fetch, getUntrusted, resolve, secrets } = {}) {
  const untrusted = getUntrusted ?? (async (u) => { const r = await httpsGet(u, { lookup: guardedLookup(resolve) }); return { status: r.status, header: (k) => r.headers[k], body: r.body } })
  const asResp = (r, body) => ({ status: r.status, header: (k) => r.headers.get(k), body })
  try {
    let cur = url, hops = 0, trusted = true, h = headers, got
    for (;;) {
      if (trusted) {
        if (!trustedOrigin || new URL(cur).origin !== new URL(trustedOrigin).origin) throw refuse()
        const r = await fetchImpl(cur, { headers: h, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
        const len = Number(r.headers.get('content-length') ?? 0)
        if (len > MAX_DOC) throw refuse('Documento grande demais.')
        got = asResp(r, r.status >= 300 && r.status < 400 ? Buffer.alloc(0) : Buffer.from(await r.arrayBuffer()))
      } else {
        await assertPublicHost(new URL(cur).hostname, resolve)
        got = await untrusted(cur)
      }
      if (got.status >= 300 && got.status < 400) {
        if (hops++ >= MAX_HOPS) throw refuse()
        cur = nextUrl(got.header('location'), cur); trusted = false; h = {}; continue
      }
      if (got.status < 200 || got.status >= 300) {
        throw Object.assign(new Error(got.status === 404 ? 'Documento ainda não disponível no provedor.' : `Provedor respondeu ${got.status}.`), { status: got.status === 404 ? 404 : 502 })
      }
      if (got.body.length > MAX_DOC) throw refuse('Documento grande demais.')
      const ct = String(got.header('content-type') ?? '')
      if (/json/i.test(ct)) {   // JSON com link (uri/url/link): segue como salto NÃO confiável
        if (hops++ >= MAX_HOPS) throw refuse()
        let j; try { j = JSON.parse(got.body.toString('utf8') || '{}') } catch { throw refuse() }
        const link = j.uri ?? j.url ?? j.link ?? j.pdf ?? j.xml
        if (typeof link !== 'string') throw refuse()
        cur = nextUrl(link, cur); trusted = false; h = {}; continue
      }
      return { buffer: got.body, contentType: ct }
    }
  } catch (e) {
    if (e.status) throw e
    throw Object.assign(new Error(sanitizeMessage(`Não consegui baixar o documento: ${e.message}`, secrets)), { status: 502 })
  }
}
