/**
 * repo/index.js — escolhe a implementação do repositório.
 *
 * CONTRATO (async). Métodos de negócio SEMPRE recebem `tenant` e só enxergam linhas dele; `sys*` são do sistema.
 *   ping() · close?()
 *   companies : insertCompany · getCompany(t,id) · listCompanies(t) · updateCompany(t,id,patch) · sysGetCompany(id) · sysFindCompaniesByCnpj(provider,cnpj)
 *   invoices  : insertInvoice (lança DUP_IDEMPOTENCY | LIVE_ORDER) · getInvoice(t,id) · findInvoiceByKey(t,key) · listInvoices(t,filtros)
 *               findInvoiceByProviderRef(t,companyId,{externalId,integrationId}) · casInvoice(t,id,statusLido,patch) · setCancelLock · clearCancelLock
 *               discardUnsent · touchCheck · resetCheck · sysClaimDue(limit)
 *   events    : insertEvent · finishEvent(t,id,status,{error,providerEventId}) · confirmCancellation(t,invoiceId) · listEvents(t,invoiceId) · reserveCorrection(t,invoiceId,text,by)
 *   webhooks  : beginDelivery({provider,webhookId,…}) → {duplicate} · finishDelivery(provider,webhookId,status,error)
 *   metering  : incUsage({tenantSlug,companyId,operation,ok}) · getUsage(t,{from,to})
 */
import { createMemoryRepo } from './memory.js'

export async function createRepo(config) {
  if (config.repo === 'memory') {
    if (config.production) throw new Error('Repositório em memória é proibido em produção.')
    return createMemoryRepo()
  }
  const { createPgRepo } = await import('./pg.js')   // import tardio: testes em memória não precisam do driver
  return createPgRepo({ pgConfig: config.pg.connectionString ? { connectionString: config.pg.connectionString, max: config.pg.max } : config.pg })
}
export { createMemoryRepo }
