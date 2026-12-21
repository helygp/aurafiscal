/**
 * Rate limit do provedor (60/min e 5/s por empresa), fila, retry/backoff — com relógio falso (nada espera de verdade).
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createLimiter, RateLimitError } from '../src/limiter.js'
import { makeEnv, payloadInput } from './helpers.mjs'

const fake = (opts = {}) => {
  const clock = { t: 1_000_000 }, sleeps = []
  const limiter = createLimiter({ now: () => clock.t, sleep: async (ms) => { sleeps.push(ms); clock.t += ms }, random: () => 0.5, ...opts })
  return { clock, sleeps, limiter }
}

describe('limitador por chave', () => {
  test('no máximo 5 por segundo: a 6ª espera a janela', async () => {
    const { limiter, clock } = fake(); const stamps = []
    await Promise.all(Array.from({ length: 12 }, () => limiter.schedule('co', async () => { stamps.push(clock.t) })))
    // nenhuma janela deslizante de 1 s pode ter mais de 5
    for (const s of stamps) assert.ok(stamps.filter((x) => x >= s && x < s + 1000).length <= 5, `mais de 5 em 1 s a partir de ${s}`)
    assert.equal(stamps.length, 12); assert.ok(stamps[11] - stamps[0] >= 2000)
  })
  test('no máximo 60 por minuto: a 61ª só sai 60 s depois da 1ª', async () => {
    const { limiter, clock } = fake({ maxWaitMs: 10 * 60_000 }); const stamps = []
    await Promise.all(Array.from({ length: 61 }, () => limiter.schedule('co', async () => { stamps.push(clock.t) })))
    for (const s of stamps) assert.ok(stamps.filter((x) => x >= s && x < s + 60_000).length <= 60)
    assert.ok(stamps[60] - stamps[0] >= 60_000, `61ª em +${stamps[60] - stamps[0]} ms`)
  })
  test('chaves (empresas) são independentes', async () => {
    const { limiter, clock } = fake(); const a = [], b = []
    await Promise.all([
      ...Array.from({ length: 5 }, () => limiter.schedule('A', async () => { a.push(clock.t) })),
      ...Array.from({ length: 5 }, () => limiter.schedule('B', async () => { b.push(clock.t) })),
    ])
    assert.equal(Math.max(...a) - Math.min(...a), 0); assert.equal(Math.max(...b) - Math.min(...b), 0)
  })
  test('ordem FIFO preservada', async () => {
    const { limiter } = fake(); const order = []
    await Promise.all(Array.from({ length: 9 }, (_, i) => limiter.schedule('co', async () => { order.push(i) })))
    assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8])
  })
  test('espera prevista maior que maxWaitMs ⇒ RateLimitError (503) em vez de segurar a conexão', async () => {
    const { limiter } = fake({ maxWaitMs: 500 })
    for (let i = 0; i < 5; i++) await limiter.schedule('co', async () => {})
    await assert.rejects(() => limiter.schedule('co', async () => {}), (e) => e instanceof RateLimitError && e.status === 503 && e.retryAfterMs > 0)
  })
  test('fila cheia ⇒ RateLimitError', async () => {
    const { limiter } = fake({ maxQueue: 3, maxWaitMs: 60_000 })
    const rs = await Promise.allSettled(Array.from({ length: 10 }, () => limiter.schedule('co', async () => 'ok')))
    assert.ok(rs.some((r) => r.status === 'rejected' && r.reason instanceof RateLimitError))
  })
})

describe('retry com backoff', () => {
  test('429: repete respeitando Retry-After; devolve o sucesso', async () => {
    const { limiter, sleeps } = fake(); let n = 0
    const r = await limiter.schedule('co', async () => (++n < 3 ? { status: 429, retryAfterMs: 2500 } : { status: 200 }), { classify: (x) => (x.status === 429 ? { retryAfterMs: x.retryAfterMs } : null) })
    assert.equal(r.status, 200); assert.equal(n, 3); assert.deepEqual(sleeps.filter((s) => s === 2500).length, 2)
  })
  test('sem Retry-After: backoff exponencial 1s, 2s, 4s (com jitter)', async () => {
    const { limiter, sleeps } = fake(); let n = 0
    await limiter.schedule('co', async () => (++n < 4 ? { status: 503 } : { status: 200 }), { classify: (x) => (x.status === 503 ? {} : null) })
    assert.deepEqual(sleeps.filter((s) => s >= 500), [750, 1500, 3000])   // base × 2^n × (0.5 + 0.5/2)
  })
  test('esgota as tentativas e devolve a última resposta', async () => {
    const { limiter } = fake(); let n = 0
    const r = await limiter.schedule('co', async () => { n++; return { status: 429 } }, { retries: 2, classify: () => ({ retryAfterMs: 10 }) })
    assert.equal(n, 3); assert.equal(r.status, 429)
  })
  test('cada tentativa consome o limite', async () => {
    const { limiter, clock } = fake(); const stamps = []
    await limiter.schedule('co', async () => { stamps.push(clock.t); return { status: 429 } }, { retries: 6, classify: () => ({ retryAfterMs: 1 }) })
    for (const s of stamps) assert.ok(stamps.filter((x) => x >= s && x < s + 1000).length <= 5)
  })
  test('exceção só é repetida quando a operação é idempotente (retryThrown)', async () => {
    const a = fake(); let n = 0
    await assert.rejects(() => a.limiter.schedule('co', async () => { n++; throw new Error('x') }), /x/); assert.equal(n, 1)
    const b = fake(); let m = 0
    const r = await b.limiter.schedule('co', async () => { if (++m < 3) throw new Error('rede'); return 'ok' }, { retryThrown: true })
    assert.equal(r, 'ok'); assert.equal(m, 3)
  })
})

describe('integração: requisições reais ao Spedy simulado respeitam 5/s', () => {
  test('12 consultas em paralelo ⇒ nunca mais de 5 por segundo (tempo falso)', async () => {
    const env = await makeEnv()
    try {
      const co = await env.createCompany()
      env.sim.emitStatus = 'enqueued'
      const inv = (await env.emit('fastmalhas', co.id, { payload: payloadInput({ orderId: 'rl-1' }) })).json
      env.sim.requests.length = 0
      const t0 = env.clock.t
      await Promise.all(Array.from({ length: 12 }, () => env.call('POST', `/v1/invoices/${inv.id}/refresh`)))
      assert.equal(env.sim.requests.filter((q) => q.method === 'GET').length, 12)
      // 12 chamadas com teto de 5/s exigem pelo menos 2 s de relógio (tempo falso) — o limitador segurou as demais
      assert.ok(env.clock.t - t0 >= 2000, `avançou só ${env.clock.t - t0} ms`)
      const st = env.limiter.stats(co.id); assert.ok(st.inSecond <= 5 && st.inMinute <= 60)
    } finally { await env.close() }
  })
})
