#!/usr/bin/env node
/**
 * scripts/spedy-sandbox.mjs — fumaça CONTRA O SANDBOX REAL da Spedy, usando o MESMO gateway do serviço
 * (src/gateways/spedy.js). Serve para validar os pontos "VALIDAR NO SANDBOX" antes de ligar o AuraFiscal.
 *
 * Só fala com o sandbox (https://sandbox-api.spedy.com.br/v1): a URL de produção não é aceita aqui.
 * A chave vem SÓ de variável de ambiente (SPEDY_API_KEY) — nunca de argumento — e nunca é impressa.
 *
 *   SPEDY_API_KEY=… node scripts/spedy-sandbox.mjs account              # empresas, certificados e configuração de NFS-e
 *   SPEDY_API_KEY=… node scripts/spedy-sandbox.mjs city 3516200          # provedor de NFS-e do município (IBGE)
 *   SPEDY_API_KEY=… node scripts/spedy-sandbox.mjs emit-nfse nota.json   # emite NFS-e (payload canônico do AuraFiscal) e acompanha
 *   SPEDY_API_KEY=… node scripts/spedy-sandbox.mjs status <id>           # consulta NFS-e pelo id da Spedy
 *   SPEDY_API_KEY=… node scripts/spedy-sandbox.mjs cancel <id> "motivo com 15+ caracteres"
 */
import fs from 'node:fs'
import crypto from 'node:crypto'
import { createSpedyGateway } from '../src/gateways/spedy.js'
import { createLimiter } from '../src/limiter.js'
import { registerSecret } from '../src/log.js'
import { validateServiceInvoicePayload } from '../src/validate.js'

const SANDBOX = 'https://sandbox-api.spedy.com.br/v1'
const apiKey = process.env.SPEDY_API_KEY
if (!apiKey) { console.error('Defina SPEDY_API_KEY (chave do SANDBOX).'); process.exit(2) }
registerSecret(apiKey)
const base = (process.env.SPEDY_BASE_URL_SANDBOX ?? SANDBOX).replace(/\/+$/, '')
if (/\/\/api\.spedy\.com\.br/.test(base)) { console.error('Este script não fala com produção.'); process.exit(2) }

const limiter = createLimiter({ perSecond: 5, perMinute: 60 })
const gw = createSpedyGateway({ baseUrls: { sandbox: base }, limiter })
const ctxOf = (company) => ({ environment: 'sandbox', secrets: { apiKey }, company: { id: company?.id ?? 'sandbox', config: company?.config ?? {} } })
const out = (o) => console.log(JSON.stringify(o, null, 2))

async function get(path) {
  const r = await fetch(`${base}${path}`, { headers: { Accept: 'application/json', 'X-Api-Key': apiKey }, signal: AbortSignal.timeout(20_000) })
  const text = await r.text(); let json = null; try { json = JSON.parse(text) } catch { /* */ }
  return { status: r.status, json: json ?? text.slice(0, 500) }
}
const listOf = (j) => (Array.isArray(j) ? j : j?.items ?? j?.data ?? [])

const [cmd, a1, a2] = process.argv.slice(2)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (cmd === 'account') {
  const c = await get('/companies?pageSize=50')
  if (c.status !== 200) { out({ step: 'companies', ...c }); process.exit(1) }
  for (const co of listOf(c.json)) {
    const certs = await get(`/companies/${co.id}/certificates`)
    const settings = await get(`/companies/${co.id}/settings`)
    const nfse = settings.json?.serviceInvoice ?? null
    out({ id: co.id, name: co.name, cnpj: co.federalTaxNumber, taxRegime: co.taxRegime, city: co.address?.city,
      certificates: listOf(certs.json).map((x) => ({ id: x.id, holder: x.holderFederalTaxNumber, expirationAt: x.expirationAt, isDefault: x.isDefault, isActive: x.isActive })),
      serviceInvoice: nfse && { environmentType: nfse.environmentType, series: nfse.series, nextNumber: nfse.nextNumber, nextBatchNumber: nfse.nextBatchNumber, issueType: nfse.issueType } })
  }
} else if (cmd === 'city') {
  out(await get(`/service-invoices/cities/${encodeURIComponent(a1)}/settings`))
} else if (cmd === 'emit-nfse') {
  const input = JSON.parse(fs.readFileSync(a1, 'utf8'))
  const c = await get('/companies?pageSize=50')
  const co = listOf(c.json)[0]
  if (!co) { out({ error: 'Nenhuma empresa na conta sandbox', companies: c }); process.exit(1) }
  const company = { id: co.id, cnpj: String(co.federalTaxNumber ?? '').replace(/\D/g, ''), legalName: co.name, taxRegime: process.env.TAX_REGIME ?? 'simples', config: input.companyConfig ?? {} }
  const v = validateServiceInvoicePayload(input.payload ?? input, company)
  if (!v.ok) { out({ problems: v.problems }); process.exit(1) }
  const invoiceId = crypto.randomUUID()
  const ctx = ctxOf(company)
  console.error('corpo enviado:'); console.error(JSON.stringify(gw.buildServiceBody(ctx, { ...v.payload, invoiceId }), null, 2))
  let r = await gw.emit(ctx, { ...v.payload, invoiceId })
  out({ step: 'emit', invoiceId, result: r })
  const inv = { id: invoiceId, externalId: r.externalId, status: r.status, payload: v.payload }
  for (let i = 0; i < 12 && r.status === 'processing'; i++) {
    await sleep(5000)
    r = inv.externalId ? await gw.refresh(ctx, inv) : await gw.find(ctx, inv)
    if (r.externalId) inv.externalId = r.externalId
    out({ step: `poll ${i + 1}`, result: r })
  }
} else if (cmd === 'status') {
  out(await gw.refresh(ctxOf(), { id: 'x', externalId: a1, status: 'processing', payload: { model: 'nfse' } }))
} else if (cmd === 'cancel') {
  out(await gw.cancel(ctxOf(), { id: 'x', externalId: a1, payload: { model: 'nfse' } }, a2))
} else {
  console.error('uso: account | city <ibge> | emit-nfse <arquivo.json> | status <id> | cancel <id> "<motivo>"'); process.exit(2)
}
