/**
 * repo/pg.js — repositório PostgreSQL (schema `aurafiscal`). Mesmo contrato do repo/memory.js.
 * REGRA: toda query de negócio leva `tenant_slug = $n`. Os métodos `sys*` (webhook, reconciliador) são os únicos que
 * leem sem tenant — e devolvem a linha com seu tenant para o chamador seguir com ele.
 * O host do banco vem de env (padrão: hostname `supabase-db`) — nunca IP fixo.
 */
import crypto from 'node:crypto'
import pg from 'pg'

const S = 'aurafiscal'
const conflict = (code, message) => Object.assign(new Error(message), { code })

/* ── mapeamento linha ⇄ objeto camelCase ── */
const num = (v) => (v == null ? v : Number(v))
export const toCompany = (r) => r && ({
  id: r.id, tenantSlug: r.tenant_slug, provider: r.provider, environment: r.environment, cnpj: r.cnpj, legalName: r.legal_name, tradeName: r.trade_name,
  taxRegime: r.tax_regime, stateRegistration: r.state_registration, email: r.email, address: r.address, config: r.config ?? {}, secretsEnc: r.secrets_enc,
  providerRef: r.provider_ref, productionEnabled: r.production_enabled, active: r.active, createdAt: r.created_at, updatedAt: r.updated_at,
})
const toAccount = (r) => r && ({ provider: r.provider, environment: r.environment, secretsEnc: r.secrets_enc, hint: r.hint, updatedBy: r.updated_by, updatedAt: r.updated_at })
export const toInvoice = (r) => r && ({
  id: r.id, tenantSlug: r.tenant_slug, companyId: r.company_id, idempotencyKey: r.idempotency_key, requestHash: r.request_hash, orderRef: r.order_ref,
  provider: r.provider, environment: r.environment, status: r.status, denied: r.denied, externalId: r.external_id, number: r.number, series: r.series,
  accessKey: r.access_key, protocol: r.protocol, total: num(r.total), payload: r.payload, providerStatus: r.provider_status, errorMessage: r.error_message,
  uncertain: r.uncertain, lastCheckAt: r.last_check_at, checkAttempts: r.check_attempts, cancelStatus: r.cancel_status, cancelReason: r.cancel_reason,
  cancelRequestedAt: r.cancel_requested_at, cancelRequestedBy: r.cancel_requested_by, issuedAt: r.issued_at, cancelledAt: r.cancelled_at,
  createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
})
export const toEvent = (r) => r && ({
  id: r.id, tenantSlug: r.tenant_slug, invoiceId: r.invoice_id, kind: r.kind, seq: r.seq, text: r.text, status: r.status, providerEventId: r.provider_event_id,
  errorMessage: r.error_message, requestedBy: r.requested_by, createdAt: r.created_at, confirmedAt: r.confirmed_at,
})

export function createPgRepo({ pool, pgConfig } = {}) {
  const p = pool ?? new pg.Pool(pgConfig)
  const q = (text, params) => p.query(text, params)
  const uniq = (e, map) => { if (e?.code === '23505') { for (const [needle, code, msg] of map) if (String(e.constraint ?? e.detail ?? '').includes(needle)) throw conflict(code, msg) } throw e }

  return {
    kind: 'pg', pool: p,
    async ping() { await q('SELECT 1'); return true },
    async close() { await p.end() },

    /* ── conta titular por provedor (sem tenant: é da AuraWorx) ── */
    async getAccount(provider, environment) { const { rows: [r] } = await q(`SELECT * FROM ${S}.provider_accounts WHERE provider=$1 AND environment=$2`, [provider, environment]); return toAccount(r) ?? null },
    async listAccounts() { return (await q(`SELECT * FROM ${S}.provider_accounts`)).rows.map(toAccount) },
    async saveAccount(a) { await q(`INSERT INTO ${S}.provider_accounts (provider, environment, secrets_enc, hint, updated_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (provider, environment) DO UPDATE SET secrets_enc=$3, hint=$4, updated_by=$5, updated_at=now()`, [a.provider, a.environment, a.secretsEnc, a.hint, a.updatedBy]) },
    async deleteAccount(provider, environment) { await q(`DELETE FROM ${S}.provider_accounts WHERE provider=$1 AND environment=$2`, [provider, environment]) },

    /* ── empresas ── */
    async insertCompany(c) {
      try {
        const { rows } = await q(`INSERT INTO ${S}.companies (id, tenant_slug, provider, environment, cnpj, legal_name, trade_name, tax_regime, state_registration, email,
            address, config, secrets_enc, provider_ref, production_enabled) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
          [c.id, c.tenantSlug, c.provider, c.environment, c.cnpj, c.legalName, c.tradeName ?? null, c.taxRegime, c.stateRegistration ?? null, c.email ?? null,
            c.address ?? null, c.config ?? {}, c.secretsEnc ?? null, c.providerRef ?? null, Boolean(c.productionEnabled)])
        return toCompany(rows[0])
      } catch (e) { uniq(e, [['companies_', 'DUP_COMPANY', 'Já existe empresa com este CNPJ neste provedor/ambiente.']]) }
    },
    async getCompany(tenant, id) { return toCompany((await q(`SELECT * FROM ${S}.companies WHERE tenant_slug=$1 AND id=$2`, [tenant, id])).rows[0]) ?? null },
    async listCompanies(tenant) { return (await q(`SELECT * FROM ${S}.companies WHERE tenant_slug=$1 AND active ORDER BY created_at DESC LIMIT 200`, [tenant])).rows.map(toCompany) },
    async updateCompany(tenant, id, patch) {
      const map = { secretsEnc: 'secrets_enc', providerRef: 'provider_ref', productionEnabled: 'production_enabled', config: 'config', active: 'active', email: 'email' }
      const sets = [], vals = [tenant, id]
      for (const [k, col] of Object.entries(map)) if (k in patch) { vals.push(patch[k]); sets.push(`${col}=$${vals.length}`) }
      if (!sets.length) return this.getCompany(tenant, id)
      const { rows } = await q(`UPDATE ${S}.companies SET ${sets.join(', ')}, updated_at=now() WHERE tenant_slug=$1 AND id=$2 RETURNING *`, vals)
      return toCompany(rows[0]) ?? null
    },
    async sysGetCompany(id) { return toCompany((await q(`SELECT * FROM ${S}.companies WHERE id=$1`, [id])).rows[0]) ?? null },
    async sysFindCompaniesByCnpj(provider, cnpj) { return (await q(`SELECT * FROM ${S}.companies WHERE provider=$1 AND cnpj=$2 AND active`, [provider, cnpj])).rows.map(toCompany) },

    /* ── notas ── */
    async insertInvoice(i) {
      try {
        const { rows } = await q(`INSERT INTO ${S}.invoices (id, tenant_slug, company_id, idempotency_key, request_hash, order_ref, provider, environment, total, payload, created_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [i.id, i.tenantSlug, i.companyId, i.idempotencyKey, i.requestHash, i.orderRef ?? null, i.provider, i.environment, i.total, i.payload ?? null, i.createdBy ?? null])
        return toInvoice(rows[0])
      } catch (e) { uniq(e, [['invoices_idem_uq', 'DUP_IDEMPOTENCY', 'Chave de idempotência já usada.'], ['invoices_one_live', 'LIVE_ORDER', 'Este pedido já tem uma nota em processamento ou autorizada.']]) }
    },
    async getInvoice(tenant, id) { return toInvoice((await q(`SELECT * FROM ${S}.invoices WHERE tenant_slug=$1 AND id=$2`, [tenant, id])).rows[0]) ?? null },
    async findInvoiceByKey(tenant, key) { return toInvoice((await q(`SELECT * FROM ${S}.invoices WHERE tenant_slug=$1 AND idempotency_key=$2`, [tenant, key])).rows[0]) ?? null },
    async listInvoices(tenant, { orderRef, status, companyId, limit = 100 } = {}) {
      const w = ['tenant_slug=$1'], v = [tenant]
      if (orderRef) { v.push(orderRef); w.push(`order_ref=$${v.length}`) }
      if (status) { v.push(status); w.push(`status=$${v.length}`) }
      if (companyId) { v.push(companyId); w.push(`company_id=$${v.length}`) }
      v.push(Math.min(Number(limit) || 100, 200))
      return (await q(`SELECT * FROM ${S}.invoices WHERE ${w.join(' AND ')} ORDER BY created_at DESC LIMIT $${v.length}`, v)).rows.map(toInvoice)
    },
    async findInvoiceByProviderRef(tenant, companyId, { externalId, integrationId }) {
      const { rows } = await q(`SELECT * FROM ${S}.invoices WHERE tenant_slug=$1 AND company_id=$2 AND (($3::text IS NOT NULL AND external_id=$3) OR ($4::text IS NOT NULL AND id=$4)) LIMIT 1`,
        [tenant, companyId, externalId ?? null, integrationId ?? null])
      return toInvoice(rows[0]) ?? null
    },
    /** Atualização otimista: só grava se o status ainda é o lido (resposta atrasada não regride a nota). */
    async casInvoice(tenant, id, expectedStatus, x) {
      const { rows } = await q(`UPDATE ${S}.invoices SET status=$4, denied=$5, external_id=$6, number=$7, series=$8, access_key=$9, protocol=$10, provider_status=$11,
            error_message=$12, uncertain=$13, issued_at=$14, cancelled_at=$15, cancel_status=$16, updated_at=now()
          WHERE tenant_slug=$1 AND id=$2 AND status=$3 RETURNING *`,
        [tenant, id, expectedStatus, x.status, x.denied, x.externalId, x.number, x.series, x.accessKey, x.protocol, x.providerStatus, x.errorMessage, x.uncertain,
          x.issuedAt, x.cancelledAt, x.cancelStatus])
      return toInvoice(rows[0]) ?? null
    },
    async setCancelLock(tenant, id, { by, reason }) {
      const { rows } = await q(`UPDATE ${S}.invoices SET cancel_status='requested', cancel_requested_at=now(), cancel_requested_by=$3, cancel_reason=$4, updated_at=now()
          WHERE tenant_slug=$1 AND id=$2 AND status='authorized' AND cancel_status IS NULL RETURNING *`, [tenant, id, by ?? null, reason])
      return toInvoice(rows[0]) ?? null
    },
    async clearCancelLock(tenant, id) {
      const { rows } = await q(`UPDATE ${S}.invoices SET cancel_status=NULL, cancel_requested_at=NULL, cancel_requested_by=NULL, cancel_reason=NULL, updated_at=now()
          WHERE tenant_slug=$1 AND id=$2 RETURNING *`, [tenant, id])
      return toInvoice(rows[0]) ?? null
    },
    async discardUnsent(tenant, id) {
      const { rowCount } = await q(`DELETE FROM ${S}.invoices WHERE tenant_slug=$1 AND id=$2 AND status='processing' AND external_id IS NULL`, [tenant, id])
      return rowCount > 0
    },
    async touchCheck(tenant, id) { await q(`UPDATE ${S}.invoices SET last_check_at=now(), check_attempts=check_attempts+1 WHERE tenant_slug=$1 AND id=$2`, [tenant, id]) },
    async resetCheck(tenant, id) { await q(`UPDATE ${S}.invoices SET last_check_at=NULL, check_attempts=0 WHERE tenant_slug=$1 AND id=$2`, [tenant, id]) },
    async sysClaimDue(limit = 20) {
      const { rows } = await q(
        `WITH c AS (
           SELECT id FROM ${S}.invoices
            WHERE (status='processing' OR (status='authorized' AND cancel_status IS NOT NULL))
              AND created_at > now() - interval '30 days'
              AND (last_check_at IS NULL OR last_check_at < now() - LEAST(interval '60 minutes', interval '1 minute' * power(2, LEAST(check_attempts, 6))))
            ORDER BY last_check_at NULLS FIRST LIMIT $1 FOR UPDATE SKIP LOCKED)
         UPDATE ${S}.invoices i SET last_check_at=now(), check_attempts=i.check_attempts+1 FROM c WHERE i.id=c.id RETURNING i.*`, [limit])
      return rows.map(toInvoice)
    },

    /* ── eventos ── */
    async insertEvent(e) {
      try {
        const { rows } = await q(`INSERT INTO ${S}.invoice_events (id, tenant_slug, invoice_id, kind, seq, text, status, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [crypto.randomUUID(), e.tenantSlug, e.invoiceId, e.kind, e.seq ?? 1, e.text ?? null, e.status ?? 'sending', e.requestedBy ?? null])
        return toEvent(rows[0])
      } catch (err) { uniq(err, [['one_sending', 'EVENT_BUSY', 'Já há envio em andamento.'], ['seq_uq', 'EVENT_SEQ', 'Número do evento já usado.']]) }
    },
    async finishEvent(tenant, id, status, { error = null, providerEventId = null } = {}) {
      const { rows } = await q(`UPDATE ${S}.invoice_events SET status=$3, error_message=$4, provider_event_id=COALESCE($5, provider_event_id),
            confirmed_at = CASE WHEN $3='confirmed' THEN now() ELSE confirmed_at END
          WHERE tenant_slug=$1 AND id=$2 AND NOT (kind='cancellation' AND status='confirmed') RETURNING *`, [tenant, id, status, error, providerEventId])
      return toEvent(rows[0]) ?? toEvent((await q(`SELECT * FROM ${S}.invoice_events WHERE tenant_slug=$1 AND id=$2`, [tenant, id])).rows[0]) ?? null
    },
    async confirmCancellation(tenant, invoiceId) {
      await q(`UPDATE ${S}.invoice_events SET status='confirmed', confirmed_at=now() WHERE tenant_slug=$1 AND invoice_id=$2 AND kind='cancellation' AND status IN ('sent','unknown','sending')`, [tenant, invoiceId])
    },
    async listEvents(tenant, invoiceId) {
      return (await q(`SELECT * FROM ${S}.invoice_events WHERE tenant_slug=$1 AND invoice_id=$2 ORDER BY created_at DESC LIMIT 100`, [tenant, invoiceId])).rows.map(toEvent)
    },
    async reserveCorrection(tenant, invoiceId, text, by, { staleMs = 120_000, max = 20 } = {}) {
      await q(`UPDATE ${S}.invoice_events SET status='unknown', error_message='Sem desfecho: confira no painel do provedor antes de reenviar.'
          WHERE tenant_slug=$1 AND invoice_id=$2 AND kind='correction' AND status='sending' AND created_at < now() - ($3::text || ' milliseconds')::interval`, [tenant, invoiceId, String(staleMs)])
      const { rows: n } = await q(`SELECT count(*)::int n FROM ${S}.invoice_events WHERE tenant_slug=$1 AND invoice_id=$2 AND kind='correction' AND status<>'failed'`, [tenant, invoiceId])
      if (n[0].n >= max) return { full: true }
      try {
        const { rows } = await q(`INSERT INTO ${S}.invoice_events (id, tenant_slug, invoice_id, kind, seq, text, status, requested_by)
            SELECT $4, $1, $2, 'correction', COALESCE(MAX(seq) FILTER (WHERE status<>'failed'), 0) + 1, $3, 'sending', $5
              FROM ${S}.invoice_events WHERE tenant_slug=$1 AND invoice_id=$2 AND kind='correction' RETURNING *`, [tenant, invoiceId, text, crypto.randomUUID(), by ?? null])
        return { event: toEvent(rows[0]) }
      } catch (e) { if (e.code === '23505' || e.code === '23514') return { busy: true }; throw e }
    },

    /* ── webhooks ── */
    async beginDelivery({ provider, webhookId, event, tenantSlug = null, companyId = null }) {
      const { rows } = await q(`INSERT INTO ${S}.webhook_deliveries (id, provider, webhook_id, tenant_slug, company_id, event) VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (provider, webhook_id) DO UPDATE SET status='received', error=NULL WHERE ${S}.webhook_deliveries.status='failed'
          RETURNING status`, [crypto.randomUUID(), provider, webhookId, tenantSlug, companyId, event ?? null])
      if (rows[0]) return { duplicate: false }
      const cur = (await q(`SELECT status FROM ${S}.webhook_deliveries WHERE provider=$1 AND webhook_id=$2`, [provider, webhookId])).rows[0]
      return { duplicate: true, status: cur?.status }
    },
    async finishDelivery(provider, webhookId, status, error = null) {
      await q(`UPDATE ${S}.webhook_deliveries SET status=$3, error=$4, processed_at=now() WHERE provider=$1 AND webhook_id=$2`, [provider, webhookId, status, error])
    },

    /* ── metering ── */
    async incUsage({ tenantSlug, companyId = '', operation, ok = true }) {
      await q(`INSERT INTO ${S}.api_usage (tenant_slug, company_id, day, operation, calls, errors) VALUES ($1,$2,(now() AT TIME ZONE 'America/Sao_Paulo')::date,$3,1,$4)
          ON CONFLICT (tenant_slug, company_id, day, operation) DO UPDATE SET calls=${S}.api_usage.calls+1, errors=${S}.api_usage.errors+$4`, [tenantSlug, companyId, operation, ok ? 0 : 1])
    },
    async getUsage(tenant, { from, to } = {}) {
      const { rows } = await q(`SELECT tenant_slug, company_id, day::text AS day, operation, calls, errors FROM ${S}.api_usage
          WHERE tenant_slug=$1 AND ($2::date IS NULL OR day >= $2) AND ($3::date IS NULL OR day <= $3) ORDER BY day DESC, operation LIMIT 1000`, [tenant, from ?? null, to ?? null])
      return rows.map((r) => ({ tenantSlug: r.tenant_slug, companyId: r.company_id, day: r.day, operation: r.operation, calls: r.calls, errors: r.errors }))
    },
  }
}
