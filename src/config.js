/**
 * config.js — lê o ambiente uma vez. Nada de IP fixo de banco: o host vem de env (padrão: hostname `supabase-db`).
 */
import { parseAdminUsers } from './admin/auth.js'

const bool = (v, d = false) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v)))
const int = (v, d) => { const n = Number.parseInt(v ?? '', 10); return Number.isFinite(n) ? n : d }

export function loadConfig(env = process.env) {
  const production = env.NODE_ENV === 'production'
  return {
    production,
    port: int(env.PORT, 3010),
    repo: env.AURAFISCAL_REPO ?? (env.DATABASE_URL || env.PGHOST ? 'pg' : production ? 'pg' : 'memory'),
    pg: {
      connectionString: env.DATABASE_URL || undefined,
      host: env.PGHOST || 'supabase-db',          // hostname na rede supabase_supabase_net — nunca IP fixo
      port: int(env.PGPORT, 5432),
      user: env.PGUSER || 'postgres',
      password: env.PGPASSWORD || undefined,
      database: env.PGDATABASE || 'postgres',
      max: int(env.PGPOOL_MAX, 5),
    },
    schema: 'aurafiscal',
    autoMigrate: bool(env.AURAFISCAL_AUTO_MIGRATE, true),
    serviceSecret: env.AURAFISCAL_SERVICE_SECRET,
    allowSharedSigning: bool(env.AURAFISCAL_ALLOW_SHARED_SIGNING, false),
    vaultKey: env.AURAFISCAL_VAULT_KEY,
    // provedores
    spedy: {
      baseUrls: {
        sandbox: env.SPEDY_BASE_URL_SANDBOX || 'https://sandbox-api.spedy.com.br/v1',
        production: env.SPEDY_BASE_URL_PRODUCTION || 'https://api.spedy.com.br/v1',
      },
      titularApiKey: env.SPEDY_TITULAR_API_KEY || undefined,   // chave titular (AuraWorx): só para criar empresas
      webhookSecrets: String(env.SPEDY_WEBHOOK_SECRETS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    },
    // AuraCertify (cofre de certificados): serviço interno, sem rota pública
    certify: { url: env.AURACERTIFY_URL || undefined, secret: env.AURACERTIFY_SERVICE_SECRET || undefined },
    enableMock: bool(env.AURAFISCAL_ENABLE_MOCK, !production),
    // limites do provedor (Spedy: 60/min e 5/s por chave)
    rate: { perMinute: int(env.AURAFISCAL_RATE_PER_MIN, 60), perSecond: int(env.AURAFISCAL_RATE_PER_SEC, 5),
      maxQueue: int(env.AURAFISCAL_RATE_MAX_QUEUE, 200), maxWaitMs: int(env.AURAFISCAL_RATE_MAX_WAIT_MS, 20_000) },
    reconcileIntervalMs: int(env.AURAFISCAL_RECONCILE_MS, 60_000),
    webhookToleranceSec: int(env.AURAFISCAL_WEBHOOK_TOLERANCE_S, 300),
    // base fiscal pública e tela de gestão (F6)
    baseRefreshHours: int(env.AURAFISCAL_BASE_REFRESH_HOURS, production ? 24 : 0),
    adminUsers: parseAdminUsers(env.AURAFISCAL_ADMIN_USERS),
    // assinatura paga no AuraPay ⇒ NFS-e da AuraWorx (src/integrations/aurapay.js)
    aurapay: {
      secrets: String(env.AURAPAY_WEBHOOK_SECRETS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      baseUrl: env.AURAPAY_URL || undefined,
      apiKey: env.AURAPAY_API_KEY || undefined,
      tenant: env.AURAPAY_BILLING_TENANT || undefined,
      companyId: env.AURAPAY_BILLING_COMPANY_ID || undefined,
      cnpj: env.AURAPAY_BILLING_CNPJ || undefined,
      productNames: (() => { try { return JSON.parse(env.AURAPAY_PRODUCT_NAMES || '{}') } catch { return {} } })(),
    },
  }
}

/** Falha cedo quando falta o que é obrigatório em produção. */
export function assertConfig(cfg) {
  const missing = []
  if (!cfg.serviceSecret) missing.push('AURAFISCAL_SERVICE_SECRET')
  if (cfg.production && !cfg.vaultKey) missing.push('AURAFISCAL_VAULT_KEY')
  if (cfg.production && cfg.repo === 'memory') missing.push('banco (AURAFISCAL_REPO=pg)')
  if (cfg.production && cfg.allowSharedSigning) console.warn('[aurafiscal] AURAFISCAL_ALLOW_SHARED_SIGNING ligado em produção: qualquer portador do segredo-mestre fala por qualquer tenant.')
  if (missing.length) throw new Error(`Configuração obrigatória ausente: ${missing.join(', ')}`)
}
