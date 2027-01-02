/**
 * service.js — regras de negócio do AuraFiscal (reaproveita a lógica do módulo fiscal do ERP: lib-invoices/lib-events/rotas).
 * Cada método recebe `tenant` (vindo SÓ do token verificado) e passa para o repositório, que filtra toda query por ele.
 *
 * Princípios herdados do ERP:
 *  - IDEMPOTÊNCIA (#326): desfecho desconhecido da emissão (timeout, rede, 5xx, 2xx sem id) ⇒ { processing, uncertain } — NUNCA
 *    'error': a nota pode existir no provedor e reemitir duplicaria. A reconciliação (find/refresh) resolve.
 *  - MÁQUINA DE ESTADOS (#330): resposta atrasada/obsoleta nunca regride a nota; gravação otimista condicionada ao status lido.
 *  - CANCELAMENTO assíncrono: trava cancel_status='requested' + evento criado ANTES de chamar o provedor (#356).
 *  - CC-e: número sequencial e trava de um envio por vez na tabela de eventos; desfecho desconhecido não reenvia sozinho.
 */
import crypto from 'node:crypto'
import { validateInvoicePayload, validateCompanyInput, simplesSchema, nfceConfigSchema, issuesText } from './validate.js'
import { isOutdated } from './simples.js'
import { buildPatch, canTransition, STUCK_MINUTES, NOT_FOUND_AFTER_MIN, LETTER_MIN, LETTER_MAX, REASON_MIN, REASON_MAX } from './state.js'
import { vaultAad } from './vault.js'
import { todaySP } from './base/versioning.js'
import { RateLimitError } from './limiter.js'
import { registerSecret, sanitizeMessage } from './log.js'

export class HttpError extends Error {
  constructor(status, message, { code, problems, ...extra } = {}) { super(message); this.status = status; this.code = code ?? `http_${status}`; this.problems = problems; Object.assign(this, extra) }
}
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/

const stable = (o) => {
  if (Array.isArray(o)) return `[${o.map(stable).join(',')}]`
  if (o && typeof o === 'object') return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`
  return JSON.stringify(o ?? null)
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
const ageMin = (d, now) => (now().getTime() - new Date(d).getTime()) / 60_000

export function createService({ repo, registry, vault, logger, config = {}, certify = null, now = () => new Date(), today = () => todaySP(now()) }) {
  const log = logger ?? { info() {}, warn() {}, error() {}, debug() {} }
  const track = (tenant, companyId, operation, ok = true) => { repo.incUsage({ tenantSlug: tenant, companyId: companyId ?? '', operation, ok }).catch((e) => log.warn('metering falhou', { message: e.message })) }

  /* ── views ── */
  const companyView = (c) => ({
    id: c.id, provider: c.provider, environment: c.environment, cnpj: c.cnpj, legalName: c.legalName, tradeName: c.tradeName ?? null, taxRegime: c.taxRegime,
    stateRegistration: c.stateRegistration ?? null, email: c.email ?? null, address: c.address ?? null, config: c.config ?? {},
    productionEnabled: Boolean(c.productionEnabled), hasProviderKey: Boolean(c.secretsEnc), providerRef: c.providerRef ?? null, createdAt: c.createdAt,
    simplesOutdated: isOutdated(c.config?.simples, today()),
  })
  const invoiceView = (i) => {
    const gw = registry.get(i.provider), model = i.payload?.model ?? 'nfe'
    const contingency = i.status === 'processing' && i.providerStatus === 'inContingent'   // NFC-e offline: vale desde a emissão; a SEFAZ confirma depois
    return {
      id: i.id, model, contingency, companyId: i.companyId, orderId: i.orderRef ?? null, idempotencyKey: i.idempotencyKey, provider: i.provider, environment: i.environment,
      status: i.status, denied: Boolean(i.denied), number: i.number, series: i.series, accessKey: i.accessKey, protocol: i.protocol, total: Number(i.total),
      providerStatus: i.providerStatus, error: i.errorMessage ?? null, uncertain: Boolean(i.uncertain), cancelStatus: i.cancelStatus ?? null,
      stuck: i.status === 'processing' && !contingency && ageMin(i.createdAt, now) >= STUCK_MINUTES,
      canDownload: (contingency || ['authorized', 'cancelled'].includes(i.status)) && Boolean(i.externalId),
      canCorrect: model === 'nfe' && i.status === 'authorized' && !i.cancelStatus && !i.denied && typeof gw?.correct === 'function' && gw.implemented !== false,
      issuedAt: i.issuedAt ?? null, cancelledAt: i.cancelledAt ?? null, createdAt: i.createdAt, updatedAt: i.updatedAt,
    }
  }
  const eventView = (e) => ({ id: e.id, kind: e.kind, seq: e.seq, text: e.text, status: e.status, error: e.errorMessage ?? null, requestedBy: e.requestedBy ?? null, createdAt: e.createdAt, confirmedAt: e.confirmedAt ?? null })

  /* ── contexto do provedor (segredos só em memória) ── */
  function ctxOf(company) {
    let secrets = {}
    try { secrets = vault.decrypt(company.secretsEnc, vaultAad(company)) } catch { throw new HttpError(500, 'Credenciais da empresa ilegíveis (chave do cofre mudou?).', { code: 'vault_error' }) }
    for (const v of Object.values(secrets)) registerSecret(v)
    return { company, secrets, environment: company.environment }
  }
  const gatewayFor = (company) => {
    const gw = registry.get(company.provider)
    if (!gw) throw new HttpError(422, `Provedor "${company.provider}" desconhecido.`, { code: 'unknown_provider' })
    if (gw.implemented === false) throw new HttpError(501, `Provedor "${company.provider}" ainda não implementado.`, { code: 'gateway_not_implemented' })
    return gw
  }
  async function loadCompany(tenant, id) {
    const c = await repo.getCompany(tenant, id)
    if (!c || !c.active) throw new HttpError(404, 'Empresa não encontrada.', { code: 'company_not_found' })
    return c
  }
  async function loadInvoice(tenant, id) {
    const i = await repo.getInvoice(tenant, id)
    if (!i) throw new HttpError(404, 'Nota não encontrada.', { code: 'invoice_not_found' })
    return i
  }

  /* ── empresas ── */
  async function createCompany(tenant, input) {
    const v = validateCompanyInput(input)
    if (!v.ok) throw new HttpError(422, 'Dados da empresa inválidos.', { code: 'validation', problems: v.problems })
    const c = v.company
    const gw = registry.get(c.provider)
    if (!gw) throw new HttpError(422, `Provedor "${c.provider}" desconhecido.`, { code: 'unknown_provider' })
    if (gw.implemented === false) throw new HttpError(501, `Provedor "${c.provider}" ainda não implementado.`, { code: 'gateway_not_implemented' })
    if (gw.environments?.length && !gw.environments.includes(c.environment)) throw new HttpError(422, `Provedor "${c.provider}" não opera em ${c.environment}.`, { code: 'environment_not_supported' })
    const id = crypto.randomUUID()
    const row = { id, tenantSlug: tenant, provider: c.provider, environment: c.environment, cnpj: c.cnpj, legalName: c.legalName, tradeName: c.tradeName ?? null,
      taxRegime: c.taxRegime, stateRegistration: c.stateRegistration ?? null, email: c.email ?? null, address: c.address ?? null, config: c.config ?? {},
      productionEnabled: c.environment === 'production' ? c.productionEnabled : false, providerRef: null, secretsEnc: null }
    let apiKey = c.providerApiKey, providerRef = null
    if (!apiKey && typeof gw.provisionCompany === 'function') {
      const r = await gw.provisionCompany({ company: row, secrets: {}, environment: c.environment }, row)
      if (!r.ok) throw new HttpError(r.status ?? 502, r.error ?? 'Não foi possível cadastrar a empresa no provedor.', { code: 'provision_failed' })
      apiKey = r.apiKey; providerRef = r.providerRef ?? null
    }
    if (!apiKey) throw new HttpError(422, 'Informe providerApiKey (chave de API da empresa no provedor).', { code: 'provider_key_required' })
    registerSecret(apiKey); if (c.webhookSecret) registerSecret(c.webhookSecret)
    row.providerRef = providerRef
    row.secretsEnc = vault.encrypt({ apiKey, ...(c.webhookSecret ? { webhookSecret: c.webhookSecret } : {}) }, vaultAad(row))
    try { const saved = await repo.insertCompany(row); track(tenant, saved.id, 'company.create'); return companyView(saved) }
    catch (e) { if (e.code === 'DUP_COMPANY') throw new HttpError(409, e.message, { code: 'company_exists' }); throw e }
  }
  const listCompanies = async (tenant) => (await repo.listCompanies(tenant)).map(companyView)
  const getCompany = async (tenant, id) => companyView(await loadCompany(tenant, id))

  /* ── NFC-e, Simples e certificado da empresa ── */
  const parse = (schema, body, message) => { const r = schema.safeParse(body ?? {}); if (!r.success) throw new HttpError(422, message, { code: 'validation', problems: issuesText(r.error) }); return r.data }
  async function configureNfce(tenant, id, body) {
    const c = await loadCompany(tenant, id), gw = gatewayFor(c), ctx = ctxOf(c), d = parse(nfceConfigSchema, body, 'Confira os dados da NFC-e.')
    const csc = d.csc || ctx.secrets.csc
    if (!csc) throw new HttpError(422, 'Informe o código de segurança (CSC) gerado no site da SEFAZ.', { code: 'validation' })
    if (typeof gw.configureConsumer !== 'function') throw new HttpError(501, `O provedor ${c.provider} não emite NFC-e por aqui.`, { code: 'model_not_supported' })
    registerSecret(csc)
    const r = await gw.configureConsumer(ctx, { ...d, csc })
    if (!r.ok) throw new HttpError(r.status ?? 502, sanitizeMessage(r.error), { code: 'nfce_config_refused' })
    const nfce = { series: d.series, tokenId: d.tokenId, allowOfflineContingency: d.allowOfflineContingency, configuredAt: now().toISOString() }
    return companyView(await repo.updateCompany(tenant, id, { config: { ...c.config, nfce }, secretsEnc: vault.encrypt({ ...ctx.secrets, csc }, vaultAad(c)), ...(r.providerRef ? { providerRef: r.providerRef } : {}) }))
  }
  async function configureSimples(tenant, id, body) {
    const c = await loadCompany(tenant, id)
    if (c.taxRegime !== 'simples') throw new HttpError(422, 'Estes dados são só para empresa do Simples Nacional.', { code: 'validation' })
    return companyView(await repo.updateCompany(tenant, id, { config: { ...c.config, simples: parse(simplesSchema, body, 'Confira os dados do Simples.') } }))
  }
  const cert = (tenant, ...a) => { if (!certify) throw new HttpError(503, 'O cofre de certificados não está ligado neste servidor.', { code: 'certify_unavailable' }); return certify(tenant, ...a) }
  const getCertificate = async (tenant, id) => cert(tenant, 'GET', `/certificates/by-cnpj/${(await loadCompany(tenant, id)).cnpj}`)
  /** Leva o certificado guardado ao provedor. Aqui ele só passa pela memória; o resultado fica no registro de uso. */
  async function deliverCertificate(tenant, id, actor) {
    const c = await loadCompany(tenant, id), gw = gatewayFor(c)
    if (typeof gw.sendCertificate !== 'function') throw new HttpError(501, `O provedor ${c.provider} não recebe certificado por aqui.`, { code: 'not_supported' })
    const info = await getCertificate(tenant, id), m = await cert(tenant, 'POST', `/certificates/${info.id}/release`, { body: { purpose: 'provider_upload', destination: c.provider }, actor })
    registerSecret(m.password)
    const pfx = Buffer.from(m.pfx, 'base64'); let r
    try { r = await gw.sendCertificate(ctxOf(c), { pfx, password: m.password }) } catch { r = { ok: false, error: 'Sem resposta do provedor.' } } finally { pfx.fill(0) }
    const error = r.ok ? null : sanitizeMessage(r.error ?? 'O provedor recusou o certificado.')
    await cert(tenant, 'POST', `/certificates/${info.id}/report`, { body: { ok: r.ok, destination: c.provider, detail: error }, actor }).catch((e) => log.warn('registro de uso falhou', { message: e.message }))
    if (r.ok) await repo.updateCompany(tenant, id, { config: { ...c.config, certificate: { fingerprint: info.fingerprint, notAfter: info.notAfter, deliveredAt: now().toISOString() } }, ...(r.providerRef ? { providerRef: r.providerRef } : {}) })
    return { delivered: r.ok, error }
  }
  /** Guarda e já tenta entregar. Falha na entrega não desfaz a guarda: dá para reenviar sem pedir o arquivo de novo. */
  async function putCertificate(tenant, id, { pfx, password, actor }) {
    const c = await loadCompany(tenant, id)
    if (password) registerSecret(password)
    const saved = await cert(tenant, 'PUT', '/certificates', { body: { cnpj: c.cnpj, pfx, password }, actor })
    let d; try { d = await deliverCertificate(tenant, id, actor) } catch (e) { d = { delivered: false, error: e.message } }
    return { certificate: saved, ...d }
  }
  async function certificateStatus(tenant, id) {
    const c = await loadCompany(tenant, id), info = await getCertificate(tenant, id), sent = c.config?.certificate
    return { certificate: info, delivered: sent?.fingerprint === info.fingerprint, deliveredAt: sent?.fingerprint === info.fingerprint ? sent.deliveredAt : null }
  }
  const removeCertificate = async (tenant, id, actor) => cert(tenant, 'DELETE', `/certificates/${(await getCertificate(tenant, id)).id}`, { actor })
  const certificateLog = async (tenant, id) => cert(tenant, 'GET', `/certificates/${(await getCertificate(tenant, id)).id}/log`)
  const claimCertificateAlerts = (tenant) => cert(tenant, 'POST', '/alerts/claim')

  /* ── gravação de resultado (máquina de estados) ── */
  async function applyResult(inv, r) {
    if (r.checkFailed) return inv
    const patch = buildPatch(inv, { ...r, error: r.error ? sanitizeMessage(r.error) : undefined }, now())
    const out = await repo.casInvoice(inv.tenantSlug, inv.id, inv.status, patch)
    if (!out) return (await repo.getInvoice(inv.tenantSlug, inv.id)) ?? inv     // outro processo mudou a nota: devolve o estado atual
    if (out.status === 'cancelled' && inv.status !== 'cancelled') await repo.confirmCancellation(inv.tenantSlug, inv.id)
    return out
  }

  /* ── emissão ── */
  async function emit(tenant, { companyId, payload, idempotencyKey, createdBy, expectedEnvironment }) {
    if (!IDEMPOTENCY_KEY_RE.test(String(idempotencyKey ?? ''))) throw new HttpError(400, 'Informe o cabeçalho Idempotency-Key (1–128 caracteres: letras, números, . _ : -).', { code: 'idempotency_key_required' })
    if (!companyId) throw new HttpError(422, 'Informe companyId.', { code: 'validation', problems: [{ scope: 'payload', message: 'companyId é obrigatório.' }] })
    const requestHash = sha256(stable({ companyId, payload }))

    const replay = async (existing) => {
      if (existing.requestHash !== requestHash) throw new HttpError(409, 'Esta Idempotency-Key já foi usada com um pedido diferente.', { code: 'idempotency_conflict', invoiceId: existing.id })
      return { invoice: existing, replay: true }
    }
    const prior = await repo.findInvoiceByKey(tenant, idempotencyKey)
    if (prior) return replay(prior)

    const company = await loadCompany(tenant, companyId)
    const gw = gatewayFor(company)
    // S5 (#381): o chamador pode declarar o ambiente que espera ('sandbox'|'production'); divergência = nada é gravado nem enviado
    if (expectedEnvironment != null && expectedEnvironment !== '' && expectedEnvironment !== company.environment)
      throw new HttpError(409, `A empresa está em ${company.environment === 'production' ? 'produção' : 'homologação (sandbox)'} no AuraFiscal, mas o ERP espera ${expectedEnvironment === 'production' ? 'produção' : 'homologação (sandbox)'}. Nada foi enviado.`, { code: 'environment_mismatch' })
    if (company.environment === 'production' && !company.productionEnabled) throw new HttpError(409, 'Emissão real bloqueada: libere a produção para esta empresa.', { code: 'production_disabled' })
    const v = validateInvoicePayload(payload, company, { date: today() })
    if (!v.ok) throw new HttpError(422, 'Faltam dados fiscais para emitir.', { code: 'validation', problems: v.problems })
    if (!(gw.models ?? ['nfe']).includes(v.payload.model)) throw new HttpError(501, `O provedor ${company.provider} não emite ${{ nfse: 'NFS-e', nfce: 'NFC-e' }[v.payload.model] ?? 'NF-e'} nesta versão.`, { code: 'model_not_supported' })
    // C2 (#381): o cofre é lido ANTES de gravar a linha — vault_error (chave do cofre mudou) não deixa nota 'processing' presa nem trava o pedido
    const ctx = ctxOf(company)

    let inv
    try {
      inv = await repo.insertInvoice({ id: crypto.randomUUID(), tenantSlug: tenant, companyId: company.id, idempotencyKey, requestHash, orderRef: v.payload.orderId,
        provider: company.provider, environment: company.environment, total: v.payload.total, payload: v.payload, createdBy: createdBy ?? null })
    } catch (e) {
      if (e.code === 'DUP_IDEMPOTENCY') { const again = await repo.findInvoiceByKey(tenant, idempotencyKey); if (again) return replay(again) }
      if (e.code === 'LIVE_ORDER') {
        const live = (await repo.listInvoices(tenant, { orderRef: v.payload.orderId, companyId: company.id })).find((x) => ['processing', 'authorized'].includes(x.status))
        throw new HttpError(409, 'Este pedido já tem uma nota em processamento ou autorizada.', { code: 'order_has_live_invoice', invoiceId: live?.id })
      }
      throw e
    }

    let r
    try { r = await gw.emit(ctx, { ...v.payload, invoiceId: inv.id }) }
    catch (e) {
      if (e instanceof RateLimitError) r = { notSent: true, retryAfterMs: e.retryAfterMs }
      else { log.warn('emit lançou exceção; nota fica em processing/uncertain', { invoiceId: inv.id, message: e.message }); r = { status: 'processing', uncertain: true, providerStatus: 'sem_confirmacao' } }
    }
    if (r.notSent) {   // o provedor não processou: descarta a linha para a MESMA chave poder reenviar
      await repo.discardUnsent(tenant, inv.id)
      track(tenant, company.id, 'invoice.emit', false)
      throw new RateLimitError(r.retryAfterMs)
    }
    const out = await applyResult(inv, r)
    track(tenant, company.id, 'invoice.emit', !['error'].includes(out.status))
    return { invoice: out, replay: false }
  }

  /* ── consulta / reconciliação ── */
  async function reconcileInvoice(inv) {
    const company = await repo.sysGetCompany(inv.companyId)
    if (!company || company.tenantSlug !== inv.tenantSlug) return inv
    const gw = registry.get(company.provider)
    if (!gw || gw.implemented === false) return inv
    const ctx = ctxOf(company)
    let r = null
    if (inv.status === 'processing') {
      if (inv.externalId) r = await gw.refresh(ctx, inv)
      else if (gw.find) {
        const f = await gw.find(ctx, inv)
        if (f.notFound) {
          if (ageMin(inv.createdAt, now) >= NOT_FOUND_AFTER_MIN) r = { status: 'error', error: 'O provedor não recebeu esta nota (confirmado pela consulta). Pode emitir de novo.' }
        } else if (!f.inconclusive && f.status) r = f
      }
    } else if (inv.status === 'authorized' && inv.cancelStatus === 'requested') {
      const x = await gw.refresh(ctx, inv)
      if (x.status === 'cancelled') r = x
    }
    if (!r || r.checkFailed) return inv
    return applyResult(inv, r)
  }

  async function refresh(tenant, id) {
    const inv = await loadInvoice(tenant, id)
    track(tenant, inv.companyId, 'invoice.refresh')
    return reconcileInvoice(inv)
  }
  const getInvoiceView = async (tenant, id) => loadInvoice(tenant, id)
  const listInvoices = async (tenant, filters) => repo.listInvoices(tenant, filters)

  /* ── cancelamento ── */
  async function cancel(tenant, id, { reason, by }) {
    const text = String(reason ?? '').trim()
    if (text.length < REASON_MIN || text.length > REASON_MAX) throw new HttpError(422, `Informe a justificativa do cancelamento (${REASON_MIN} a ${REASON_MAX} caracteres).`, { code: 'validation' })
    const cur = await loadInvoice(tenant, id)
    if (cur.status === 'processing' && cur.providerStatus === 'inContingent') throw new HttpError(409, 'Esta NFC-e saiu em contingência. Só dá para cancelar depois que a SEFAZ confirmar.', { code: 'cancel_not_allowed' })
    const company = await loadCompany(tenant, cur.companyId)
    const gw = gatewayFor(company)
    const ctx = ctxOf(company)   // antes da trava: vault_error não deixa 'cancel_status=requested' preso
    const locked = await repo.setCancelLock(tenant, cur.id, { by, reason: text })
    if (!locked) throw new HttpError(409, cur.cancelStatus ? 'O cancelamento desta nota já foi solicitado e está aguardando confirmação do provedor.' : 'Só é possível cancelar nota autorizada.', { code: 'cancel_not_allowed' })
    let ev = null
    try { ev = await repo.insertEvent({ tenantSlug: tenant, invoiceId: locked.id, kind: 'cancellation', seq: 1, text, status: 'sending', requestedBy: by ?? null }) }
    catch (e) { if (!['EVENT_BUSY', 'EVENT_SEQ'].includes(e.code)) log.warn('evento de cancelamento não gravado', { message: e.message }) }
    let r
    try { r = await gw.cancel(ctx, locked, text) }
    catch (e) {
      if (e instanceof RateLimitError) r = { notSent: true, retryAfterMs: e.retryAfterMs }
      else r = { ok: false, network: true, error: 'Sem resposta do provedor.' }
    }
    if (r.notSent) {   // C1 (#381): limite do provedor — NADA foi enviado; libera a trava (senão ficaria 'requested' para sempre) e o chamador reenvia
      await repo.clearCancelLock(tenant, locked.id)
      if (ev) await repo.finishEvent(tenant, ev.id, 'failed', { error: 'Cancelamento não enviado: limite de requisições do provedor. Tente de novo.' })
      track(tenant, company.id, 'invoice.cancel', false)
      throw new RateLimitError(r.retryAfterMs)
    }
    track(tenant, company.id, 'invoice.cancel', r.ok || Boolean(r.network))
    if (!r.ok && !r.network) {   // recusa definitiva: libera a trava
      await repo.clearCancelLock(tenant, locked.id)
      const msg = sanitizeMessage(r.error ?? 'O provedor recusou o cancelamento.')
      if (ev) await repo.finishEvent(tenant, ev.id, 'failed', { error: msg })
      throw new HttpError(502, msg, { code: 'cancel_refused' })
    }
    if (ev) await repo.finishEvent(tenant, ev.id, r.ok ? (r.confirmed ? 'confirmed' : 'sent') : 'unknown')
    if (r.ok && r.confirmed) return { invoice: await applyResult(locked, { status: 'cancelled', providerStatus: r.providerStatus ?? 'canceled' }), accepted: false }
    return { invoice: await repo.getInvoice(tenant, locked.id), accepted: true }   // assíncrono: continua autorizada com cancelamento pendente
  }

  /* ── carta de correção ── */
  async function correct(tenant, id, { text, by }) {
    const letter = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    if (letter.length < LETTER_MIN || letter.length > LETTER_MAX) throw new HttpError(422, `Informe o texto da correção (${LETTER_MIN} a ${LETTER_MAX} caracteres).`, { code: 'validation' })
    const inv = await loadInvoice(tenant, id)
    if (inv.payload?.model === 'nfce') throw new HttpError(422, 'NFC-e não tem Carta de Correção: cancele e emita outra.', { code: 'correction_not_supported' })
    if (inv.payload?.model === 'nfse') throw new HttpError(422, 'NFS-e não tem Carta de Correção: cancele e emita uma nova nota.', { code: 'correction_not_supported' })
    const company = await loadCompany(tenant, inv.companyId)
    const gw = gatewayFor(company)
    if (typeof gw.correct !== 'function') throw new HttpError(501, `O provedor ${company.provider} não tem Carta de Correção integrada.`, { code: 'correction_not_supported' })
    const ctx = ctxOf(company)   // antes de reservar o número da carta (vault_error não deixa evento 'sending' preso)
    if (inv.status !== 'authorized') throw new HttpError(409, 'Só nota autorizada recebe Carta de Correção.', { code: 'correction_not_allowed' })
    if (inv.denied) throw new HttpError(409, 'Nota denegada não recebe Carta de Correção.', { code: 'correction_not_allowed' })
    if (inv.cancelStatus) throw new HttpError(409, 'Esta nota tem cancelamento solicitado.', { code: 'correction_not_allowed' })
    const rsv = await repo.reserveCorrection(tenant, inv.id, letter, by)
    if (rsv.busy) throw new HttpError(409, 'Já existe uma carta de correção sendo enviada para esta nota. Aguarde o resultado.', { code: 'correction_busy' })
    if (rsv.full) throw new HttpError(409, 'Esta nota já atingiu o limite de 20 cartas de correção.', { code: 'correction_limit' })
    const ev = rsv.event
    const now1 = await repo.getInvoice(tenant, inv.id)
    if (now1?.status !== 'authorized' || now1?.cancelStatus) {
      await repo.finishEvent(tenant, ev.id, 'failed', { error: 'Nota deixou de estar autorizada ou teve cancelamento solicitado.' })
      throw new HttpError(409, 'Esta nota teve o cancelamento solicitado ou deixou de estar autorizada.', { code: 'correction_not_allowed' })
    }
    let r
    try { r = await gw.correct(ctx, inv, letter, { seq: ev.seq }) }
    catch (e) { r = e instanceof RateLimitError ? { notSent: true, retryAfterMs: e.retryAfterMs } : { ok: false, network: true, error: 'Sem resposta do provedor.' } }
    if (r.notSent) {   // limite do provedor: nada foi enviado — libera o número da carta e pede nova tentativa (503 rate_limited)
      await repo.finishEvent(tenant, ev.id, 'failed', { error: 'Carta não enviada: limite de requisições do provedor. Tente de novo.' })
      track(tenant, company.id, 'invoice.correct', false)
      throw new RateLimitError(r.retryAfterMs)
    }
    track(tenant, company.id, 'invoice.correct', r.ok || Boolean(r.network))
    if (!r.ok && !r.network) {
      const msg = sanitizeMessage(r.error ?? 'O provedor recusou a carta de correção.')
      await repo.finishEvent(tenant, ev.id, 'failed', { error: msg })
      throw new HttpError(502, msg, { code: 'correction_refused' })
    }
    if (!r.ok) {   // desfecho desconhecido: não reenvia sozinho
      const done = await repo.finishEvent(tenant, ev.id, 'unknown', { error: 'Sem resposta do provedor. Confira no painel do provedor antes de reenviar.' })
      return { event: eventView(done), accepted: true, warning: done.errorMessage }
    }
    const done = await repo.finishEvent(tenant, ev.id, r.confirmed ? 'confirmed' : 'sent', { providerEventId: r.eventId ?? null })
    return { event: eventView(done), accepted: false }
  }
  async function listEvents(tenant, id) { await loadInvoice(tenant, id); return (await repo.listEvents(tenant, id)).map(eventView) }

  /* ── documentos ── */
  async function document(tenant, id, kind) {
    if (!['pdf', 'xml'].includes(kind)) throw new HttpError(400, 'kind deve ser pdf ou xml.', { code: 'validation' })
    const inv = await loadInvoice(tenant, id)
    if (!['authorized', 'cancelled'].includes(inv.status) && inv.providerStatus !== 'inContingent') throw new HttpError(409, 'A nota ainda não foi autorizada.', { code: 'invoice_not_authorized' })
    const company = await loadCompany(tenant, inv.companyId)
    const gw = gatewayFor(company)
    if (typeof gw.document !== 'function') throw new HttpError(501, 'O provedor não oferece este documento por aqui.', { code: 'document_not_supported' })
    track(tenant, company.id, 'invoice.document')
    const f = await gw.document(ctxOf(company), inv, kind)
    return { buffer: f.buffer, contentType: kind === 'pdf' ? 'application/pdf' : 'application/xml; charset=utf-8', filename: `${inv.payload?.model ?? 'nfe'}-${String(inv.number ?? inv.id).replace(/[^\w-]/g, '')}.${kind}` }
  }

  /* ── webhooks ── */
  async function handleWebhook(provider, { rawBody, headers }) {
    const gw = registry.get(provider)
    if (!gw || typeof gw.verifyWebhook !== 'function' || gw.implemented === false) throw new HttpError(404, 'Rota não encontrada.', { code: 'not_found' })
    let body
    try { body = JSON.parse(rawBody.toString('utf8')) } catch { throw new HttpError(400, 'Corpo inválido.', { code: 'bad_body' }) }
    const hint = gw.parseWebhook(body)
    // candidatos de segredo: os da conta (env) + os cadastrados nas empresas com este CNPJ
    let secrets = [...gw.webhookSecretsFor(null, null)]
    let companies = []
    if (hint.cnpj) {
      companies = await repo.sysFindCompaniesByCnpj(provider, hint.cnpj)
      for (const c of companies) { try { secrets.push(...gw.webhookSecretsFor(c, vault.decrypt(c.secretsEnc, vaultAad(c)))) } catch { /* cofre ilegível: ignora */ } }
    }
    const v = gw.verifyWebhook({ rawBody, headers, secrets, now: () => now().getTime() })
    if (!v.ok) { log.warn('webhook rejeitado', { provider, reason: v.reason }); throw new HttpError(401, 'Assinatura inválida.', { code: 'bad_signature', reason: v.reason }) }
    if (hint.ignored) return { ok: true, ignored: true }
    if (!hint.cnpj || !companies.length) { log.warn('webhook de empresa desconhecida', { provider }); return { ok: true, ignored: true, reason: 'unknown_company' } }
    const company = hint.environment ? companies.find((c) => c.environment === hint.environment) ?? (companies.length === 1 ? companies[0] : null) : (companies.length === 1 ? companies[0] : null)
    if (!company) { log.warn('webhook ambíguo entre ambientes', { provider }); return { ok: true, ignored: true, reason: 'ambiguous_company' } }
    const tenant = company.tenantSlug

    const begin = await repo.beginDelivery({ provider, webhookId: v.id, event: hint.event, tenantSlug: tenant, companyId: company.id })
    if (begin.duplicate) return { ok: true, duplicate: true }
    try {
      const inv = await repo.findInvoiceByProviderRef(tenant, company.id, { externalId: hint.externalId, integrationId: hint.integrationId })
      if (!inv) { await repo.finishDelivery(provider, v.id, 'ignored', 'nota desconhecida'); return { ok: true, ignored: true, reason: 'unknown_invoice' } }
      const out = await applyResult(inv, hint.result)
      await repo.resetCheck(tenant, inv.id)
      track(tenant, company.id, 'webhook.received')
      await repo.finishDelivery(provider, v.id, 'processed')
      return { ok: true, status: out.status }
    } catch (e) {
      await repo.finishDelivery(provider, v.id, 'failed', sanitizeMessage(e.message)).catch(() => {})
      throw e   // 500: o provedor reentrega e a entrega "failed" é reprocessada
    }
  }

  /* ── reconciliador periódico (todas as tenants; cada nota segue com o seu tenant) ── */
  async function reconcileDue() {
    let n = 0
    for (const inv of await repo.sysClaimDue(20)) {
      try { await reconcileInvoice(inv); n++ } catch (e) { log.warn('reconciliação falhou', { invoiceId: inv.id, message: e.message }) }
    }
    return n
  }
  let timer = null
  function startReconciler(ms = config.reconcileIntervalMs ?? 60_000) {
    if (timer) return
    timer = setInterval(() => { reconcileDue().catch((e) => log.warn('reconciler tick', { message: e.message })) }, ms)
    timer.unref?.()
  }
  const stopReconciler = () => { if (timer) clearInterval(timer); timer = null }

  const usage = async (tenant, range) => repo.getUsage(tenant, range)

  return { configureNfce, configureSimples, putCertificate, deliverCertificate, certificateStatus, removeCertificate, certificateLog, claimCertificateAlerts, createCompany, listCompanies, getCompany, emit, refresh, cancel, correct, listEvents, document, handleWebhook, reconcileDue, reconcileInvoice,
    startReconciler, stopReconciler, getInvoice: getInvoiceView, listInvoices, usage, invoiceView, companyView, eventView, _canTransition: canTransition }
}
