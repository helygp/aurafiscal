/**
 * Autenticação service-to-service (JWT HS256 escopado) e isolamento por tenant: TODA leitura/escrita filtrada pelo tenant do token.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { SignJWT } from 'jose'
import { makeEnv, payloadInput, companyInput, MASTER, CNPJ_EMIT, API_KEY_A, API_KEY_B, cnpj } from './helpers.mjs'
import { signServiceToken, deriveTenantSecret, createServiceAuth } from '../src/auth.js'

let env, coA, coB, invA
const kOf = (slug) => new Uint8Array(deriveTenantSecret(MASTER, slug))
before(async () => {
  env = await makeEnv()
  env.sim.keys.add(API_KEY_B)
  coA = await env.createCompany('tenant-a')
  coB = await env.createCompany('tenant-b', { cnpj: cnpj('998887770001'), providerApiKey: API_KEY_B })
  env.sim.emitStatus = 'authorized'
  invA = (await env.emit('tenant-a', coA.id, { key: 'same-key', payload: payloadInput({ orderId: 'P1' }) })).json
})
after(async () => { await env.close() })

describe('autenticação', () => {
  test('sem token / token lixo / esquema errado ⇒ 401', async () => {
    assert.equal((await env.call('GET', '/v1/companies', { noAuth: true })).status, 401)
    assert.equal((await env.call('GET', '/v1/companies', { tok: 'lixo' })).status, 401)
    const r = await fetch(`${env.base}/v1/companies`, { headers: { Authorization: `Basic ${await env.token('tenant-a')}` } })
    assert.equal(r.status, 401)
  })
  test('token com escopo errado ⇒ 401', async () => {
    const k = kOf('tenant-a')
    const t = await new SignJWT({ tenantSlug: 'tenant-a', scope: 'assistant-gateway' }).setProtectedHeader({ alg: 'HS256' }).setIssuer('aura-api').setAudience('aurafiscal').setIssuedAt().setExpirationTime('5m').sign(k)
    assert.equal((await env.call('GET', '/v1/companies', { tok: t })).status, 401)
  })
  test('token expirado ⇒ 401', async () => {
    const k = kOf('tenant-a')
    const t = await new SignJWT({ tenantSlug: 'tenant-a', scope: 'fiscal' }).setProtectedHeader({ alg: 'HS256' }).setIssuer('aura-api').setAudience('aurafiscal').setIssuedAt(Math.floor(Date.now() / 1000) - 3600).setExpirationTime(Math.floor(Date.now() / 1000) - 1800).sign(k)
    assert.equal((await env.call('GET', '/v1/companies', { tok: t })).status, 401)
  })
  test('token sem expiração ou com vida longa demais ⇒ 401', async () => {
    const k = kOf('tenant-a')
    const noExp = await new SignJWT({ tenantSlug: 'tenant-a', scope: 'fiscal' }).setProtectedHeader({ alg: 'HS256' }).setIssuer('aura-api').setAudience('aurafiscal').setIssuedAt().sign(k)
    const long = await new SignJWT({ tenantSlug: 'tenant-a', scope: 'fiscal' }).setProtectedHeader({ alg: 'HS256' }).setIssuer('aura-api').setAudience('aurafiscal').setIssuedAt().setExpirationTime('1d').sign(k)
    assert.equal((await env.call('GET', '/v1/companies', { tok: noExp })).status, 401)
    assert.equal((await env.call('GET', '/v1/companies', { tok: long })).status, 401)
  })
  test('alg=none ⇒ 401', async () => {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const t = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ tenantSlug: 'tenant-a', scope: 'fiscal', iss: 'aura-api', aud: 'aurafiscal', iat: 1, exp: 9999999999 })}.`
    assert.equal((await env.call('GET', '/v1/companies', { tok: t })).status, 401)
  })
  test('tenant A forjando token de tenant B (assinado com a chave de A) ⇒ 401', async () => {
    const forged = await signServiceToken({ tenantSlug: 'tenant-b', secret: deriveTenantSecret(MASTER, 'tenant-a') })
    assert.equal((await env.call('GET', '/v1/companies', { tok: forged })).status, 401)
  })
  test('assinar direto com o segredo-mestre só vale com AURAFISCAL_ALLOW_SHARED_SIGNING', async () => {
    const t = await signServiceToken({ tenantSlug: 'tenant-a', secret: MASTER })
    assert.equal((await env.call('GET', '/v1/companies', { tok: t })).status, 401)
    const shared = createServiceAuth({ master: MASTER, allowShared: true })
    assert.deepEqual((await shared.verify(t)).tenantSlug, 'tenant-a')
  })
  test('tenantSlug malformado ⇒ recusado ao assinar e ao verificar', async () => {
    await assert.rejects(() => signServiceToken({ tenantSlug: '../x', secret: 'a' }))
    const a = createServiceAuth({ master: MASTER })
    const k = kOf('../x')
    const t = await new SignJWT({ tenantSlug: '../x', scope: 'fiscal' }).setProtectedHeader({ alg: 'HS256' }).setIssuer('aura-api').setAudience('aurafiscal').setIssuedAt().setExpirationTime('5m').sign(k)
    await assert.rejects(() => a.verify(t), /unauthorized/)
  })
  test('tenant vem SÓ do token: cabeçalhos/body/query tentando trocar de tenant são ignorados', async () => {
    const r = await env.call('GET', `/v1/invoices/${invA.id}?tenant=tenant-a&tenantSlug=tenant-a`, { tenant: 'tenant-b', headers: { 'X-Tenant': 'tenant-a', 'X-Tenant-Slug': 'tenant-a' } })
    assert.equal(r.status, 404)
  })
})

describe('isolamento: tenant B não enxerga nem mexe em nada do tenant A', () => {
  test('empresas: listagem e leitura direta', async () => {
    assert.deepEqual((await env.call('GET', '/v1/companies', { tenant: 'tenant-a' })).json.companies.map((c) => c.id), [coA.id])
    assert.deepEqual((await env.call('GET', '/v1/companies', { tenant: 'tenant-b' })).json.companies.map((c) => c.id), [coB.id])
    assert.equal((await env.call('GET', `/v1/companies/${coA.id}`, { tenant: 'tenant-b' })).status, 404)
  })
  test('notas: leitura, listagem, eventos', async () => {
    assert.equal((await env.call('GET', `/v1/invoices/${invA.id}`, { tenant: 'tenant-a' })).status, 200)
    assert.equal((await env.call('GET', `/v1/invoices/${invA.id}`, { tenant: 'tenant-b' })).status, 404)
    assert.equal((await env.call('GET', `/v1/invoices/${invA.id}/events`, { tenant: 'tenant-b' })).status, 404)
    assert.equal((await env.call('GET', '/v1/invoices', { tenant: 'tenant-b' })).json.invoices.length, 0)
    assert.equal((await env.call('GET', `/v1/invoices?orderId=P1&companyId=${coA.id}`, { tenant: 'tenant-b' })).json.invoices.length, 0)
    assert.equal((await env.call('GET', '/v1/invoices', { tenant: 'tenant-a' })).json.invoices.length, 1)
  })
  test('ações sobre a nota alheia: refresh, cancel, correct, document ⇒ 404 e nada chega ao provedor', async () => {
    env.sim.requests.length = 0
    for (const [m, p, body] of [['POST', 'refresh'], ['POST', 'cancel', { reason: 'Tentativa de cancelar nota de outro tenant' }], ['POST', 'correct', { text: 'Tentativa de corrigir nota de outro tenant' }], ['GET', 'document?kind=pdf']])
      assert.equal((await env.call(m, `/v1/invoices/${invA.id}/${p}`, { tenant: 'tenant-b', body })).status, 404, p)
    assert.equal(env.sim.requests.length, 0)
    assert.equal((await env.call('GET', `/v1/invoices/${invA.id}`, { tenant: 'tenant-a' })).json.cancelStatus, null)
  })
  test('emitir com a empresa do outro tenant ⇒ 404', async () => {
    const r = await env.emit('tenant-b', coA.id, { payload: payloadInput({ orderId: 'P9' }) })
    assert.equal(r.status, 404); assert.equal(r.json.code, 'company_not_found')
  })
  test('Idempotency-Key é por tenant: a mesma chave em tenants diferentes são notas diferentes', async () => {
    const b = await env.emit('tenant-b', coB.id, { key: 'same-key', payload: payloadInput({ orderId: 'P1' }) })
    assert.equal(b.status, 201); assert.notEqual(b.json.id, invA.id)
    assert.equal((await env.call('GET', `/v1/invoices/${invA.id}`, { tenant: 'tenant-a' })).json.companyId, coA.id)
  })
  test('pedido vivo é por tenant: o mesmo orderId convive em A e B; o conflito só ocorre dentro do mesmo tenant', async () => {
    const r = await env.emit('tenant-b', coB.id, { payload: payloadInput({ orderId: 'P1' }) })
    assert.equal(r.status, 409)      // B já emitiu o P1 no teste anterior (conflito DENTRO de B)
    const c = await env.emit('tenant-b', coB.id, { payload: payloadInput({ orderId: 'P-novo' }) })
    assert.equal(c.status, 201)
  })
  test('CNPJ repetido no mesmo provedor/ambiente é bloqueado entre tenants (webhook identifica a empresa pelo CNPJ)', async () => {
    const r = await env.call('POST', '/v1/companies', { tenant: 'tenant-b', body: companyInput({ providerApiKey: API_KEY_B }) })   // CNPJ de A
    assert.equal(r.status, 409); assert.equal(r.json.code, 'company_exists')
  })
  test('webhook cai na nota do tenant certo (resolvido pelo CNPJ da empresa)', async () => {
    env.sim.emitStatus = 'enqueued'
    const a = (await env.emit('tenant-a', coA.id, { payload: payloadInput({ orderId: 'W1' }) })).json
    const ext = env.sim.byIntegration(a.id)
    const r = await env.webhook('spedy', { id: 'e1', event: 'invoice.authorized', data: { id: ext.id, integrationId: a.id, status: 'authorized', model: 'productInvoice', company: { federalTaxNumber: CNPJ_EMIT }, authorization: { protocol: 'P' } } })
    assert.equal(r.status, 200)
    assert.equal((await env.call('GET', `/v1/invoices/${a.id}`, { tenant: 'tenant-a' })).json.status, 'authorized')
    assert.equal((await env.call('GET', `/v1/invoices/${a.id}`, { tenant: 'tenant-b' })).status, 404)
  })
  test('webhook com integrationId de OUTRO tenant não altera a nota dele', async () => {
    env.sim.emitStatus = 'enqueued'
    const b = (await env.emit('tenant-b', coB.id, { payload: payloadInput({ orderId: 'W2' }) })).json
    // evento da empresa A apontando para a nota de B
    const r = await env.webhook('spedy', { id: 'e2', event: 'invoice.authorized', data: { id: 'x', integrationId: b.id, status: 'authorized', model: 'productInvoice', company: { federalTaxNumber: CNPJ_EMIT } } })
    assert.equal(r.json.reason, 'unknown_invoice')
    assert.equal((await env.call('GET', `/v1/invoices/${b.id}`, { tenant: 'tenant-b' })).json.status, 'processing')
  })
  test('metering é por tenant', async () => {
    const a = (await env.call('GET', '/v1/usage', { tenant: 'tenant-a' })).json.usage
    const b = (await env.call('GET', '/v1/usage', { tenant: 'tenant-b' })).json.usage
    assert.ok(a.length && b.length); assert.ok(a.every((u) => u.tenantSlug === 'tenant-a')); assert.ok(b.every((u) => u.tenantSlug === 'tenant-b'))
    assert.ok(a.find((u) => u.operation === 'invoice.emit').calls >= 2)
  })
  test('cada empresa usa a chave do SEU provedor (credencial não vaza entre tenants)', async () => {
    const keys = env.sim.requests.filter((q) => q.method === 'POST' && q.path === '/product-invoices').map((q) => q.headers['x-api-key'])
    assert.ok(keys.includes(API_KEY_A)); assert.ok(keys.includes(API_KEY_B))
  })
})
