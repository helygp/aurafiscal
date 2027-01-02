/**
 * spedy-sim.mjs — servidor HTTP LOCAL que simula a API do Spedy (nenhuma chamada à rede real).
 * Registra toda requisição (sim.requests) para os testes conferirem payloads, e permite injetar falhas (sim.intercept).
 */
import http from 'node:http'
import crypto from 'node:crypto'

export async function startSpedySim({ keys = ['spedy-key-A-123456', 'spedy-key-B-123456'] } = {}) {
  const sim = {
    invoices: new Map(), requests: [], keys: new Set(keys),
    emitStatus: 'enqueued',      // status devolvido no POST
    cancelSync: false,           // true: DELETE já devolve canceled
    intercept: null,             // (req) => { status, body?, headers? } | undefined — roda ANTES do tratamento normal
    docMode: 'direct',           // direct | link-private | link-http | redirect-private
    companyCnpj: '11222333000181',
    settings: { general: { decimalPrecision: 2 }, productInvoice: { series: '1' }, consumerInvoice: null },
    url: '', close: null,
    byIntegration: (id) => [...sim.invoices.values()].find((i) => i.integrationId === id),
    setStatus(id, status, extra = {}) { const i = sim.invoices.get(id); Object.assign(i, { status }, extra); return i },
    reset() { sim.requests.length = 0; sim.intercept = null },
  }

  const send = (res, status, body, headers = {}) => {
    const buf = body == null ? '' : Buffer.isBuffer(body) ? body : typeof body === 'string' ? body : JSON.stringify(body)
    res.writeHead(status, { 'Content-Type': Buffer.isBuffer(body) ? (headers['Content-Type'] ?? 'application/octet-stream') : 'application/json', ...headers })
    res.end(buf)
  }

  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = null; try { body = raw ? JSON.parse(raw) : null } catch { /* */ }
    const u = new URL(req.url, 'http://x')
    const path = u.pathname.replace(/^\/v1/, '')
    const entry = { method: req.method, path, query: Object.fromEntries(u.searchParams), headers: req.headers, body }
    sim.requests.push(entry)

    const forced = sim.intercept?.(entry)
    if (forced) return send(res, forced.status, forced.body ?? {}, forced.headers)
    if (!sim.keys.has(String(req.headers['x-api-key']))) return send(res, 403, { message: 'Chave de API inválida' })

    let m
    const res2 = path.match(/^\/(product-invoices|consumer-invoices|service-invoices)(.*)$/)
    const kindModel = { 'service-invoices': 'serviceInvoice', 'consumer-invoices': 'consumerInvoice' }[res2?.[1]] ?? 'productInvoice'
    const rpath = res2 ? '/product-invoices' + res2[2] : path   // as duas famílias têm as mesmas rotas no simulador
    if (req.method === 'POST' && rpath === '/product-invoices') {
      if (!body?.integrationId) return send(res, 400, { message: 'integrationId obrigatório (teste)' })
      if (kindModel === 'serviceInvoice' && (!body.description || !body.total)) return send(res, 400, { message: 'description e total são obrigatórios (teste)' })
      let inv = sim.byIntegration(body.integrationId)   // reusar o integrationId ATUALIZA a nota (como o Spedy)
      if (!inv) {
        const n = sim.invoices.size + 1
        inv = { id: crypto.randomUUID(), integrationId: body.integrationId, status: sim.emitStatus, number: n, ...(kindModel === 'productInvoice' ? { series: '1' } : {}), accessKey: ('35' + '0'.repeat(41) + n).slice(0, 44),
          authorization: { date: new Date().toISOString(), protocol: `PROTO${n}` }, processingDetail: { status: 'success', message: 'ok' },
          company: { federalTaxNumber: sim.companyCnpj }, model: kindModel, environmentType: 'sandbox', requestBody: body }
        sim.invoices.set(inv.id, inv)
      }
      return send(res, 200, publicView(inv))
    }
    if (req.method === 'GET' && rpath === '/product-invoices') {
      const want = u.searchParams.get('integrationId')
      const items = [...sim.invoices.values()].filter((i) => i.model === kindModel).filter((i) => !want || sim.listIgnoresFilter || i.integrationId === want).map(publicView)
      return send(res, 200, { items, totalCount: items.length, hasNext: false, pageSize: 100, pageCount: 1 })
    }
    if ((m = rpath.match(/^\/product-invoices\/([^/]+)$/))) {
      const inv = sim.invoices.get(m[1]); if (!inv || inv.model !== kindModel) return send(res, 404, { message: 'não encontrada' })
      if (req.method === 'GET') return send(res, 200, publicView(inv))
      if (req.method === 'DELETE') {
        if (!body || typeof body.reason !== 'string' || !body.reason || Object.keys(body).some((k) => k !== 'reason')) return send(res, 400, { message: 'reason é obrigatório e é o único campo aceito' })
        inv.cancellation = { reason: body.reason }
        if (sim.cancelSync) inv.status = 'canceled'
        return send(res, 200, publicView(inv))
      }
    }
    if ((m = rpath.match(/^\/product-invoices\/([^/]+)\/corrections$/)) && req.method === 'POST' && kindModel === 'productInvoice') {
      if (typeof body?.letter !== 'string' || body.letter.length < 15) return send(res, 400, { message: 'letter de 15 a 1000 caracteres' })
      return send(res, 200, { eventId: crypto.randomUUID() })
    }
    if ((m = rpath.match(/^\/product-invoices\/([^/]+)\/(pdf|xml)$/)) && req.method === 'GET') {
      const kind = m[2]
      if (sim.docMode === 'link-private') return send(res, 200, { uri: 'https://169.254.169.254/latest/meta-data/' })
      if (sim.docMode === 'link-http') return send(res, 200, { uri: 'http://files.example.com/x.pdf' })
      if (sim.docMode === 'link-localhost') return send(res, 200, { uri: 'https://localhost/x.pdf' })
      if (sim.docMode === 'redirect-private') return send(res, 302, '', { Location: 'https://10.0.0.5/secret.pdf' })
      if (sim.docMode === 'link-public') return send(res, 200, { uri: 'https://files.example.com/nfe.' + kind })
      return kind === 'pdf' ? send(res, 200, Buffer.from('%PDF-1.4 teste'), { 'Content-Type': 'application/pdf' }) : send(res, 200, Buffer.from('<nfe/>'), { 'Content-Type': 'application/xml' })
    }
    if (req.method === 'GET' && path === '/companies') return send(res, 200, { items: [{ id: 'outra', federalTaxNumber: '00000000000191' }, { id: 'co-1', federalTaxNumber: sim.companyCnpj }], hasNext: false })
    if (path === '/companies/co-1/settings' && req.method === 'GET') return send(res, 200, sim.settings)
    if (path === '/companies/co-1/settings' && req.method === 'PUT') { sim.settings = body; return send(res, 200, body) }
    if (path === '/companies/co-1/certificates' && req.method === 'POST') { sim.certUpload = raw; return send(res, 200, { id: 'cert-1', expirationAt: '2027-12-01T00:00:00Z' }) }
    send(res, 404, { message: 'rota desconhecida no simulador' })
  })

  function publicView(i) { const { requestBody, ...rest } = i; return rest }

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  sim.url = `http://127.0.0.1:${server.address().port}/v1`
  sim.close = () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)) }
  return sim
}
