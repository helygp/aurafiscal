/** AuraCertify: leitura do A1, cifra, aviso de vencimento, entrega ao provedor e registro de uso. */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { makePfx } from './pfx-fixture.mjs'
import { makeEnv, CNPJ_EMIT } from './helpers.mjs'
import { readPfx } from '../src/certify/pfx.js'
import { createSeal } from '../src/certify/seal.js'
import { createMemoryCertRepo } from '../src/certify/repo.js'
import { createCertifyService } from '../src/certify/service.js'
import { createCertifyApp, createCertifyClient } from '../src/certify/app.js'

const KEY = 'chave-do-cofre-de-teste-0123456789abcdef', SECRET = 'segredo-entre-servicos-0123456789abcdef', PASS = 'senha-do-teste', DAY = 864e5
function rig() {
  const clock = { t: Date.now() }, now = () => new Date(clock.t), repo = createMemoryCertRepo({ now }), service = createCertifyService({ repo, seal: createSeal({ key: KEY }), now })
  return { clock, repo, service, put: (o = {}, extra = {}) => service.store('fastmalhas', { cnpj: CNPJ_EMIT, pfx: makePfx({ now: clock.t, ...o }).toString('base64'), password: PASS, actor: 'hely', ...extra }) }
}
const code = (c) => (e) => { assert.equal(e.code, c, e.message); return true }

describe('leitura do certificado', () => {
  for (const algorithm of ['3des', 'aes256']) test(`lê titular, emissor e validade (${algorithm})`, () => {
    const r = readPfx(makePfx({ algorithm }), PASS); assert.equal(r.holderDoc, CNPJ_EMIT); assert.equal(r.holderName, 'FAST MALHAS LTDA'); assert.equal(r.icpBrasil, true)
  })
  test('CNPJ só no nome do titular também serve', () => { assert.equal(readPfx(makePfx({ san: false }), PASS).holderDoc, CNPJ_EMIT) })
  test('senha errada e arquivo qualquer têm mensagens próprias', () => {
    assert.throws(() => readPfx(makePfx(), 'outra'), code('bad_password')); assert.throws(() => readPfx(Buffer.from('não é certificado'), PASS), code('bad_file')); assert.throws(() => readPfx(Buffer.alloc(0), PASS), code('empty'))
  })
})

describe('guarda', () => {
  test('recusa certificado de outra empresa, vencido, futuro, de pessoa física e fora da ICP-Brasil', async () => {
    const { put } = rig()
    await assert.rejects(put({ doc: '45997418000153' }), code('wrong_holder')); await assert.rejects(put({ from: -10 * DAY, to: -DAY }), code('expired')); await assert.rejects(put({ from: DAY }), code('not_yet_valid'))
    await assert.rejects(put({ doc: '12345678909', san: false }), code('wrong_kind')); await assert.rejects(put({ icp: false }), code('not_icp'))
  })
  test('certificado da matriz serve para a filial', async () => { const { put } = rig(); assert.equal((await put({}, { cnpj: '11222333000262' })).cnpj, '11222333000262') })
  test('o que fica gravado não traz arquivo nem senha; a visão também não', async () => {
    const { put, repo } = rig(), pfx = makePfx().toString('base64'), v = await put(), row = repo._dump().certs.get(v.id), text = JSON.stringify([row, v])
    assert.ok(!text.includes(PASS)); assert.ok(!text.includes(pfx.slice(200, 260))); assert.equal(v.material, undefined); assert.equal(v.wrappedKey, undefined)
  })
  test('renovar troca o antigo e apaga o material dele; o mesmo arquivo não duplica; o mais velho não entra por engano', async () => {
    const { put, repo, service, clock } = rig(), file = makePfx({ now: clock.t }).toString('base64'), a = await put({}, { pfx: file })
    assert.equal((await put({}, { pfx: file })).repeated, true)
    const b = await put({ to: 400 * DAY }), old = repo._dump().certs.get(a.id)
    assert.deepEqual([old.status, old.material, old.wrappedKey], ['replaced', null, null]); assert.equal((await service.current('fastmalhas', CNPJ_EMIT)).id, b.id); await assert.rejects(put({ to: 100 * DAY }), code('older'))
  })
  test('outro cliente não enxerga nem retira', async () => {
    const { put, service } = rig(), v = await put()
    await assert.rejects(service.current('acme', CNPJ_EMIT), code('certificate_not_found')); await assert.rejects(service.release('acme', v.id, { purpose: 'sign' }), code('certificate_not_found')); await assert.rejects(service.logs('acme', v.id), code('certificate_not_found'))
  })
  test('retirar exige finalidade, devolve o mesmo arquivo e fica registrado; removido não sai mais', async () => {
    const { service, clock } = rig(), pfx = makePfx({ now: clock.t }).toString('base64'), v = await service.store('fastmalhas', { cnpj: CNPJ_EMIT, pfx, password: PASS, actor: 'hely' })
    await assert.rejects(service.release('fastmalhas', v.id, {}), code('purpose_required'))
    const m = await service.release('fastmalhas', v.id, { purpose: 'provider_upload', destination: 'spedy', actor: 'hely' }); assert.equal(m.pfx, pfx); assert.equal(m.password, PASS)
    await service.remove('fastmalhas', v.id, 'hely'); await assert.rejects(service.release('fastmalhas', v.id, { purpose: 'sign' }), code('certificate_not_found'))
    assert.deepEqual((await service.logs('fastmalhas', v.id)).map((l) => l.action), ['removed', 'released', 'stored'])
  })
  test('linha copiada para outro certificado não abre; chave antiga continua abrindo depois da troca', () => {
    const s = createSeal({ key: KEY }), x = s.seal({ pfx: Buffer.from('abc'), password: 'p' }, 'a:1')
    assert.throws(() => s.open(x, 'a:2')); const next = createSeal({ key: 'chave-nova-do-cofre-0123456789abcdefghij', oldKeys: [KEY] }); assert.equal(next.open(x, 'a:1').password, 'p')
    assert.throws(() => createSeal({ key: 'chave-nova-do-cofre-0123456789abcdefghij' }).open(x, 'a:1')); assert.throws(() => createSeal({ key: 'curta' }))
  })
})

describe('avisos de vencimento', () => {
  test('avisa uma vez em 60, 30, 15, 7 dias e no vencimento; renovado para de avisar', async () => {
    const { put, service, clock } = rig(); await put({ to: 90 * DAY + 36e5 }); const t0 = clock.t, seen = []
    for (let d = 0; d <= 95; d++) { clock.t = t0 + d * DAY; for (const a of await service.claimAlerts('fastmalhas')) seen.push([d, a.threshold]) }
    assert.deepEqual(seen, [[30, 60], [60, 30], [75, 15], [83, 7], [91, 0]])
    await assert.rejects(service.release('fastmalhas', (await service.current('fastmalhas', CNPJ_EMIT)).id, { purpose: 'sign' }), code('expired'))
    await put({ to: 365 * DAY }); assert.deepEqual(await service.claimAlerts('fastmalhas'), [])
  })
})

describe('AuraFiscal → AuraCertify → Spedy', () => {
  async function full(envVars = { SPEDY_TITULAR_API_KEY: 'titular-key-123456' }) {
    const { service, repo } = rig(), server = await new Promise((r) => { const s = createCertifyApp({ service, repo, secret: SECRET }).listen(0, '127.0.0.1', () => r(s)) })
    const url = `http://127.0.0.1:${server.address().port}`, env = await makeEnv({ envVars, certify: createCertifyClient({ url, secret: SECRET }) }); env.sim.keys.add('titular-key-123456')
    return { ...env, url, repoC: repo, server, async done() { server.closeAllConnections(); server.close(); await env.close() } }
  }
  const body = () => ({ pfx: makePfx().toString('base64'), password: PASS })
  test('envia, entrega ao Spedy pelo CNPJ certo e registra; senha não aparece em log nem em resposta', async () => {
    const x = await full()
    try {
      const co = await x.createCompany(), r = await x.call('PUT', `/v1/companies/${co.id}/certificate`, { body: body(), headers: { 'X-Aura-Actor': 'hely@aura' } })
      assert.equal(r.status, 200, JSON.stringify(r.json)); assert.equal(r.json.delivered, true); assert.match(x.sim.certUpload, /name="certificateFile"; filename="certificado.pfx"/); assert.ok(x.sim.certUpload.includes(PASS))
      const g = await x.call('GET', `/v1/companies/${co.id}/certificate`); assert.equal(g.json.delivered, true); assert.equal(g.json.certificate.warning, null)
      const l = await x.call('GET', `/v1/companies/${co.id}/certificate/log`); assert.deepEqual(l.json.log.map((i) => i.action), ['delivered', 'released', 'stored']); assert.equal(l.json.log[1].actor, 'hely@aura')
      assert.ok(!JSON.stringify([x.lines, r.json, g.json, l.json]).includes(PASS))
      assert.equal((await x.call('GET', `/v1/companies/${co.id}/certificate`, { tenant: 'acme' })).status, 404)
    } finally { await x.done() }
  })
  test('sem a chave titular o certificado fica guardado, com o motivo; senha errada é 422', async () => {
    const x = await full({})
    try {
      const co = await x.createCompany(), r = await x.call('PUT', `/v1/companies/${co.id}/certificate`, { body: body() })
      assert.equal(r.status, 200); assert.equal(r.json.delivered, false); assert.match(r.json.error, /titular/); assert.equal((await x.call('GET', `/v1/companies/${co.id}/certificate`)).json.delivered, false)
      const bad = await x.call('PUT', `/v1/companies/${co.id}/certificate`, { body: { ...body(), password: 'errada' } }); assert.equal(bad.status, 422); assert.equal(bad.json.code, 'bad_password')
    } finally { await x.done() }
  })
  test('a API do cofre recusa quem não é o AuraFiscal', async () => {
    const x = await full()
    try { for (const h of [{}, { Authorization: 'Bearer x' }, { Authorization: `Bearer ${await x.token('fastmalhas')}` }]) assert.equal((await fetch(`${x.url}/v1/certificates`, { headers: h })).status, 401) } finally { await x.done() }
  })
  test('sem cofre ligado, só as rotas de certificado falham', async () => {
    const env = await makeEnv(); try { const co = await env.createCompany(); assert.equal((await env.call('GET', `/v1/companies/${co.id}/certificate`)).status, 503); assert.equal((await env.emit('fastmalhas', co.id)).status, 201) } finally { await env.close() }
  })
})
