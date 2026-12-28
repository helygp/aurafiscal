/** repo-memory.js — base fiscal e perfis em memória (dev e testes). Mesmo contrato de repo-pg.js. */
import crypto from 'node:crypto'

export function createMemoryBaseRepo() {
  let entries = [], seq = 0, tick = 0; const loads = [], profiles = []
  const clone = (o) => (o == null ? o : structuredClone(o))
  const at = (e, d) => e.validFrom <= d && (!e.validTo || e.validTo >= d)
  const pub = ({ source, code, validFrom, validTo, description, data }) => clone({ source, code, validFrom, validTo, description, data })
  const byCode = (a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
  const addLoad = (l) => { const x = { id: crypto.randomUUID(), rowsTotal: 0, added: 0, changed: 0, removed: 0, origin: null, sha256: null, error: null, loadedBy: null, ...l, createdAt: new Date(), n: ++tick }; loads.unshift(x); return x }
  const outLoad = (l) => { if (!l) return null; const { n, ...x } = l; return clone(x) }
  return {
    async recordLoad(l) { return outLoad(addLoad(l)) },
    async mergeBase(load, planFn) {
      const map = new Map()
      for (const e of entries) if (e.source === load.source && (!map.has(e.code) || map.get(e.code).validFrom < e.validFrom)) map.set(e.code, e)
      const plan = planFn([...map.values()], outLoad(loads.find((l) => l.source === load.source && l.status !== 'failed')))
      const l = addLoad({ ...load, status: plan.added + plan.changed + plan.removed ? 'ok' : 'unchanged', added: plan.added, changed: plan.changed, removed: plan.removed })
      const gone = new Set(plan.remove), idx = new Map(entries.map((e) => [e.id, e]))
      for (const c of plan.close) Object.assign(idx.get(c.id), { validTo: c.validTo, closedLoadId: l.id })
      for (const r of plan.replace) Object.assign(idx.get(r.id), { description: r.description, data: r.data, search: r.search, ...(r.touch ? { loadId: l.id } : {}) })
      entries = entries.filter((e) => !gone.has(e.id))
      for (const n of plan.insert) entries.push({ id: ++seq, source: load.source, code: n.code, validFrom: n.validFrom, validTo: n.validTo ?? null, description: n.description, data: n.data ?? {}, search: n.search ?? '', loadId: l.id, closedLoadId: null })
      return outLoad(l)
    },
    async listLoads({ source, limit = 30 } = {}) { return loads.filter((l) => !source || l.source === source).slice(0, limit).map(outLoad) },
    async getLoad(id) { return outLoad(loads.find((l) => l.id === id)) },
    async loadChanges(id, limit = 200) {
      const f = (k) => entries.filter((e) => e[k] === id).sort(byCode).slice(0, limit).map(pub)
      return { opened: f('loadId'), closed: f('closedLoadId') }
    },
    async baseStatus() {
      return (s) => {
        const mine = loads.filter((l) => l.source === s), good = mine.filter((l) => l.status !== 'failed')
        return { rows: entries.filter((e) => e.source === s && !e.validTo).length, lastGood: outLoad(good[0]), lastAttempt: outLoad(mine[0]), since: good.map((l) => l.effectiveDate).sort()[0] ?? null }
      }
    },
    async getEntries(source, codes, date) { return entries.filter((e) => e.source === source && codes.includes(e.code) && at(e, date)).sort(byCode).map(pub) },
    async prefixEntries(source, prefix, date, limit = 100) { return entries.filter((e) => e.source === source && e.code.startsWith(prefix) && at(e, date)).sort(byCode).slice(0, limit).map(pub) },
    async history(source, code) { return entries.filter((e) => e.source === source && e.code === code).sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1)).map(pub) },
    async searchEntries(source, { prefix = '', words = [], date, limit = 50, leafLength }) {
      return entries.filter((e) => e.source === source && at(e, date) && e.code.startsWith(prefix) && words.every((w) => e.search.includes(w)) && (!leafLength || e.code.length === leafLength)).sort(byCode).slice(0, limit).map(pub)
    },
    async cestForNcm(ncm, date) { return entries.filter((e) => e.source === 'cest' && at(e, date) && e.data.ncms.some((n) => ncm.startsWith(n))).sort(byCode).slice(0, 100).map(pub) },

    async insertProfile({ by, ...p }) {
      const profileKey = p.profileKey ?? crypto.randomUUID(), mine = profiles.filter((x) => x.profileKey === profileKey)
      if (mine.some((x) => x.status === 'draft')) throw Object.assign(new Error('Este perfil já tem um rascunho.'), { code: 'DRAFT_EXISTS' })
      const now = new Date()
      const x = { ...clone(p), id: crypto.randomUUID(), profileKey, version: Math.max(0, ...mine.map((m) => m.version)) + 1, status: 'draft', uf: p.uf ?? null, notes: p.notes ?? null, validTo: null,
        createdBy: by ?? null, updatedBy: by ?? null, approvedBy: null, approvedAt: null, createdAt: now, updatedAt: now }
      profiles.push(x); return clone(x)
    },
    async updateDraft(id, { by, ...p }) {
      const x = profiles.find((y) => y.id === id && y.status === 'draft'); if (!x) return null
      for (const k of ['name', 'segment', 'cnaes', 'regime', 'rules', 'validFrom']) x[k] = clone(p[k])
      Object.assign(x, { uf: p.uf ?? null, notes: p.notes ?? null, updatedBy: by ?? null, updatedAt: new Date() }); return clone(x)
    },
    async getProfile(id) { return clone(profiles.find((p) => p.id === id)) ?? null },
    async listProfiles({ status, profileKey } = {}) {
      return profiles.filter((p) => (!status || p.status === status) && (!profileKey || p.profileKey === profileKey)).sort((a, b) => a.name.localeCompare(b.name) || b.version - a.version).map(clone)
    },
    async approveProfile(id, by, planFn) {
      const x = profiles.find((p) => p.id === id)
      const plan = await planFn(clone(x) ?? null, profiles.filter((p) => p.status === 'approved').map(clone))
      for (const c of plan.close) profiles.find((p) => p.id === c.id).validTo = c.validTo
      for (const a of plan.archive) profiles.find((p) => p.id === a).status = 'archived'
      return clone(Object.assign(x, { status: 'approved', approvedBy: by, approvedAt: new Date(), updatedAt: new Date() }))
    },
    async archiveProfile(id, by) { const x = profiles.find((p) => p.id === id && p.status !== 'archived'); return x ? clone(Object.assign(x, { status: 'archived', updatedBy: by ?? null, updatedAt: new Date() })) : null },
  }
}
