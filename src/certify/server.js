/** certify/server.js — ponto de entrada do container AuraCertify (mesma imagem do AuraFiscal, outro comando: node src/certify/server.js). */
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import pg from 'pg'
import { createLogger, registerSecret } from '../log.js'
import { migrate } from '../migrate.js'
import { createSeal } from './seal.js'
import { createPgCertRepo } from './repo.js'
import { createCertifyService } from './service.js'
import { createCertifyApp } from './app.js'

const env = process.env, logger = createLogger()
for (const k of ['AURACERTIFY_KEY', 'AURACERTIFY_SERVICE_SECRET']) registerSecret(env[k])
const seal = createSeal({ key: env.AURACERTIFY_KEY, oldKeys: String(env.AURACERTIFY_KEYS_OLD ?? '').split(',').map((s) => s.trim()).filter(Boolean) })
if (!env.DATABASE_URL) throw new Error('DATABASE_URL ausente.')
const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 3 })
await migrate(pool, { dir: path.join(path.dirname(fileURLToPath(import.meta.url)), '../../migrations-certify'), schema: 'auracertify', log: logger })
const repo = createPgCertRepo(pool)
const service = createCertifyService({ repo, seal, requireIcp: env.AURACERTIFY_ALLOW_TEST_CERTS !== 'true' })
const server = createCertifyApp({ service, repo, secret: env.AURACERTIFY_SERVICE_SECRET, logger }).listen(Number(env.PORT) || 3020, () => logger.info('auracertify ouvindo'))
const stop = () => { server.close(async () => { await repo.close().catch(() => {}); process.exit(0) }); setTimeout(() => process.exit(1), 10_000).unref() }
process.on('SIGTERM', stop); process.on('SIGINT', stop)
