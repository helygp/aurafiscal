/**
 * gateways/secondary.js — STUB do gateway secundário (contingência de provedor). NÃO implementado em F1.
 *
 * Objetivo (F4): se o Spedy ficar indisponível/instável, um segundo provedor assume a emissão de empresas já cadastradas nele.
 * Candidatos (todos já mapeados no adapter do ERP): NFE.io v2, Tecnospeed PlugNotas, Brasil NFe. Sugestão: NFE.io ou
 * PlugNotas (ambos assíncronos e com idempotência por id de integração, como o Spedy).
 *
 * O que um gateway real precisa cumprir (contrato — ver gateways/index.js):
 *   emit / refresh / find / cancel / correct / document  → mesmos formatos de retorno do Spedy
 *   parseWebhook / verifyWebhook / webhookSecretsFor     → se o provedor tiver webhook assinado
 *   provisionCompany                                      → opcional
 * Regras que NÃO mudam: desfecho desconhecido ⇒ { status:'processing', uncertain:true }; nunca reemitir sem reconciliar;
 * denegada ⇒ { status:'rejected', denied:true }; mensagens passam por sanitizeMessage; downloads por safeDownload.
 * Failover automático NÃO é seguro sem regra explícita: uma nota emitida no provedor A não pode ser reemitida no B
 * (duplicaria a NF-e na SEFAZ). O failover só vale para notas NOVAS, por decisão do operador (flag na empresa).
 */
const notImplemented = () => Object.assign(new Error('Gateway secundário ainda não implementado (planejado para F4).'), { status: 501, code: 'gateway_not_implemented' })

export function createSecondaryGateway() {
  return {
    name: 'secondary', implemented: false, environments: [],
    emit: async () => { throw notImplemented() },
    refresh: async () => { throw notImplemented() },
    find: async () => { throw notImplemented() },
    cancel: async () => { throw notImplemented() },
    correct: async () => { throw notImplemented() },
    document: async () => { throw notImplemented() },
    webhookSecretsFor: () => [],
    verifyWebhook: () => ({ ok: false, reason: 'secret' }),
    parseWebhook: () => ({ ignored: true }),
  }
}
