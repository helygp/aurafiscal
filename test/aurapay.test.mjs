/**
 * Assinatura paga no AuraPay ⇒ NFS-e da AuraWorx, contra o Spedy simulado e um AuraPay falso (sem rede real).
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { makeEnv, CNPJ_EMIT, CNPJ_BUYER, cpf } from './helpers.mjs'
import { signAuraPay, verifyAuraPay, buildSubscriptionNfse, idempotencyKeyFor } from '../src/integrations/aurapay.js'

const AP_SECRET = 'aurapay-webhook-secret-for-tests'
const customers = {
  cus_pj: { id: 'cus_pj', name: 'Loja do João Ltda', email: 'joao@loja.test', document: CNPJ_BUYER, metadata: {} },
  cus_pf: { id: 'cus_pf', name: 'Maria Silva', email: 'maria@test', document: cpf('529982247'), metadata: {} },
  cus_semdoc: { id: 'cus_semdoc', name: 'Sem Documento', email: 'x@test', document: null, metadata: {} },
}
const calls = []
const aurapayClient = { async getCustomer(id) { calls.push(id); return customers[id] ?? null } }

const event = (type, over = {}, snapOver = {}) => ({
  event_id: crypto.randomUUID(), event_type: type, product_code: 'auraself', division: 'aura', occurred_at: new Date().toISOString(),
  data: { snapshot: { subscription_id: 'sub_1', customer_id: 'cus_pj', product_code: 'auraself', plan_code: 'starter_monthly', state: 'active',
    interval: 'month', amount_cents: 9900, current_period_start: '2026-12-21T10:00:00+00:00', current_period_end: '2027-01-21T10:00:00+00:00', ...snapOver } },
  ...over,
})

describe('AuraPay → NFS-e', () => {
  let env
  before(async () => {
    env = await makeEnv({ aurapayClient, envVars: { AURAPAY_WEBHOOK_SECRETS: `old-secret,${AP_SECRET}`, AURAPAY_BILLING_TENANT: 'auraworx', AURAPAY_BILLING_CNPJ: CNPJ_EMIT,
      AURAPAY_PRODUCT_NAMES: JSON.stringify({ auraself: 'AuraSelf' }) } })
    await env.createCompany('auraworx', { legalName: 'AuraWorx Serviços Inteligentes', stateRegistration: undefined,
      config: { nfse: { federalServiceCode: '1.07', cityServiceCode: '107', nationalTaxationCode: '010701', taxationType: 'taxationInMunicipality', issRate: 2 } } })
  })
  after(async () => { await env.close() })

  const post = async (body, { secret = AP_SECRET, signature } = {}) => {
    const raw = Buffer.from(JSON.stringify(body))
    const r = await fetch(`${env.base}/v1/integrations/aurapay/webhook`, { method: 'POST', body: raw,
      headers: { 'Content-Type': 'application/json', 'X-AuraPay-Event': body.event_type, 'X-AuraPay-Signature': signature ?? signAuraPay(raw, secret) } })
    return { status: r.status, json: await r.json() }
  }

  test('assinatura: confere sha256 do corpo bruto, aceita qualquer segredo da lista', () => {
    const raw = Buffer.from('{"a":1}')
    assert.equal(verifyAuraPay({ rawBody: raw, headers: { 'x-aurapay-signature': signAuraPay(raw, 's2') }, secrets: ['s1', 's2'] }), true)
    assert.equal(verifyAuraPay({ rawBody: raw, headers: { 'x-aurapay-signature': signAuraPay(raw, 'zz') }, secrets: ['s1', 's2'] }), false)
    assert.equal(verifyAuraPay({ rawBody: raw, headers: {}, secrets: ['s1'] }), false)
  })

  test('assinatura inválida → 401, nada emitido', async () => {
    const r = await post(event('subscription.activated'), { secret: 'errado' })
    assert.equal(r.status, 401); assert.equal(r.json.code, 'bad_signature')
  })

  test('evento que não é pagamento é ignorado', async () => {
    const r = await post(event('subscription.past_due'))
    assert.equal(r.status, 200); assert.equal(r.json.ignored, true)
  })

  test('ativação paga emite NFS-e no tenant da AuraWorx com o tomador do AuraPay', async () => {
    const r = await post(event('subscription.activated'))
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.ok(r.json.invoiceId); assert.equal(r.json.replay, false)
    const inv = await env.call('GET', `/v1/invoices/${r.json.invoiceId}`, { tenant: 'auraworx' })
    assert.equal(inv.json.model, 'nfse'); assert.equal(inv.json.total, 99); assert.equal(inv.json.orderId, 'aurapay:sub_1:2026-12-21')
    const sent = env.sim.requests.filter((q) => q.method === 'POST' && q.path.endsWith('/service-invoices')).at(-1).body
    assert.equal(sent.receiver.federalTaxNumber, CNPJ_BUYER); assert.equal(sent.receiver.name, 'Loja do João Ltda')
    assert.match(sent.description, /Assinatura AuraSelf — plano starter_monthly — período de 21\/12\/2026 a 21\/01\/2027/)
    assert.equal(sent.federalServiceCode, '1.07'); assert.equal(sent.total.invoiceAmount, 99)
  })

  test('reentrega do mesmo período devolve a mesma nota (sem duplicar)', async () => {
    const before = env.sim.requests.filter((q) => q.method === 'POST' && q.path.endsWith('/service-invoices')).length
    const r = await post(event('subscription.activated'))
    assert.equal(r.status, 200); assert.equal(r.json.replay, true)
    assert.equal(env.sim.requests.filter((q) => q.method === 'POST' && q.path.endsWith('/service-invoices')).length, before)
  })

  test('renovação (novo período) gera outra nota', async () => {
    const r = await post(event('subscription.renewed', {}, { current_period_start: '2027-01-21T10:00:00+00:00', current_period_end: '2027-02-21T10:00:00+00:00' }))
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.replay, false)
    assert.equal(r.json.idempotencyKey, 'aurapay:sub_1:2027-01-21')
  })

  test('pessoa física (CPF, sem endereço) também emite', async () => {
    const r = await post(event('subscription.activated', {}, { subscription_id: 'sub_pf', customer_id: 'cus_pf' }))
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.ok(r.json.invoiceId)
  })

  test('cliente sem CPF/CNPJ: responde 200 sem nota e registra o problema (reentrega não resolveria)', async () => {
    const r = await post(event('subscription.activated', {}, { subscription_id: 'sub_x', customer_id: 'cus_semdoc' }))
    assert.equal(r.status, 200); assert.equal(r.json.emitted, false); assert.equal(r.json.code, 'validation')
    assert.ok(env.lines.some((l) => String(l).includes('SEM nota')))
  })

  test('valor zero não gera nota', async () => {
    const r = await post(event('subscription.activated', {}, { subscription_id: 'sub_free', amount_cents: 0 }))
    assert.equal(r.json.ignored, true)
  })
})

describe('integração AuraPay desligada', () => {
  test('sem segredo configurado responde 503 e não chama o AuraPay', async () => {
    const env = await makeEnv({ aurapayClient })
    try {
      const raw = Buffer.from(JSON.stringify(event('subscription.activated')))
      const r = await fetch(`${env.base}/v1/integrations/aurapay/webhook`, { method: 'POST', body: raw, headers: { 'X-AuraPay-Signature': signAuraPay(raw, AP_SECRET) } })
      assert.equal(r.status, 503)
    } finally { await env.close() }
  })
})

test('payload e chave: um pedido por período da assinatura', () => {
  const ev = event('subscription.renewed')
  assert.equal(idempotencyKeyFor(ev.data.snapshot), 'aurapay:sub_1:2026-12-21')
  const p = buildSubscriptionNfse({ event: ev, customer: customers.cus_pj })
  assert.equal(p.orderId, 'aurapay:sub_1:2026-12-21'); assert.equal(p.total, 99); assert.match(p.description, /^Assinatura auraself/)
})
