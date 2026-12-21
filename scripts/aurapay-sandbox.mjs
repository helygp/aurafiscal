#!/usr/bin/env node
/**
 * scripts/aurapay-sandbox.mjs — ponta a ponta "assinatura paga no AuraPay ⇒ NFS-e da AuraWorx" contra o SANDBOX REAL da Spedy.
 *
 * Sobe o AuraFiscal inteiro em memória (mesmo buildApp do container), cadastra a empresa emissora com a chave do sandbox,
 * manda um webhook `subscription.activated` ASSINADO como o AuraPay manda e acompanha a nota até o desfecho.
 * O AuraPay não é chamado: o cliente (tomador) é fictício e vem de um cliente falso do AuraPay.
 *
 *   SPEDY_API_KEY=… node scripts/aurapay-sandbox.mjs [config-nfse.json]
 *
 * config-nfse.json (opcional) = company.config.nfse da emissora (item LC 116, códigos municipal/nacional, ISS).
 * Só fala com o sandbox; a chave vem só do ambiente e nunca é impressa.
 */
import fs from 'node:fs'
import crypto from 'node:crypto'
import { buildApp } from '../src/server.js'
import { signServiceToken, deriveTenantSecret } from '../src/auth.js'
import { signAuraPay } from '../src/integrations/aurapay.js'

const apiKey = process.env.SPEDY_API_KEY
if (!apiKey) { console.error('Defina SPEDY_API_KEY (chave do SANDBOX).'); process.exit(2) }
const EMITTER_CNPJ = process.env.EMITTER_CNPJ ?? '69677407000154'
const nfse = process.argv[2] ? JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  : { federalServiceCode: '1.07', cityServiceCode: '107', nationalTaxationCode: '010701', taxationType: 'taxationInMunicipality', issRate: 2 }

const MASTER = crypto.randomBytes(24).toString('hex'), AP_SECRET = crypto.randomBytes(24).toString('hex')
const tenant = 'auraworx'
const customer = { id: 'cus_teste', name: 'Tomador Ficticio Assinatura', email: 'tomador@example.com', document: '11222333000181', metadata: {} }
const { app, service } = await buildApp({
  NODE_ENV: 'development', AURAFISCAL_REPO: 'memory', AURAFISCAL_SERVICE_SECRET: MASTER, AURAFISCAL_VAULT_KEY: crypto.randomBytes(24).toString('hex'),
  AURAFISCAL_ENABLE_MOCK: 'false', AURAPAY_WEBHOOK_SECRETS: AP_SECRET, AURAPAY_BILLING_TENANT: tenant, AURAPAY_BILLING_CNPJ: EMITTER_CNPJ,
  AURAPAY_PRODUCT_NAMES: JSON.stringify({ auraself: 'AuraSelf' }),
}, { aurapayClient: { async getCustomer(id) { return id === customer.id ? customer : null } } })
const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
const base = `http://127.0.0.1:${server.address().port}`
const token = await signServiceToken({ tenantSlug: tenant, secret: deriveTenantSecret(MASTER, tenant) })
const api = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  return { status: r.status, json: await r.json().catch(() => null) }
}
const out = (o) => console.log(JSON.stringify(o, null, 2))
try {
  const co = await api('POST', '/v1/companies', { cnpj: EMITTER_CNPJ, legalName: 'AuraWorx Servicos Inteligentes', taxRegime: 'simples', provider: 'spedy', environment: 'sandbox',
    providerApiKey: apiKey, address: { street: '-', number: 'S/N', district: '-', city: 'Franca', state: 'SP', zip: '14400000', cityIbge: '3516200' }, config: { nfse } })
  if (co.status !== 201) { out({ step: 'company', ...co }); process.exit(1) }

  const now = new Date(), end = new Date(now); end.setMonth(end.getMonth() + 1)
  const event = { event_id: crypto.randomUUID(), event_type: 'subscription.activated', product_code: 'auraself', division: 'aura', occurred_at: now.toISOString(),
    data: { snapshot: { subscription_id: `sub_teste_${now.getTime()}`, customer_id: customer.id, product_code: 'auraself', plan_code: 'starter_monthly', state: 'active',
      interval: 'month', amount_cents: 1000, current_period_start: now.toISOString(), current_period_end: end.toISOString() } } }
  const raw = Buffer.from(JSON.stringify(event))
  const wh = await fetch(`${base}/v1/integrations/aurapay/webhook`, { method: 'POST', body: raw, headers: { 'Content-Type': 'application/json', 'X-AuraPay-Event': event.event_type, 'X-AuraPay-Signature': signAuraPay(raw, AP_SECRET) } })
  const whJson = await wh.json()
  out({ step: 'webhook', status: wh.status, ...whJson })
  if (!whJson.invoiceId) process.exit(1)

  let inv
  for (let i = 0; i < 24; i++) {
    inv = (await api('POST', `/v1/invoices/${whJson.invoiceId}/refresh`)).json
    if (inv?.status && inv.status !== 'processing') break
    await new Promise((r) => setTimeout(r, 5000))
  }
  out({ step: 'final', status: inv?.status, number: inv?.number, series: inv?.series, providerStatus: inv?.providerStatus, error: inv?.error, total: inv?.total, orderId: inv?.orderId })
  if (inv?.status === 'authorized' && process.env.PDF_OUT) {
    const f = await service.document(tenant, whJson.invoiceId, 'pdf')
    fs.writeFileSync(process.env.PDF_OUT, f.buffer); out({ step: 'pdf', file: process.env.PDF_OUT, bytes: f.buffer.length })
  }
} finally { service.stopReconciler(); server.close() }
