/* Tela de gestão do AuraFiscal. Sem framework e sem build. h() cria elementos com texto puro: nada vindo da API vira HTML. */
const $app = document.getElementById('app'), $toast = document.getElementById('toast')
let me = null

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'value') el.value = v
    else el.setAttribute(k === 'cls' ? 'class' : k, v === true ? '' : v)
  }
  for (const c of kids.flat(3)) if (c != null && c !== false) el.append(c.nodeType ? c : String(c))
  return el
}
async function api(path, { method = 'GET', body, raw } = {}) {
  const r = await fetch(`api${path}`, { method, headers: { 'X-AuraFiscal': '1', ...(raw ? { 'Content-Type': 'application/octet-stream' } : body ? { 'Content-Type': 'application/json' } : {}) }, body: raw ?? (body ? JSON.stringify(body) : undefined) })
  const j = await r.json().catch(() => ({}))
  if (r.status === 401 && path !== '/login') { me = null; showLogin() }
  if (!r.ok) throw Object.assign(new Error(j.error ?? 'Não foi possível concluir.'), { code: j.code, problems: j.problems })
  return j
}
let tt; const toast = (m) => { $toast.textContent = m; $toast.classList.add('on'); clearTimeout(tt); tt = setTimeout(() => $toast.classList.remove('on'), 4500) }
const busy = (btn, label, fn) => async () => { const t = btn.textContent; btn.disabled = true; btn.textContent = label; try { await fn() } finally { btn.disabled = false; btn.textContent = t } }

const day = (d) => (d ? d.split('-').reverse().join('/') : '')
const when = (t) => new Date(t).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' })
const int = (n) => Number(n).toLocaleString('pt-BR')
const pct = (n) => `${Number(n).toLocaleString('pt-BR', { maximumFractionDigits: 4 })}%`
const span = (a, b) => (b ? `${day(a)} a ${day(b)}` : `desde ${day(a)}`)
const fNcm = (c) => (c.length <= 4 ? (c.length === 4 ? `${c.slice(0, 2)}.${c.slice(2)}` : c) : c.length <= 6 ? `${c.slice(0, 4)}.${c.slice(4)}` : `${c.slice(0, 4)}.${c.slice(4, 6)}.${c.slice(6)}`)
const fCest = (c) => `${c.slice(0, 2)}.${c.slice(2, 5)}.${c.slice(5)}`
const fCnae = (c) => (c.length === 7 ? `${c.slice(0, 4)}-${c[4]}/${c.slice(5)}` : c)
const desc = (s) => s.replace(/^[-\s]+/, '')
const fmt = { ncm: fNcm, cest: fCest, cnae: fCnae }
const REG = { simples: 'Simples Nacional', mei: 'MEI', presumido: 'Lucro Presumido', real: 'Lucro Real' }
const rateText = (t) => (t.nt ? 'NT' : pct(t.rate))
const code = (c) => h('span', { cls: 'code' }, c)
const field = (label, input, hint, cls) => h('label', { cls }, h('span', {}, label), input, hint && h('span', { cls: 'hint' }, hint))
const select = (opts, value, props = {}) => h('select', { ...props }, opts.map(([v, l]) => h('option', { value: v, selected: v === (value ?? '') }, l)))
const problemBox = (e, bad = true) => h('div', { cls: `note${bad ? ' bad' : ''}`, role: 'alert' }, e.message, e.problems?.length ? h('ul', {}, e.problems.map((p) => h('li', {}, p))) : null)
const table = (heads, rows, cls) => h('div', { cls: 'scroll' }, h('table', { cls }, h('thead', {}, h('tr', {}, heads.map((x) => (Array.isArray(x) ? h('th', { cls: x[1] }, x[0]) : h('th', {}, x))))), h('tbody', {}, rows)))
const goRow = (href, ...cells) => h('tr', { cls: 'go', onclick: () => { location.hash = href } }, cells)
const head = (title, text, ...actions) => h('div', { cls: 'head' }, h('div', {}, h('h1', {}, title), text && h('p', { cls: 'mut' }, text)), actions.length ? h('div', { cls: 'row' }, actions) : null)

function showLogin() {
  const email = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true }), pw = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true }), msg = h('div', {})
  const btn = h('button', { cls: 'btn main', type: 'submit' }, 'Entrar')
  const send = busy(btn, 'Entrando…', async () => {
    msg.replaceChildren()
    try { await api('/login', { method: 'POST', body: { email: email.value, password: pw.value } }); await start() } catch (e) { msg.replaceChildren(problemBox(e)) }
  })
  $app.replaceChildren(h('div', { cls: 'login' }, h('form', { cls: 'panel stack', onsubmit: (e) => { e.preventDefault(); send() } },
    h('div', { cls: 'brand' }, h('img', { src: 'icon.svg', alt: '' }), 'AuraFiscal'), msg, field('E-mail', email), field('Senha', pw), btn)))
  email.focus()
}
const NAV = () => [['consulta', 'Consulta'], ['perfis', 'Perfis fiscais'], ['base', 'Base pública'], ...(me.user.role === 'admin' ? [['provedor', 'Provedor']] : [])]
function shell(active, ...content) {
  $app.replaceChildren(h('div', { cls: 'shell' }, h('nav', { cls: 'side', 'aria-label': 'Principal' }, h('div', { cls: 'brand' }, h('img', { src: 'icon.svg', alt: '' }), 'AuraFiscal'),
    NAV().map(([id, l]) => h('a', { href: `#/${id}`, 'aria-current': id === active ? 'page' : null }, l)),
    h('div', { cls: 'who' }, h('p', {}, me.user.name), h('button', { cls: 'btn link', onclick: async () => { await api('/logout', { method: 'POST' }).catch(() => {}); me = null; showLogin() } }, 'Sair'))),
  h('main', {}, content)))
}

/* ── Consulta ── */
const TABLES = [['ncm', 'NCM'], ['cest', 'CEST'], ['cnae', 'CNAE']]
async function pageSearch(arg, params) {
  const src = params.get('t') ?? 'ncm', date = params.get('d') || me.today, q = params.get('q') ?? ''
  const link = (o) => `#/consulta${o.code ? `/${o.code}` : ''}?${new URLSearchParams({ t: o.t ?? src, d: o.d ?? date, ...(o.q ?? q ? { q: o.q ?? q } : {}) })}`
  const iq = h('input', { type: 'search', value: q || (arg ? fNcm(arg) : ''), placeholder: 'Código ou descrição, por exemplo 6403 ou calçado de couro' }), it = select(TABLES, src), id = h('input', { type: 'date', value: date, max: me.today })
  const form = h('form', { cls: 'panel row', onsubmit: (e) => { e.preventDefault(); const next = link({ t: it.value, d: id.value || me.today, q: iq.value.trim() }); if (next === location.hash) route(); else location.hash = next } },
    field('O que procura', iq, null, 'grow'), field('Tabela', it), field('Vigente em', id), h('button', { cls: 'btn main', type: 'submit' }, 'Consultar'))
  const out = h('div', {})
  shell('consulta', head('Consulta fiscal', 'Classificação, IPI e CEST como valiam na data escolhida.'), form, out)
  try {
    if (arg) return out.append(...ncmDetail(await api(`/ncm/${arg}?date=${date}`), (c) => link({ code: c, t: 'ncm' })))
    if (!q) return iq.focus()
    const { results } = await api(`/search/${src}?${new URLSearchParams({ q, date })}`)
    if (!results.length) return out.append(h('div', { cls: 'panel empty' }, `Nada encontrado para “${q}” em ${day(date)}. Tente outra palavra, o começo do código ou confira na Base pública se a tabela já foi carregada.`))
    const cells = (r) => [h('td', {}, src === 'ncm' ? h('a', { href: link({ code: r.code }) }, code(fNcm(r.code))) : code(fmt[src](r.code))), h('td', {}, desc(r.description),
      src === 'cest' ? h('div', { cls: 'small mut' }, 'NCM: ', r.data.ncms.map(fNcm).join(', ')) : src === 'cnae' ? h('div', { cls: 'small mut' }, r.data.division) : r.heading ? h('div', { cls: 'small mut' }, r.heading) : null)]
    out.append(h('div', { cls: 'panel flush' }, table(['Código', 'Descrição'], results.map((r) => (src === 'ncm' ? goRow(link({ code: r.code }), cells(r)) : h('tr', {}, cells(r)))))))
    if (results.length >= 50) out.append(h('p', { cls: 'small mut' }, 'Mostrando os 50 primeiros. Refine a busca para ver os demais.'))
  } catch (e) { out.append(problemBox(e)) }
}
function ncmDetail(n, link) {
  const full = n.code.length === 8, parts = []
  parts.push(h('div', { cls: 'panel' }, h('div', { cls: 'row' }, h('h2', { cls: 'grow' }, code(fNcm(n.code))), full ? h('span', { cls: `tag ${n.valid ? 'ok' : 'bad'}` }, n.valid ? 'Vigente nesta data' : 'Não vigente nesta data') : h('span', { cls: 'tag warn' }, 'Código incompleto')),
    h('ol', { cls: 'path' }, n.path.map((p) => h('li', {}, h('a', { href: link(p.code) }, code(fNcm(p.code))), h('span', {}, desc(p.description)))), h('li', {}, code(fNcm(n.code)), h('span', {}, desc(n.description)))),
    n.validFrom && h('p', { cls: 'small mut' }, `Vigência: ${span(n.validFrom, n.validTo)}${n.act ? `, ${n.act}` : ''}`)))
  if (!full) return [...parts, h('div', { cls: 'panel flush' }, h('h2', {}, 'Códigos de 8 dígitos'), table(['NCM', 'Descrição'], n.children.map((c) => goRow(link(c.code), h('td', {}, h('a', { href: link(c.code) }, code(fNcm(c.code)))), h('td', {}, desc(c.description))))))]
  const missing = (src, name) => (!n.coverage[src] ? `A tabela ${name} ainda não foi carregada.` : n.date < n.coverage[src] ? `Sem histórico da ${name} antes de ${day(n.coverage[src])}.` : null)
  parts.push(h('div', { cls: 'facts' },
    h('section', { cls: 'panel' }, h('h2', {}, 'IPI pela TIPI'), n.ipi ? [h('p', { cls: 'rate' }, rateText(n.ipi)), h('p', { cls: 'small mut' }, n.ipi.nt ? 'Não tributado. ' : '', `Nesta base ${span(n.ipi.validFrom, n.ipi.validTo)}`)] : h('p', { cls: 'mut' }, missing('tipi', 'TIPI') ?? 'Sem alíquota geral para este NCM.'),
      n.ipiExceptions.length ? h('ul', {}, n.ipiExceptions.map((x) => h('li', {}, `EX ${x.ex}, ${rateText(x)}: ${x.description}`))) : null),
    h('section', { cls: 'panel' }, h('h2', {}, 'CEST'), n.cest.length ? [h('ul', { cls: 'path' }, n.cest.map((c) => h('li', {}, code(fCest(c.code)), h('span', {}, c.description, c.segmentName && h('div', { cls: 'small mut' }, c.segmentName))))), h('p', { cls: 'small mut' }, 'Ter CEST não obriga a substituição tributária: quem define é cada estado.')]
      : h('p', { cls: 'mut' }, missing('cest', 'CEST') ?? 'Nenhum CEST cita este NCM no Convênio 142/2018.'))))
  if (n.history.length > 1 || n.ipiHistory.length > 1) parts.push(h('div', { cls: 'panel flush' }, h('h2', {}, 'Histórico'), table(['Período', 'O que valia'], [
    ...n.history.map((x) => h('tr', {}, h('td', {}, span(x.validFrom, x.validTo)), h('td', {}, x.description, x.act && h('div', { cls: 'small mut' }, x.act)))),
    ...n.ipiHistory.map((x) => h('tr', {}, h('td', {}, span(x.validFrom, x.validTo)), h('td', {}, `IPI ${rateText(x)}`)))])))
  return parts
}

/* ── Base pública ── */
const LS = { ok: ['Atualizada', 'ok'], unchanged: ['Sem mudança', ''], failed: ['Falhou', 'bad'] }
const LABEL = { ncm: 'NCM', tipi: 'TIPI', cest: 'CEST', cnae: 'CNAE' }
const resultText = (l) => (l.status === 'unchanged' ? `${LABEL[l.source]} conferida: nada mudou.` : `${LABEL[l.source]} atualizada: ${int(l.added)} novas, ${int(l.changed)} alteradas, ${int(l.removed)} encerradas.`)
async function pageBase(arg) {
  if (arg) return pageLoad(arg)
  shell('base', head('Base pública', 'Tabelas oficiais usadas por todos os produtos Aura. Cada mudança abre uma nova vigência e a anterior continua consultável.'))
  const main = document.querySelector('main'), admin = me.user.role === 'admin'
  let d; try { d = await api('/base') } catch (e) { return main.append(problemBox(e)) }
  const run = (s, fn, box) => async (force) => {
    try { const { load } = await fn(force); toast(resultText(load)); pageBase() }
    catch (e) { if (e.code === 'shrink_guard' && !force) return confirmDialog(e.message, 'Carregar mesmo assim', () => run(s, fn, box)(true)); await pageBase(); document.querySelector('.head')?.after(problemBox(e)) }
  }
  main.append(h('div', { cls: 'panel flush' }, table(['Tabela', ['Códigos', 'num'], 'Histórico desde', 'Última conferência', 'Situação', ''], d.sources.map((s) => {
    const a = s.lastAttempt, st = a ? LS[a.status] : ['Não carregada', 'warn'], btn = h('button', { cls: 'btn' }, 'Atualizar')
    btn.addEventListener('click', busy(btn, 'Atualizando…', () => run(s, (f) => api(`/base/${s.id}/refresh${f ? '?force=1' : ''}`, { method: 'POST' }))(false)))
    return h('tr', {}, h('td', {}, h('strong', {}, s.label), h('div', { cls: 'small' }, h('a', { href: s.page, target: '_blank', rel: 'noopener noreferrer' }, s.owner))), h('td', { cls: 'num' }, int(s.rows)), h('td', {}, s.since ? day(s.since) : '–'), h('td', {}, a ? when(a.createdAt) : '–'),
      h('td', {}, h('span', { cls: `tag ${st[1]}` }, st[0]), a?.status === 'failed' && h('div', { cls: 'small mut' }, s.rows ? 'A versão anterior continua valendo.' : 'Tente de novo ou envie o arquivo.')),
      h('td', {}, admin && h('div', { cls: 'row end' }, btn, h('button', { cls: 'btn', onclick: () => uploadDialog(s, run) }, 'Enviar arquivo'))))
  }))))
  main.append(h('div', { cls: 'panel flush' }, h('h2', {}, 'Cargas recentes'), d.loads.length ? table(['Quando', 'Tabela', 'Resultado', ['Novas', 'num'], ['Alteradas', 'num'], ['Encerradas', 'num'], 'Por'], d.loads.map((l) => goRow(`#/base/${l.id}`,
    h('td', {}, h('a', { href: `#/base/${l.id}` }, when(l.createdAt))), h('td', {}, LABEL[l.source]), h('td', {}, h('span', { cls: `tag ${LS[l.status][1]}` }, LS[l.status][0])), h('td', { cls: 'num' }, int(l.added)), h('td', { cls: 'num' }, int(l.changed)), h('td', { cls: 'num' }, int(l.removed)), h('td', {}, l.loadedBy ?? '')))) : h('p', { cls: 'empty' }, 'Nenhuma carga ainda.')))
}
function dialog(...kids) { const d = h('dialog', {}, h('div', { cls: 'stack' }, kids)); d.addEventListener('close', () => d.remove()); document.body.append(d); d.showModal(); return d }
function confirmDialog(text, action, fn, bad) {
  const d = dialog(h('p', {}, text), h('div', { cls: 'row end' }, h('button', { cls: 'btn', onclick: () => d.close() }, 'Cancelar'), h('button', { cls: `btn ${bad ? 'bad' : 'main'}`, onclick: () => { d.close(); fn() } }, action)))
}
function uploadDialog(s, run) {
  const f = h('input', { type: 'file', accept: s.accept, required: true }), dt = h('input', { type: 'date', value: me.today, max: me.today }), btn = h('button', { cls: 'btn main', type: 'submit' }, 'Carregar')
  const d = dialog(h('h2', {}, `Enviar arquivo da ${s.label}`), h('p', { cls: 'small mut' }, `Use o arquivo original publicado por ${s.owner} (${s.accept}).`),
    h('form', { cls: 'stack', onsubmit: async (e) => { e.preventDefault(); const file = f.files[0]; btn.disabled = true; btn.textContent = 'Carregando…'
      await run(s, (force) => api(`/base/${s.id}/upload?${new URLSearchParams({ name: file.name, date: dt.value, ...(force ? { force: '1' } : {}) })}`, { method: 'POST', raw: file }))(false); d.close() } },
    field('Arquivo', f), field('Mudanças valem a partir de', dt, 'Usada quando a própria tabela não traz a data.'), h('div', { cls: 'row end' }, h('button', { cls: 'btn', type: 'button', onclick: () => d.close() }, 'Cancelar'), btn)))
}
async function pageLoad(id) {
  shell('base', h('p', {}, h('a', { href: '#/base' }, 'Voltar para a base pública')))
  const main = document.querySelector('main')
  try {
    const { load: l, opened, closed } = await api(`/base/loads/${encodeURIComponent(id)}`), list = (title, rows) => rows.length ? h('div', { cls: 'panel flush' }, h('h2', {}, title), table(['Código', 'Descrição', 'Vigência'], rows.map((r) => h('tr', {}, h('td', {}, code(r.code.includes('#') ? `${fNcm(r.code.slice(0, 8))} EX ${r.code.slice(9)}` : fmt[r.source]?.(r.code) ?? fNcm(r.code))),
      h('td', {}, r.description, r.source === 'tipi' && h('div', { cls: 'small mut' }, `IPI ${rateText(r.data)}`)), h('td', {}, span(r.validFrom, r.validTo)))))) : null
    main.append(head(`Carga da ${LABEL[l.source]}`, `${when(l.createdAt)}, por ${l.loadedBy ?? 'sistema'}. Origem: ${l.origin ?? '–'}`))
    if (l.error) main.append(problemBox({ message: l.error }))
    main.append(h('p', { cls: 'mut' }, `${int(l.rowsTotal)} linhas lidas, ${int(l.added)} novas, ${int(l.changed)} alteradas, ${int(l.removed)} encerradas.${opened.length >= 200 || closed.length >= 200 ? ' Mostrando as 200 primeiras de cada lista.' : ''}`), h('br', {}))
    for (const x of [list('Versões encerradas', closed), list('Versões abertas', opened)]) if (x) main.append(x)
  } catch (e) { main.append(problemBox(e)) }
}

/* ── Perfis ── */
const PS = { draft: ['Rascunho', 'warn'], approved: ['Aprovado', 'ok'], archived: ['Arquivado', ''] }
const pTag = (p) => { const old = p.status === 'approved' && p.validTo && p.validTo < me.today; return h('span', { cls: `tag ${old ? '' : PS[p.status][1]}` }, old ? 'Encerrado' : PS[p.status][0]) }
async function pageProfiles(arg) {
  if (arg) return pageProfile(arg)
  shell('perfis', head('Perfis fiscais', 'Pacotes de regras por ramo, estado e regime. O Aura Platform consulta e carrega o perfil aprovado como padrão da empresa.', h('a', { href: '#/perfis/novo' }, h('button', { cls: 'btn main', tabindex: '-1' }, 'Novo perfil'))))
  const main = document.querySelector('main')
  try {
    const { profiles } = await api('/profiles'), live = profiles.filter((p) => p.status !== 'archived')
    main.append(h('div', { cls: 'panel flush' }, live.length ? table(['Perfil', 'CNAE', 'UF', 'Regime', 'Vigência', 'Situação'], live.map((p) => goRow(`#/perfis/${p.id}`, h('td', {}, h('a', { href: `#/perfis/${p.id}` }, p.name), h('div', { cls: 'small mut' }, `${p.segment}, versão ${p.version}`)), h('td', {}, p.cnaes.slice(0, 3).map((c) => h('div', {}, code(fCnae(c)))), p.cnaes.length > 3 ? `e mais ${p.cnaes.length - 3}` : null),
      h('td', {}, p.uf ?? 'Todas'), h('td', {}, REG[p.regime]), h('td', {}, span(p.validFrom, p.validTo)), h('td', {}, pTag(p))))) : h('p', { cls: 'empty' }, 'Nenhum perfil ainda. Crie o primeiro com o ramo que você mais atende.')))
  } catch (e) { return main.append(problemBox(e)) }
  const cnae = h('input', { inputmode: 'numeric', placeholder: '1539-4/00', required: true }), uf = select(me.ufs.map((u) => [u, u]), 'SP'), reg = select(Object.entries(REG), 'presumido'), out = h('div', { 'aria-live': 'polite' })
  main.append(h('section', { cls: 'panel stack' }, h('div', {}, h('h2', {}, 'Testar consulta'), h('p', { cls: 'small mut' }, 'Mostra qual perfil o Aura Platform receberia para uma empresa com estes dados.')),
    h('form', { cls: 'row', onsubmit: async (e) => { e.preventDefault(); try { const m = await api(`/profiles/match?${new URLSearchParams({ cnae: cnae.value, uf: uf.value, regime: reg.value })}`)
      out.replaceChildren(h('p', {}, 'Receberia ', h('a', { href: `#/perfis/${m.profile.id}` }, m.profile.name), ` (versão ${m.profile.version}), pelo CNAE ${fCnae(m.matchedBy.cnae)} e UF ${m.matchedBy.uf}.`)) } catch (x) { out.replaceChildren(problemBox(x, false)) } } },
    field('CNAE', cnae, null, 'grow'), field('UF', uf), field('Regime', reg), h('button', { cls: 'btn' }, 'Testar')), out))
}
const BLANK = { name: '', segment: '', cnaes: [], uf: 'SP', regime: 'simples', notes: '', status: 'draft', rules: { operations: [{ op: 'venda_revenda' }], nfe: {}, ncm: [] } }
async function pageProfile(id) {
  shell('perfis', h('p', {}, h('a', { href: '#/perfis' }, 'Voltar para os perfis')))
  const main = document.querySelector('main'); let d
  try { d = id === 'novo' ? { profile: { ...BLANK, validFrom: me.today }, versions: [], problems: [] } : await api(`/profiles/${encodeURIComponent(id)}`) } catch (e) { return main.append(problemBox(e)) }
  const p = d.profile, ro = p.status !== 'draft', msg = h('div', {}), n = p.rules.nfe
  const inp = (v, o = {}) => h('input', { value: v ?? '', disabled: ro, ...o }), num = (v) => inp(v == null ? '' : String(v).replace('.', ','), { inputmode: 'decimal' }), nv = (i) => i.value.trim().replace(',', '.') || undefined, tv = (i) => i.value.trim() || undefined
  const f = { name: inp(p.name, { placeholder: 'Fabricante de calçados, SP, Presumido' }), segment: inp(p.segment, { placeholder: 'Indústria de calçados' }), cnaes: inp(p.cnaes.map(fCnae).join(', '), { placeholder: '1539-4/00, 1531-9/01' }), uf: select([['', 'Todas'], ...me.ufs.map((u) => [u, u])], p.uf ?? '', { disabled: ro }), regime: select(Object.entries(REG), p.regime, { disabled: ro }), validFrom: inp(p.validFrom, { type: 'date' }), notes: h('textarea', { value: p.notes ?? '', disabled: ro }) }
  const t = { csosn: inp(n.csosn), benefit: inp(n.benefitCode, { maxlength: 12 }), icmsCst: inp(n.icmsCst), icmsCstInterstate: inp(n.icmsCstInterstate), icmsRate: num(n.icmsRate), icmsBaseReduction: num(n.icmsBaseReduction), ipiCst: inp(n.ipiCst), ipiRate: num(n.ipiRate), pisCst: inp(n.pisCst), pisRate: num(n.pisRate), cofinsCst: inp(n.cofinsCst), cofinsRate: num(n.cofinsRate), ibsCst: inp(n.ibsCbs?.cst), ibsClass: inp(n.ibsCbs?.classification),
    icmsInc: select([['', 'Não respondido'], ['sim', 'Sim, entram'], ['nao', 'Não entram']], { true: 'sim', false: 'nao' }[n.icmsBaseIncludesIbsCbs] ?? '', { disabled: ro }) }
  const wrapT = { csosn: field('CSOSN', t.csosn), benefit: field('Benefício fiscal (cBenef)', t.benefit, 'Só com isenção, redução, suspensão ou não incidência'), icmsCst: field('CST de ICMS', t.icmsCst), icmsCstInterstate: field('CST interestadual', t.icmsCstInterstate, 'Só se o interno não for 00'), icmsRate: field('ICMS interno (%)', t.icmsRate), icmsBaseReduction: field('Redução da base (%)', t.icmsBaseReduction, 'Só com CST 20'), icmsInc: field('CBS e IBS na base do ICMS', t.icmsInc, 'Necessário para notas a partir de 01/03/2027') }
  const byRegime = () => { const normal = ['presumido', 'real'].includes(f.regime.value); wrapT.csosn.hidden = normal; for (const k of ['icmsCst', 'icmsCstInterstate', 'icmsRate', 'icmsBaseReduction', 'icmsInc']) wrapT[k].hidden = !normal; document.querySelectorAll('[data-reg]').forEach((x) => { x.hidden = (x.dataset.reg === 'normal') !== normal }) }
  f.regime.addEventListener('change', byRegime)

  const ops = [], exc = [], opBody = h('tbody', {}), exBody = h('tbody', {})
  const rowsOf = (list, body, make) => (data = {}) => { const r = make(data); r.tr = h('tr', {}, r.cells, h('td', {}, !ro && h('button', { cls: 'btn link', type: 'button', onclick: () => { list.splice(list.indexOf(r), 1); r.tr.remove() } }, 'Remover'))); list.push(r); body.append(r.tr); byRegime() }
  const a11y = (el, l) => { el.setAttribute('aria-label', l); return h('td', {}, el) }
  const addOp = rowsOf(ops, opBody, (o) => { const s = select(me.operations.map((x) => [x.id, x.label]), o.op ?? 'venda_producao', { disabled: ro }), a = inp(o.cfopInternal, { inputmode: 'numeric', maxlength: 4 }), b = inp(o.cfopInterstate, { inputmode: 'numeric', maxlength: 4 }); return { cells: [a11y(s, 'Operação'), a11y(a, 'CFOP no estado'), a11y(b, 'CFOP interestadual')], get: () => ({ op: s.value, cfopInternal: tv(a), cfopInterstate: tv(b) }) } })
  const addEx = rowsOf(exc, exBody, (x) => { const e = { ncm: inp(x.ncm ? fNcm(x.ncm) : ''), csosn: inp(x.csosn), benefit: inp(x.benefitCode, { maxlength: 12 }), icmsCst: inp(x.icmsCst), icmsCstInterstate: inp(x.icmsCstInterstate), icmsRate: num(x.icmsRate), ipiCst: inp(x.ipiCst), ipiRate: num(x.ipiRate), cls: inp(x.ibsCbs?.classification), note: inp(x.note) }
    const reg = (td, r) => { td.dataset.reg = r; return td }
    // guarda o que a tabela não mostra (ex.: PIS da exceção) para não perder ao salvar
    return { cells: [a11y(e.ncm, 'NCM'), reg(a11y(e.csosn, 'CSOSN'), 'simples'), reg(a11y(e.icmsCst, 'CST de ICMS'), 'normal'), reg(a11y(e.icmsCstInterstate, 'CST de ICMS interestadual'), 'normal'), reg(a11y(e.icmsRate, 'ICMS'), 'normal'), a11y(e.benefit, 'Benefício fiscal (cBenef)'), a11y(e.ipiCst, 'CST de IPI'), a11y(e.ipiRate, 'IPI'), a11y(e.cls, 'cClassTrib'), a11y(e.note, 'Motivo')],
      get: (normal) => { const c = { ...x.ibsCbs, classification: tv(e.cls) }; return { ...x, ncm: e.ncm.value, benefitCode: tv(e.benefit), csosn: normal ? undefined : tv(e.csosn), icmsCst: normal ? tv(e.icmsCst) : undefined, icmsCstInterstate: normal ? tv(e.icmsCstInterstate) : undefined, icmsRate: normal ? nv(e.icmsRate) : undefined, ipiCst: tv(e.ipiCst), ipiRate: nv(e.ipiRate), ibsCbs: c.cst || c.classification ? c : undefined, note: tv(e.note) } } } })

  const collect = () => { const normal = ['presumido', 'real'].includes(f.regime.value); return { name: f.name.value, segment: f.segment.value, cnaes: f.cnaes.value.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean), uf: f.uf.value || null, regime: f.regime.value, validFrom: f.validFrom.value, notes: f.notes.value || null,
    rules: { operations: ops.map((o) => o.get()), ncm: exc.map((x) => x.get(normal)), nfe: { ...(n.ipiEnq ? { ipiEnq: n.ipiEnq } : {}), benefitCode: tv(t.benefit), csosn: normal ? undefined : tv(t.csosn), icmsCst: normal ? tv(t.icmsCst) : undefined, icmsCstInterstate: normal ? tv(t.icmsCstInterstate) : undefined, icmsRate: normal ? nv(t.icmsRate) : undefined, icmsBaseReduction: normal ? nv(t.icmsBaseReduction) : undefined, icmsBaseIncludesIbsCbs: normal ? { sim: true, nao: false }[t.icmsInc.value] : undefined, ipiCst: tv(t.ipiCst), ipiRate: nv(t.ipiRate), pisCst: tv(t.pisCst), pisRate: nv(t.pisRate), cofinsCst: tv(t.cofinsCst), cofinsRate: nv(t.cofinsRate), ibsCbs: tv(t.ibsCst) || tv(t.ibsClass) ? { cst: tv(t.ibsCst), classification: tv(t.ibsClass) } : undefined } } } }
  const fail = (e) => { msg.replaceChildren(problemBox(e)); msg.scrollIntoView({ block: 'center' }) }
  const save = async () => (id === 'novo' ? (await api('/profiles', { method: 'POST', body: collect() })).profile : (await api(`/profiles/${id}`, { method: 'PUT', body: collect() })).profile)
  const go = (x) => { if (location.hash === `#/perfis/${x}`) route(); else location.replace(`#/perfis/${x}`) }
  const act = (label, wait, fn, cls = '') => { const b = h('button', { cls: `btn ${cls}`, type: 'button' }, label); b.addEventListener('click', busy(b, wait, () => fn().catch(fail))); return b }
  const buttons = !ro ? [act('Salvar rascunho', 'Salvando…', async () => { const s = await save(); toast('Rascunho salvo.'); go(s.id) }),
    act('Aprovar', 'Conferindo…', async () => { const s = await save(); const ok = () => api(`/profiles/${s.id}/approve`, { method: 'POST' }).then(() => { toast('Perfil aprovado. Os produtos já recebem esta versão.'); go(s.id) })
      confirmDialog(`Aprovar “${s.name}” como ${me.user.name}? Os produtos Aura passam a receber estas regras a partir de ${day(s.validFrom)}.`, 'Aprovar', () => ok().catch(async (e) => { if (id === 'novo') { await go(s.id); setTimeout(() => document.querySelector('.head')?.after(problemBox(e)), 400) } else fail(e) })) }, 'main')]
    : [act('Criar nova versão', 'Criando…', async () => go((await api(`/profiles/${id}/version`, { method: 'POST' })).profile.id), 'main')]
  if (id !== 'novo' && p.status !== 'archived') buttons.unshift(act('Arquivar', 'Arquivando…', async () => confirmDialog(p.status === 'approved' ? 'Arquivar este perfil? Os produtos deixam de recebê-lo na hora, inclusive em consultas de datas passadas.' : 'Arquivar este rascunho?', 'Arquivar', () => api(`/profiles/${id}/archive`, { method: 'POST' }).then(() => { toast('Perfil arquivado.'); location.hash = '#/perfis' }).catch(fail), true), 'bad'))

  main.append(head(id === 'novo' ? 'Novo perfil' : p.name, ro ? `Versão ${p.version}${p.approvedBy ? `, aprovada por ${p.approvedBy} em ${when(p.approvedAt)}` : ''}` : 'Rascunho: só chega aos produtos depois de aprovado.', id === 'novo' ? null : pTag(p)), msg)
  if (d.problems.length) main.append(problemBox({ message: 'Falta para aprovar:', problems: d.problems }, false))
  const exHead = (l, r) => { const x = h('th', {}, l); if (r) x.dataset.reg = r; return x }
  main.append(
    h('section', { cls: 'panel' }, h('h2', {}, 'A quem se aplica'), h('div', { cls: 'grid' }, field('Nome', f.name, null, 'span2'), field('Ramo ou setor', f.segment, null, 'span2'), field('CNAEs', f.cnaes, 'Separe por vírgula. Só o começo, como 15, vale para todos daquela divisão.', 'span2'), field('UF', f.uf), field('Regime', f.regime), field('Vale a partir de', f.validFrom))),
    h('section', { cls: 'panel' }, h('h2', {}, 'CFOP por operação'), h('div', { cls: 'scroll' }, h('table', { cls: 'edit' }, h('thead', {}, h('tr', {}, ['Operação', 'No estado', 'Interestadual', ''].map((x) => h('th', {}, x)))), opBody)), !ro && h('button', { cls: 'btn link', type: 'button', onclick: () => addOp() }, 'Adicionar operação')),
    h('section', { cls: 'panel' }, h('h2', {}, 'Tributos'), h('div', { cls: 'grid' }, Object.values(wrapT), field('CST de IPI', t.ipiCst, 'Só indústria'), field('IPI (%)', t.ipiRate), field('CST de PIS', t.pisCst), field('PIS (%)', t.pisRate), field('CST de COFINS', t.cofinsCst), field('COFINS (%)', t.cofinsRate), field('CST de IBS/CBS', t.ibsCst), field('cClassTrib', t.ibsClass))),
    h('section', { cls: 'panel' }, h('h2', {}, 'Exceções por NCM'), h('p', { cls: 'small mut' }, 'Preencha só o que muda em relação aos tributos acima. Vale o NCM completo ou o começo dele.'), h('br', {}),
      h('div', { cls: 'scroll' }, h('table', { cls: 'edit' }, h('thead', {}, h('tr', {}, exHead('NCM'), exHead('CSOSN', 'simples'), exHead('CST ICMS', 'normal'), exHead('Interest.', 'normal'), exHead('ICMS (%)', 'normal'), exHead('cBenef'), exHead('CST IPI'), exHead('IPI (%)'), exHead('cClassTrib'), exHead('Motivo'), exHead(''))), exBody)), !ro && h('button', { cls: 'btn link', type: 'button', onclick: () => addEx() }, 'Adicionar exceção')),
    h('section', { cls: 'panel' }, field('Observações', f.notes)), h('div', { cls: 'row end' }, buttons))
  p.rules.operations.forEach(addOp); p.rules.ncm.forEach(addEx); byRegime()
  if (d.versions.length > 1) main.append(h('br', {}), h('div', { cls: 'panel flush' }, h('h2', {}, 'Versões'), table(['Versão', 'Vigência', 'Situação', 'Aprovada por'], d.versions.map((v) => goRow(`#/perfis/${v.id}`, h('td', {}, h('a', { href: `#/perfis/${v.id}` }, `Versão ${v.version}`)), h('td', {}, span(v.validFrom, v.validTo)), h('td', {}, pTag(v)), h('td', {}, v.approvedBy ?? ''))))))
}

/* ── Provedor: chave da conta titular ── */
const ENV = { sandbox: ['Testes', 'Notas sem valor fiscal.'], production: ['Produção', 'Notas de verdade, com valor fiscal.'] }
async function pageAccounts() {
  if (me.user.role !== 'admin') return pageSearch(undefined, new URLSearchParams())
  const list = h('div', { cls: 'stack' }); shell('provedor', head('Provedor', 'Chave da conta da AuraWorx na Spedy. Serve para cadastrar empresas, enviar certificado e configurar a NFC-e. Trocar aqui vale na hora.'), list)
  const draw = (accounts) => list.replaceChildren(...accounts.map((a) => {
    const [name, text] = ENV[a.environment], key = h('input', { type: 'password', autocomplete: 'off', required: true, maxlength: 200 }), msg = h('div', {}), btn = h('button', { cls: 'btn main', type: 'submit' }, a.source ? 'Trocar a chave' : 'Guardar a chave')
    const send = busy(btn, 'Conferindo…', async () => { msg.replaceChildren(); try { const r = await api(`/accounts/${a.provider}/${a.environment}`, { method: 'PUT', body: { apiKey: key.value } }); toast(`Chave guardada. Empresas na conta: ${r.companies}.`); draw(r.accounts) } catch (e) { msg.replaceChildren(problemBox(e)) } })
    return h('section', { cls: 'panel' }, h('h2', {}, `Spedy: ${name}`), h('p', { cls: 'mut' }, text), h('p', {}, a.source === 'painel' ? `Chave com final ${a.hint}, guardada por ${a.updatedBy} em ${when(a.updatedAt)}.` : a.source ? `Usando a chave do servidor, com final ${a.hint}.` : 'Sem chave.'), msg,
      h('form', { cls: 'grid', onsubmit: (e) => { e.preventDefault(); send() } }, field('Chave de API', key, 'É conferida na Spedy antes de guardar. Depois não aparece mais.', 'span2'), h('div', { cls: 'row end' },
        a.source === 'painel' && h('button', { cls: 'btn bad', type: 'button', onclick: () => confirmDialog(`Apagar a chave de ${name.toLowerCase()}? As empresas já cadastradas seguem emitindo.`, 'Apagar', () => api(`/accounts/${a.provider}/${a.environment}`, { method: 'DELETE' }).then((r) => { toast('Chave apagada.'); draw(r.accounts) }).catch((e) => msg.replaceChildren(problemBox(e))), true) }, 'Apagar'), btn)))
  }))
  try { draw((await api('/accounts')).accounts) } catch (e) { list.replaceChildren(problemBox(e)) }
}

const PAGES = { consulta: pageSearch, base: pageBase, perfis: pageProfiles, provedor: pageAccounts }
function route() {
  if (!me) return
  const [path, qs] = location.hash.replace(/^#\/?/, '').split('?'), [page, arg] = path.split('/')
  document.querySelectorAll('dialog').forEach((d) => d.close()); scrollTo(0, 0)
  return (PAGES[page] ?? pageSearch)(arg ? decodeURIComponent(arg) : undefined, new URLSearchParams(qs))
}
async function start() { try { me = await api('/me') } catch { return showLogin() } route() }
addEventListener('hashchange', route)
start()
