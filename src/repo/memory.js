/**
 * repo/memory.js — repositório EM MEMÓRIA. Para testes e desenvolvimento local (proibido em produção — ver config.js).
 * Reproduz as restrições do schema SQL (unicidade de idempotência, nota viva por pedido, CC-e sem buracos) e a regra de
 * que TODA leitura/escrita de negócio é filtrada por tenant. Métodos `sys*` são do sistema (webhook/reconciliador) e
 * devolvem a linha com seu tenant — quem chama passa a usar esse tenant dali em diante.
 * Mesmo contrato do repo/pg.js (ver repo/index.js).
 */
import crypto from 'node:crypto'

const clone = (o) => (o == null ? o : structuredClone(o))
const conflict = (code, message) => Object.assign(new Error(message), { code })

export function createMemoryRepo({ now = () => new Date() } = {}) {
  const companies = new Map(), invoices = new Map(), events = new Map(), deliveries = new Map(), usage = new Map()
  const id = () => crypto.randomUUID()

  const accounts = new Map()
  return {
    kind: 'memory',
    async ping() { return true },
    _dump: () => ({ companies, invoices, events, deliveries, usage }),   // só para testes

    /* ── conta titular por provedor ── */
    async getAccount(p, e) { return accounts.get(`${p}:${e}`) ?? null },
    async listAccounts() { return [...accounts.values()].map((a) => ({ ...a })) },
    async saveAccount(a) { accounts.set(`${a.provider}:${a.environment}`, { ...a, updatedAt: now() }) },
    async deleteAccount(p, e) { accounts.delete(`${p}:${e}`) },

    /* ── empresas ── */
    async insertCompany(c) {
      for (const x of companies.values()) {
        if (!x.active) continue
        if (x.provider === c.provider && x.environment === c.environment && x.cnpj === c.cnpj) throw conflict('DUP_COMPANY', 'Já existe empresa com este CNPJ neste provedor/ambiente.')
      }
      const row = { providerRef: null, productionEnabled: false, active: true, config: {}, secretsEnc: null, createdAt: now(), updatedAt: now(), ...clone(c) }
      companies.set(row.id, row)
      return clone(row)
    },
    async getCompany(tenant, cid) { const c = companies.get(cid); return c && c.tenantSlug === tenant ? clone(c) : null },
    async listCompanies(tenant) { return [...companies.values()].filter((c) => c.tenantSlug === tenant && c.active).sort((a, b) => b.createdAt - a.createdAt).map(clone) },
    async updateCompany(tenant, cid, patch) {
      const c = companies.get(cid); if (!c || c.tenantSlug !== tenant) return null
      Object.assign(c, clone(patch), { updatedAt: now() }); return clone(c)
    },
    async sysGetCompany(cid) { return clone(companies.get(cid) ?? null) },
    async sysFindCompaniesByCnpj(provider, cnpj) { return [...companies.values()].filter((c) => c.active && c.provider === provider && c.cnpj === cnpj).map(clone) },

    /* ── notas ── */
    async insertInvoice(inv) {
      for (const x of invoices.values()) {
        if (x.tenantSlug === inv.tenantSlug && x.idempotencyKey === inv.idempotencyKey) throw conflict('DUP_IDEMPOTENCY', 'Chave de idempotência já usada.')
        if (inv.orderRef != null && x.tenantSlug === inv.tenantSlug && x.companyId === inv.companyId && x.orderRef === inv.orderRef && ['processing', 'authorized'].includes(x.status))
          throw conflict('LIVE_ORDER', 'Este pedido já tem uma nota em processamento ou autorizada.')
      }
      const row = { status: 'processing', denied: false, externalId: null, number: null, series: null, accessKey: null, protocol: null, providerStatus: null,
        errorMessage: null, uncertain: false, lastCheckAt: null, checkAttempts: 0, cancelStatus: null, cancelReason: null, cancelRequestedAt: null, cancelRequestedBy: null,
        issuedAt: null, cancelledAt: null, createdAt: now(), updatedAt: now(), ...clone(inv) }
      invoices.set(row.id, row)
      return clone(row)
    },
    async getInvoice(tenant, iid) { const i = invoices.get(iid); return i && i.tenantSlug === tenant ? clone(i) : null },
    async findInvoiceByKey(tenant, key) { for (const i of invoices.values()) if (i.tenantSlug === tenant && i.idempotencyKey === key) return clone(i); return null },
    async listInvoices(tenant, { orderRef, status, companyId, limit = 100 } = {}) {
      return [...invoices.values()].filter((i) => i.tenantSlug === tenant && (!orderRef || i.orderRef === orderRef) && (!status || i.status === status) && (!companyId || i.companyId === companyId))
        .sort((a, b) => b.createdAt - a.createdAt).slice(0, Math.min(limit, 200)).map(clone)
    },
    async findInvoiceByProviderRef(tenant, companyId, { externalId, integrationId }) {
      for (const i of invoices.values()) if (i.tenantSlug === tenant && i.companyId === companyId && ((externalId && i.externalId === externalId) || (integrationId && i.id === integrationId))) return clone(i)
      return null
    },
    /** Atualização otimista: só grava se o status ainda é o lido. */
    async casInvoice(tenant, iid, expectedStatus, patch) {
      const i = invoices.get(iid); if (!i || i.tenantSlug !== tenant || i.status !== expectedStatus) return null
      Object.assign(i, clone(patch)); return clone(i)
    },
    async setCancelLock(tenant, iid, { by, reason }) {
      const i = invoices.get(iid); if (!i || i.tenantSlug !== tenant || i.status !== 'authorized' || i.cancelStatus) return null
      Object.assign(i, { cancelStatus: 'requested', cancelRequestedAt: now(), cancelRequestedBy: by ?? null, cancelReason: reason, updatedAt: now() }); return clone(i)
    },
    async clearCancelLock(tenant, iid) {
      const i = invoices.get(iid); if (!i || i.tenantSlug !== tenant) return null
      Object.assign(i, { cancelStatus: null, cancelRequestedAt: null, cancelRequestedBy: null, cancelReason: null, updatedAt: now() }); return clone(i)
    },
    /** Emissão que o provedor NÃO processou (429/limite): descarta a linha para a mesma chave poder reenviar. */
    async discardUnsent(tenant, iid) {
      const i = invoices.get(iid); if (!i || i.tenantSlug !== tenant || i.status !== 'processing' || i.externalId) return false
      invoices.delete(iid); for (const [k, e] of events) if (e.invoiceId === iid) events.delete(k); return true
    },
    async touchCheck(tenant, iid) { const i = invoices.get(iid); if (i && i.tenantSlug === tenant) { i.lastCheckAt = now(); i.checkAttempts++ } },
    async resetCheck(tenant, iid) { const i = invoices.get(iid); if (i && i.tenantSlug === tenant) { i.lastCheckAt = null; i.checkAttempts = 0 } },
    /** Pega (e marca) notas pendentes de conferência (todas as tenants — é o reconciliador), com recuo exponencial 1,2,4…60 min. */
    async sysClaimDue(limit = 20) {
      const t = now().getTime(), out = []
      const due = [...invoices.values()].filter((i) => (i.status === 'processing' || (i.status === 'authorized' && i.cancelStatus)) && t - i.createdAt.getTime() < 30 * 86400e3
        && (!i.lastCheckAt || i.lastCheckAt.getTime() < t - Math.min(60, 2 ** Math.min(i.checkAttempts, 6)) * 60_000))
        .sort((a, b) => (a.lastCheckAt?.getTime() ?? 0) - (b.lastCheckAt?.getTime() ?? 0))
      for (const i of due.slice(0, limit)) { i.lastCheckAt = now(); i.checkAttempts++; out.push(clone(i)) }
      return out
    },

    /* ── eventos ── */
    async insertEvent(e) {
      for (const x of events.values()) {
        if (x.invoiceId === e.invoiceId && x.kind === e.kind && e.status === 'sending' && x.status === 'sending') throw conflict('EVENT_BUSY', 'Já há envio em andamento.')
        if (x.invoiceId === e.invoiceId && x.kind === e.kind && x.seq === (e.seq ?? 1) && x.status !== 'failed' && e.status !== 'failed') throw conflict('EVENT_SEQ', 'Número do evento já usado.')
      }
      const row = { id: id(), seq: 1, status: 'sending', providerEventId: null, errorMessage: null, requestedBy: null, createdAt: now(), confirmedAt: null, ...clone(e) }
      events.set(row.id, row); return clone(row)
    },
    async finishEvent(tenant, eid, status, { error = null, providerEventId = null } = {}) {
      const e = events.get(eid); if (!e || e.tenantSlug !== tenant) return null
      if (e.kind === 'cancellation' && e.status === 'confirmed') return clone(e)   // nunca rebaixa um evento já confirmado
      Object.assign(e, { status, errorMessage: error, providerEventId: providerEventId ?? e.providerEventId, confirmedAt: status === 'confirmed' ? now() : e.confirmedAt })
      return clone(e)
    },
    async confirmCancellation(tenant, iid) {
      for (const e of events.values()) if (e.tenantSlug === tenant && e.invoiceId === iid && e.kind === 'cancellation' && ['sent', 'unknown', 'sending'].includes(e.status)) Object.assign(e, { status: 'confirmed', confirmedAt: now() })
    },
    async listEvents(tenant, iid) { return [...events.values()].filter((e) => e.tenantSlug === tenant && e.invoiceId === iid).sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(clone) },
    /** Reserva atômica de CC-e: número sequencial + trava de um envio por vez. */
    async reserveCorrection(tenant, iid, text, by, { staleMs = 120_000, max = 20 } = {}) {
      const list = [...events.values()].filter((e) => e.tenantSlug === tenant && e.invoiceId === iid && e.kind === 'correction')
      for (const e of list) if (e.status === 'sending' && now().getTime() - e.createdAt.getTime() > staleMs)
        Object.assign(e, { status: 'unknown', errorMessage: 'Sem desfecho: confira no painel do provedor antes de reenviar.' })
      const active = list.filter((e) => e.status !== 'failed')
      if (active.length >= max) return { full: true }
      if (active.some((e) => e.status === 'sending')) return { busy: true }
      const seq = active.reduce((m, e) => Math.max(m, e.seq), 0) + 1
      return { event: await this.insertEvent({ tenantSlug: tenant, invoiceId: iid, kind: 'correction', seq, text, status: 'sending', requestedBy: by ?? null }) }
    },

    /* ── webhooks ── */
    async beginDelivery({ provider, webhookId, event, tenantSlug = null, companyId = null }) {
      const k = `${provider}:${webhookId}`, cur = deliveries.get(k)
      if (cur) {
        if (cur.status === 'failed') { Object.assign(cur, { status: 'received', error: null }); return { duplicate: false } }
        return { duplicate: true, status: cur.status }
      }
      deliveries.set(k, { id: id(), provider, webhookId, event, tenantSlug, companyId, status: 'received', error: null, receivedAt: now(), processedAt: null })
      return { duplicate: false }
    },
    async finishDelivery(provider, webhookId, status, error = null) {
      const d = deliveries.get(`${provider}:${webhookId}`); if (d) Object.assign(d, { status, error, processedAt: now() })
    },

    /* ── metering ── */
    async incUsage({ tenantSlug, companyId = '', operation, ok = true }) {
      const day = now().toISOString().slice(0, 10), k = [tenantSlug, companyId, day, operation].join('|')
      const u = usage.get(k) ?? { tenantSlug, companyId, day, operation, calls: 0, errors: 0 }
      u.calls++; if (!ok) u.errors++; usage.set(k, u)
    },
    async getUsage(tenant, { from, to } = {}) {
      return [...usage.values()].filter((u) => u.tenantSlug === tenant && (!from || u.day >= from) && (!to || u.day <= to)).map(clone)
    },
  }
}
