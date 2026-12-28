/** Base fiscal com vigência, perfis por ramo e tela de gestão. As tabelas aqui são pequenas e inventadas; nenhuma chamada à rede. */
import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import pg from 'pg'
import { planLoad } from '../src/base/versioning.js'
import { parseNcm, parseTipi, parseCest, noteCovers, parseCnae, download, SOURCES } from '../src/base/sources.js'
import { createBaseService } from '../src/base/service.js'
import { createProfileService, approvalProblems } from '../src/base/profiles.js'
import { createMemoryBaseRepo } from '../src/base/repo-memory.js'
import { createPgBaseRepo } from '../src/base/repo-pg.js'
import { migrate } from '../src/migrate.js'
import { hashPassword, parseAdminUsers } from '../src/admin/auth.js'
import { makeEnv } from './helpers.mjs'

const buf = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x))
const ncmRow = (codigo, descricao, o = {}) => ({ Codigo: codigo, Descricao: descricao, Data_Inicio: '01/04/2022', Data_Fim: '31/12/9999', Tipo_Ato_Ini: 'Res Gecex', Numero_Ato_Ini: '272', Ano_Ato_Ini: '2021', ...o })
const NCM = (...extra) => buf({ Nomenclaturas: [ncmRow('64', 'Calçados.'), ncmRow('64.03', 'Calçado com parte superior de <i>couro</i> natural.'), ncmRow('6403.99', '-- Outro'), ncmRow('6403.99.90', 'Outros'), ncmRow('6403.91.90', 'Outros'), ...extra] })
/** .xlsx mínimo, com zip de verdade. */
function xlsx(rows) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const sheet = `<worksheet><sheetData>${rows.map((r, i) => `<row r="${i + 1}">${r.map((c, j) => (c === '' ? '' : `<c r="${'ABCDEF'[j]}${i + 1}" ${typeof c === 'number' ? `><v>${c}</v>` : `t="inlineStr"><is><t>${esc(c)}</t></is>`}</c>`)).join('')}</row>`).join('')}</sheetData></worksheet>`
  const name = Buffer.from('xl/worksheets/sheet1.xml'), raw = Buffer.from(sheet), z = zlib.deflateRawSync(raw)
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(z.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26)
  const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(z.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28)
  const off = 30 + name.length + z.length, e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(1, 8); e.writeUInt16LE(1, 10); e.writeUInt32LE(46 + name.length, 12); e.writeUInt32LE(off, 16)
  return Buffer.concat([lh, name, z, ch, name, e])
}
const TIPI = (rate = 0) => xlsx([['TABELA DE INCIDÊNCIA'], ['NCM', 'EX', 'DESCRIÇÃO', 'ALÍQUOTA (%)'], ['64.03', '', 'Calçado', ''], ['6403.99.90', '', 'Outros', rate], ['', '01', 'De segurança & afins', '3,25'], ['6403.91.90', '', 'Outros', 'NT']])
const cr = (item, code, ncm, d, old) => `<tr><td><p class="${old ? 'A9-2Tabelajustificadoverde' : 'A7-2Tabelajustificado'}">${item}</p></td><td>${code}</td><td>${ncm}</td><td>${d}</td></tr>`, nt = (s) => `<tr><td colspan="4"><p class="A8-1Remissao">${s}</p></td></tr>`
/** Mesma estrutura da página do Confaz: nota com o período, redação vigente e, em verde, as anteriores. */
const CEST = `<table><tr><td>28</td><td>Venda porta a porta</td><td>28</td></tr></table><p>ANEXO X</p><table><tr><td>ITEM</td><td>CEST</td><td>NCM/SH</td><td>DESCRI&Ccedil;&Atilde;O</td></tr>
${cr('59.0', '28.059.00', 'Cap&iacute;tulos 61, 62 e <br>6403', 'Cal&ccedil;ados')}
${nt('Nova redação dada ao item 60.0 do Anexo XX pelo Conv. ICMS 107/26, efeitos a partir de 01.02.27.')}${cr('60.0', '28.060.00', '1111', 'Futura')}${nt('Redação anterior dada ao item 60.0 do Anexo XX pelo Conv. ICMS 95/24, efeitos de 01.09.24. a 31.01.27')}${cr('60.0', '28.060.00', '2222', 'Atual', 1)}${nt('Redação anterior do item 60.0, sem efeitos.')}${cr('60.0', '28.060.00', '3333', 'Nunca valeu', 1)}${nt('xRedação original, efeitos até 31.08.24')}${cr('60.0', '28.060.00', '4444', 'Original', 1)}
${cr('61.0', '28.061.00', '5555', 'Sem nota própria')}
${nt('Acrescidos os itens62.1, 62.2 e 63.0 ao Anexo XX pelo Conv. ICMS 1/20, efeitos a partir de 01.03.2020.')}${cr('62.2', '28.062.02', '6666', 'Acrescida')}
${nt('Nova redação dada ao item 99.0 do Anexo XX, efeitos a partir de 02.05.22.')}${cr('65.0', '28.065.00', '8888', 'Nota com item trocado')}${nt('Redação original, efeitos até 01.05.22')}${cr('65.0', '28.065.00', '9999', 'Sem marca verde')}
${nt('Revogado o item 64.0 do Anexo XX, efeitos a partir de 01.06.21.')}<tr><td>64.0</td><td>REVOGADO</td><td></td><td></td></tr>${nt('Redação original, efeitos até 31.05.21')}${cr('64.0', '28.064.00', '7777', 'Revogada', 1)}</table>
<p>ANEXO XXVII</p><table>${cr('1', '28.059.00', '9999', 'Exceção')}</table>`
const small = Object.fromEntries(Object.entries(SOURCES).map(([k, s]) => [k, { ...s, minRows: 1, urls: [`https://fonte.test/${k}`] }]))

describe('versionamento', () => {
  const cur = (code, validFrom, o = {}) => ({ id: code, code, validFrom, validTo: null, description: 'x', data: {}, search: '', ...o })
  const inc = (code, o = {}) => ({ code, description: 'x', data: {}, search: '', ...o })
  test('novo, alterado, removido e igual', () => {
    const p = planLoad([cur('1', '2026-01-01'), cur('2', '2026-01-01'), cur('3', '2026-01-01')], [inc('1'), inc('2', { description: 'y' }), inc('4')], '2026-03-01')
    assert.deepEqual([p.added, p.changed, p.removed], [1, 1, 1])
    assert.deepEqual(p.close, [{ id: '2', validTo: '2026-02-28' }, { id: '3', validTo: '2026-02-28' }])
    assert.deepEqual(p.insert.map((i) => [i.code, i.validFrom]), [['2', '2026-03-01'], ['4', '2026-03-01']])
  })
  test('usa a data oficial quando a fonte informa', () => {
    const p = planLoad([cur('1', '2022-04-01')], [inc('1', { description: 'y', validFrom: '2026-02-01' })], '2026-03-01')
    assert.equal(p.close[0].validTo, '2026-01-31'); assert.equal(p.insert[0].validFrom, '2026-02-01')
  })
  test('duas cargas no mesmo dia corrigem no lugar', () => {
    const p = planLoad([cur('1', '2026-03-01'), cur('2', '2026-03-01')], [inc('1', { description: 'y' })], '2026-03-01')
    assert.equal(p.replace.length, 1); assert.deepEqual(p.remove, ['2']); assert.equal(p.close.length, 0)
  })
  test('código que volta não sobrepõe o período antigo', () => {
    const p = planLoad([cur('1', '2022-04-01', { validTo: '2026-02-28' })], [inc('1', { validFrom: '2022-04-01' })], '2026-02-28')
    assert.equal(p.insert[0].validFrom, '2026-03-01')
  })
})

describe('leitura das fontes', () => {
  test('NCM: Siscomex e BrasilAPI dão o mesmo resultado; vencido fica de fora; busca herda os níveis acima', () => {
    const a = parseNcm(NCM(ncmRow('0101.10.00', 'Antigo', { Data_Fim: '01/01/2020' })), { today: '2026-12-28' })
    const b = parseNcm(buf([{ codigo: '6403.99.90', descricao: 'Outros', data_inicio: '2022-04-01', data_fim: '9999-12-31', tipo_ato: 'Res Gecex', numero_ato: '272', ano_ato: '2021' }]), { today: '2026-12-28' })
    assert.equal(a.length, 5); const x = a.find((r) => r.code === '64039990')
    assert.deepEqual([x.validFrom, x.data], [b[0].validFrom, b[0].data]); assert.equal(x.data.act, 'Res Gecex 272/2021'); assert.match(x.search, /calcado com parte superior de couro/)
  })
  test('TIPI: alíquota, NT e exceção', () => {
    const r = parseTipi(TIPI(6.5)); assert.deepEqual(r.map((x) => [x.code, x.data.rate, x.data.nt]), [['64039990', 6.5, false], ['64039990#01', 3.25, false], ['64039190', null, true]])
    assert.equal(r[1].description, 'De segurança & afins'); assert.throws(() => parseTipi(xlsx([['A']])), /Cabeçalho/); assert.throws(() => parseTipi(buf('x')), /inválido/)
  })
  test('CEST: escolhe a redação válida na data e guarda as anteriores', () => {
    const r = new Map(parseCest(buf(CEST), { today: '2026-12-28' }).map((x) => [x.code, x])), one = (c) => { const x = r.get(c); return [x.description, x.validFrom, x.past.map((p) => [p.description, p.validFrom, p.validTo])] }
    assert.deepEqual([...r.keys()], ['2805900', '2806000', '2806100', '2806202', '2806500', '2806400'])
    assert.deepEqual(r.get('2805900').data, { ncms: ['61', '62', '6403'], segment: '28', segmentName: 'Venda porta a porta' })
    assert.deepEqual(one('2806000'), ['Atual', '2024-09-01', [['Original', '2019-01-01', '2024-08-31']]])
    assert.deepEqual(one('2806100'), ['Sem nota própria', '2019-01-01', []]); assert.deepEqual(one('2806202'), ['Acrescida', '2020-03-01', []])
    assert.deepEqual(one('2806500'), ['Nota com item trocado', '2022-05-02', [['Sem marca verde', '2019-01-01', '2022-05-01']]])
    assert.equal(r.get('2806400').ended, true); assert.equal(r.get('2806400').past[0].validTo, '2021-05-31')
    assert.equal(parseCest(buf(CEST), { today: '2027-02-01' }).find((x) => x.code === '2806000').description, 'Futura')
    assert.equal(noteCovers('Nova redação dos itens 1.0 a 11.0 do Anexo XVII', '3.1'), true); assert.equal(noteCovers('ao item 1.0 do Anexo 31', '31.0'), false)
  })
  test('CNAE', () => { assert.equal(parseCnae(buf([{ id: '1539400', descricao: 'FABRICAÇÃO', classe: { descricao: 'C', grupo: { divisao: { descricao: 'D', secao: { descricao: 'S' } } } } }]))[0].data.division, 'D') })
  test('download não segue redirecionamento para outro host', async () => {
    await assert.rejects(download('https://a.test/x', { fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://b.test/' } }) }), /outro endereço/)
    let n = 0; const ok = await download('https://a.test/x', { fetchImpl: async () => (n++ ? new Response('oi') : new Response(null, { status: 302, headers: { location: '/y' } })) }); assert.equal(ok.toString(), 'oi')
  })
})

const rules = (o = {}) => ({ operations: [{ op: 'venda_producao', cfopInternal: '5101', cfopInterstate: '6101' }], nfe: { icmsCst: '00', icmsRate: 18, pisCst: '01', pisRate: 0.65 }, ncm: [], ...o })
const profile = (o = {}) => ({ name: 'Calçados SP', segment: 'Calçados', cnaes: ['1539-4/00'], uf: 'SP', regime: 'presumido', validFrom: '2026-01-01', rules: rules(), ...o })

function suite(name, makeRepo, opts = {}) {
  describe(name, opts, () => {
    let repo, today = '2026-03-01', files, base, prof
    before(async () => {
      repo = await makeRepo(); files = { ncm: NCM(), tipi: TIPI(0), cest: buf(CEST) }
      base = createBaseService({ repo, sources: small, today: () => today, fetchImpl: async (u) => { const f = files[new URL(u).pathname.slice(1)]; return f ? new Response(f) : new Response('', { status: 503 }) } })
      prof = createProfileService({ repo, base, today: () => today })
    })
    test('carga, vigência por data e histórico', async () => {
      assert.deepEqual((({ status, added }) => ({ status, added }))(await base.load('ncm', { by: 'eu' })), { status: 'ok', added: 5 })
      await base.load('tipi'); await base.load('cest')
      assert.equal((await base.load('ncm')).status, 'unchanged')
      let n = await base.ncm('6403.99.90'); assert.equal(n.valid, true); assert.equal(n.ipi.rate, 0); assert.equal(n.ipiExceptions[0].rate, 3.25); assert.equal(n.cest[0].code, '2805900'); assert.deepEqual(n.path.map((p) => p.code), ['64', '6403', '640399'])
      today = '2026-04-10'; files.tipi = TIPI(5)
      const l = await base.load('tipi'); assert.deepEqual([l.added, l.changed, l.removed], [0, 1, 0])
      assert.equal((await base.ncm('64039990')).ipi.rate, 5); n = await base.ncm('64039990', { date: '2026-04-09' }); assert.equal(n.ipi.rate, 0); assert.equal(n.ipi.validTo, '2026-04-09'); assert.equal(n.ipiHistory.length, 2)
      const d = await base.loadDetail(l.id); assert.equal(d.opened[0].data.rate, 5); assert.equal(d.closed[0].data.rate, 0)
      n = await base.ncm('64039990', { date: '2026-02-01' }); assert.equal(n.valid, true); assert.equal(n.ipi, null); assert.equal(n.coverage.tipi, '2026-03-01'); assert.equal(n.cest[0].code, '2805900'); assert.equal((await base.search('cest', { q: '28.060', date: '2024-01-01' })).results[0].description, 'Original')
      assert.equal((await base.search('cest', { q: '28.064', date: '2021-05-31' })).results.length, 1); assert.equal((await base.search('cest', { q: '28.064' })).results.length, 0); today = '2027-02-01'
      const f = await base.load('cest'); assert.deepEqual([f.added, f.changed, f.removed], [0, 1, 0]); assert.equal((await base.history('cest', '2806000')).length, 3); today = '2026-04-10'
    })
    test('falha e arquivo incompleto não mexem na base', async () => {
      await assert.rejects(base.load('cnae'), (e) => e.status === 502)
      files.ncm = buf({ Nomenclaturas: [ncmRow('64', 'Calçados.')] })
      await assert.rejects(base.load('ncm'), (e) => e.code === 'shrink_guard')
      const st = await base.status(), s = st.find((x) => x.id === 'ncm'); assert.equal(s.rows, 5); assert.equal(s.lastAttempt.status, 'failed'); assert.equal(s.lastGood.status, 'unchanged'); assert.equal(st.find((x) => x.id === 'cnae').since, null)
      await assert.rejects(base.load('ncm', { effectiveDate: '2026-02-01', force: true }), (e) => e.code === 'effective_too_old'); await assert.rejects(base.load('ncm', { effectiveDate: '2027-01-01' }), (e) => e.code === 'future_date')
      assert.equal((await base.load('ncm', { force: true })).removed, 4)
      const n = await base.ncm('64039990'); assert.equal(n.valid, false); assert.equal((await base.ncm('64039990', { date: '2026-04-09' })).valid, true)
      files.ncm = NCM(); await base.load('ncm', { force: true })
    })
    test('busca por código e por palavras, sem acento e com curinga literal', async () => {
      assert.deepEqual((await base.search('ncm', { q: '6403.9' })).results.map((r) => r.code), ['64039190', '640399', '64039990'])
      assert.deepEqual((await base.search('ncm', { q: 'COURO de calcado' })).results.map((r) => [r.code, /couro/.test(r.heading)]), [['64039190', true], ['64039990', true]]); assert.equal((await base.search('ncm', { q: '%%' })).results.length, 0)
      await assert.rejects(base.ncm('99999999'), (e) => e.status === 404)
    })
    test('perfil: aprova, serve por CNAE/UF/regime, versiona e não deixa conflito', async () => {
      const q = { cnae: '1539-4/00', uf: 'sp', regime: 'presumido' }
      const a = await prof.create(profile(), 'eu'); await assert.rejects(prof.match(q), (e) => e.code === 'no_profile')
      const ok = await prof.approve(a.id, 'contador'); assert.equal(ok.approvedBy, 'contador'); assert.equal((await prof.match(q)).profile.id, a.id)
      await assert.rejects(prof.update(a.id, profile()), (e) => e.code === 'not_draft'); await assert.rejects(prof.approve(a.id, 'x'), (e) => e.code === 'not_draft')
      const nac = await prof.create(profile({ name: 'Couro Brasil', uf: null, cnaes: ['15'] })); await prof.approve(nac.id, 'c')
      assert.equal((await prof.match(q)).profile.id, a.id); assert.equal((await prof.match({ ...q, uf: 'MG' })).profile.id, nac.id)
      const dup = await prof.create(profile({ name: 'Outro' })); await assert.rejects(prof.approve(dup.id, 'c'), (e) => e.code === 'profile_clash')
      const v2 = await prof.newVersion(a.id, 'eu'); assert.equal(v2.version, 2); await assert.rejects(prof.newVersion(a.id), (e) => e.code === 'draft_exists')
      await prof.update(v2.id, profile({ validFrom: '2026-04-01', rules: rules({ nfe: { icmsCst: '00', icmsRate: 12 } }) }), 'eu'); await prof.approve(v2.id, 'c')
      assert.equal((await prof.match(q)).profile.rules.nfe.icmsRate, 12); assert.equal((await prof.match({ ...q, date: '2026-03-31' })).profile.rules.nfe.icmsRate, 18)
      const bad = await prof.create(profile({ name: 'NCM errado', cnaes: ['4782201'], rules: rules({ ncm: [{ ncm: '9999' }] }) })); await assert.rejects(prof.approve(bad.id, 'c'), (e) => e.problems.some((p) => /9999/.test(p)))
      await prof.archive(v2.id, 'eu'); assert.equal((await prof.listPublic()).length, 1)
    })
  })
}
suite('base e perfis em memória', async () => createMemoryBaseRepo())
const URL_ = process.env.AURAFISCAL_TEST_PG_URL, local = URL_ && /(@|\/\/)(localhost|127\.0\.0\.1)(:|\/)/.test(URL_)
let pool; after(() => pool?.end())
suite('base e perfis em PostgreSQL', async () => { pool = new pg.Pool({ connectionString: URL_ }); await migrate(pool, { log: {} }); await pool.query('TRUNCATE aurafiscal.base_entries, aurafiscal.base_loads, aurafiscal.fiscal_profiles CASCADE'); return createPgBaseRepo(pool) }, { skip: local ? false : 'defina AURAFISCAL_TEST_PG_URL (localhost)' })

test('regras de aprovação por regime', () => {
  const p = (regime, nfe) => approvalProblems({ regime, rules: rules({ nfe }) })
  assert.deepEqual(p('simples', { csosn: '102' }), []); assert.match(p('simples', { icmsCst: '00' }).join(), /CSOSN/); assert.match(p('presumido', { icmsCst: '00' }).join(), /alíquota interna/)
  assert.match(approvalProblems({ regime: 'simples', rules: rules({ nfe: { csosn: '102' }, operations: [{ op: 'venda_revenda', cfopInternal: '6102' }] }) }).join(), /começa com 5/)
})

describe('tela de gestão e API', () => {
  let env, users
  const login = async (email, password = 'senha-bem-longa') => { const r = await env.call('POST', '/admin/api/login', { noAuth: true, headers: { 'X-AuraFiscal': '1' }, body: { email, password } }); return { r, cookie: r.headers.get('set-cookie')?.split(';')[0] } }
  const as = (cookie) => (method, path, body) => env.call(method, `/admin/api${path}`, { noAuth: true, headers: { Cookie: cookie, 'X-AuraFiscal': '1' }, body })
  before(async () => {
    const hash = await hashPassword('senha-bem-longa'); users = JSON.stringify([{ email: 'dono@x.test', name: 'Dono', role: 'admin', hash }, { email: 'contador@x.test', name: 'Contador', role: 'contador', hash }])
    env = await makeEnv({ envVars: { AURAFISCAL_ADMIN_USERS: users }, baseOpts: { sources: small, fetchImpl: async (u) => new Response(u.endsWith('ncm') ? NCM() : '', { status: u.endsWith('ncm') ? 200 : 503 }) } })
  })
  after(() => env.close())
  test('login, sessão, papel e proteção contra outro site', async () => {
    assert.equal((await login('dono@x.test', 'errada')).r.status, 401); assert.equal((await login('ninguem@x.test')).r.status, 401)
    const { r, cookie } = await login('Dono@x.test'); assert.equal(r.status, 200); assert.match(r.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/)
    assert.equal((await as(cookie)('GET', '/me')).json.user.role, 'admin'); assert.equal((await as('')('GET', '/me')).status, 401)
    assert.equal((await env.call('POST', '/admin/api/base/ncm/refresh', { noAuth: true, headers: { Cookie: cookie } })).status, 403)
    const c = (await login('contador@x.test')).cookie; assert.equal((await as(c)('POST', '/base/ncm/refresh')).status, 403)
    assert.equal((await as(cookie)('POST', '/base/ncm/refresh')).json.load.status, 'ok')
    assert.equal((await env.call('GET', '/v1/base', { noAuth: true, headers: { Cookie: cookie } })).status, 401)          // sessão da tela não vale na API dos produtos
    assert.equal((await env.call('GET', '/admin/api/me')).status, 401)                                                   // e token de serviço não vale na tela
  })
  test('contador aprova e o Aura Platform consulta', async () => {
    const c = as((await login('contador@x.test')).cookie), p = (await c('POST', '/profiles', profile())).json.profile
    assert.equal((await c('POST', '/profiles', profile({ uf: 'XX' }))).status, 422); assert.equal((await env.call('GET', '/v1/profiles/match?cnae=1539400&uf=SP&regime=presumido')).status, 404)
    assert.equal((await c('POST', `/profiles/${p.id}/approve`)).json.profile.approvedBy, 'contador@x.test')
    const m = await env.call('GET', '/v1/profiles/match?cnae=1539400&uf=SP&regime=presumido'); assert.equal(m.json.profile.rules.nfe.icmsRate, 18); assert.equal(m.json.profile.approvedBy, undefined)
    assert.equal((await env.call('GET', '/v1/base/ncm/64039990')).json.valid, true); assert.equal((await env.call('GET', '/v1/base/ncm?q=couro')).json.results.length, 2)
  })
  test('página com CSP; upload inválido vira falha registrada', async () => {
    const r = await env.call('GET', '/admin/', { noAuth: true }); assert.equal(r.status, 200); assert.match(r.headers.get('content-security-policy'), /script-src 'self'/)
    const { cookie } = await login('dono@x.test'), up = await fetch(`${env.base}/admin/api/base/tipi/upload?name=x.xlsx`, { method: 'POST', headers: { Cookie: cookie, 'X-AuraFiscal': '1', 'Content-Type': 'application/octet-stream' }, body: 'lixo' })
    assert.equal(up.status, 422); assert.equal((await as(cookie)('GET', '/base')).json.loads[0].status, 'failed')
  })
  test('sem usuários a tela não existe; configuração errada não sobe', async () => {
    const e = await makeEnv(); try { assert.equal((await e.call('GET', '/admin/', { noAuth: true })).status, 404) } finally { await e.close() }
    assert.throws(() => parseAdminUsers('[{"email":"a","role":"root"}]'), /cada pessoa/)
  })
})
