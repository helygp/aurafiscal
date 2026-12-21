/**
 * limiter.js — limitador/fila por chave (empresa) + retry com backoff.
 *
 * Spedy: 60 req/min e 5 req/s por chave de API. Cada empresa tem a sua chave, então a chave do limitador é o id da empresa.
 * Janelas deslizantes (log de instantes): uma requisição só sai quando cabe nas DUAS janelas; as demais esperam em fila FIFO.
 *  - fila cheia (maxQueue) ou espera prevista > maxWaitMs  →  RateLimitError (HTTP 503 + Retry-After): melhor falhar rápido
 *    e deixar o chamador reenviar (a emissão é idempotente) do que segurar conexão por minutos.
 *  - retry: 429 sempre (o provedor não processou; respeita Retry-After); 5xx/rede/408 só quando a operação é idempotente
 *    (consultas). Emissão NÃO repete em 5xx/rede — desfecho desconhecido vira "uncertain" e a reconciliação resolve (#326).
 * Relógio e sleep são injetáveis (testes com tempo falso, sem esperar 60 s de verdade).
 */
export class RateLimitError extends Error {
  constructor(retryAfterMs, message = 'Limite de requisições ao provedor fiscal atingido. Tente novamente em instantes.') {
    super(message)
    this.name = 'RateLimitError'; this.status = 503; this.code = 'rate_limited'
    this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs ?? 1000))
  }
}

export function createLimiter({
  perSecond = 5, perMinute = 60, maxQueue = 200, maxWaitMs = 20_000,
  now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), random = Math.random,
  backoff = { baseMs: 1000, maxMs: 30_000 },
} = {}) {
  const states = new Map()
  const st = (key) => {
    let s = states.get(key)
    if (!s) { s = { sec: [], min: [], waiting: 0, chain: Promise.resolve() }; states.set(key, s) }
    return s
  }
  const prune = (arr, from) => { while (arr.length && arr[0] <= from) arr.shift() }

  async function acquire(key) {
    const s = st(key)
    if (s.waiting >= maxQueue) throw new RateLimitError(1000, 'Fila do provedor fiscal cheia. Tente novamente em instantes.')
    s.waiting++
    const enqueuedAt = now()
    const prev = s.chain
    let release
    s.chain = new Promise((r) => { release = r })
    try {
      await prev
      for (;;) {
        const t = now()
        prune(s.sec, t - 1000); prune(s.min, t - 60_000)
        let wait = 0
        if (s.sec.length >= perSecond) wait = Math.max(wait, s.sec[0] + 1000 - t)
        if (s.min.length >= perMinute) wait = Math.max(wait, s.min[0] + 60_000 - t)
        if (wait <= 0) { s.sec.push(t); s.min.push(t); return }
        if (t + wait - enqueuedAt > maxWaitMs) throw new RateLimitError(wait)
        await sleep(wait)
      }
    } finally { s.waiting--; release() }
  }

  /**
   * Executa fn sob o limite da chave. `classify(res)` devolve null (ok, não repetir) ou { retryAfterMs? } (repetir).
   * `retryThrown`: repetir também quando fn lança (só para operações idempotentes).
   */
  async function schedule(key, fn, { retries = 3, classify = () => null, retryThrown = false } = {}) {
    for (let attempt = 0; ; attempt++) {
      await acquire(key)
      let res, thrown, failed = false
      try { res = await fn(attempt) } catch (e) { thrown = e; failed = true }
      const d = failed ? (retryThrown ? {} : null) : classify(res)
      if (!d || attempt >= retries) { if (failed) throw thrown; return res }
      const exp = Math.min(backoff.maxMs, backoff.baseMs * 2 ** attempt)
      const delay = d.retryAfterMs != null ? Math.min(backoff.maxMs, d.retryAfterMs) : Math.round(exp * (0.5 + random() / 2))
      await sleep(delay)
    }
  }

  return { schedule, acquire, stats: (key) => { const s = st(key); return { inSecond: s.sec.length, inMinute: s.min.length, waiting: s.waiting } } }
}
