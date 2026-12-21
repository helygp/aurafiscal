/**
 * integrations/aurapay.js — assinatura paga no AuraPay ⇒ NFS-e da AuraWorx.
 *
 * O AuraPay manda webhook OUT (um registro por produto em aurapay.product_webhooks) com:
 *   headers: X-AuraPay-Signature: sha256=<hex HMAC-SHA256 do corpo bruto> · X-AuraPay-Event · X-AuraPay-Product · X-AuraPay-Delivery
 *   corpo:   { event_id, event_type, product_code, occurred_at, data: { snapshot: { subscription_id, customer_id, plan_code,
 *              state, amount_cents, current_period_start, current_period_end, ... } } }
 *
 * Só `subscription.activated` (1º pagamento) e `subscription.renewed` (renovação paga) geram nota. O AuraPay só dispara esses
 * dois depois do pagamento confirmado (mark_activated). Os demais eventos respondem 200 e são ignorados.
 *
 * Uma nota por período da assinatura: Idempotency-Key = aurapay:<subscription_id>:<início do período>. Reentrega do mesmo
 * evento (o AuraPay tenta 3 vezes) devolve a mesma nota em vez de emitir outra.
 *
 * O tomador vem de GET /v1/customers/:id do AuraPay (nome, e-mail, CPF/CNPJ). Os códigos do serviço (item LC 116, código
 * municipal/nacional, ISS) vêm de company.config.nfse da empresa emissora — o contador define lá, não aqui.
 */
import crypto from 'node:crypto'
import { HttpError } from '../service.js'
import { RateLimitError } from '../limiter.js'

export const BILLABLE_EVENTS = new Set(['subscription.activated', 'subscription.renewed'])

export function signAuraPay(body, secret) {
  return 'sha256=' + crypto.createHmac('sha256', String(secret)).update(Buffer.isBuffer(body) ? body : Buffer.from(String(body))).digest('hex')
}

export function verifyAuraPay({ rawBody, headers, secrets }) {
  const given = String(headers?.['x-aurapay-signature'] ?? '').trim()
  if (!given.startsWith('sha256=') || !Buffer.isBuffer(rawBody)) return false
  const g = Buffer.from(given)
  for (const s of secrets ?? []) {
    if (!s) continue
    const e = Buffer.from(signAuraPay(rawBody, s))
    if (e.length === g.length && crypto.timingSafeEqual(e, g)) return true
  }
  return false
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}/
const brDate = (iso) => (DAY_RE.test(String(iso ?? '')) ? String(iso).slice(0, 10).split('-').reverse().join('/') : null)

/** Cliente HTTP mínimo do AuraPay (só leitura do cliente). */
export function createAuraPayClient({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 10_000 }) {
  return {
    async getCustomer(id) {
      if (!baseUrl || !apiKey) throw new HttpError(500, 'AuraPay não configurado (AURAPAY_URL / AURAPAY_API_KEY).', { code: 'aurapay_not_configured' })
      const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/v1/customers/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
      if (res.status === 404) return null
      if (!res.ok) throw new HttpError(502, `AuraPay respondeu ${res.status} ao buscar o cliente.`, { code: 'aurapay_unavailable' })
      return res.json()
    },
  }
}

/** Monta o payload canônico de NFS-e a partir do snapshot da assinatura + cliente do AuraPay. */
export function buildSubscriptionNfse({ event, customer, productNames = {} }) {
  const s = event?.data?.snapshot ?? {}
  const product = productNames[s.product_code ?? event.product_code] ?? s.product_code ?? event.product_code
  const from = brDate(s.current_period_start), to = brDate(s.current_period_end)
  const period = from && to ? ` — período de ${from} a ${to}` : ''
  const md = customer?.metadata ?? {}
  const address = md.fiscal_address ?? md.address ?? undefined
  return {
    model: 'nfse',
    orderId: idempotencyKeyFor(s),   // um "pedido" por período: renovação não esbarra na nota viva do período anterior
    total: Number(s.amount_cents) / 100,
    description: `Assinatura ${product} — plano ${s.plan_code}${period}`.slice(0, 2000),
    sendEmailToCustomer: true,
    buyer: { name: customer?.name, document: customer?.document ?? '', email: customer?.email ?? undefined,
      ...(address && typeof address === 'object' ? { address } : {}) },
  }
}

export const idempotencyKeyFor = (snap) => `aurapay:${snap.subscription_id}:${String(snap.current_period_start ?? '').slice(0, 10) || 'sem-periodo'}`.slice(0, 128)

/**
 * @param cfg { secrets[], tenant, companyId, productNames, client }
 * @returns handler(rawBody, headers) → { status, body }
 */
export function createAuraPayBilling({ service, cfg, logger }) {
  const log = logger ?? { info() {}, warn() {}, error() {} }
  /** Empresa emissora: AURAPAY_BILLING_COMPANY_ID, ou a empresa do tenant com AURAPAY_BILLING_CNPJ. */
  async function resolveCompany() {
    if (!cfg.tenant || !(cfg.companyId || cfg.cnpj)) throw new HttpError(503, 'Empresa emissora não configurada (AURAPAY_BILLING_TENANT + AURAPAY_BILLING_COMPANY_ID ou AURAPAY_BILLING_CNPJ).', { code: 'aurapay_not_configured' })
    if (cfg.companyId) return cfg.companyId
    const cnpj = String(cfg.cnpj).replace(/\D/g, '')
    const c = (await service.listCompanies(cfg.tenant)).find((x) => x.cnpj === cnpj)
    if (!c) throw new HttpError(503, `Empresa ${cnpj} não cadastrada no tenant ${cfg.tenant}.`, { code: 'aurapay_not_configured' })
    return c.id
  }
  return async function handle({ rawBody, headers }) {
    if (!cfg?.secrets?.length) throw new HttpError(503, 'Integração AuraPay desligada (sem AURAPAY_WEBHOOK_SECRETS).', { code: 'aurapay_disabled' })
    if (!verifyAuraPay({ rawBody, headers, secrets: cfg.secrets })) throw new HttpError(401, 'Assinatura do AuraPay inválida.', { code: 'bad_signature' })
    let event
    try { event = JSON.parse(rawBody.toString('utf8')) } catch { throw new HttpError(400, 'JSON inválido.', { code: 'bad_json' }) }
    if (!BILLABLE_EVENTS.has(event?.event_type)) return { ignored: true, eventType: event?.event_type ?? null }
    const snap = event?.data?.snapshot ?? {}
    if (!snap.subscription_id || !snap.customer_id) throw new HttpError(422, 'Evento sem subscription_id/customer_id.', { code: 'bad_event' })
    if (!(Number(snap.amount_cents) > 0)) return { ignored: true, reason: 'valor zero', subscriptionId: snap.subscription_id }
    const companyId = await resolveCompany()

    const customer = await cfg.client.getCustomer(snap.customer_id)
    if (!customer) throw new HttpError(422, `Cliente ${snap.customer_id} não existe no AuraPay.`, { code: 'customer_not_found' })
    const payload = buildSubscriptionNfse({ event, customer, productNames: cfg.productNames })
    const key = idempotencyKeyFor(snap)
    try {
      const { invoice, replay } = await service.emit(cfg.tenant, { companyId, payload, idempotencyKey: key, createdBy: `aurapay:${event.event_type}` })
      log.info('aurapay: nfs-e da assinatura', { subscriptionId: snap.subscription_id, invoiceId: invoice.id, status: invoice.status, replay })
      return { invoiceId: invoice.id, status: invoice.status, replay, idempotencyKey: key }
    } catch (e) {
      // 422 (dado fiscal faltando, ex.: cliente sem CPF/CNPJ) não melhora com reentrega: registra e responde 200 para o AuraPay não insistir.
      if (e instanceof HttpError && e.status === 422) {
        log.error('aurapay: assinatura paga SEM nota (dados fiscais)', { subscriptionId: snap.subscription_id, customerId: snap.customer_id, problems: e.problems })
        return { emitted: false, code: e.code, problems: e.problems ?? [], subscriptionId: snap.subscription_id }
      }
      if (e instanceof RateLimitError) throw e   // 503 + Retry-After: o AuraPay tenta de novo
      throw e
    }
  }
}
