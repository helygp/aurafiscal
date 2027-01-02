/**
 * gateways/mock.js — gateway 'mock' (simulador). Mesmo contrato do Spedy; sem rede. Usado em dev, no sandbox interno e
 * nos testes de serviço. Comportamento controlado pelo documento do destinatário (últimos dígitos):
 *   ...000 → rejeitada · ...111 → denegada · ...222 → emissão com desfecho desconhecido (uncertain) · ...333 → lenta
 *   (fica em processamento até o 2º refresh) · ...444 em NFC-e → contingência (autoriza no 2º refresh) · demais → autorizada na hora.
 * Estado em memória por instância (não persiste entre reinícios).
 */
import crypto from 'node:crypto'

export function createMockGateway({ async: forceAsync = false } = {}) {
  const notes = new Map()   // integrationId → { status, refreshes, ... }
  const fakeKey = () => ('99' + crypto.randomBytes(21).toString('hex')).replace(/[a-f]/g, (c) => String(c.charCodeAt(0) % 10)).slice(0, 44).padEnd(44, '0')

  const authorize = (n) => ({ status: 'authorized', providerStatus: 'authorized', number: n.number, series: '1', accessKey: n.accessKey, protocol: n.protocol, externalId: n.externalId })

  const contingency = (n) => ({ status: 'processing', providerStatus: 'inContingent', number: n.number, series: '1', accessKey: n.accessKey, externalId: n.externalId })

  return {
    name: 'mock', implemented: true, environments: ['sandbox'], models: ['nfe', 'nfce', 'nfse'], notes,
    async emit(_ctx, p) {
      const doc = String(p.buyer?.document ?? '')
      if (notes.has(p.invoiceId)) { const n = notes.get(p.invoiceId); return n.status === 'authorized' ? authorize(n) : { status: 'processing', externalId: n.externalId, providerStatus: 'enqueued' } }
      if (doc.endsWith('000')) return { status: 'rejected', providerStatus: 'rejected', error: 'Mock: documento terminado em 000 é rejeitado de propósito.' }
      if (doc.endsWith('111')) return { status: 'rejected', denied: true, providerStatus: 'denied', error: 'Mock: nota denegada de propósito.' }
      const num = String(Math.floor(Date.now() / 1000) % 1_000_000_000)
      const n = { model: p.model ?? 'nfe', total: p.total, externalId: `mock-${crypto.randomUUID()}`, number: num, accessKey: fakeKey(), protocol: `MOCK${num}`, status: 'authorized', refreshes: 0, integrationId: p.invoiceId, corrections: 0 }
      if (doc.endsWith('222')) { n.status = 'authorized'; notes.set(p.invoiceId, n); return { status: 'processing', uncertain: true, providerStatus: 'sem_confirmacao' } }
      if (doc.endsWith('444') && p.model === 'nfce') { n.status = 'processing'; n.contingency = true; notes.set(p.invoiceId, n); return contingency(n) }
      if (doc.endsWith('333') || forceAsync) { n.status = 'processing'; notes.set(p.invoiceId, n); return { status: 'processing', externalId: n.externalId, providerStatus: 'enqueued' } }
      notes.set(p.invoiceId, n)
      return authorize(n)
    },
    async refresh(_ctx, inv) {
      const n = [...notes.values()].find((x) => x.externalId === inv.externalId)
      if (!n) return { status: inv.status, providerStatus: inv.providerStatus }
      if (n.status === 'processing' && ++n.refreshes >= 2) n.status = 'authorized'
      if (n.status === 'cancelled') return { status: 'cancelled', providerStatus: 'canceled', externalId: n.externalId }
      return n.status === 'authorized' ? authorize(n) : n.contingency ? contingency(n) : { status: 'processing', providerStatus: 'enqueued', externalId: n.externalId }
    },
    async find(_ctx, inv) {
      const n = notes.get(inv.id)
      if (!n) return { notFound: true }
      return n.status === 'authorized' ? authorize(n) : { status: 'processing', externalId: n.externalId, providerStatus: 'enqueued' }
    },
    async cancel(_ctx, inv) {
      const n = [...notes.values()].find((x) => x.externalId === inv.externalId)
      if (n) n.status = 'cancelled'
      return { ok: true, confirmed: true }
    },
    async correct() { return { ok: true, confirmed: true, eventId: `mock-cce-${crypto.randomUUID()}` } },
    async document(_ctx, inv, kind) {
      if (kind !== 'xml') return { buffer: Buffer.from('%PDF-1.4\n% mock DANFE sem valor fiscal\n%%EOF\n'), contentType: 'application/pdf' }
      if (inv.payload?.model === 'nfce') {
        const url = `https://www.homologacao.nfce.fazenda.sp.gov.br/qrcode?p=${inv.accessKey}|3|2`
        return { buffer: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<mock><infNFeSupl><qrCode><![CDATA[${url}]]></qrCode><urlChave>https://www.homologacao.nfce.fazenda.sp.gov.br/consulta</urlChave></infNFeSupl></mock>\n`), contentType: 'application/xml' }
      }
      return { buffer: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<mock nota="${inv.number}" chave="${inv.accessKey}">Documento simulado, sem valor fiscal.</mock>\n`), contentType: 'application/xml' }
    },
    async provisionCompany() { return { ok: true, providerRef: `mock-co-${crypto.randomUUID()}`, apiKey: 'mock-api-key' } },
    async sendCertificate() { return { ok: true, certificateId: `mock-cert-${crypto.randomUUID()}` } },
    async configureConsumer() { return { ok: true } },
    webhookSecretsFor() { return [] },
    verifyWebhook() { return { ok: false, reason: 'secret' } },
    parseWebhook() { return { ignored: true } },
  }
}
