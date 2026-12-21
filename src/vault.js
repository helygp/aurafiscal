/**
 * vault.js — cifra segredos de provedor (AES-256-GCM), no padrão do vault de connectors do ERP (lib/connectors/vault.js).
 * Formato (base64url): v2.<iv>.<tag>.<dados>, com AAD = contexto da linha (tenant:provider:ambiente:companyId):
 * um segredo copiado para outra empresa/tenant não decifra.
 * Chave: AURAFISCAL_VAULT_KEY (qualquer texto; vira SHA-256). Em produção a chave é obrigatória; fora dela é aceita uma
 * chave derivada de AURAFISCAL_SERVICE_SECRET apenas para desenvolvimento/testes.
 */
import crypto from 'node:crypto'

const b64 = (b) => b.toString('base64url')
const sha = (s) => crypto.createHash('sha256').update(s).digest()

export function createVault({ key, allowDerivedKey = false, fallback } = {}) {
  let k
  if (key) k = sha(`aurafiscal-vault:${key}`)
  else if (allowDerivedKey && fallback) k = sha(`aurafiscal-vault-dev:${fallback}`)
  else throw new Error('AURAFISCAL_VAULT_KEY não configurada: não é seguro guardar credenciais de provedor.')

  return {
    encrypt(obj, aad = '') {
      const iv = crypto.randomBytes(12)
      const c = crypto.createCipheriv('aes-256-gcm', k, iv)
      c.setAAD(Buffer.from(String(aad), 'utf8'))
      const data = Buffer.concat([c.update(JSON.stringify(obj ?? {}), 'utf8'), c.final()])
      return `v2.${b64(iv)}.${b64(c.getAuthTag())}.${b64(data)}`
    },
    decrypt(text, aad = '') {
      if (!text) return {}
      const [v, iv, tag, data] = String(text).split('.')
      if (v !== 'v2' || !iv || !tag || !data) throw new Error('Formato de credencial desconhecido.')
      const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64url'))
      d.setAAD(Buffer.from(String(aad), 'utf8'))
      d.setAuthTag(Buffer.from(tag, 'base64url'))
      return JSON.parse(Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8'))
    },
  }
}

/** Contexto AAD de uma empresa. */
export const vaultAad = ({ tenantSlug, provider, environment, id }) => `${tenantSlug}:${provider}:${environment}:${id}`
