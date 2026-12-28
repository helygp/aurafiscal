/**
 * base/service.js — base fiscal pública (F6): carga das fontes oficiais com vigência e consulta por data.
 * Uma carga nunca derruba a base: se a fonte falhar, vier incompleta ou mudar de formato, fica registrada como falha e a
 * tabela anterior continua valendo.
 */
import crypto from 'node:crypto'
import { HttpError } from '../service.js'
import { sanitizeMessage } from '../log.js'
import { SOURCES, download, fold } from './sources.js'
import { planLoad, todaySP, isDate } from './versioning.js'

const STOP = new Set(['de', 'da', 'do', 'das', 'dos', 'em', 'com', 'para', 'por', 'ou'])
const MAX_SHRINK = 0.2      // queda acima de 20% das linhas = download truncado até alguém confirmar
export function createBaseService({ repo, logger, sources = SOURCES, fetchImpl, today = todaySP }) {
  const busy = new Set(); let timer = null
  const src = (s) => { if (!Object.hasOwn(sources, s)) throw new HttpError(404, 'Fonte desconhecida.', { code: 'unknown_source' }); return sources[s] }
  const dateOf = (d) => { if (d == null || d === '') return today(); if (!isDate(String(d))) throw new HttpError(400, 'Data inválida. Use AAAA-MM-DD.', { code: 'bad_date' }); return String(d) }
  const digits = (s) => String(s ?? '').replace(/\D/g, '')

  async function apply(source, buf, { origin, effectiveDate, by, force }) {
    const s = src(source), rows = s.parse(buf, { today: today() })
    if (rows.length < s.minRows) throw new HttpError(422, `O arquivo trouxe ${rows.length} linhas; o esperado para ${s.label} é pelo menos ${s.minRows}. A base não foi alterada.`, { code: 'too_few_rows' })
    return repo.mergeBase({ source, effectiveDate, origin, loadedBy: by, rowsTotal: rows.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') }, (latest, last) => {
      if (last && effectiveDate < last.effectiveDate) throw new HttpError(409, `Já existe carga com vigência em ${last.effectiveDate}. Informe essa data ou uma posterior.`, { code: 'effective_too_old' })
      const open = latest.filter((r) => !r.validTo).length
      const live = rows.filter((r) => !r.ended).length
      if (!force && open && live < open * (1 - MAX_SHRINK)) throw new HttpError(409, `A tabela cairia de ${open} para ${live} linhas. Confira o arquivo e confirme se estiver certo.`, { code: 'shrink_guard' })
      return planLoad(latest, rows, effectiveDate)
    })
  }

  /** file = envio manual { buffer, name }; sem ele, baixa das URLs oficiais, na ordem. */
  async function load(source, { file, effectiveDate, by, force = false } = {}) {
    const s = src(source), eff = dateOf(effectiveDate)
    if (eff > today()) throw new HttpError(422, 'A vigência não pode ser futura.', { code: 'future_date' })
    if (busy.has(source)) throw new HttpError(409, `Já há uma carga de ${s.label} em andamento.`, { code: 'load_running' })
    busy.add(source)
    const attempts = file ? [{ origin: `arquivo: ${String(file.name ?? '').replace(/[^\w.() -]/g, '_').slice(0, 120)}`, get: async () => file.buffer }]
      : s.urls.map((u) => ({ origin: u, get: () => download(u, { fetchImpl }) }))
    let err; const fails = []
    try {
      for (const a of attempts) {
        try {
          const out = await apply(source, await a.get(), { origin: a.origin, effectiveDate: eff, by, force })
          logger?.info('base fiscal: carga concluída', { source, status: out.status, rows: out.rowsTotal, added: out.added, changed: out.changed, removed: out.removed })
          return out
        } catch (e) { err = e; fails.push(`${file ? '' : `${new URL(a.origin).host}: `}${e.cause?.code ?? e.message}`) }
      }
      const error = sanitizeMessage(fails.join(' | ')).slice(0, 500)
      logger?.warn('base fiscal: carga falhou', { source, error })
      await repo.recordLoad({ source, status: 'failed', effectiveDate: eff, origin: attempts.at(-1).origin, loadedBy: by, error })
      if (err instanceof HttpError) throw err
      throw new HttpError(file ? 422 : 502, `Não foi possível carregar ${s.label}. ${error}`, { code: 'load_failed' })
    } finally { busy.delete(source) }
  }

  /** Desde quando a consulta por data é confiável: a 1ª carga, ou antes, se a fonte publica o próprio histórico. */
  const since = (id, get) => (get(id).since && sources[id].historySince ? sources[id].historySince : get(id).since)
  async function status() {
    const get = await repo.baseStatus()
    return Object.entries(sources).map(([id, s]) => ({ id, label: s.label, owner: s.owner, page: s.page, accept: s.accept, running: busy.has(id), ...get(id), since: since(id, get) }))
  }

  const tipiView = (e) => ({ ex: e.data.ex ?? null, description: e.description, rate: e.data.rate, nt: e.data.nt, validFrom: e.validFrom, validTo: e.validTo })
  const cestView = (e) => ({ code: e.code, description: e.description, segment: e.data.segment, segmentName: e.data.segmentName ?? null, ncms: e.data.ncms, validFrom: e.validFrom, validTo: e.validTo })

  async function ncm(code, { date } = {}) {
    const c = digits(code), d = dateOf(date)
    if (!/^\d{2}$|^\d{4,8}$/.test(c)) throw new HttpError(400, 'NCM deve ter de 2 a 8 dígitos.', { code: 'bad_ncm' })
    const chain = await repo.getEntries('ncm', [2, 4, 5, 6, 7, 8].filter((l) => l <= c.length).map((l) => c.slice(0, l)), d)
    const self = chain.find((e) => e.code === c)
    const history = await repo.history('ncm', c)
    if (!self && !history.length) throw new HttpError(404, 'NCM não encontrado na tabela.', { code: 'ncm_not_found' })
    const full = c.length === 8
    const [tipi, cest, tipiHistory, st] = full ? await Promise.all([repo.prefixEntries('tipi', c, d), repo.cestForNcm(c, d), repo.history('tipi', c), repo.baseStatus()]) : [[], [], [], await repo.baseStatus()]
    const general = tipi.find((e) => !e.data.ex)
    return { code: c, date: d, valid: Boolean(self) && full, description: (self ?? history[0]).description, act: self?.data.act ?? null, validFrom: self?.validFrom ?? null, validTo: self?.validTo ?? null,
      path: chain.filter((e) => e.code !== c).map((e) => ({ code: e.code, description: e.description })),
      children: full ? [] : (await repo.prefixEntries('ncm', c, d, 200)).filter((e) => e.code.length === 8).map((e) => ({ code: e.code, description: e.description })),
      ipi: general ? tipiView(general) : null, ipiExceptions: tipi.filter((e) => e.data.ex).map(tipiView), cest: cest.map(cestView),
      history: history.map((e) => ({ validFrom: e.validFrom, validTo: e.validTo, description: e.description, act: e.data.act ?? null })), ipiHistory: tipiHistory.map(tipiView),
      coverage: { tipi: since('tipi', st), cest: since('cest', st) } }
  }

  async function search(source, { q, date, limit = 50 } = {}) {
    src(source)
    const d = dateOf(date), text = String(q ?? '').trim().slice(0, 120)
    if (text.length < 2) throw new HttpError(400, 'Digite pelo menos 2 caracteres.', { code: 'short_query' })
    const isCode = /^[\d.\-/ ]+$/.test(text)
    const rows = await repo.searchEntries(source, { date: d, limit: Math.min(Math.max(Number(limit) || 50, 1), 200),
      ...(isCode ? { prefix: digits(text) } : { words: fold(text).split(/[ ,;]+/).filter((w) => w.length > 1 && !STOP.has(w)), leafLength: source === 'ncm' ? 8 : undefined }) })
    if (source === 'ncm' && rows.length) {                       // "Outros" só faz sentido junto da posição (4 dígitos)
      const heads = new Map((await repo.getEntries('ncm', [...new Set(rows.map((r) => r.code.slice(0, 4)))], d)).map((e) => [e.code, e.description]))
      for (const r of rows) if (r.code.length > 4) r.heading = heads.get(r.code.slice(0, 4)) ?? null
    }
    return { source, date: d, results: rows }
  }

  async function cest({ ncm: n, date } = {}) {
    const c = digits(n); if (c.length !== 8) throw new HttpError(400, 'Informe o NCM com 8 dígitos.', { code: 'bad_ncm' })
    const d = dateOf(date); return { ncm: c, date: d, results: (await repo.cestForNcm(c, d)).map(cestView) }
  }
  async function loadDetail(id) {
    const l = await repo.getLoad(id); if (!l) throw new HttpError(404, 'Carga não encontrada.', { code: 'not_found' })
    return { load: l, ...(await repo.loadChanges(id)) }
  }
  async function refreshAll(by = 'automático') { for (const s of Object.keys(sources)) await load(s, { by }).catch(() => {}) }   // falha já fica registrada

  return { history: (s, c) => repo.history(s, c), load, status, ncm, search, cest, loadDetail, refreshAll, today,
    listLoads: (o) => repo.listLoads(o), entries: (s, codes, d) => repo.getEntries(s, codes, dateOf(d)), prefix: (s, p, d, n) => repo.prefixEntries(s, p, dateOf(d), n),
    /** Confere a cada hora; atualiza quando a última carga boa ou tentativa passou de `hours`. Assim um restart não dispara tudo de novo. */
    startSchedule(hours) {
      if (!(hours > 0) || timer) return
      const run = async () => {
        try { for (const s of await status()) if (!s.lastAttempt || Date.now() - new Date(s.lastAttempt.createdAt) > hours * 3_600_000) await load(s.id, { by: 'automático' }).catch(() => {}) }
        catch (e) { logger?.error('base fiscal: agenda falhou', { message: e.message }) }
      }
      timer = setInterval(run, 3_600_000); timer.unref?.(); setTimeout(run, 15_000).unref?.()
    },
    stopSchedule() { clearInterval(timer); timer = null } }
}
