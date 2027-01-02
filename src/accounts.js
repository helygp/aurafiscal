/**
 * accounts.js — chave da conta titular da AuraWorx em cada provedor e ambiente. Fica cifrada no banco e é lida na hora do uso: trocar não exige
 * recriar o serviço. Sem chave gravada, vale a variável de ambiente (SPEDY_TITULAR_API_KEY), como antes. A chave nunca volta para a tela.
 */
import { HttpError } from './service.js'
import { registerSecret } from './log.js'

export const ACCOUNT_ENVIRONMENTS = ['sandbox', 'production']
const aad = (provider, environment) => `titular:${provider}:${environment}`

export function createAccounts({ repo, vault, registry, envKeys = {} }) {
  const gateway = (provider) => { const g = registry().get(provider); if (typeof g?.checkAccount !== 'function') throw new HttpError(404, 'Provedor sem conta titular.', { code: 'not_found' }); return g }
  const check = (e) => { if (!ACCOUNT_ENVIRONMENTS.includes(e)) throw new HttpError(422, 'Ambiente inválido.', { code: 'validation' }) }
  async function key(provider, environment) {
    const row = await repo.getAccount(provider, environment)
    if (!row) return envKeys[provider]?.[environment]
    const k = vault.decrypt(row.secretsEnc, aad(provider, environment)).apiKey; registerSecret(k); return k
  }
  async function list() {
    const rows = await repo.listAccounts()
    return ACCOUNT_ENVIRONMENTS.map((environment) => { const r = rows.find((x) => x.provider === 'spedy' && x.environment === environment), env = envKeys.spedy?.[environment]
      return { provider: 'spedy', environment, source: r ? 'painel' : env ? 'servidor' : null, hint: r?.hint ?? (env ? env.slice(-4) : null), updatedBy: r?.updatedBy ?? null, updatedAt: r?.updatedAt ?? null } })
  }
  /** Confere no provedor antes de gravar: chave errada não substitui a que funciona. */
  async function save(provider, environment, apiKey, by) {
    check(environment); const k = String(apiKey ?? '').trim()
    if (!/^[\x21-\x7e]{16,200}$/.test(k)) throw new HttpError(422, 'Chave inválida. Copie de novo do painel do provedor.', { code: 'validation' })
    registerSecret(k)
    const r = await gateway(provider).checkAccount({ environment, apiKey: k })
    if (!r.ok) throw new HttpError(r.status === 401 || r.status === 403 ? 422 : 502, r.status === 401 || r.status === 403 ? 'O provedor não aceitou esta chave. Confira se ela é deste ambiente.' : 'Não consegui conferir a chave no provedor agora. Nada foi trocado.', { code: 'account_refused' })
    await repo.saveAccount({ provider, environment, secretsEnc: vault.encrypt({ apiKey: k }, aad(provider, environment)), hint: k.slice(-4), updatedBy: by })
    return { companies: r.companies }
  }
  async function remove(provider, environment) { check(environment); gateway(provider); await repo.deleteAccount(provider, environment) }
  return { key, list, save, remove }
}
