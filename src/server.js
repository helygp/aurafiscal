/**
 * server.js — ponto de entrada do container AuraFiscal.
 * Monta: config → repo (pg) + migrations → vault → limitador → gateways → service → Express. Encerramento limpo em SIGTERM.
 */
import { loadConfig, assertConfig } from './config.js'
import { createLogger, registerSecret } from './log.js'
import { createRepo } from './repo/index.js'
import { createVault } from './vault.js'
import { createLimiter } from './limiter.js'
import { defaultRegistry } from './gateways/index.js'
import { createService } from './service.js'
import { createServiceAuth } from './auth.js'
import { createApp } from './app.js'
import { createAuraPayBilling, createAuraPayClient } from './integrations/aurapay.js'

export async function buildApp(env = process.env, overrides = {}) {
  const config = loadConfig(env)
  assertConfig(config)
  const logger = overrides.logger ?? createLogger()
  for (const s of [config.serviceSecret, config.vaultKey, config.spedy.titularApiKey, ...config.spedy.webhookSecrets, config.aurapay.apiKey, ...config.aurapay.secrets]) registerSecret(s)

  const repo = overrides.repo ?? await createRepo(config)
  if (repo.kind === 'pg' && config.autoMigrate) {
    const { migrate } = await import('./migrate.js')
    await migrate(repo.pool, { log: logger })
  }
  const vault = createVault({ key: config.vaultKey, allowDerivedKey: !config.production, fallback: config.serviceSecret })
  const limiter = overrides.limiter ?? createLimiter(config.rate)
  const registry = overrides.registry ?? defaultRegistry({ config, limiter })
  const service = createService({ repo, registry, vault, logger, config })
  const auth = createServiceAuth({ master: config.serviceSecret, allowShared: config.allowSharedSigning })
  const aurapayClient = overrides.aurapayClient ?? createAuraPayClient({ baseUrl: config.aurapay.baseUrl, apiKey: config.aurapay.apiKey })
  const aurapayBilling = createAuraPayBilling({ service, cfg: { ...config.aurapay, client: aurapayClient }, logger })
  const app = createApp({ service, auth, repo, logger, aurapayBilling })
  return { app, service, config, repo, logger }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { app, service, config, repo, logger } = await buildApp()
  service.startReconciler()
  const server = app.listen(config.port, () => logger.info(`aurafiscal ouvindo na porta ${config.port}`, { repo: repo.kind, gateways: config.enableMock ? 'spedy,secondary,mock' : 'spedy,secondary' }))
  const stop = async (sig) => {
    logger.info(`recebido ${sig}; encerrando`)
    service.stopReconciler()
    server.close(async () => { try { await repo.close?.() } finally { process.exit(0) } })
    setTimeout(() => process.exit(1), 10_000).unref()
  }
  process.on('SIGTERM', () => stop('SIGTERM')); process.on('SIGINT', () => stop('SIGINT'))
}
