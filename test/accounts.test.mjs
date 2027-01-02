/** Chave da conta titular trocada pelo painel. */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv } from './helpers.mjs'
import { hashPassword } from '../src/admin/auth.js'

const K1 = 'titular-key-123456', K2 = 'titular-key-abcdef', SERVER = 'chave-do-servidor-1'
describe('conta titular no painel', () => {
  let env, as
  before(async () => {
    const hash = await hashPassword('senha-bem-longa'); env = await makeEnv({ envVars: { SPEDY_TITULAR_API_KEY: SERVER, AURAFISCAL_ADMIN_USERS: JSON.stringify([{ email: 'dono@x.test', name: 'Dono', role: 'admin', hash }, { email: 'contador@x.test', name: 'C', role: 'contador', hash }]) } })
    for (const k of [K1, K2, SERVER]) env.sim.keys.add(k)
    as = async (email) => { const r = await env.call('POST', '/admin/api/login', { noAuth: true, headers: { 'X-AuraFiscal': '1' }, body: { email, password: 'senha-bem-longa' } }), Cookie = r.headers.get('set-cookie').split(';')[0]; return (m, p, body) => env.call(m, `/admin/api${p}`, { noAuth: true, headers: { Cookie, 'X-AuraFiscal': '1' }, body }) }
  })
  after(() => env.close())
  test('só o administrador vê e troca; a chave nunca volta', async () => {
    const c = await as('contador@x.test'); assert.equal((await c('GET', '/accounts')).status, 403); assert.equal((await c('PUT', '/accounts/spedy/sandbox', { apiKey: K1 })).status, 403)
    const a = await as('dono@x.test'); let r = await a('GET', '/accounts'); assert.deepEqual(r.json.accounts.map((x) => [x.environment, x.source]), [['sandbox', 'servidor'], ['production', 'servidor']])
    r = await a('PUT', '/accounts/spedy/sandbox', { apiKey: ` ${K1} ` }); assert.equal(r.status, 200); const s = r.json.accounts[0]; assert.deepEqual([s.source, s.hint, s.updatedBy], ['painel', '3456', 'dono@x.test'])
    assert.ok(!JSON.stringify(r.json).includes(K1)); assert.ok(!env.lines.join('').includes(K1)); assert.equal(await env.accounts.key('spedy', 'sandbox'), K1); assert.equal(await env.accounts.key('spedy', 'production'), SERVER)
    const row = (await env.repo.listAccounts())[0]; assert.ok(!JSON.stringify(row).includes(K1))
  })
  test('chave recusada pelo provedor não substitui a atual', async () => {
    const a = await as('dono@x.test'); for (const k of ['chave-que-nao-existe-99', 'curta', '']) assert.equal((await a('PUT', '/accounts/spedy/sandbox', { apiKey: k })).status, 422)
    assert.equal(await env.accounts.key('spedy', 'sandbox'), K1); assert.equal((await a('PUT', '/accounts/spedy/outro', { apiKey: K2 })).status, 422); assert.equal((await a('PUT', '/accounts/mock/sandbox', { apiKey: K2 })).status, 404)
  })
  test('trocar e apagar valem na hora', async () => {
    const a = await as('dono@x.test'); await a('PUT', '/accounts/spedy/sandbox', { apiKey: K2 }); assert.equal(await env.accounts.key('spedy', 'sandbox'), K2)
    await a('DELETE', '/accounts/spedy/sandbox'); assert.equal(await env.accounts.key('spedy', 'sandbox'), SERVER)
  })
})

test('saindo de serviço, a saúde responde 503 e o resto segue atendendo', async () => {
  const env = await makeEnv(); assert.equal((await env.call('GET', '/health', { noAuth: true })).status, 200); env.app.locals.draining = true
  assert.equal((await env.call('GET', '/health', { noAuth: true })).status, 503); const r = await env.call('GET', '/v1/companies'); assert.equal(r.status, 200); assert.equal(r.headers.get('connection'), 'close'); await env.close()
})
