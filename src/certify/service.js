/**
 * certify/service.js — AuraCertify: guarda, confere, avisa do vencimento, entrega para um fim declarado e registra todo uso.
 * O arquivo só sai por release(), com finalidade da lista; nenhuma outra resposta traz material ou senha.
 */
import crypto from 'node:crypto'
import { HttpError } from '../service.js'
import { readPfx, PfxError } from './pfx.js'

export const THRESHOLDS = [60, 30, 15, 7, 0]                 // dias antes do vencimento; 0 = vencido
export const PURPOSES = ['provider_upload', 'sign']
const digits = (v) => String(v ?? '').replace(/\D/g, '')
const br = (d) => new Date(d).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
const aad = (c) => `${c.tenantSlug}:${c.id}`

export function createCertifyService({ repo, seal, requireIcp = true, now = () => new Date() }) {
  const daysLeft = (c) => Math.floor((new Date(c.notAfter) - now()) / 864e5)
  /** Prazo de aviso em que o certificado está: o menor que já foi atingido, ou null. */
  const stage = (c) => { const d = daysLeft(c); return d < 0 ? 0 : THRESHOLDS.filter((t) => t > 0 && d <= t).at(-1) ?? null }
  const view = (c) => ({ id: c.id, cnpj: c.cnpj, kind: c.kind, holderDoc: c.holderDoc, holderName: c.holderName, issuer: c.issuer, icpBrasil: c.icpBrasil, fingerprint: c.fingerprint,
    notBefore: c.notBefore, notAfter: c.notAfter, daysLeft: daysLeft(c), expired: daysLeft(c) < 0, warning: stage(c), status: c.status, createdBy: c.createdBy, createdAt: c.createdAt })
  const notFound = () => new HttpError(404, 'Nenhum certificado guardado para esta empresa.', { code: 'certificate_not_found' })
  const must = async (tenant, id) => { const c = await repo.get(tenant, id); if (!c || c.status !== 'active') throw notFound(); return c }

  return {
    async store(tenant, { cnpj, pfx, password, actor }) {
      const want = digits(cnpj); if (want.length !== 14) throw new HttpError(422, 'CNPJ da empresa inválido.', { code: 'validation' })
      const bad = (code, m) => new HttpError(422, m, { code })
      const file = Buffer.from(String(pfx ?? ''), 'base64')
      try {
        let info; try { info = readPfx(file, password) } catch (e) { if (e instanceof PfxError) throw bad(e.code, e.message); throw bad('bad_file', 'Não consegui ler este certificado.') }
        if (!info.holderDoc) throw bad('no_holder', 'O certificado não traz o CNPJ do titular. Use um e-CNPJ A1.')
        if (info.holderDoc.length !== 14) throw bad('wrong_kind', 'Este certificado é de pessoa física (e-CPF). A nota exige o e-CNPJ da empresa.')
        if (info.holderDoc.slice(0, 8) !== want.slice(0, 8)) throw bad('wrong_holder', `Este certificado é do CNPJ ${info.holderDoc}, e não da empresa ${want}.`)   // matriz e filial têm a mesma raiz
        if (info.notAfter <= now()) throw bad('expired', `Este certificado venceu em ${br(info.notAfter)}. Envie o novo.`)
        if (info.notBefore > now()) throw bad('not_yet_valid', `Este certificado só vale a partir de ${br(info.notBefore)}.`)
        if (requireIcp && !info.icpBrasil) throw bad('not_icp', 'O certificado não é da ICP-Brasil. Use o e-CNPJ A1 comprado de uma certificadora.')
        const cur = await repo.active(tenant, want)
        if (cur?.fingerprint === info.fingerprint) return { ...view(cur), repeated: true }
        if (cur && new Date(cur.notAfter) > info.notAfter) throw bad('older', `O certificado guardado vence depois deste (${br(cur.notAfter)}). Para usar o antigo, remova o atual antes.`)
        const c = { id: crypto.randomUUID(), tenantSlug: tenant, cnpj: want, kind: 'a1', ...info, createdBy: actor ?? null }
        const s = seal.seal({ pfx: file, password: String(password ?? '') }, aad(c))
        return view(await repo.replace({ ...c, material: s.material, wrappedKey: s.wrappedKey, keyId: s.keyId }, actor))
      } finally { file.fill(0) }
    },
    async current(tenant, cnpj) { const c = await repo.active(tenant, digits(cnpj)); if (!c) throw notFound(); return view(c) },
    list: async (tenant) => (await repo.listActive(tenant)).map(view),
    /** Única saída do material. O registro é gravado ANTES: se não der para registrar, não entrega. */
    async release(tenant, id, { purpose, destination, actor }) {
      if (!PURPOSES.includes(purpose)) throw new HttpError(422, 'Informe a finalidade do uso.', { code: 'purpose_required' })
      const c = await must(tenant, id)
      if (daysLeft(c) < 0) throw new HttpError(409, `O certificado venceu em ${br(c.notAfter)}. Envie o novo.`, { code: 'expired' })
      await repo.log({ tenantSlug: tenant, certificateId: id, action: 'released', purpose, destination, actor })
      const m = seal.open(c, aad(c))
      return { pfx: m.pfx.toString('base64'), password: m.password, notAfter: c.notAfter }
    },
    async report(tenant, id, { ok, destination, detail, actor }) {
      await must(tenant, id)
      await repo.log({ tenantSlug: tenant, certificateId: id, action: ok ? 'delivered' : 'delivery_failed', purpose: 'provider_upload', destination, actor, detail: detail ? String(detail).slice(0, 300) : null })
    },
    async remove(tenant, id, actor) { const c = await repo.remove(tenant, id, actor); if (!c) throw notFound(); return view(c) },
    async logs(tenant, id) { if (!await repo.get(tenant, id)) throw notFound(); return repo.logs(tenant, id) },
    /** Avisos novos: cada certificado avisa uma vez em cada prazo (60, 30, 15, 7 dias e no vencimento). */
    async claimAlerts(tenant) {
      const out = []
      for (const c of await repo.listActive(tenant)) { const t = stage(c); if (t != null && await repo.markAlert(tenant, c.id, t)) out.push({ threshold: t, certificate: view(c) }) }
      return out
    },
  }
}
