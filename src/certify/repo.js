/** certify/repo.js — dados do AuraCertify: Postgres (schema auracertify) e memória (testes). Toda leitura é filtrada pelo cliente. */
const S = 'auracertify'
const COLS = { id: 'id', tenantSlug: 'tenant_slug', cnpj: 'cnpj', kind: 'kind', holderDoc: 'holder_doc', holderName: 'holder_name', issuer: 'issuer', icpBrasil: 'icp_brasil', serial: 'serial',
  fingerprint: 'fingerprint', notBefore: 'not_before', notAfter: 'not_after', material: 'material', wrappedKey: 'wrapped_key', keyId: 'key_id', createdBy: 'created_by' }
const row = (r) => r && { ...Object.fromEntries(Object.entries(COLS).map(([k, c]) => [k, r[c]])), status: r.status, createdAt: r.created_at, endedAt: r.ended_at }
const logRow = (r) => ({ action: r.action, purpose: r.purpose, destination: r.destination, actor: r.actor, detail: r.detail, at: r.created_at, certificateId: r.certificate_id })

export function createPgCertRepo(pool) {
  const q = (t, p) => pool.query(t, p)
  const addLog = (db, l) => db.query(`INSERT INTO ${S}.usage_log (tenant_slug, certificate_id, action, purpose, destination, actor, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [l.tenantSlug, l.certificateId, l.action, l.purpose ?? null, l.destination ?? null, l.actor ?? null, l.detail ?? null])
  const end = (db, tenant, id, status) => db.query(`UPDATE ${S}.certificates SET status=$3, material=NULL, wrapped_key=NULL, ended_at=now() WHERE tenant_slug=$1 AND id=$2 AND status='active' RETURNING *`, [tenant, id, status])
  async function tx(fn) {
    const c = await pool.connect()
    try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
  }
  return {
    kind: 'pg', ping: () => q('SELECT 1'), close: () => pool.end(),
    active: async (tenant, cnpj) => row((await q(`SELECT * FROM ${S}.certificates WHERE tenant_slug=$1 AND cnpj=$2 AND status='active'`, [tenant, cnpj])).rows[0]) ?? null,
    get: async (tenant, id) => row((await q(`SELECT * FROM ${S}.certificates WHERE tenant_slug=$1 AND id=$2`, [tenant, id])).rows[0]) ?? null,
    listActive: async (tenant) => (await q(`SELECT * FROM ${S}.certificates WHERE tenant_slug=$1 AND status='active' ORDER BY not_after`, [tenant])).rows.map(row),
    /** Grava o novo e aposenta o anterior na mesma transação: a empresa nunca fica com dois nem sem nenhum. */
    replace: (c, actor) => tx(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cert:${c.tenantSlug}:${c.cnpj}`])
      const { rows: [old] } = await db.query(`SELECT id FROM ${S}.certificates WHERE tenant_slug=$1 AND cnpj=$2 AND status='active'`, [c.tenantSlug, c.cnpj])
      if (old) { await end(db, c.tenantSlug, old.id, 'replaced'); await addLog(db, { tenantSlug: c.tenantSlug, certificateId: old.id, action: 'replaced', actor }) }
      const k = Object.keys(COLS)
      const { rows: [n] } = await db.query(`INSERT INTO ${S}.certificates (${k.map((x) => COLS[x]).join(',')}) VALUES (${k.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, k.map((x) => c[x] ?? null))
      await addLog(db, { tenantSlug: c.tenantSlug, certificateId: c.id, action: 'stored', actor })
      return row(n)
    }),
    remove: (tenant, id, actor) => tx(async (db) => { const r = (await end(db, tenant, id, 'removed')).rows[0]; if (r) await addLog(db, { tenantSlug: tenant, certificateId: id, action: 'removed', actor }); return row(r) ?? null }),
    log: (l) => addLog(pool, l),
    logs: async (tenant, id) => (await q(`SELECT * FROM ${S}.usage_log WHERE tenant_slug=$1 AND certificate_id=$2 ORDER BY id DESC LIMIT 100`, [tenant, id])).rows.map(logRow),
    markAlert: async (tenant, id, threshold) => (await q(`INSERT INTO ${S}.alerts (certificate_id, tenant_slug, threshold) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [id, tenant, threshold])).rowCount > 0,
  }
}

export function createMemoryCertRepo({ now = () => new Date() } = {}) {
  const certs = new Map(), logs = [], alerts = new Set(), copy = (o) => (o ? structuredClone(o) : null)
  const add = (l) => logs.push({ purpose: null, destination: null, actor: null, detail: null, ...l, at: now() })
  const end = (c, status) => Object.assign(c, { status, material: null, wrappedKey: null, endedAt: now() })
  const active = (t, cnpj) => [...certs.values()].find((c) => c.tenantSlug === t && c.cnpj === cnpj && c.status === 'active')
  return {
    kind: 'memory', ping: async () => true, close: async () => {}, _dump: () => ({ certs, logs }),
    active: async (t, cnpj) => copy(active(t, cnpj)), get: async (t, id) => { const c = certs.get(id); return c?.tenantSlug === t ? copy(c) : null },
    listActive: async (t) => [...certs.values()].filter((c) => c.tenantSlug === t && c.status === 'active').map(copy),
    async replace(c, actor) {
      const old = active(c.tenantSlug, c.cnpj); if (old) { end(old, 'replaced'); add({ tenantSlug: c.tenantSlug, certificateId: old.id, action: 'replaced', actor }) }
      const n = { ...structuredClone(c), status: 'active', createdAt: now(), endedAt: null }; certs.set(n.id, n); add({ tenantSlug: c.tenantSlug, certificateId: n.id, action: 'stored', actor }); return copy(n)
    },
    async remove(t, id, actor) { const c = certs.get(id); if (c?.tenantSlug !== t || c.status !== 'active') return null; end(c, 'removed'); add({ tenantSlug: t, certificateId: id, action: 'removed', actor }); return copy(c) },
    log: async (l) => { add(l) }, logs: async (t, id) => logs.filter((l) => l.tenantSlug === t && l.certificateId === id).reverse(),
    markAlert: async (_t, id, n) => { const k = `${id}:${n}`; if (alerts.has(k)) return false; alerts.add(k); return true },
  }
}
