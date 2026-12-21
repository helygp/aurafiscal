/**
 * Implementação PostgreSQL (repo/pg.js + migrations). Só roda com AURAFISCAL_TEST_PG_URL apontando para um Postgres LOCAL
 * descartável (recusa qualquer host que não seja localhost/127.0.0.1 — o teste derruba o schema "aurafiscal").
 *   ex.: AURAFISCAL_TEST_PG_URL=postgres://postgres@127.0.0.1:55432/postgres node --test test/pg.test.mjs
 * Sem a variável, os testes são pulados (o CI padrão não tem Postgres).
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import pg from 'pg'
import { migrate, listMigrations } from '../src/migrate.js'
import { createPgRepo } from '../src/repo/pg.js'
import { makeEnv, payloadInput } from './helpers.mjs'

const URL_ = process.env.AURAFISCAL_TEST_PG_URL
const skip = !URL_ ? 'defina AURAFISCAL_TEST_PG_URL (Postgres local descartável) para rodar' : (!/(@|\/\/)(localhost|127\.0\.0\.1)(:|\/)/.test(URL_) ? 'AURAFISCAL_TEST_PG_URL deve apontar para localhost' : false)

describe('PostgreSQL', { skip }, () => {
  let pool, repo
  before(async () => {
    pool = new pg.Pool({ connectionString: URL_, max: 6 })
    await pool.query('DROP SCHEMA IF EXISTS aurafiscal CASCADE')
  })
  after(async () => { await pool?.end() })

  test('migrations: aplica, é idempotente e detecta migration alterada', async () => {
    const quiet = { info() {} }
    const first = await migrate(pool, { log: quiet }); assert.deepEqual(first, (await listMigrations()).map((m) => m.name))
    assert.deepEqual(await migrate(pool, { log: quiet }), [])
    const { rows } = await pool.query(`SELECT table_name FROM information_schema.tables WHERE table_schema='aurafiscal' ORDER BY 1`)
    for (const t of ['api_usage', 'companies', 'invoice_events', 'invoices', 'schema_migrations', 'webhook_deliveries']) assert.ok(rows.some((r) => r.table_name === t), t)
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mig-'))
    await fs.writeFile(path.join(dir, '001_init.sql'), '-- alterada\nSELECT 1;')
    await assert.rejects(() => migrate(pool, { dir, log: quiet }), /alterada depois de aplicada/)
    await fs.writeFile(path.join(dir, '002_extra.sql'), 'ALTER TABLE invoices ADD COLUMN IF NOT EXISTS extra_test text;')
    await fs.rm(path.join(dir, '001_init.sql'))
    assert.deepEqual(await migrate(pool, { dir, log: quiet }), ['002_extra.sql'])
    await pool.query('ALTER TABLE aurafiscal.invoices DROP COLUMN extra_test')
  })

  test('repositório: restrições, otimismo, tenant, eventos, webhooks, metering', async () => {
    repo = createPgRepo({ pool })
    assert.equal(await repo.ping(), true)
    const co = (t, n = '11222333000181') => ({ id: crypto.randomUUID(), tenantSlug: t, provider: 'spedy', environment: 'sandbox', cnpj: n, legalName: 'X', taxRegime: 'simples', config: {}, secretsEnc: 'v2.a.b.c' })
    const a = await repo.insertCompany(co('a')); await assert.rejects(() => repo.insertCompany(co('b')), (e) => e.code === 'DUP_COMPANY')
    const b = await repo.insertCompany(co('b', '99888777000191'))
    assert.equal(await repo.getCompany('b', a.id), null); assert.equal((await repo.getCompany('a', a.id)).legalName, 'X'); assert.equal((await repo.listCompanies('b')).length, 1)
    assert.equal((await repo.sysFindCompaniesByCnpj('spedy', '11222333000181')).length, 1)

    const inv = (o = {}) => ({ id: crypto.randomUUID(), tenantSlug: 'a', companyId: a.id, idempotencyKey: crypto.randomUUID(), requestHash: 'h', orderRef: 'o1', provider: 'spedy', environment: 'sandbox', total: 10.5, payload: { x: 1 }, ...o })
    const i1 = await repo.insertInvoice(inv({ idempotencyKey: 'k1' }))
    assert.equal(i1.status, 'processing'); assert.equal(i1.total, 10.5)
    await assert.rejects(() => repo.insertInvoice(inv({ idempotencyKey: 'k1', orderRef: 'o2' })), (e) => e.code === 'DUP_IDEMPOTENCY')
    await assert.rejects(() => repo.insertInvoice(inv({ idempotencyKey: 'k2' })), (e) => e.code === 'LIVE_ORDER')
    assert.equal((await repo.findInvoiceByKey('a', 'k1')).id, i1.id); assert.equal(await repo.findInvoiceByKey('b', 'k1'), null)
    assert.equal(await repo.getInvoice('b', i1.id), null); assert.equal((await repo.listInvoices('b')).length, 0)

    const patch = { status: 'authorized', denied: false, externalId: 'ext1', number: '5', series: '1', accessKey: 'K', protocol: 'P', providerStatus: 'authorized', errorMessage: null, uncertain: false, issuedAt: new Date(), cancelledAt: null, cancelStatus: null }
    assert.equal(await repo.casInvoice('b', i1.id, 'processing', patch), null)          // outro tenant
    const ok = await repo.casInvoice('a', i1.id, 'processing', patch); assert.equal(ok.status, 'authorized'); assert.equal(ok.protocol, 'P')
    assert.equal(await repo.casInvoice('a', i1.id, 'processing', { ...patch, status: 'rejected' }), null)   // otimista: status já mudou
    assert.equal((await repo.findInvoiceByProviderRef('a', a.id, { externalId: 'ext1' })).id, i1.id)
    assert.equal(await repo.findInvoiceByProviderRef('b', a.id, { externalId: 'ext1' }), null)

    assert.ok(await repo.setCancelLock('a', i1.id, { by: 'u', reason: 'motivo de teste' })); assert.equal(await repo.setCancelLock('a', i1.id, { by: 'u', reason: 'x' }), null)
    const ev = await repo.insertEvent({ tenantSlug: 'a', invoiceId: i1.id, kind: 'cancellation', seq: 1, text: 'motivo', status: 'sending' })
    await assert.rejects(() => repo.insertEvent({ tenantSlug: 'a', invoiceId: i1.id, kind: 'cancellation', seq: 1, text: 'de novo', status: 'sending' }), (e) => ['EVENT_BUSY', 'EVENT_SEQ'].includes(e.code))
    await repo.finishEvent('a', ev.id, 'confirmed'); assert.equal((await repo.finishEvent('a', ev.id, 'failed')).status, 'confirmed')   // nunca rebaixa
    assert.equal((await repo.listEvents('b', i1.id)).length, 0); assert.equal((await repo.listEvents('a', i1.id)).length, 1)
    await repo.clearCancelLock('a', i1.id)

    const r1 = await repo.reserveCorrection('a', i1.id, 'primeira correção', 'u'); assert.equal(r1.event.seq, 1)
    assert.ok((await repo.reserveCorrection('a', i1.id, 'segunda', 'u')).busy)
    await repo.finishEvent('a', r1.event.id, 'sent')
    const r2 = await repo.reserveCorrection('a', i1.id, 'segunda', 'u'); assert.equal(r2.event.seq, 2)
    await repo.finishEvent('a', r2.event.id, 'failed')
    assert.equal((await repo.reserveCorrection('a', i1.id, 'reuso do número 2', 'u')).event.seq, 2)

    const i2 = await repo.insertInvoice(inv({ idempotencyKey: 'k3', orderRef: 'o3' }))
    assert.equal(await repo.discardUnsent('b', i2.id), false); assert.equal(await repo.discardUnsent('a', i2.id), true); assert.equal(await repo.getInvoice('a', i2.id), null)
    assert.equal(await repo.discardUnsent('a', i1.id), false)   // já tem external_id e não está em processing

    const i3 = await repo.insertInvoice(inv({ idempotencyKey: 'k4', orderRef: 'o4' }))
    const claimed = await repo.sysClaimDue(10); assert.ok(claimed.some((c) => c.id === i3.id)); assert.equal((await repo.sysClaimDue(10)).some((c) => c.id === i3.id), false)   // recuo

    assert.deepEqual(await repo.beginDelivery({ provider: 'spedy', webhookId: 'w1', event: 'e' }), { duplicate: false })
    assert.equal((await repo.beginDelivery({ provider: 'spedy', webhookId: 'w1' })).duplicate, true)
    await repo.finishDelivery('spedy', 'w1', 'failed', 'x'); assert.equal((await repo.beginDelivery({ provider: 'spedy', webhookId: 'w1' })).duplicate, false)
    await repo.finishDelivery('spedy', 'w1', 'processed'); assert.equal((await repo.beginDelivery({ provider: 'spedy', webhookId: 'w1' })).duplicate, true)

    await repo.incUsage({ tenantSlug: 'a', companyId: a.id, operation: 'invoice.emit', ok: true }); await repo.incUsage({ tenantSlug: 'a', companyId: a.id, operation: 'invoice.emit', ok: false })
    const u = await repo.getUsage('a'); assert.equal(u[0].calls, 2); assert.equal(u[0].errors, 1); assert.equal((await repo.getUsage('b')).length, 0)
    void b
  })

  test('serviço completo sobre Postgres: emissão idempotente concorrente, webhook com dedupe, cancelamento e isolamento', async () => {
    await pool.query('TRUNCATE aurafiscal.api_usage, aurafiscal.webhook_deliveries, aurafiscal.invoice_events, aurafiscal.invoices, aurafiscal.companies CASCADE')
    const env = await makeEnv({ repo: createPgRepo({ pool }) })
    try {
      const co = await env.createCompany('fastmalhas')
      const payload = payloadInput({ orderId: 'pg-1' })
      const rs = await Promise.all([1, 2, 3, 4].map(() => env.emit('fastmalhas', co.id, { key: 'pg-key', payload })))
      assert.equal(new Set(rs.map((r) => r.json.id)).size, 1); assert.equal(rs.filter((r) => r.status === 201).length, 1)
      assert.equal(env.sim.requests.filter((q) => q.method === 'POST' && q.path === '/product-invoices').length, 1)
      const inv = rs[0].json, ext = env.sim.byIntegration(inv.id)
      const ev = { id: crypto.randomUUID(), event: 'invoice.authorized', data: { id: ext.id, integrationId: inv.id, status: 'authorized', model: 'productInvoice', company: { federalTaxNumber: '11222333000181' }, number: 7, authorization: { protocol: 'PGPROTO' } } }
      const id = crypto.randomUUID()
      assert.equal((await env.webhook('spedy', ev, { id })).status, 200); assert.equal((await env.webhook('spedy', ev, { id })).json.duplicate, true)
      const got = (await env.call('GET', `/v1/invoices/${inv.id}`)).json; assert.equal(got.status, 'authorized'); assert.equal(got.protocol, 'PGPROTO'); assert.equal(got.number, '7')
      assert.equal((await env.call('GET', `/v1/invoices/${inv.id}`, { tenant: 'outro' })).status, 404)
      env.sim.cancelSync = true
      const c = await env.call('POST', `/v1/invoices/${inv.id}/cancel`, { body: { reason: 'Cancelamento de teste no Postgres real' } })
      assert.equal(c.status, 200); assert.equal(c.json.status, 'cancelled')
      assert.equal((await env.call('GET', `/v1/invoices/${inv.id}/events`)).json.events[0].status, 'confirmed')
      assert.equal((await env.call('GET', '/v1/usage')).json.usage.some((u) => u.operation === 'invoice.emit'), true)
      assert.equal((await env.call('GET', '/health', { noAuth: true })).json.repo, 'pg')
    } finally { await env.close() }
  })
})
