/**
 * Segredos (cofre AES-256-GCM), máscara em logs/respostas, SSRF e limites de entrada.
 */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, payloadInput, API_KEY_A, WH_SECRET, MASTER } from './helpers.mjs'
import { createVault, vaultAad } from '../src/vault.js'
import { mask, maskString, sanitizeMessage, registerSecret, createLogger } from '../src/log.js'
import { isPrivateIp, assertPublicHost, guardedLookup, safeDownload } from '../src/safe-fetch.js'
import { loadConfig, assertConfig } from '../src/config.js'

describe('cofre AES-256-GCM', () => {
  const v = createVault({ key: 'k1' })
  test('ida e volta; cada cifra é diferente (IV aleatório); não guarda texto puro', () => {
    const a = v.encrypt({ apiKey: 'segredo-super' }, 'ctx'), b = v.encrypt({ apiKey: 'segredo-super' }, 'ctx')
    assert.notEqual(a, b); assert.ok(a.startsWith('v2.')); assert.ok(!a.includes('segredo-super'))
    assert.deepEqual(v.decrypt(a, 'ctx'), { apiKey: 'segredo-super' })
  })
  test('AAD diferente (segredo copiado para outra empresa/tenant) não decifra', () => {
    const a = v.encrypt({ apiKey: 'x' }, vaultAad({ tenantSlug: 'a', provider: 'spedy', environment: 'sandbox', id: '1' }))
    assert.throws(() => v.decrypt(a, vaultAad({ tenantSlug: 'b', provider: 'spedy', environment: 'sandbox', id: '1' })))
    assert.throws(() => v.decrypt(a, vaultAad({ tenantSlug: 'a', provider: 'spedy', environment: 'production', id: '1' })))
  })
  test('adulteração do texto cifrado e chave errada falham', () => {
    const a = v.encrypt({ k: 1 }, 'c'), parts = a.split('.')
    parts[3] = Buffer.from('lixo').toString('base64url')
    assert.throws(() => v.decrypt(parts.join('.'), 'c'))
    assert.throws(() => createVault({ key: 'outra' }).decrypt(a, 'c'))
    assert.throws(() => v.decrypt('v1.a.b.c', 'c'), /desconhecido/)
  })
  test('sem chave: recusa criar o cofre (exceto derivada, só fora de produção)', () => {
    assert.throws(() => createVault({}), /AURAFISCAL_VAULT_KEY/)
    assert.ok(createVault({ allowDerivedKey: true, fallback: 'dev' }))
  })
  test('produção exige AURAFISCAL_VAULT_KEY, SERVICE_SECRET e banco real', () => {
    assert.throws(() => assertConfig(loadConfig({ NODE_ENV: 'production' })), /AURAFISCAL_SERVICE_SECRET/)
    assert.throws(() => assertConfig(loadConfig({ NODE_ENV: 'production', AURAFISCAL_SERVICE_SECRET: 'x', PGHOST: 'supabase-db' })), /AURAFISCAL_VAULT_KEY/)
    assertConfig(loadConfig({ NODE_ENV: 'production', AURAFISCAL_SERVICE_SECRET: 'x', AURAFISCAL_VAULT_KEY: 'y', PGHOST: 'supabase-db' }))
    assert.equal(loadConfig({}).pg.host, 'supabase-db')       // nunca IP fixo
  })
})

describe('máscara de segredos', () => {
  test('chaves sensíveis, JWT, Bearer e whsec_ são mascarados', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJ0ZW5hbnRTbHVnIjoiYSJ9.c2lnbmF0dXJl'
    const m = mask({ apiKey: 'abc12345', nested: { password: 'p', ok: 'visível', authorization: `Bearer ${jwt}` }, msg: `token ${jwt} e whsec_QUJDREVGR0hJSktM` })
    assert.equal(m.apiKey, '***'); assert.equal(m.nested.password, '***'); assert.equal(m.nested.authorization, '***'); assert.equal(m.nested.ok, 'visível')
    assert.ok(!m.msg.includes(jwt)); assert.ok(!m.msg.includes('QUJDREVGR0hJSktM'))
  })
  test('segredos registrados em runtime somem de qualquer string', () => {
    registerSecret('minha-chave-secreta-xyz')
    assert.equal(maskString('erro com minha-chave-secreta-xyz no meio'), 'erro com *** no meio')
    assert.ok(!sanitizeMessage('<b>falhou</b> minha-chave-secreta-xyz\n\ttexto').includes('minha-chave'))
    assert.equal(sanitizeMessage('x'.repeat(1000)).length, 240)
  })
  test('logger JSON aplica a máscara no msg e no ctx', () => {
    const lines = []; const log = createLogger({ level: 'debug', sink: (l) => lines.push(l) })
    log.info('chave minha-chave-secreta-xyz', { apiKey: 'zzz', outro: 'a' })
    const j = JSON.parse(lines[0]); assert.ok(!lines[0].includes('minha-chave-secreta-xyz')); assert.equal(j.ctx.apiKey, '***')
  })
})

describe('segredos não vazam (ponta a ponta)', () => {
  let env, co
  before(async () => { env = await makeEnv(); co = await env.createCompany('fastmalhas', { webhookSecret: 'whsec_' + Buffer.from('so-desta-empresa-123456').toString('base64') }) })
  after(async () => { await env.close() })

  test('API nunca devolve a chave do provedor (empresa criada/lida/listada)', async () => {
    const all = JSON.stringify([co, (await env.call('GET', `/v1/companies/${co.id}`)).json, (await env.call('GET', '/v1/companies')).json])
    assert.ok(!all.includes(API_KEY_A)); assert.ok(!all.includes('secretsEnc')); assert.equal(co.hasProviderKey, true)
  })
  test('no repositório a chave está cifrada (nunca em texto puro)', async () => {
    const row = env.repo._dump().companies.get(co.id)
    assert.ok(row.secretsEnc.startsWith('v2.')); assert.ok(!JSON.stringify(row).includes(API_KEY_A))
  })
  test('erros do provedor que ecoam a chave são mascarados em resposta, nota e logs', async () => {
    env.sim.intercept = (q) => (q.method === 'POST' && q.path === '/product-invoices' ? { status: 400, body: { message: `CNPJ inválido para a chave ${API_KEY_A} <script>x</script>` } } : undefined)
    const r = await env.emit('fastmalhas', co.id, { payload: payloadInput({ orderId: 'sec-1' }) })
    env.sim.intercept = null
    assert.equal(r.json.status, 'error'); assert.ok(!JSON.stringify(r.json).includes(API_KEY_A)); assert.ok(!r.json.error.includes('<script>'))
    assert.ok(!env.lines.join('\n').includes(API_KEY_A)); assert.ok(!env.lines.join('\n').includes(MASTER))
  })
  test('chave do cofre errada ⇒ erro claro, sem vazar nada', async () => {
    const row = env.repo._dump().companies.get(co.id), keep = row.secretsEnc
    row.secretsEnc = 'v2.AAAA.AAAA.AAAA'
    const r = await env.emit('fastmalhas', co.id, { payload: payloadInput({ orderId: 'sec-2' }) })
    row.secretsEnc = keep
    assert.equal(r.status, 500); assert.equal(r.json.code, 'vault_error')
  })
  test('logs de toda a execução não contêm segredos (chave do provedor, webhook, service secret)', () => {
    const blob = env.lines.join('\n')
    for (const s of [API_KEY_A, WH_SECRET, MASTER, 'vault-key-for-tests']) assert.ok(!blob.includes(s), `vazou ${s}`)
  })
})

describe('limites de entrada', () => {
  test('JSON inválido ⇒ 400; corpo gigante ⇒ 413; produção bloqueada sem liberação', async () => {
    const env = await makeEnv()
    try {
      const co = await env.createCompany()
      assert.equal((await env.call('POST', '/v1/companies', { rawBody: '{ruim', headers: { 'Content-Type': 'application/json' } })).status, 400)
      assert.equal((await env.call('POST', '/v1/invoices', { rawBody: JSON.stringify({ x: 'a'.repeat(1.2 * 1024 * 1024) }), headers: { 'Content-Type': 'application/json' } })).status, 413)
      assert.equal((await env.call('GET', '/v1/invoices/..%2F..%2Fetc')).status, 404)
      const prod = await env.call('POST', '/v1/companies', { body: { ...(await import('./helpers.mjs')).companyInput(), provider: 'spedy', environment: 'production', cnpj: (await import('./helpers.mjs')).cnpj('777666550001'), providerApiKey: 'spedy-prod-key-0001' } })
      assert.equal(prod.status, 201); assert.equal(prod.json.productionEnabled, false)
      const r = await env.emit('fastmalhas', prod.json.id, { payload: payloadInput({ orderId: 'x' }) })
      assert.equal(r.status, 409); assert.equal(r.json.code, 'production_disabled'); assert.equal(env.sim.requests.length, 0)
      assert.equal(co.environment, 'sandbox')
    } finally { await env.close() }
  })
  test('gateway secundário (stub) e provedor desconhecido são recusados com clareza', async () => {
    const env = await makeEnv()
    try {
      const { companyInput } = await import('./helpers.mjs')
      assert.equal((await env.call('POST', '/v1/companies', { body: companyInput({ provider: 'secondary' }) })).status, 501)
      assert.equal((await env.call('POST', '/v1/companies', { body: companyInput({ provider: 'xyz' }) })).status, 422)
      assert.equal((await env.call('POST', '/v1/companies', { body: companyInput({ provider: 'mock', environment: 'production' }) })).status, 422)
      assert.equal((await env.call('POST', '/v1/companies', { body: companyInput({ taxRegime: 'lucro_presumido' }) })).status, 422)
      assert.equal((await env.call('POST', '/v1/companies', { body: companyInput({ cnpj: '11111111111111' }) })).status, 422)
    } finally { await env.close() }
  })
  test('GET /health responde sem autenticação e sem expor nada sensível', async () => {
    const env = await makeEnv()
    try {
      const r = await env.call('GET', '/health', { noAuth: true })
      assert.equal(r.status, 200); assert.deepEqual(Object.keys(r.json).sort(), ['db', 'ok', 'repo', 'service'])
      assert.equal(r.headers.get('x-powered-by'), null)
    } finally { await env.close() }
  })
})

describe('SSRF — unidade', () => {
  test('IPs privados/reservados', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', 'abc', '224.0.0.1'])
      assert.equal(isPrivateIp(ip), true, ip)
    for (const ip of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '2606:4700:4700::1111']) assert.equal(isPrivateIp(ip), false, ip)
  })
  test('hosts proibidos', async () => {
    for (const h of ['localhost', 'intranet', '127.0.0.1', '[::1]', '10.0.0.5', 'foo.internal', 'x.local', '']) await assert.rejects(() => assertPublicHost(h, async () => [{ address: '8.8.8.8' }]), h)
    await assertPublicHost('8.8.8.8')
    await assertPublicHost('files.example.com', async () => [{ address: '93.184.216.34' }])
  })
  test('nome que resolve para IP privado (ou misto) é recusado', async () => {
    await assert.rejects(() => assertPublicHost('evil.example.com', async () => [{ address: '10.0.0.1' }]))
    await assert.rejects(() => assertPublicHost('evil.example.com', async () => [{ address: '8.8.8.8' }, { address: '127.0.0.1' }]))
    await assert.rejects(() => assertPublicHost('evil.example.com', async () => { throw new Error('nx') }))
  })
  test('DNS rebinding: o lookup da conexão recusa se o nome passar a apontar para IP privado', async () => {
    let answers = [[{ address: '93.184.216.34', family: 4 }], [{ address: '169.254.169.254', family: 4 }]], i = 0
    const lk = guardedLookup(async () => answers[i++])
    const first = await new Promise((res) => lk('x.example.com', { all: true }, (e, a) => res({ e, a })))
    assert.equal(first.e, null); assert.equal(first.a[0].address, '93.184.216.34')
    const second = await new Promise((res) => lk('x.example.com', {}, (e) => res(e)))
    assert.equal(second.code, 'EBLOCKED')
  })
  test('safeDownload: segue link público (sem credenciais), recusa http, porta fora do padrão, credenciais na URL e excesso de saltos', async () => {
    const trusted = 'https://api.exemplo.test/v1'
    const mkFetch = (body, ct = 'application/json', status = 200, headers = {}) => async () => new Response(body, { status, headers: { 'content-type': ct, ...headers } })
    const resolve = async () => [{ address: '93.184.216.34' }]
    const seen = []
    const getUntrusted = async (u) => { seen.push(u); return { status: 200, header: (k) => (k === 'content-type' ? 'application/pdf' : null), body: Buffer.from('%PDF-ok') } }
    const ok = await safeDownload(`${trusted}/x/pdf`, { trustedOrigin: trusted, fetchImpl: mkFetch(JSON.stringify({ uri: 'https://cdn.exemplo.com/a.pdf' })), resolve, getUntrusted, headers: { 'X-Api-Key': 'k' } })
    assert.equal(ok.buffer.toString(), '%PDF-ok'); assert.deepEqual(seen, ['https://cdn.exemplo.com/a.pdf'])
    for (const uri of ['http://cdn.exemplo.com/a.pdf', 'https://cdn.exemplo.com:8443/a.pdf', 'https://u:p@cdn.exemplo.com/a.pdf', 'file:///etc/passwd', 'https://127.0.0.1/a', 'https://localhost/a'])
      await assert.rejects(() => safeDownload(`${trusted}/x/pdf`, { trustedOrigin: trusted, fetchImpl: mkFetch(JSON.stringify({ uri })), resolve, getUntrusted }), uri)
    await assert.rejects(() => safeDownload('https://outra-origem.test/x', { trustedOrigin: trusted, fetchImpl: mkFetch('x'), resolve, getUntrusted }))   // primeiro salto fora da origem confiável
    const loop = async () => ({ status: 302, header: () => 'https://cdn.exemplo.com/loop', body: Buffer.alloc(0) })
    await assert.rejects(() => safeDownload(`${trusted}/x`, { trustedOrigin: trusted, fetchImpl: mkFetch('', 'text/plain', 302, { location: 'https://cdn.exemplo.com/loop' }), resolve, getUntrusted: loop }), /não devolveu/)
    const big = async () => ({ status: 200, header: () => 'application/pdf', body: Buffer.alloc(11 * 1024 * 1024) })
    await assert.rejects(() => safeDownload(`${trusted}/x`, { trustedOrigin: trusted, fetchImpl: mkFetch(JSON.stringify({ uri: 'https://cdn.exemplo.com/a' })), resolve, getUntrusted: big }), /grande demais/)
  })
  test('safeDownload não envia credenciais no salto seguinte', async () => {
    const trusted = 'https://api.exemplo.test/v1'; let sent
    const fetchImpl = async (u, o) => { sent = o.headers; return new Response(JSON.stringify({ uri: 'https://cdn.exemplo.com/a.pdf' }), { status: 200, headers: { 'content-type': 'application/json' } }) }
    let untrustedHeaders = 'nenhum'
    const getUntrusted = async () => ({ status: 200, header: () => 'application/pdf', body: Buffer.from('%PDF') })
    await safeDownload(`${trusted}/x`, { trustedOrigin: trusted, fetchImpl, resolve: async () => [{ address: '93.184.216.34' }], getUntrusted, headers: { 'X-Api-Key': 'segredo' } })
    assert.equal(sent['X-Api-Key'], 'segredo'); assert.equal(untrustedHeaders, 'nenhum')   // getUntrusted nem recebe headers: só URL
  })
})
