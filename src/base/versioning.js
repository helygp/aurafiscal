/**
 * versioning.js — compara a tabela baixada com a que está no banco e decide o que muda, por data de vigência. Função pura.
 *
 *   latest   : versão mais recente de cada código no banco [{ id, code, validFrom, validTo, description, data, search }]
 *   incoming : linhas da fonte [{ code, description, data, search, validFrom? }]  (validFrom = início oficial, quando a fonte informa)
 *              past = versões já encerradas que a própria fonte publica (só entram na 1ª carga do código); ended = só tem passado
 *   effective: data da carga; vale para o que a fonte não data
 *
 * Mudou  ⇒ fecha a versão atual na véspera e abre outra. Sumiu ⇒ fecha na véspera. Nada é apagado, exceto uma versão que
 * começaria e terminaria no mesmo dia (duas cargas na mesma data): essa nunca chegou a valer e é corrigida no lugar.
 */
export const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
export const todaySP = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(now)
export const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s

const stable = (v) => Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v ?? null)
const same = (a, b) => a.description === b.description && stable(a.data ?? {}) === stable(b.data ?? {})

export function planLoad(latest, incoming, effective) {
  const plan = { insert: [], close: [], replace: [], remove: [], added: 0, changed: 0, removed: 0 }
  const cur = new Map(latest.map((r) => [r.code, r]))
  const seen = new Set()
  for (const n of incoming) {
    if (seen.has(n.code)) continue
    const o = cur.get(n.code)
    if (!o) for (const p of n.past ?? []) plan.insert.push({ code: n.code, ...p })
    if (n.ended) { if (!o) seen.add(n.code); continue }          // se ainda está aberto no banco, cai no "sumiu", abaixo
    seen.add(n.code)
    if (!o) { plan.insert.push({ ...n, validFrom: n.validFrom ?? effective }); plan.added++; continue }
    if (o.validTo) {                                            // tinha saído da tabela e voltou
      const from = n.validFrom && n.validFrom > o.validTo ? n.validFrom : effective
      plan.insert.push({ ...n, validFrom: from > o.validTo ? from : addDays(o.validTo, 1) }); plan.added++; continue
    }
    if (same(o, n)) { if ((o.search ?? '') !== (n.search ?? '')) plan.replace.push({ id: o.id, ...n, validFrom: o.validFrom }); continue }
    plan.changed++
    const from = n.validFrom && n.validFrom > o.validFrom ? n.validFrom : effective
    if (from <= o.validFrom) plan.replace.push({ id: o.id, ...n, validFrom: o.validFrom, touch: true })
    else { plan.close.push({ id: o.id, validTo: addDays(from, -1) }); plan.insert.push({ ...n, validFrom: from }) }
  }
  for (const o of latest) {
    if (o.validTo || seen.has(o.code)) continue
    plan.removed++
    if (o.validFrom >= effective) plan.remove.push(o.id)
    else plan.close.push({ id: o.id, validTo: addDays(effective, -1) })
  }
  return plan
}
