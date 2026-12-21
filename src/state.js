/**
 * state.js — máquina de estados da nota (reaproveitada de modules/fiscal/lib-state.js do ERP, #330).
 * Resposta atrasada/obsoleta do provedor nunca "volta" a nota.
 *   processing → authorized | rejected | error | cancelled
 *   authorized → cancelled   (cancelamento pedido fica em cancel_status, sem mudar status até o provedor confirmar)
 *   rejected | error | cancelled   terminais
 * "Denegada" (denied) é terminal e vira status 'rejected' com providerStatus='denied' e denied=true (contrato do ERP
 * não tem estado próprio; a nota denegada NÃO pode ser corrigida nem reaproveitada).
 */
const NEXT = {
  processing: ['processing', 'authorized', 'rejected', 'error', 'cancelled'],
  authorized: ['authorized', 'cancelled'],
  rejected: ['rejected'],
  error: ['error'],
  cancelled: ['cancelled'],
}
export const STATUSES = Object.keys(NEXT)
export const canTransition = (from, to) => (NEXT[from] ?? []).includes(to)
export const isLive = (s) => s === 'processing' || s === 'authorized'
export const isTerminal = (s) => !['processing', 'authorized'].includes(s)

/** Minutos sem resposta até considerar a nota "presa" (a UI avisa). */
export const STUCK_MINUTES = 30
/** Sem external_id e o provedor confirma que não conhece a nota após este tempo → erro definitivo (pode reemitir). */
export const NOT_FOUND_AFTER_MIN = 10

export const LETTER_MIN = 15, LETTER_MAX = 1000, LETTER_MAX_EVENTS = 20
export const REASON_MIN = 15, REASON_MAX = 255

/** #356 — liberar o número (seq) de uma CC-e sem desfecho: só a última, só em unknown/sent. */
export function canReleaseEvent(ev, maxActiveSeq) {
  if (!ev || ev.kind !== 'correction') return { ok: false, reason: 'Só carta de correção libera número.' }
  if (!['unknown', 'sent'].includes(ev.status)) return { ok: false, reason: 'Só carta sem desfecho (enviada/sem confirmação) pode ser liberada.' }
  if (Number(ev.seq) !== Number(maxActiveSeq)) return { ok: false, reason: 'Só a última carta da nota pode ser liberada (a sequência não pode ter buracos).' }
  return { ok: true }
}

/**
 * Aplica um resultado de gateway a uma nota respeitando a máquina de estados. Devolve o patch (puro, sem I/O) que o
 * repositório grava de forma condicionada ao status lido (otimista). Mesmo código para memória e Postgres.
 */
export function buildPatch(inv, r, now = new Date()) {
  const want = r.status ?? inv.status
  const to = canTransition(inv.status, want) ? want : inv.status
  const externalId = r.externalId ?? inv.externalId ?? null
  const patch = {
    status: to,
    externalId,
    number: r.number ?? inv.number ?? null,
    series: r.series ?? inv.series ?? null,
    accessKey: r.accessKey ?? inv.accessKey ?? null,
    protocol: r.protocol ?? inv.protocol ?? null,
    providerStatus: r.providerStatus ?? inv.providerStatus ?? null,
    errorMessage: ['error', 'rejected'].includes(to) ? (r.error ?? inv.errorMessage ?? 'Falha na emissão.') : (r.error && to === 'processing' ? r.error : null),
    denied: to === 'rejected' ? Boolean(r.denied ?? inv.denied) : false,
    uncertain: to !== 'processing' ? false : r.uncertain ? true : externalId ? false : Boolean(inv.uncertain),
    issuedAt: to === 'authorized' && !inv.issuedAt ? now : inv.issuedAt ?? null,
    cancelledAt: to === 'cancelled' && !inv.cancelledAt ? now : inv.cancelledAt ?? null,
    cancelStatus: to === 'cancelled' ? null : inv.cancelStatus ?? null,
    updatedAt: now,
  }
  return patch
}
