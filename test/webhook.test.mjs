/**
 * Bug 8 — webhooks assinados (Standard Webhooks / HMAC-SHA256): válido, inválido, timestamp velho, dedupe, rotação de segredo.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { makeEnv, payloadInput, WH_SECRET, CNPJ_EMIT } from './helpers.mjs'
import { verifyWebhook, signWebhook } from '../src/webhooks.js'

describe('verifyWebhook (unidade)', () => {
  const secret = WH_SECRET, id = 'msg_1', ts = 1_800_000_000, body = Buffer.from('{"a":1}')
  const now = () => ts * 1000
  const good = () => signWebhook({ id, timestamp: ts, body, secret })
  const hd = (o = {}) => ({ 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': good(), ...o })

  test('assinatura válida', () => assert.deepEqual(verifyWebhook({ rawBody: body, headers: hd(), secrets: [secret], now }), { ok: true, id, matched: 0 }))
  test('corpo adulterado', () => assert.equal(verifyWebhook({ rawBody: Buffer.from('{"a":2}'), headers: hd(), secrets: [secret], now }).reason, 'signature'))
  test('segredo errado', () => assert.equal(verifyWebhook({ rawBody: body, headers: hd(), secrets: ['whsec_' + Buffer.from('outro-segredo-qualquer-123').toString('base64')], now }).reason, 'signature'))
  test('id diferente do assinado', () => assert.equal(verifyWebhook({ rawBody: body, headers: hd({ 'webhook-id': 'msg_2' }), secrets: [secret], now }).reason, 'signature'))
  test('timestamp velho (> 5 min) e futuro', () => {
    const old = ts - 301, fut = ts + 301
    assert.equal(verifyWebhook({ rawBody: body, headers: hd({ 'webhook-timestamp': String(old), 'webhook-signature': signWebhook({ id, timestamp: old, body, secret }) }), secrets: [secret], now }).reason, 'timestamp')
    assert.equal(verifyWebhook({ rawBody: body, headers: hd({ 'webhook-timestamp': String(fut), 'webhook-signature': signWebhook({ id, timestamp: fut, body, secret }) }), secrets: [secret], now }).reason, 'timestamp')
    assert.equal(verifyWebhook({ rawBody: body, headers: hd({ 'webhook-timestamp': String(ts - 299), 'webhook-signature': signWebhook({ id, timestamp: ts - 299, body, secret }) }), secrets: [secret], now }).ok, true)
  })
  test('timestamp não numérico / headers ausentes / sem segredo configurado', () => {
    assert.equal(verifyWebhook({ rawBody: body, headers: hd({ 'webhook-timestamp': 'abc' }), secrets: [secret], now }).reason, 'timestamp')
    assert.equal(verifyWebhook({ rawBody: body, headers: { 'webhook-id': id }, secrets: [secret], now }).reason, 'headers')
    assert.equal(verifyWebhook({ rawBody: body, headers: hd(), secrets: [], now }).reason, 'secret')
  })
  test('rotação: vários "v1,…" no header — vale se qualquer um bater', () => {
    const stale = 'v1,' + crypto.randomBytes(32).toString('base64')
    assert.equal(verifyWebhook({ rawBody: body, headers: hd({ 'webhook-signature': `${stale} ${good()}` }), secrets: [secret], now }).ok, true)
    assert.equal(verifyWebhook({ rawBody: body, headers: hd({ 'webhook-signature': `${stale} v1,AAAA` }), secrets: [secret], now }).ok, false)
  })
  test('rotação do lado do segredo: aceita o novo ou o antigo', () => {
    const novo = 'whsec_' + Buffer.from('novo-segredo-de-teste-000000').toString('base64')
    assert.equal(verifyWebhook({ rawBody: body, headers: hd(), secrets: [novo, secret], now }).matched, 1)
  })
  test('versão de assinatura desconhecida (v2) é ignorada', () => {
    assert.equal(verifyWebhook({ rawBody: body, headers: hd({ 'webhook-signature': good().replace('v1,', 'v2,') }), secrets: [secret], now }).reason, 'signature')
  })
})

describe('POST /v1/webhooks/spedy (ponta a ponta)', () => {
  let env, company
  const ord = (() => { let n = 0; return () => `ped-wh-${++n}` })()
  before(async () => { env = await makeEnv(); company = await env.createCompany() })
  after(async () => { await env.close() })

  const pending = async () => {
    env.sim.emitStatus = 'enqueued'
    const inv = (await env.emit('fastmalhas', company.id, { payload: payloadInput({ orderId: ord() }) })).json
    return { inv, ext: env.sim.byIntegration(inv.id) }
  }
  const event = (ext, status, over = {}) => ({ id: crypto.randomUUID(), event: 'invoice.status_changed',
    data: { id: ext.id, integrationId: ext.integrationId, status, model: 'productInvoice', environmentType: 'sandbox', number: ext.number, series: '1', accessKey: ext.accessKey,
      authorization: { date: '2026-10-24T10:00:00Z', protocol: '135000000000042' }, processingDetail: { status: 'success', message: 'Autorizado o uso da NF-e' }, company: { federalTaxNumber: CNPJ_EMIT }, ...over } })

  test('assinatura válida ⇒ 200 e a nota é autorizada com protocolo de authorization.protocol', async () => {
    const { inv, ext } = await pending()
    const r = await env.webhook('spedy', event(ext, 'authorized'))
    assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.status, 'authorized')
    const got = (await env.call('GET', `/v1/invoices/${inv.id}`)).json
    assert.equal(got.status, 'authorized'); assert.equal(got.protocol, '135000000000042')
  })
  test('assinatura inválida ⇒ 401 e a nota NÃO muda', async () => {
    const { inv, ext } = await pending()
    const r = await env.webhook('spedy', event(ext, 'authorized'), { signature: 'v1,' + crypto.randomBytes(32).toString('base64') })
    assert.equal(r.status, 401)
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`)).json.status, 'processing')
  })
  test('segredo errado (atacante assina com outro segredo) ⇒ 401', async () => {
    const { inv, ext } = await pending()
    const r = await env.webhook('spedy', event(ext, 'authorized'), { secret: 'whsec_' + Buffer.from('chave-do-atacante-00000000').toString('base64') })
    assert.equal(r.status, 401); assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`)).json.status, 'processing')
  })
  test('timestamp velho ⇒ 401 (replay)', async () => {
    const { inv, ext } = await pending()
    const r = await env.webhook('spedy', event(ext, 'authorized'), { timestamp: Math.floor(Date.now() / 1000) - 3600 })
    assert.equal(r.status, 401); assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`)).json.status, 'processing')
  })
  test('sem cabeçalhos de assinatura ⇒ 401', async () => {
    const { ext } = await pending()
    const res = await fetch(`${env.base}/v1/webhooks/spedy`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event(ext, 'authorized')) })
    assert.equal(res.status, 401)
  })
  test('corpo adulterado depois de assinado ⇒ 401', async () => {
    const { ext } = await pending()
    const good = event(ext, 'rejected'); const raw = JSON.stringify(good)
    const sig = signWebhook({ id: 'x1', timestamp: Math.floor(Date.now() / 1000), body: Buffer.from(raw), secret: WH_SECRET })
    const r = await env.webhook('spedy', raw.replace('rejected', 'authorized'), { id: 'x1', signature: sig })
    assert.equal(r.status, 401)
  })
  test('dedupe por webhook-id: reentrega não reprocessa', async () => {
    const { ext } = await pending()
    const ev = event(ext, 'authorized'), id = crypto.randomUUID()
    const a = await env.webhook('spedy', ev, { id }); const b = await env.webhook('spedy', ev, { id })
    assert.equal(a.status, 200); assert.equal(a.json.duplicate, undefined)
    assert.equal(b.status, 200); assert.equal(b.json.duplicate, true)
    assert.equal([...env.repo._dump().deliveries.values()].filter((d) => d.webhookId === id).length, 1)
  })
  test('entrega que falhou no processamento é reprocessada na reentrega (mesmo webhook-id)', async () => {
    const { inv, ext } = await pending()
    const ev = event(ext, 'authorized'), id = crypto.randomUUID()
    const orig = env.repo.casInvoice; let boom = true
    env.repo.casInvoice = async (...a) => { if (boom) { boom = false; throw new Error('db fora do ar') } return orig(...a) }
    const a = await env.webhook('spedy', ev, { id }); env.repo.casInvoice = orig
    assert.equal(a.status, 500)
    const b = await env.webhook('spedy', ev, { id })
    assert.equal(b.status, 200); assert.equal(b.json.duplicate, undefined)
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`)).json.status, 'authorized')
  })
  test('webhook atrasado/obsoleto não regride a nota (authorized não volta a processing)', async () => {
    const { inv, ext } = await pending()
    await env.webhook('spedy', event(ext, 'authorized'))
    const r = await env.webhook('spedy', event(ext, 'enqueued'))
    assert.equal(r.status, 200)
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`)).json.status, 'authorized')
  })
  test('denied via webhook ⇒ rejected + denied', async () => {
    const { inv, ext } = await pending()
    await env.webhook('spedy', event(ext, 'denied', { authorization: { protocol: null } }))
    const got = (await env.call('GET', `/v1/invoices/${inv.id}`)).json
    assert.equal(got.status, 'rejected'); assert.equal(got.denied, true)
  })
  test('cancelamento confirmado via webhook fecha o pedido de cancelamento', async () => {
    const { inv, ext } = await pending()
    await env.webhook('spedy', event(ext, 'authorized'))
    await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { body: { reason: 'Cancelamento por solicitação do cliente' } })
    await env.webhook('spedy', event(ext, 'canceled'))
    const got = (await env.call('GET', `/v1/invoices/${inv.id}`)).json
    assert.equal(got.status, 'cancelled'); assert.equal(got.cancelStatus, null)
    assert.equal((await env.call('GET', `/v1/invoices/${inv.id}/events`)).json.events[0].status, 'confirmed')
  })
  test('eventos de notas recebidas (inbound_*) e NFS-e são ignorados, mas verificados', async () => {
    const r = await env.webhook('spedy', { id: crypto.randomUUID(), event: 'inbound_invoice.detected', data: { company: { federalTaxNumber: CNPJ_EMIT } } })
    assert.equal(r.status, 200); assert.equal(r.json.ignored, true)
    const bad = await env.webhook('spedy', { id: 'z', event: 'inbound_invoice.detected', data: {} }, { signature: 'v1,AAAA' })
    assert.equal(bad.status, 401)
  })
  test('nota desconhecida (emitida fora do AuraFiscal) é ignorada com 200', async () => {
    const r = await env.webhook('spedy', event({ id: crypto.randomUUID(), integrationId: 'nao-e-nossa', number: 1, accessKey: 'k' }, 'authorized'))
    assert.equal(r.status, 200); assert.equal(r.json.reason, 'unknown_invoice')
  })
  test('empresa desconhecida (CNPJ não cadastrado) ⇒ 200 ignorado, sem tocar em nada', async () => {
    const r = await env.webhook('spedy', event({ id: 'a', integrationId: 'b' }, 'authorized', { company: { federalTaxNumber: '99999999000191' } }))
    assert.equal(r.status, 200); assert.equal(r.json.reason, 'unknown_company')
  })
  test('provedor sem webhook/inexistente ⇒ 404; JSON inválido ⇒ 400', async () => {
    assert.equal((await env.webhook('secondary', { a: 1 })).status, 404)
    assert.equal((await env.webhook('naoexiste', { a: 1 })).status, 404)
    const raw = '{quebrado'
    const r = await env.webhook('spedy', raw)
    assert.equal(r.status, 400)
  })
  test('segredo específico da empresa também vale (conta separada no provedor)', async () => {
    const own = 'whsec_' + Buffer.from('segredo-so-desta-empresa-0001').toString('base64')
    const e2 = await makeEnv({ envVars: { SPEDY_WEBHOOK_SECRETS: '' } })
    try {
      const co = await e2.createCompany('fastmalhas', { webhookSecret: own })
      e2.sim.emitStatus = 'enqueued'
      const inv = (await e2.emit('fastmalhas', co.id, { payload: payloadInput({ orderId: 'o1' }) })).json
      const ext = e2.sim.byIntegration(inv.id)
      const ev = event(ext, 'authorized')
      assert.equal((await e2.webhook('spedy', ev, { secret: WH_SECRET })).status, 401)       // segredo da "conta" não configurado
      assert.equal((await e2.webhook('spedy', ev, { secret: own })).status, 200)
      assert.equal((await e2.call('GET', `/v1/invoices/${inv.id}`)).json.status, 'authorized')
    } finally { await e2.close() }
  })
})
