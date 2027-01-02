/**
 * gateways/spedy.js — gateway Spedy (REST, emissão ASSÍNCRONA). Corrige os 8 bugs conhecidos do adapter atual do ERP
 * (services/api/src/modules/fiscal/adapters.js, que NÃO foi alterado):
 *   1. cancelamento: o campo é `reason` (era `justification`)                                   → cancel()
 *   2. forma de pagamento: enum do provedor (money/pix/billetBanking/…/other), nunca '99'       → buildBody()
 *   3. campos fiscais completos no item: ncm/cfop/unit + unitTax/quantityTax/unitTaxAmount +
 *      taxes.icms{origin,csosn} + taxes.pis{cst} + taxes.cofins{cst}                            → buildBody()
 *   4. status `denied` (denegada) e todos os demais (created/enqueued/received/inContingent/
 *      authorized/rejected/denied/canceled/removed/disabled)                                     → SPEDY_STATUS/mapSpedy()
 *   5. protocolo em `authorization.protocol` (não no topo), data em `authorization.date`          → mapSpedy()
 *   6. find(): consulta por integrationId, conferindo o retorno (nunca "chuta" o primeiro item)   → find()
 *   7. CST de PIS/COFINS não é fixo: vem do item › config da empresa › padrão '49'                → buildBody() (+validate.js)
 *   8. webhooks assinados (Standard Webhooks/HMAC) são VERIFICADOS                                → verifyWebhook()/parseWebhook()
 *
 * Fatos (docs.spedy.com.br): auth X-Api-Key POR EMPRESA (a chave titular cria empresas); idempotência por integrationId
 * (≤36; reusar o mesmo atualiza a nota em vez de duplicar); limite 60 req/min e 5 req/s (429); cancelar =
 * DELETE /product-invoices/{id} {reason}; CC-e = POST /product-invoices/{id}/corrections {letter} (15–1000);
 * segredo de webhook é da CONTA (GET /v1/webhooks/secret), formato whsec_<base64>.
 *
 * NFS-e (payload.model === 'nfse'): mesmos verbos em /service-invoices (emitir, consultar, localizar, cancelar com {reason},
 * PDF/XML). NFS-e não tem Carta de Correção. O modelo da nota vem de inv.payload.model (gravado na emissão).
 *
 * Itens marcados "VALIDAR NO SANDBOX" não estão confirmados na documentação pública (ver README › Pendências).
 */
import { sanitizeMessage } from '../log.js'
import { safeDownload } from '../safe-fetch.js'
import { verifyWebhook } from '../webhooks.js'
import { DEFAULT_PIS_COFINS_CST, normEnvironment } from '../validate.js'
import { DEMONSTRATION } from '../demonstration.js'

export const SPEDY_STATUS = {
  created: 'processing',      // rascunho (issue:false) — nós sempre enviamos issue:true, então é transitório
  enqueued: 'processing', received: 'processing', inContingent: 'processing',
  authorized: 'authorized',
  rejected: 'rejected',
  denied: 'rejected',         // denegada: terminal; vira 'rejected' + denied:true (providerStatus 'denied')
  canceled: 'cancelled', cancelled: 'cancelled',
  removed: 'cancelled', disabled: 'cancelled',   // removida / numeração inutilizada: nota sem validade, libera o pedido
}
export const FINAL_PROVIDER_STATUSES = ['authorized', 'rejected', 'denied', 'canceled', 'removed', 'disabled']

/** Indicador de IE do destinatário (indIEDest) — nomes do enum: VALIDAR NO SANDBOX (substituível por config). */
const IE_INDICATOR = { 1: 'taxPayer', 2: 'exempt', 9: 'nonTaxPayer' }

const DENIED_MSG = 'Nota denegada pela SEFAZ (irregularidade fiscal do emitente ou do destinatário). Não pode ser corrigida nem reaproveitada: regularize a situação e emita uma nova nota.'

export function mapSpedy(b, secrets) {
  const ps = b?.status ?? null
  const status = SPEDY_STATUS[ps] ?? 'processing'
  const denied = ps === 'denied'
  const detail = b?.processingDetail
  let error
  if (denied) error = sanitizeMessage(detail?.message ? `${DENIED_MSG} Detalhe: ${detail.message}` : DENIED_MSG, secrets)
  else if (status === 'rejected') error = sanitizeMessage(detail?.message ?? 'Rejeitada.', secrets)
  else if (detail?.status === 'failed') error = sanitizeMessage(detail.message ?? 'Falha no processamento.', secrets)
  return {
    status, providerStatus: ps ?? undefined, denied: denied || undefined,
    externalId: b?.id ?? undefined, integrationId: b?.integrationId ?? undefined,
    number: b?.number != null && Number(b.number) > 0 ? String(b.number) : undefined,
    series: b?.rps?.series != null ? String(b.rps.series) : b?.series != null ? String(b.series) : undefined,   // NFS-e: série do RPS/DPS
    accessKey: b?.accessKey ?? undefined,
    protocol: b?.authorization?.protocol ?? undefined,                  // ← nível certo (não é b.protocol)
    authorizedAt: b?.authorization?.date ?? undefined,
    cnpj: b?.company?.federalTaxNumber ? String(b.company.federalTaxNumber).replace(/\D/g, '') : undefined,
    error,
  }
}

/** Recurso da API por modelo de nota. Sem modelo (notas antigas) = NF-e. */
export const resourceOf = (model) => ({ nfse: '/service-invoices', nfce: '/consumer-invoices' }[model] ?? '/product-invoices')
const modelOfInv = (inv) => inv?.payload?.model ?? inv?.model ?? 'nfe'
const NFCE_NO_CCE = 'NFC-e não tem Carta de Correção: cancele e emita outra.'
const NFSE_NO_CCE = 'NFS-e não tem Carta de Correção: cancele e emita uma nova nota.'

const UNCERTAIN = { status: 'processing', uncertain: true, providerStatus: 'sem_confirmacao' }
const isAmbiguous = (r) => r.network || r.status === 408 || r.status >= 500
const normalizeLetter = (raw) => String(raw ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()

function errText(r, secrets) {
  if (r.network) return `Spedy: ${r.netError}.`
  if (r.status === 401 || r.status === 403) return 'Credencial recusada pela Spedy.'
  const j = r.json
  const msg = j?.message ?? j?.error ?? j?.title ?? (Array.isArray(j?.errors) ? j.errors.map((e) => e?.message ?? e).join('; ') : j?.errors) ?? r.text
  return `Spedy respondeu ${r.status}: ${sanitizeMessage(msg, secrets)}`
}

export function createSpedyGateway({ baseUrls, limiter, fetchImpl = fetch, titularApiKey, titularKey = async () => titularApiKey, webhookSecrets = [], toleranceSec = 300, ieIndicatorMap = IE_INDICATOR, resolve, getUntrusted } = {}) {
  const base = (ctx) => String(baseUrls[ctx.environment] ?? baseUrls.sandbox).replace(/\/+$/, '')
  const keyOf = (ctx) => ctx.secrets?.apiKey

  /** Uma chamada HTTP sob o limitador da empresa. `idempotent` libera retry em 5xx/rede (só consultas). */
  async function http(ctx, method, path, body, { idempotent = false, apiKey = keyOf(ctx), schedKey = ctx.company?.id ?? 'titular' } = {}) {
    const url = `${base(ctx)}${path}`
    return limiter.schedule(schedKey, async () => {
      try {
        const r = await fetchImpl(url, { method, headers: { Accept: 'application/json', ...(body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), 'X-Api-Key': apiKey },
          body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) })
        const text = await r.text(); let json = null; try { json = text ? JSON.parse(text) : null } catch { /* não-JSON */ }
        const ra = Number(r.headers.get('retry-after'))
        return { ok: r.ok, status: r.status, json, text, retryAfterMs: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined }
      } catch (e) { return { ok: false, status: 0, network: true, json: null, text: '', netError: e?.name === 'TimeoutError' ? 'tempo esgotado' : 'falha de rede' } }
    }, { retries: 3, classify: (r) => (r.status === 429 ? { retryAfterMs: r.retryAfterMs } : idempotent && isAmbiguous(r) ? {} : null) })
  }

  /** Id da empresa no Spedy: o gravado, ou o achado pelo CNPJ na conta titular (a listagem não filtra: confere um a um). */
  async function companyRef(ctx) {
    const titularApiKey = await titularKey(ctx.environment)
    if (!titularApiKey) return { status: 409, error: 'Falta a chave da conta titular da Spedy. Cadastre no painel do AuraFiscal, em Provedor.' }
    if (ctx.company.providerRef) return { id: ctx.company.providerRef, titularApiKey }
    for (let page = 1; page <= 20; page++) {
      const r = await http(ctx, 'GET', `/companies?page=${page}&pageSize=100`, undefined, { apiKey: titularApiKey, schedKey: 'titular', idempotent: true })
      if (!r.ok) return { status: 502, error: errText(r, { titularApiKey }) }
      const list = Array.isArray(r.json) ? r.json : (r.json?.items ?? r.json?.data ?? [])
      const hit = list.find((c) => String(c?.federalTaxNumber ?? '').replace(/\D/g, '') === ctx.company.cnpj)
      if (hit?.id) return { id: String(hit.id), titularApiKey }
      if (!list.length || !r.json?.hasNext) break
    }
    return { status: 409, error: 'Esta empresa não está cadastrada na conta titular do Spedy.' }
  }

  /* Regime normal (Presumido/Real): tributos já calculados em centavos por taxes.js → reais para o provedor. */
  const R = (c) => Math.round(c) / 100
  const invoiceTotal = (p) => (p.taxTotals ? R(Math.round(p.total * 100) + p.taxTotals.added) : p.total)
  function normalItemTaxes(i) {
    const t = i.normalTaxes
    const icms = { origin: Number(i.origin), cst: Number(t.icms.cst) }
    if (t.icms.base > 0) Object.assign(icms, { baseTaxModality: 3, baseTax: R(t.icms.base), rate: t.icms.rate, amount: R(t.icms.amount),
      ...(t.icms.reduction ? { baseTaxReduction: t.icms.reduction } : {}) })   // modBC 3 = valor da operação
    const pc = (x) => ({ cst: Number(x.cst), ...(x.base > 0 ? { baseTax: R(x.base), rate: x.rate, amount: R(x.amount) } : {}) })
    const out = { icms, ...(t.pis ? { pis: pc(t.pis), cofins: pc(t.cofins) } : {}),      // desde 01/03/2027 o grupo não vai nem zerado (SPD008)
      ibsCbs: { cst: Number(t.ibsCbs.cst), classification: Number(t.ibsCbs.classification), baseTax: R(t.ibsCbs.base),
        ibsStateRate: t.ibsCbs.ibsStateRate, ibsStateAmount: R(t.ibsCbs.ibsStateAmount), ibsCityRate: t.ibsCbs.ibsCityRate, ibsCityAmount: R(t.ibsCbs.ibsCityAmount),
        ibsAmount: R(t.ibsCbs.ibsAmount), cbsRate: t.ibsCbs.cbsRate, cbsAmount: R(t.ibsCbs.cbsAmount) } }
    if (t.ipi) out.ipi = { cst: Number(t.ipi.cst), classificationCode: t.ipi.enq, ...(t.ipi.base > 0 ? { baseTax: R(t.ipi.base), rate: t.ipi.rate, amount: R(t.ipi.amount) } : {}) }
    return out
  }
  function normalTotals(p) {
    const z = p.taxTotals
    return { productAmount: p.total, invoiceAmount: invoiceTotal(p), icmsBaseTax: R(z.icmsBase), icmsAmount: R(z.icms), ipiAmount: R(z.ipi),
      ...(p.items.some((i) => i.normalTaxes?.pis) ? { pisAmount: R(z.pis), cofinsAmount: R(z.cofins) } : {}), ibsCbsBaseTax: R(z.ibsCbsBase), ibsStateAmount: R(z.ibsState), ibsCityAmount: R(z.ibsCity),
      ibsAmount: R(z.ibs), cbsAmount: R(z.cbs), amountIncludesIbsCbs: false }      // o preço do item vai sem IBS/CBS; desde 01/03/2027 o Spedy soma os dois ao total
  }

  /** Tributos do item, qualquer regime. Desde 01/03/2027 o Simples leva CST/cClassTrib e a alíquota efetiva (gTribSN), sem PIS/COFINS. */
  function itemTaxes(ctx, i) {
    if (i.normalTaxes) return normalItemTaxes(i)
    const pc = (own, key) => (own === null ? undefined : { cst: Number(own ?? ctx.company?.config?.[key] ?? DEFAULT_PIS_COFINS_CST) })   // nunca fixo (bug 7); null = extinto
    const s = i.simples
    return { icms: { origin: Number(i.origin), csosn: Number(i.csosn) }, pis: pc(i.pisCst, 'pisCst'), cofins: pc(i.cofinsCst, 'cofinsCst'),
      ...(s ? { ibsCbs: { cst: Number(s.cst), classification: Number(s.classification), ...(s.ibsRate == null ? {} : { simplesNacionalIbsRate: s.ibsRate, simplesNacionalIbsAmount: R(s.ibsAmount),
        simplesNacionalCbsRate: s.cbsRate, simplesNacionalCbsAmount: R(s.cbsAmount) }) } } : {}) }
  }
  const itemBody = (ctx, i) => ({
    code: i.code, description: i.description, ncm: i.ncm, cest: i.cest || undefined, taxBenefitCode: i.benefitCode || undefined, gtinCode: i.ean || undefined,
    cfop: Number(i.cfop), unit: i.unit, quantity: i.qty, unitAmount: i.unitPrice, totalAmount: i.total,
    unitTax: i.unit, quantityTax: i.qty, unitTaxAmount: i.unitPrice,          // tributável = comercial (exigido nos itens inline)
    simplesNacionalActivity: i.simples?.activity, taxes: itemTaxes(ctx, i),
  })

  /** Corpo da NFC-e (CreateConsumerInvoiceDto): venda no balcão, comprador opcional, pagamento obrigatório. */
  function buildConsumerBody(ctx, p) {
    return {
      integrationId: String(p.invoiceId).slice(0, 36), isFinalCustomer: true, operationType: 'outgoing', purposeType: 'normal', destination: 'internal', presenceType: 'presence',
      operationNature: 'Venda de mercadoria', sendEmailToCustomer: Boolean(p.buyer?.email), issue: true, additionalInformation: p.note || undefined,
      receiver: p.buyer ? { name: p.buyer.name || undefined, federalTaxNumber: p.buyer.document, email: p.buyer.email || undefined, stateTaxNumberIndicator: ieIndicatorMap[9] } : undefined,
      items: p.items.map((i) => itemBody(ctx, i)), payments: p.payments.map((x) => ({ method: x.method, amount: x.amount })), transport: { freightModality: 'free' },
      total: p.taxTotals ? normalTotals(p) : { invoiceAmount: p.total, productAmount: p.total },
    }
  }

  /** Corpo da NF-e (CreateProductInvoiceDto). Pura: testável sem rede. */
  function buildBody(ctx, p) {
    const b = p.buyer, devolution = p.purpose === 'devolution', demo = DEMONSTRATION[p.purpose], inbound = devolution || Boolean(demo?.inbound)
    const finalCustomer = typeof p.isFinalCustomer === 'boolean' ? p.isFinalCustomer : b.ieIndicator === 9
    const method = p.payment?.method ?? ctx.company?.config?.defaultPaymentMethod ?? 'other'
    const receiver = {
      name: b.name, federalTaxNumber: b.document, email: b.email || undefined,
      stateTaxNumberIndicator: ieIndicatorMap[b.ieIndicator], stateTaxNumber: b.stateRegistration || undefined,
      address: { street: b.address.street, number: b.address.number || 'S/N', district: b.address.district, postalCode: String(b.address.zip).replace(/\D/g, ''),
        additionalInformation: b.address.complement || undefined, city: { code: b.address.cityIbge, name: b.address.city, state: b.address.state } },
    }
    return {
      integrationId: String(p.invoiceId).slice(0, 36),
      isFinalCustomer: finalCustomer, operationType: inbound ? 'incoming' : 'outgoing', purposeType: devolution ? 'devolution' : 'normal', destination: p.interstate ? 'interstate' : 'internal',
      presenceType: 'none', operationNature: demo ? demo.nature : devolution ? 'Devolução de venda' : 'Venda de mercadoria', sendEmailToCustomer: false, issue: true,
      additionalInformation: p.note || undefined, referencedDocuments: inbound ? p.referencedKeys.map((accessKey) => ({ accessKey })) : undefined,
      receiver,
      items: p.items.map((i) => itemBody(ctx, i)),
      payments: devolution || demo ? [{ method: 'noPayment', amount: 0 }] : [{ method, amount: invoiceTotal(p) }],                              // enum do provedor (bug 2)
      total: p.taxTotals ? normalTotals(p) : { invoiceAmount: p.total, productAmount: p.total },
    }
  }

  /** Corpo da NFS-e (CreateServiceInvoiceDto). Pura: testável sem rede. Alíquotas em percentual (3 = 3%). */
  function buildServiceBody(ctx, p) {
    const b = p.buyer, s = p.service ?? {}
    const receiver = { name: b.name, federalTaxNumber: b.document, email: b.email || undefined, cityTaxNumber: b.cityTaxNumber || undefined }
    if (b.address) receiver.address = { street: b.address.street, number: b.address.number || 'S/N', district: b.address.district, postalCode: String(b.address.zip).replace(/\D/g, ''),
      additionalInformation: b.address.complement || undefined, city: { code: b.address.cityIbge, name: b.address.city, state: b.address.state } }
    const fsc = s.federalServiceCode ? (String(s.federalServiceCode).includes('.') ? s.federalServiceCode : String(s.federalServiceCode).replace(/^(\d{1,2})(\d{2})$/, (_, a, c) => `${Number(a)}.${c}`)) : undefined
    const total = { invoiceAmount: p.total, serviceAmount: p.total }
    if (s.issRate != null) total.issRate = s.issRate
    if (s.issWithheld != null) total.issWithheld = s.issWithheld
    const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''))
    return clean({
      integrationId: String(p.invoiceId).slice(0, 36), issue: true, sendEmailToCustomer: Boolean(p.sendEmailToCustomer),
      effectiveDate: p.effectiveDate || undefined, description: p.description, additionalInformation: p.note || undefined,
      receiver: clean(receiver),
      federalServiceCode: fsc, cityServiceCode: s.cityServiceCode, nationalTaxationCode: s.nationalTaxationCode ? String(s.nationalTaxationCode).replace(/\D/g, '') : undefined,
      nbsCode: s.nbsCode, cnaeCode: s.cnaeCode ? String(s.cnaeCode).replace(/\D/g, '') : undefined, taxationType: s.taxationType,
      total,
    })
  }

  return {
    name: 'spedy', implemented: true, environments: ['sandbox', 'production'], buildBody, buildServiceBody, buildConsumerBody, models: ['nfe', 'nfce', 'nfse'],

    async emit(ctx, p) {
      const build = { nfse: buildServiceBody, nfce: buildConsumerBody }[p.model] ?? buildBody
      const r = await http(ctx, 'POST', resourceOf(p.model), build(ctx, p))
      if (r.status === 429) return { notSent: true, retryAfterMs: r.retryAfterMs ?? 1000 }       // o provedor não processou: pode reenviar
      if (isAmbiguous(r)) return { ...UNCERTAIN }
      if (r.status === 401 || r.status === 403) return { status: 'error', error: 'Chave da Spedy recusada.' }
      if (!r.ok) return { status: 'error', error: errText(r, ctx.secrets) }
      const m = mapSpedy(r.json ?? {}, ctx.secrets)
      return m.externalId ? m : { ...UNCERTAIN }   // aceitou mas não identificou a nota: reconciliar, nunca reemitir
    },

    async refresh(ctx, inv) {
      if (!inv.externalId) return { status: inv.status }
      const r = await http(ctx, 'GET', `${resourceOf(modelOfInv(inv))}/${encodeURIComponent(inv.externalId)}`, undefined, { idempotent: true })
      return r.ok ? mapSpedy(r.json ?? {}, ctx.secrets) : { status: inv.status, checkFailed: true }
    },

    /** Localiza nota presa SEM external_id pelo integrationId (= id da nota no AuraFiscal). Confere o retorno item a item. */
    async find(ctx, inv) {
      const want = String(inv.id).slice(0, 36)
      for (let page = 1; page <= 3; page++) {
        const qs = page === 1 ? `integrationId=${encodeURIComponent(want)}&pageSize=100` : `integrationId=${encodeURIComponent(want)}&pageSize=100&page=${page}`
        const r = await http(ctx, 'GET', `${resourceOf(modelOfInv(inv))}?${qs}`, undefined, { idempotent: true })
        if (!r.ok) return { inconclusive: true }
        const list = Array.isArray(r.json) ? r.json : (r.json?.items ?? r.json?.data ?? r.json?.results)
        if (!Array.isArray(list)) return { inconclusive: true }
        const hit = list.find((x) => x?.integrationId === want)
        if (hit) return mapSpedy(hit, ctx.secrets)
        if (list.length === 0 && page === 1) return { notFound: true }
        if (!r.json?.hasNext) break
      }
      return { inconclusive: true }   // veio lista mas sem a nota (filtro pode ser ignorado): não afirma que não existe
    },

    async cancel(ctx, inv, reason) {
      if (!inv.externalId) return { ok: false, error: 'Nota sem identificador no provedor.' }
      const r = await http(ctx, 'DELETE', `${resourceOf(modelOfInv(inv))}/${encodeURIComponent(inv.externalId)}`, { reason })   // `reason` (bug 1)
      if (r.status === 429) return { ok: false, notSent: true, retryAfterMs: r.retryAfterMs ?? 1000, error: 'Limite de requisições do provedor. Tente novamente.' }   // #381 C1: o provedor não processou
      if (!r.ok) return { ok: false, network: isAmbiguous(r), error: errText(r, ctx.secrets) }
      const m = mapSpedy(r.json ?? {}, ctx.secrets)
      return { ok: true, confirmed: m.status === 'cancelled', providerStatus: m.providerStatus }   // normalmente assíncrono
    },

    /** CC-e. VALIDAR NO SANDBOX: a resposta de sucesso não é documentada (eventId lido de eventId|id se vier). */
    async correct(ctx, inv, text) {
      if (modelOfInv(inv) === 'nfse') return { ok: false, error: NFSE_NO_CCE }
      if (modelOfInv(inv) === 'nfce') return { ok: false, error: NFCE_NO_CCE }
      if (!inv.externalId) return { ok: false, error: 'Nota sem identificador no provedor.' }
      const r = await http(ctx, 'POST', `/product-invoices/${encodeURIComponent(inv.externalId)}/corrections`, { letter: normalizeLetter(text) })
      if (r.status === 429) return { ok: false, notSent: true, retryAfterMs: r.retryAfterMs ?? 1000, error: 'Limite de requisições do provedor. Tente novamente.' }   // #381: o provedor não processou
      if (!r.ok) return { ok: false, network: isAmbiguous(r), error: errText(r, ctx.secrets) }
      const ev = r.json?.eventId ?? r.json?.id
      return { ok: true, confirmed: false, eventId: typeof ev === 'string' ? ev.slice(0, 80) : undefined }
    },

    async document(ctx, inv, kind) {
      if (!inv.externalId) throw Object.assign(new Error('Nota sem identificador no provedor.'), { status: 409 })
      await limiter.acquire(ctx.company.id)
      return safeDownload(`${base(ctx)}${resourceOf(modelOfInv(inv))}/${encodeURIComponent(inv.externalId)}/${kind}`,
        { headers: { 'X-Api-Key': keyOf(ctx), Accept: '*/*' }, trustedOrigin: base(ctx), fetchImpl, resolve, getUntrusted, secrets: ctx.secrets })
    },

    /** A chave abre a conta neste ambiente? Só leitura. */
    async checkAccount({ environment, apiKey }) {
      const r = await http({ environment }, 'GET', '/companies?page=1&pageSize=1', undefined, { apiKey, schedKey: 'titular', idempotent: true })
      return r.ok ? { ok: true, companies: Number(r.json?.totalCount ?? r.json?.items?.length ?? 0) } : { ok: false, status: r.status }
    },

    /** Cria a empresa na conta titular da AuraWorx. VALIDAR NO SANDBOX: o corpo/retorno de POST /companies não foi confirmado. */
    async provisionCompany(ctx, company) {
      const titularApiKey = await titularKey(ctx.environment)
      if (!titularApiKey) return { ok: false, status: 501, error: 'Falta a chave da conta titular da Spedy (painel do AuraFiscal, em Provedor). Sem ela, informe a chave da empresa (providerApiKey).' }
      const r = await http(ctx, 'POST', '/companies', {
        name: company.legalName, tradeName: company.tradeName || undefined, federalTaxNumber: company.cnpj, email: company.email || undefined,
        taxRegime: company.taxRegime === 'mei' ? 'simplesNacionalMEI' : ['presumido', 'real'].includes(company.taxRegime) ? 'regimeNormal' : 'simplesNacional', stateTaxNumber: company.stateRegistration || undefined,
        address: company.address && { street: company.address.street, number: company.address.number || 'S/N', district: company.address.district,
          postalCode: company.address.zip, city: { code: company.address.cityIbge, name: company.address.city, state: company.address.state } },
      }, { apiKey: titularApiKey, schedKey: 'titular' })
      if (!r.ok) return { ok: false, status: 502, error: errText(r, { titularApiKey }) }
      const apiKey = r.json?.apiKey ?? r.json?.key
      return { ok: true, providerRef: r.json?.id ? String(r.json.id) : undefined, apiKey: typeof apiKey === 'string' ? apiKey : undefined }
    },

    /** Envia o A1 à empresa no Spedy. O arquivo só passa pela memória. Exige a chave titular. */
    async sendCertificate(ctx, { pfx, password }) {
      const ref = await companyRef(ctx); if (ref.error) return { ok: false, status: ref.status, error: ref.error }
      const { titularApiKey } = ref, form = new FormData()
      form.append('certificateFile', new Blob([pfx], { type: 'application/x-pkcs12' }), 'certificado.pfx'); form.append('password', password)
      const r = await http(ctx, 'POST', `/companies/${encodeURIComponent(ref.id)}/certificates`, form, { apiKey: titularApiKey, schedKey: 'titular' })
      if (!r.ok) return { ok: false, status: 502, network: isAmbiguous(r), error: errText(r, { titularApiKey, password }) }
      return { ok: true, providerRef: ref.id, certificateId: r.json?.id ?? null, expiresAt: r.json?.expirationAt ?? null }
    },

    /** Série e CSC da NFC-e. O PUT grava o objeto inteiro: lê, troca só o bloco da NFC-e e devolve o resto igual. */
    async configureConsumer(ctx, { series, nextNumber, tokenId, csc, allowOfflineContingency }) {
      const ref = await companyRef(ctx); if (ref.error) return { ok: false, status: ref.status, error: ref.error }
      const { titularApiKey } = ref, opts = { apiKey: titularApiKey, schedKey: 'titular' }, url = `/companies/${encodeURIComponent(ref.id)}/settings`
      const cur = await http(ctx, 'GET', url, undefined, { ...opts, idempotent: true })
      if (!cur.ok || !cur.json || typeof cur.json !== 'object') return { ok: false, status: 502, error: errText(cur, { titularApiKey }) }
      const was = cur.json.consumerInvoice ?? {}
      const r = await http(ctx, 'PUT', url, { ...cur.json, consumerInvoice: { ...was, series: String(series), ...(nextNumber ? { nextNumber } : {}), tokenId, csc, allowOfflineContingency,
        environmentType: ctx.environment === 'production' ? 'production' : 'development' } }, opts)
      return r.ok ? { ok: true, providerRef: ref.id } : { ok: false, status: 502, error: errText(r, { titularApiKey, csc }) }
    },

    /** Segredos de assinatura candidatos: o da empresa (se houver) + os da conta (env). */
    webhookSecretsFor(company, companySecrets) { return [companySecrets?.webhookSecret, ...webhookSecrets].filter(Boolean) },

    verifyWebhook({ rawBody, headers, secrets, now }) { return verifyWebhook({ rawBody, headers, secrets, toleranceSec, now }) },

    /** Interpreta o corpo (JÁ verificado). Eventos de emissão: invoice.*; os demais (inbound_*) são ignorados. */
    parseWebhook(body) {
      const ev = String(body?.event ?? '')
      const d = body?.data ?? {}
      const cnpj = String(d.company?.federalTaxNumber ?? d.invoice?.company?.federalTaxNumber ?? '').replace(/\D/g, '') || undefined
      if (!/^invoice\./.test(ev)) return { ignored: true, event: ev, cnpj }
      if (d.model && !['productInvoice', 'consumerInvoice', 'serviceInvoice'].includes(d.model)) return { ignored: true, event: ev, cnpj }
      return { event: ev, eventId: body?.id, externalId: d.id, integrationId: d.integrationId, cnpj, environment: normEnvironment(d.environmentType) ?? undefined, result: mapSpedy(d) }
    },
  }
}
