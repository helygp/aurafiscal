/**
 * server.js — ponto de entrada do container AuraFiscal.
 * Monta: config → repo (pg) + migrations → vault → limitador → gateways → service → Express. Encerramento limpo em SIGTERM.
 */
import { loadConfig, assertConfig } from './config.js'
import { createLogger, registerSecret } from './log.js'
import { createRepo } from './repo/index.js'
import { createVault } from './vault.js'
import { createLimiter } from './limiter.js'
import { createAccounts } from './accounts.js'
import { defaultRegistry } from './gateways/index.js'
import { createService } from './service.js'
import { createServiceAuth } from './auth.js'
import { createApp } from './app.js'
import { createBaseService } from './base/service.js'
import { createProfileService } from './base/profiles.js'
import { createEngine } from './base/engine.js'
import { createAdminAuth } from './admin/auth.js'
import { createCertifyClient } from './certify/app.js'
import { createAuraPayBilling, createAuraPayClient } from './integrations/aurapay.js'

export async function buildApp(env = process.env, overrides = {}) {
  const config = loadConfig(env)
  assertConfig(config)
  const logger = overrides.logger ?? createLogger()
  for (const s of [config.serviceSecret, config.vaultKey, config.certify.secret, config.spedy.titularApiKey, ...config.spedy.webhookSecrets, config.aurapay.apiKey, ...config.aurapay.secrets]) registerSecret(s)

  const repo = overrides.repo ?? await createRepo(config)
  if (repo.kind === 'pg' && config.autoMigrate) {
    const { migrate } = await import('./migrate.js')
    await migrate(repo.pool, { log: logger })
  }
  const vault = createVault({ key: config.vaultKey, allowDerivedKey: !config.production, fallback: config.serviceSecret })
  const limiter = overrides.limiter ?? createLimiter(config.rate)
  // a chave do servidor vale para o ambiente de teste e o de produção, como antes; a gravada no painel vence
  const k = config.spedy.titularApiKey, accounts = createAccounts({ repo, vault, registry: () => registry, envKeys: { spedy: { sandbox: k, production: k } } })
  const registry = overrides.registry ?? defaultRegistry({ config, limiter, titularKey: (environment) => accounts.key('spedy', environment), ...overrides.gateways })
  const service = createService({ repo, registry, vault, logger, config, certify: overrides.certify ?? createCertifyClient(config.certify), ...overrides.service })
  const auth = createServiceAuth({ master: config.serviceSecret, allowShared: config.allowSharedSigning })
  const aurapayClient = overrides.aurapayClient ?? createAuraPayClient({ baseUrl: config.aurapay.baseUrl, apiKey: config.aurapay.apiKey })
  const aurapayBilling = createAuraPayBilling({ service, cfg: { ...config.aurapay, client: aurapayClient }, logger })
  const baseRepo = repo.kind === 'pg' ? (await import('./base/repo-pg.js')).createPgBaseRepo(repo.pool) : (await import('./base/repo-memory.js')).createMemoryBaseRepo()
  const base = createBaseService({ repo: baseRepo, logger, ...overrides.base })
  const profiles = createProfileService({ repo: baseRepo, base, today: base.today })
  const engine = createEngine({ profiles, base })
  const adminAuth = createAdminAuth({ master: config.serviceSecret, users: config.adminUsers, secure: config.production })
  const app = createApp({ service, auth, repo, logger, aurapayBilling, base, profiles, engine, adminAuth, accounts })
  return { app, accounts, registry, base, profiles, engine, service, config, repo, logger }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { app, base, profiles, service, config, repo, logger } = await buildApp()
  service.startReconciler()
  await profiles.seed()
  base.startSchedule(config.baseRefreshHours)
  const server = app.listen(config.port, () => logger.info(`aurafiscal ouvindo na porta ${config.port}`, { repo: repo.kind, gateways: config.enableMock ? 'spedy,secondary,mock' : 'spedy,secondary' }))
  const stop = async (sig) => {
    logger.info(`recebido ${sig}; encerrando`)
    service.stopReconciler(); base.stopSchedule()
    server.close(async () => { try { await repo.close?.() } finally { process.exit(0) } })
    setTimeout(() => process.exit(1), 10_000).unref()
  }
  // a publicação avisa antes de parar (deploy/staging2.sh): segue atendendo, mas some do roteador
  process.on('SIGUSR2', () => { app.locals.draining = true; logger.info('saindo de serviço: ainda atende, não recebe novos') })
  process.on('SIGTERM', () => stop('SIGTERM')); process.on('SIGINT', () => stop('SIGINT'))
}
