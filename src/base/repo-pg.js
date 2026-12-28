/** repo-pg.js — base fiscal e perfis em PostgreSQL. Mesmo contrato de repo-memory.js. Datas sempre como 'AAAA-MM-DD'. */
import crypto from 'node:crypto'

const S = 'aurafiscal', LOCK_BASE = 7_302_212, LOCK_PROFILES = 7_302_213
const D = (c, a = c) => `to_char(${c}, 'YYYY-MM-DD') AS ${a}`
const LOAD = `id, source, status, ${D('effective_date')}, origin, sha256, rows_total, added, changed, removed, error, loaded_by, created_at`
const ENTRY = `id, source, code, ${D('valid_from')}, ${D('valid_to')}, description, data`
const PROFILE = `id, profile_key, version, status, name, segment, cnaes, uf, regime, rules, notes, ${D('valid_from')}, ${D('valid_to')}, created_by, updated_by, approved_by, approved_at, created_at, updated_at`
const toLoad = (r) => r && ({ id: r.id, source: r.source, status: r.status, effectiveDate: r.effective_date, origin: r.origin, sha256: r.sha256, rowsTotal: r.rows_total, added: r.added, changed: r.changed, removed: r.removed, error: r.error, loadedBy: r.loaded_by, createdAt: r.created_at })
const toEntry = (r) => r && ({ source: r.source, code: r.code, validFrom: r.valid_from, validTo: r.valid_to, description: r.description, data: r.data })
const toProfile = (r) => r && ({ id: r.id, profileKey: r.profile_key, version: r.version, status: r.status, name: r.name, segment: r.segment, cnaes: r.cnaes, uf: r.uf, regime: r.regime, rules: r.rules, notes: r.notes,
  validFrom: r.valid_from, validTo: r.valid_to, createdBy: r.created_by, updatedBy: r.updated_by, approvedBy: r.approved_by, approvedAt: r.approved_at, createdAt: r.created_at, updatedAt: r.updated_at })
const like = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`)
const AT = (n) => `valid_from <= $${n} AND (valid_to IS NULL OR valid_to >= $${n})`

export function createPgBaseRepo(pool) {
  const q = async (t, p) => (await pool.query(t, p)).rows
  async function tx(lock, fn) {
    const c = await pool.connect()
    try {
      await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock($1)', [lock])
      const out = await fn(async (t, p) => (await c.query(t, p)).rows)
      await c.query('COMMIT'); return out
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
  }
  const insertLoad = async (run, l) => toLoad((await run(`INSERT INTO ${S}.base_loads (id, source, status, effective_date, origin, sha256, rows_total, added, changed, removed, error, loaded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${LOAD}`,
    [crypto.randomUUID(), l.source, l.status, l.effectiveDate, l.origin ?? null, l.sha256 ?? null, l.rowsTotal ?? 0, l.added ?? 0, l.changed ?? 0, l.removed ?? 0, l.error ?? null, l.loadedBy ?? null]))[0])

  return {
    recordLoad: (l) => insertLoad(q, l),
    /** Trava, lê a versão mais recente de cada código, pede o plano e grava tudo numa transação. */
    mergeBase: (load, planFn) => tx(LOCK_BASE, async (run) => {
      const last = toLoad((await run(`SELECT ${LOAD} FROM ${S}.base_loads WHERE source=$1 AND status<>'failed' ORDER BY created_at DESC LIMIT 1`, [load.source]))[0]) ?? null
      const latest = (await run(`SELECT DISTINCT ON (code) ${ENTRY}, search FROM ${S}.base_entries WHERE source=$1 ORDER BY code, base_entries.valid_from DESC`, [load.source]))
        .map((r) => ({ ...toEntry(r), id: r.id, search: r.search }))
      const plan = planFn(latest, last)
      const l = await insertLoad(run, { ...load, status: plan.added + plan.changed + plan.removed ? 'ok' : 'unchanged', added: plan.added, changed: plan.changed, removed: plan.removed })
      const chunks = function* (a) { for (let i = 0; i < a.length; i += 1000) yield JSON.stringify(a.slice(i, i + 1000)) }
      if (plan.remove.length) await run(`DELETE FROM ${S}.base_entries WHERE id = ANY($1::bigint[])`, [plan.remove])
      for (const c of chunks(plan.close)) await run(`UPDATE ${S}.base_entries e SET valid_to=x."validTo", closed_load_id=$2 FROM jsonb_to_recordset($1::jsonb) x(id bigint, "validTo" date) WHERE e.id=x.id`, [c, l.id])
      for (const c of chunks(plan.replace)) await run(`UPDATE ${S}.base_entries e SET description=x.description, data=x.data, search=x.search, load_id=CASE WHEN x.touch THEN $2 ELSE e.load_id END
          FROM jsonb_to_recordset($1::jsonb) x(id bigint, description text, data jsonb, search text, touch boolean) WHERE e.id=x.id`, [c, l.id])
      for (const c of chunks(plan.insert)) await run(`INSERT INTO ${S}.base_entries (source, code, valid_from, valid_to, description, data, search, load_id)
          SELECT $2, x.code, x."validFrom", x."validTo", x.description, x.data, x.search, $3 FROM jsonb_to_recordset($1::jsonb) x(code text, "validFrom" date, "validTo" date, description text, data jsonb, search text)`, [c, load.source, l.id])
      return l
    }),
    async listLoads({ source, limit = 30 } = {}) { return (await q(`SELECT ${LOAD} FROM ${S}.base_loads WHERE ($1::text IS NULL OR source=$1) ORDER BY created_at DESC LIMIT $2`, [source ?? null, limit])).map(toLoad) },
    async getLoad(id) { return toLoad((await q(`SELECT ${LOAD} FROM ${S}.base_loads WHERE id=$1`, [id]))[0]) ?? null },
    async loadChanges(id, limit = 200) {
      return {
        opened: (await q(`SELECT ${ENTRY} FROM ${S}.base_entries WHERE load_id=$1 ORDER BY code LIMIT $2`, [id, limit])).map(toEntry),
        closed: (await q(`SELECT ${ENTRY} FROM ${S}.base_entries WHERE closed_load_id=$1 ORDER BY code LIMIT $2`, [id, limit])).map(toEntry),
      }
    },
    async baseStatus() {
      const c = await q(`SELECT source, count(*) FILTER (WHERE valid_to IS NULL)::int AS n FROM ${S}.base_entries GROUP BY source`)
      const g = await q(`SELECT DISTINCT ON (source) ${LOAD} FROM ${S}.base_loads WHERE status<>'failed' ORDER BY source, created_at DESC`)
      const a = await q(`SELECT DISTINCT ON (source) ${LOAD} FROM ${S}.base_loads ORDER BY source, created_at DESC`)
      const f = await q(`SELECT source, to_char(min(effective_date),'YYYY-MM-DD') AS since FROM ${S}.base_loads WHERE status<>'failed' GROUP BY source`)
      const by = (rows, s) => rows.find((r) => r.source === s)
      return (s) => ({ rows: by(c, s)?.n ?? 0, lastGood: toLoad(by(g, s)) ?? null, lastAttempt: toLoad(by(a, s)) ?? null, since: by(f, s)?.since ?? null })
    },
    async getEntries(source, codes, date) { return (await q(`SELECT ${ENTRY} FROM ${S}.base_entries WHERE source=$1 AND code=ANY($2::text[]) AND ${AT(3)} ORDER BY code`, [source, codes, date])).map(toEntry) },
    async prefixEntries(source, prefix, date, limit = 100) { return (await q(`SELECT ${ENTRY} FROM ${S}.base_entries WHERE source=$1 AND code LIKE $2 AND ${AT(3)} ORDER BY code LIMIT $4`, [source, `${like(prefix)}%`, date, limit])).map(toEntry) },
    async history(source, code) { return (await q(`SELECT ${ENTRY} FROM ${S}.base_entries WHERE source=$1 AND code=$2 ORDER BY base_entries.valid_from DESC`, [source, code])).map(toEntry) },
    async searchEntries(source, { prefix, words = [], date, limit = 50, leafLength }) {
      const p = [source, date], w = ['source=$1', AT(2)]
      if (prefix) { p.push(`${like(prefix)}%`); w.push(`code LIKE $${p.length}`) }
      for (const x of words) { p.push(`%${like(x)}%`); w.push(`search LIKE $${p.length}`) }
      if (leafLength) { p.push(leafLength); w.push(`length(code)=$${p.length}`) }
      p.push(limit)
      return (await q(`SELECT ${ENTRY} FROM ${S}.base_entries WHERE ${w.join(' AND ')} ORDER BY code LIMIT $${p.length}`, p)).map(toEntry)
    },
    /** CEST cita NCM completo ou só o começo (ex.: 6403): vale quando o NCM consultado começa por ele. */
    async cestForNcm(ncm, date) {
      return (await q(`SELECT ${ENTRY} FROM ${S}.base_entries WHERE source='cest' AND ${AT(2)} AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(data->'ncms') n WHERE starts_with($1, n)) ORDER BY code LIMIT 100`, [ncm, date])).map(toEntry)
    },

    /* ── perfis ── */
    async insertProfile(p) {
      try {
        return toProfile((await q(`INSERT INTO ${S}.fiscal_profiles (id, profile_key, version, name, segment, cnaes, uf, regime, rules, notes, valid_from, created_by, updated_by)
            VALUES ($1,$2,(SELECT COALESCE(max(version),0)+1 FROM ${S}.fiscal_profiles WHERE profile_key=$2),$3,$4,$5,$6,$7,$8,$9,$10,$11,$11) RETURNING ${PROFILE}`,
          [crypto.randomUUID(), p.profileKey ?? crypto.randomUUID(), p.name, p.segment, p.cnaes, p.uf ?? null, p.regime, p.rules, p.notes ?? null, p.validFrom, p.by ?? null]))[0])
      } catch (e) { if (e.code === '23505') throw Object.assign(new Error('Este perfil já tem um rascunho.'), { code: 'DRAFT_EXISTS' }); throw e }
    },
    async updateDraft(id, p) {
      return toProfile((await q(`UPDATE ${S}.fiscal_profiles SET name=$2, segment=$3, cnaes=$4, uf=$5, regime=$6, rules=$7, notes=$8, valid_from=$9, updated_by=$10, updated_at=now()
          WHERE id=$1 AND status='draft' RETURNING ${PROFILE}`, [id, p.name, p.segment, p.cnaes, p.uf ?? null, p.regime, p.rules, p.notes ?? null, p.validFrom, p.by ?? null]))[0]) ?? null
    },
    async getProfile(id) { return toProfile((await q(`SELECT ${PROFILE} FROM ${S}.fiscal_profiles WHERE id=$1`, [id]))[0]) ?? null },
    async listProfiles({ status, profileKey } = {}) {
      return (await q(`SELECT ${PROFILE} FROM ${S}.fiscal_profiles WHERE ($1::text IS NULL OR status=$1) AND ($2::text IS NULL OR profile_key=$2) ORDER BY name, version DESC LIMIT 1000`, [status ?? null, profileKey ?? null])).map(toProfile)
    },
    /** Relê o rascunho e os aprovados com trava; planFn valida e diz o que fechar/arquivar. */
    approveProfile: (id, by, planFn) => tx(LOCK_PROFILES, async (run) => {
      const draft = toProfile((await run(`SELECT ${PROFILE} FROM ${S}.fiscal_profiles WHERE id=$1 FOR UPDATE`, [id]))[0]) ?? null
      const plan = await planFn(draft, (await run(`SELECT ${PROFILE} FROM ${S}.fiscal_profiles WHERE status='approved'`)).map(toProfile))
      for (const c of plan.close) await run(`UPDATE ${S}.fiscal_profiles SET valid_to=$2, updated_at=now() WHERE id=$1`, [c.id, c.validTo])
      if (plan.archive.length) await run(`UPDATE ${S}.fiscal_profiles SET status='archived', updated_at=now() WHERE id=ANY($1::text[])`, [plan.archive])
      return toProfile((await run(`UPDATE ${S}.fiscal_profiles SET status='approved', approved_by=$2, approved_at=now(), updated_at=now() WHERE id=$1 RETURNING ${PROFILE}`, [id, by]))[0])
    }),
    async archiveProfile(id, by) {
      return toProfile((await q(`UPDATE ${S}.fiscal_profiles SET status='archived', updated_by=$2, updated_at=now() WHERE id=$1 AND status<>'archived' RETURNING ${PROFILE}`, [id, by ?? null]))[0]) ?? null
    },
  }
}
