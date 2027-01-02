/**
 * gateways/index.js — interface comum e registro de gateways de provedor de NF.
 *
 * Contrato (idêntico ao dos adapters do ERP, para o adapter 'aurafiscal' do F2 falar o MESMO idioma):
 *   ctx = { company, secrets, environment }          (secrets já decifrados, só em memória)
 *   emit(ctx, payload)               → { status, externalId?, number?, series?, accessKey?, protocol?, providerStatus?, denied?, error?, uncertain? }
 *                                      | { notSent:true, retryAfterMs }  (provedor não processou — pode reenviar)
 *   refresh(ctx, inv)                → idem; falha de consulta devolve { status:<atual>, checkFailed:true }
 *   find(ctx, inv)                   → { ...resultado } | { notFound:true } | { inconclusive:true }   (nota sem external_id, por integrationId)
 *   cancel(ctx, inv, reason)         → { ok, confirmed?, network?, error? }   confirmed=false ⇒ provedor cancela depois
 *   correct(ctx, inv, text, {seq})   → { ok, confirmed?, eventId?, network?, error? }
 *   document(ctx, inv, kind)         → { buffer, contentType }   kind 'pdf' | 'xml'
 *   webhookSecretsFor(company, secrets) → string[]; verifyWebhook({rawBody, headers, secrets, now}); parseWebhook(body)
 *   provisionCompany(ctx, company)   → { ok, providerRef?, apiKey?, error? }  (opcional)
 * `inv` usa camelCase (id, externalId, status, number, accessKey, protocol, providerStatus…).
 */
import { createSpedyGateway } from './spedy.js'
import { createMockGateway } from './mock.js'
import { createSecondaryGateway } from './secondary.js'

export const REQUIRED_METHODS = ['emit', 'refresh', 'cancel', 'document']

export function assertGateway(gw) {
  for (const m of REQUIRED_METHODS) if (typeof gw?.[m] !== 'function') throw new Error(`Gateway "${gw?.name}" sem o método ${m}()`)
  return gw
}

export function createGatewayRegistry({ gateways }) {
  const map = new Map(Object.entries(gateways).map(([k, g]) => [k, assertGateway(g)]))
  return {
    get: (name) => map.get(name) ?? null,
    names: () => [...map.keys()],
    describe: () => [...map.entries()].map(([name, g]) => ({ name, implemented: g.implemented !== false, environments: g.environments ?? [] })),
  }
}

/** Registro padrão a partir da config. `fetchImpl`/`resolve`/`getUntrusted` injetáveis para testes. */
export function defaultRegistry({ config, limiter, titularKey, fetchImpl, resolve, getUntrusted }) {
  const gateways = {
    spedy: createSpedyGateway({ baseUrls: config.spedy.baseUrls, limiter, fetchImpl, titularApiKey: config.spedy.titularApiKey, titularKey,
      webhookSecrets: config.spedy.webhookSecrets, toleranceSec: config.webhookToleranceSec, resolve, getUntrusted }),
    secondary: createSecondaryGateway(),
  }
  if (config.enableMock) gateways.mock = createMockGateway()
  return createGatewayRegistry({ gateways })
}
