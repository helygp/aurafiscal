/**
 * migrate.js — runner simples de migrations SQL ADITIVAS.
 *  - cria o schema `aurafiscal` e a tabela schema_migrations (nome, checksum);
 *  - aplica, em ordem alfabética, os .sql de migrations/ ainda não aplicados, cada um numa transação;
 *  - advisory lock evita duas instâncias migrando juntas;
 *  - arquivo já aplicado e depois EDITADO (checksum diferente) ⇒ erro: migration publicada não se altera, cria-se uma nova.
 * Uso: `npm run migrate` (usa DATABASE_URL ou PGHOST/PGUSER/…) · também roda no start do servidor (AURAFISCAL_AUTO_MIGRATE).
 */
import fs from 'node:fs/promises'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations')
const LOCK_ID = 7_302_211   // arbitrário e fixo

export async function listMigrations(dir = DIR) {
  const names = (await fs.readdir(dir)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort()
  return Promise.all(names.map(async (name) => {
    const sql = await fs.readFile(path.join(dir, name), 'utf8')
    return { name, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') }
  }))
}

/** `pool` = pg.Pool. Devolve os nomes aplicados nesta execução. */
export async function migrate(pool, { dir = DIR, schema = 'aurafiscal', log = console } = {}) {
  const client = await pool.connect()
  const applied = []
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID])
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
    await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`)
    const { rows } = await client.query(`SELECT name, checksum FROM ${schema}.schema_migrations`)
    const done = new Map(rows.map((r) => [r.name, r.checksum]))
    for (const m of await listMigrations(dir)) {
      if (done.has(m.name)) {
        if (done.get(m.name) !== m.checksum) throw new Error(`Migration ${m.name} foi alterada depois de aplicada. Crie uma nova migration.`)
        continue
      }
      try {
        await client.query('BEGIN')
        await client.query(`SET LOCAL search_path TO ${schema}, public`)
        await client.query(m.sql)
        await client.query(`INSERT INTO ${schema}.schema_migrations (name, checksum) VALUES ($1,$2)`, [m.name, m.checksum])
        await client.query('COMMIT')
        applied.push(m.name); log.info?.(`[aurafiscal] migration aplicada: ${m.name}`)
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
    }
    return applied
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {})
    client.release()
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { loadConfig } = await import('./config.js')
  const pg = (await import('pg')).default
  const cfg = loadConfig()
  const pool = new pg.Pool(cfg.pg.connectionString ? { connectionString: cfg.pg.connectionString } : cfg.pg)
  try { const a = await migrate(pool); console.log(a.length ? `aplicadas: ${a.join(', ')}` : 'nada a aplicar') }
  catch (e) { console.error('migração falhou:', e.message); process.exitCode = 1 }
  finally { await pool.end() }
}
