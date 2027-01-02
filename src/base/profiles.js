/**
 * profiles.js — perfis fiscais por ramo/setor: CNAE + UF + regime → pacote de regras que o Aura Platform consulta e carrega.
 * Não há dado de empresa aqui (decisão do Hely, 24/12/2026).
 *
 * Ciclo: rascunho → aprovado (com nome de quem aprovou) → arquivado. Só o aprovado é servido aos produtos. Aprovado não se
 * edita: cria-se nova versão, e a aprovação dela encerra a anterior na véspera, então uma nota antiga ainda acha a regra da época.
 *
 * `rules.nfe` usa as mesmas chaves de `company.config.nfe` (ver taxes.js), para o chamador aplicar sem tradução.
 * `rules.ncm[]` são exceções por NCM (completo ou prefixo); quem começa por mais dígitos vence.
 */
import { z } from 'zod'
import { HttpError } from '../service.js'
import { isNormalRegime } from '../taxes.js'
import { addDays, isDate, todaySP } from './versioning.js'
import { BENEFIT_RE, benefitProblem, normBenefit } from '../benefit.js'

export const UFS = ['AC', 'AL', 'AM', 'AP', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MG', 'MS', 'MT', 'PA', 'PB', 'PE', 'PI', 'PR', 'RJ', 'RN', 'RO', 'RR', 'RS', 'SC', 'SE', 'SP', 'TO']
export const REGIMES = ['simples', 'mei', 'presumido', 'real']
/** Primeiro dígito do CFOP: saída 5/6; devolução recebida é entrada, 1/2. */
export const OPERATIONS = {
  venda_producao: { label: 'Venda de produção própria', first: ['5', '6'] },
  venda_revenda: { label: 'Venda de mercadoria de terceiros', first: ['5', '6'] },
  devolucao_venda: { label: 'Devolução de venda recebida', first: ['1', '2'] },
  devolucao_compra: { label: 'Devolução de compra', first: ['5', '6'] },
  remessa_industrializacao: { label: 'Remessa para industrialização', first: ['5', '6'] },
  bonificacao: { label: 'Bonificação, doação ou brinde', first: ['5', '6'] },
  amostra: { label: 'Amostra grátis', first: ['5', '6'] },
}
const digits = (s) => String(s ?? '').replace(/\D/g, '')
const blank = (v) => (v === '' || v == null ? undefined : v)
const opt = (s) => z.preprocess(blank, s.optional())
const rate = opt(z.coerce.number().min(0).max(100))
const cst = (re, m) => opt(z.coerce.string().regex(re, m))
const taxes = {
  csosn: cst(/^(101|102|103|201|202|203|300|400|500|900)$/, 'CSOSN inválido.'),
  icmsCst: cst(/^(00|20|40|41|50|60)$/, 'CST de ICMS deve ser 00, 20, 40, 41, 50 ou 60.'), icmsRate: rate, icmsBaseReduction: rate,
  icmsCstInterstate: cst(/^(00|20|40|41|50|60)$/, 'CST de ICMS interestadual deve ser 00, 20, 40, 41, 50 ou 60.'),   // vazio = igual ao interno, que então precisa ser 00
  benefitCode: z.preprocess((v) => normBenefit(v) ?? undefined, z.string().regex(BENEFIT_RE, 'Código de benefício fiscal: sigla do estado e números, como SP099999.').optional()),   // cBenef
  icmsBaseIncludesIbsCbs: opt(z.boolean({ message: 'CBS e IBS na base do ICMS: responda sim ou não.' })),               // só usado a partir de 01/03/2027; sem resposta, a nota é recusada
  ipiCst: cst(/^(5[0-5]|99)$/, 'CST de IPI de saída deve ser 50 a 55 ou 99.'), ipiRate: rate, ipiEnq: cst(/^\d{3}$/, 'Enquadramento do IPI tem 3 dígitos.'),
  pisCst: cst(/^\d{2}$/, 'CST de PIS tem 2 dígitos.'), pisRate: rate, cofinsCst: cst(/^\d{2}$/, 'CST de COFINS tem 2 dígitos.'), cofinsRate: rate,
  ibsCbs: z.object({ cst: cst(/^\d{3}$/, 'CST de IBS/CBS tem 3 dígitos.'), classification: cst(/^\d{6}$/, 'cClassTrib tem 6 dígitos.') }).strict().optional(),
}
const cfop = opt(z.string().regex(/^\d{4}$/, 'CFOP tem 4 dígitos.'))
export const profileSchema = z.object({
  name: z.string().trim().min(3, 'Dê um nome ao perfil.').max(120), segment: z.string().trim().min(2, 'Informe o ramo ou setor.').max(80),
  cnaes: z.array(z.string().transform(digits).pipe(z.string().regex(/^\d{2,7}$/, 'CNAE deve ter de 2 a 7 dígitos.'))).min(1, 'Informe pelo menos um CNAE.').max(60).transform((a) => [...new Set(a)].sort()),
  uf: z.preprocess(blank, z.enum(UFS, { message: 'UF inválida.' }).nullish()).transform((v) => v ?? null), regime: z.enum(REGIMES, { message: 'Regime inválido.' }),
  validFrom: z.string().refine(isDate, 'Data de vigência inválida.'), notes: z.string().max(4000).nullish(),
  rules: z.object({
    operations: z.array(z.object({ op: z.enum(Object.keys(OPERATIONS)), cfopInternal: cfop, cfopInterstate: cfop }).strict()).max(20).default([]),
    nfe: z.object(taxes).strict().default({}),
    ncm: z.array(z.object({ ncm: z.string().transform(digits).pipe(z.string().regex(/^\d{2,8}$/, 'NCM da exceção deve ter de 2 a 8 dígitos.')), note: opt(z.string().max(300)), ...taxes }).strict()).max(500).default([]),
  }).strict(),
}).strict()

/** Regra geral + exceção. A exceção que troca o CST ou o CSOSN não herda o CST interestadual nem o cBenef da regra geral: seriam de outro tratamento. */
export function mergeRule(nfe, x) {
  if (!x) return nfe
  const { ncm: _n, note: _t, ...o } = Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined))
  const ibsCbs = { ...nfe.ibsCbs, ...o.ibsCbs }
  return { ...nfe, ...(o.icmsCst ? { icmsCstInterstate: undefined } : {}), ...(o.icmsCst || o.csosn ? { benefitCode: undefined } : {}), ...o, ...(Object.keys(ibsCbs).length ? { ibsCbs } : {}) }
}
/** Exceção que vale para o NCM: a de mais dígitos. */
export const exceptionFor = (rules, ncm) => rules.ncm.filter((x) => ncm.startsWith(x.ncm)).sort((a, b) => b.ncm.length - a.ncm.length)[0] ?? null

/** Problemas que impedem a aprovação (rascunho pode ficar incompleto). */
export function approvalProblems(p, today = todaySP()) {
  const out = [], normal = isNormalRegime(p.regime), { nfe, operations, ncm } = p.rules
  if (!operations.length) out.push('Inclua pelo menos uma operação com CFOP.')
  const ops = new Set()
  for (const o of operations) {
    const { label, first } = OPERATIONS[o.op]
    if (ops.has(o.op)) out.push(`${label}: operação repetida.`); ops.add(o.op)
    if (!o.cfopInternal && !o.cfopInterstate) out.push(`${label}: informe o CFOP.`)
    if (o.cfopInternal && o.cfopInternal[0] !== first[0]) out.push(`${label}: o CFOP dentro do estado começa com ${first[0]}.`)
    if (o.cfopInterstate && o.cfopInterstate[0] !== first[1]) out.push(`${label}: o CFOP interestadual começa com ${first[1]}.`)
  }
  const seen = new Set()
  for (const [where, r, whole] of [['Regra geral', nfe, true], ...ncm.map((n) => [`NCM ${n.ncm}`, mergeRule(nfe, n), false])]) {
    if (!whole) { const c = where.slice(4); if (seen.has(c)) out.push(`${where}: exceção repetida.`); seen.add(c) }
    if (normal) {
      if (r.csosn) out.push(`${where}: CSOSN é só para Simples e MEI.`)
      if (!r.icmsCst) out.push(`${where}: informe o CST de ICMS.`)
      if (['00', '20'].includes(r.icmsCst) && r.icmsRate == null) out.push(`${where}: informe a alíquota interna de ICMS.`)
      if (r.icmsCst && r.icmsCst !== '00' && !r.icmsCstInterstate && operations.some((o) => o.cfopInterstate)) out.push(`${where}: informe o CST de ICMS interestadual, porque o interno não é 00.`)
      if (p.regime === 'real' && (!r.pisCst || !r.cofinsCst || (['01', '02'].includes(r.pisCst) && r.pisRate == null) || (['01', '02'].includes(r.cofinsCst) && r.cofinsRate == null))) out.push(`${where}: no Lucro Real, informe CST e alíquota de PIS e COFINS.`)
      if ([r.icmsCst, r.icmsCstInterstate].includes('20') && !(r.icmsBaseReduction > 0 && r.icmsBaseReduction < 100)) out.push(`${where}: CST 20 exige o percentual de redução da base.`)
    } else {
      if (r.icmsBaseIncludesIbsCbs != null) out.push(`${where}: CBS e IBS na base do ICMS é só para o regime normal.`)
      if (r.icmsCst || r.icmsCstInterstate) out.push(`${where}: CST de ICMS é só para o regime normal; use CSOSN.`)
      if (!r.csosn) out.push(`${where}: informe o CSOSN.`)
    }
    const bp = benefitProblem({ code: r.benefitCode, uf: p.uf, date: p.validFrom > today ? p.validFrom : today, ...(normal ? { cst: r.icmsCst } : { csosn: r.csosn }) }); if (bp) out.push(`${where}: ${bp}`)
    if (['50', '99'].includes(r.ipiCst) && r.ipiRate == null) out.push(`${where}: informe a alíquota de IPI.`)
  }
  return [...new Set(out)]
}
const overlap = (a, b) => (!a.validTo || a.validTo >= b.validFrom) && (!b.validTo || b.validTo >= a.validFrom)

export function createProfileService({ repo, base, today = todaySP }) {
  const parse = (body) => {
    const r = profileSchema.safeParse(body ?? {})
    if (!r.success) throw new HttpError(422, 'Confira os campos do perfil.', { code: 'invalid_profile', problems: [...new Set(r.error.issues.map((i) => (i.code === 'custom' || i.code === 'invalid_string' || i.code === 'too_small' ? i.message : `${i.path.join('.')}: ${i.message}`)))] })
    return r.data
  }
  const must = async (id) => (await repo.getProfile(id)) ?? (() => { throw new HttpError(404, 'Perfil não encontrado.', { code: 'not_found' }) })()

  async function approve(id, by) {
    return repo.approveProfile(id, by, async (d, approved) => {
      if (!d) throw new HttpError(404, 'Perfil não encontrado.', { code: 'not_found' })
      if (d.status !== 'draft') throw new HttpError(409, 'Só rascunho pode ser aprovado.', { code: 'not_draft' })
      const problems = approvalProblems(d, today())
      for (const n of d.rules.ncm) if ((await base.status()).find((s) => s.id === 'ncm').rows && !(await base.prefix('ncm', n.ncm, undefined, 1)).length) problems.push(`NCM ${n.ncm}: não existe na tabela vigente.`)
      if (problems.length) throw new HttpError(422, 'O perfil ainda não pode ser aprovado.', { code: 'not_ready', problems })
      const clash = approved.find((p) => p.profileKey !== d.profileKey && p.regime === d.regime && p.uf === d.uf && overlap(p, d) && p.cnaes.some((c) => d.cnaes.includes(c)))
      if (clash) throw new HttpError(409, `O perfil "${clash.name}" já atende o CNAE ${clash.cnaes.find((c) => d.cnaes.includes(c))} com a mesma UF e regime.`, { code: 'profile_clash' })
      const mine = approved.filter((p) => p.profileKey === d.profileKey && overlap(p, d))
      return { archive: mine.filter((p) => p.validFrom >= d.validFrom).map((p) => p.id), close: mine.filter((p) => p.validFrom < d.validFrom).map((p) => ({ id: p.id, validTo: addDays(d.validFrom, -1) })) }
    })
  }

  /** O que os produtos consultam. Vence o CNAE mais específico e, empatando, o perfil da própria UF sobre o nacional. */
  async function match({ cnae, uf, regime, date } = {}) {
    const c = digits(cnae), u = String(uf ?? '').toUpperCase(), d = date ? String(date) : today()
    const problems = []
    if (c.length !== 7) problems.push('cnae: informe os 7 dígitos.')
    if (!UFS.includes(u)) problems.push('uf: informe a sigla do estado.')
    if (!REGIMES.includes(regime)) problems.push(`regime: use ${REGIMES.join(', ')}.`)
    if (!isDate(d)) problems.push('date: use AAAA-MM-DD.')
    if (problems.length) throw new HttpError(400, 'Consulta incompleta.', { code: 'bad_query', problems })
    const found = (await repo.listProfiles({ status: 'approved' }))
      .filter((p) => p.regime === regime && (!p.uf || p.uf === u) && p.validFrom <= d && (!p.validTo || p.validTo >= d))
      .map((p) => ({ p, cnae: p.cnaes.filter((x) => c.startsWith(x)).sort((a, b) => b.length - a.length)[0] })).filter((x) => x.cnae)
      .sort((a, b) => b.cnae.length - a.cnae.length || (b.p.uf ? 1 : 0) - (a.p.uf ? 1 : 0))[0]
    if (!found) throw new HttpError(404, 'Nenhum perfil aprovado atende este CNAE, UF e regime.', { code: 'no_profile' })
    return { date: d, matchedBy: { cnae: found.cnae, uf: found.p.uf ?? 'todas' }, profile: publicView(found.p) }
  }
  const publicView = ({ id, profileKey, version, name, segment, cnaes, uf, regime, rules, validFrom, validTo, approvedAt }) => ({ id, profileKey, version, name, segment, cnaes, uf, regime, rules, validFrom, validTo, approvedAt })

  return {
    match, approve,
    async listPublic() { const d = today(); return (await repo.listProfiles({ status: 'approved' })).filter((p) => !p.validTo || p.validTo >= d).map(({ rules, ...p }) => { const { rules: _r, ...v } = publicView(p); return v }) },
    list: () => repo.listProfiles(),
    async get(id) { const p = await must(id); return { profile: p, versions: (await repo.listProfiles({ profileKey: p.profileKey })).sort((a, b) => b.version - a.version), problems: p.status === 'draft' ? approvalProblems(p, today()) : [] } },
    create: async (body, by) => repo.insertProfile({ ...parse(body), by }),
    async update(id, body, by) {
      const p = await must(id), data = parse(body)
      const r = p.status === 'draft' ? await repo.updateDraft(id, { ...data, by }) : null
      if (!r) throw new HttpError(409, 'Perfil aprovado não se edita. Crie uma nova versão.', { code: 'not_draft' })
      return r
    },
    async newVersion(id, by) {
      const p = await must(id)
      try { return await repo.insertProfile({ profileKey: p.profileKey, name: p.name, segment: p.segment, cnaes: p.cnaes, uf: p.uf, regime: p.regime, rules: p.rules, notes: p.notes, validFrom: today(), by }) }
      catch (e) { if (e.code === 'DRAFT_EXISTS') throw new HttpError(409, e.message, { code: 'draft_exists' }); throw e }
    },
    async archive(id, by) { await must(id); const r = await repo.archiveProfile(id, by); if (!r) throw new HttpError(409, 'Perfil já arquivado.', { code: 'archived' }); return r },
    /** Primeiro uso: um rascunho com os valores do teste da PDK (NF-e nº 18 no sandbox), para o contador conferir. Nunca nasce aprovado. */
    async seed() {
      if ((await repo.listProfiles()).length) return
      await repo.insertProfile({ name: 'Fabricante de calçados de couro, SP, Lucro Presumido', segment: 'Indústria de calçados', cnaes: ['1531901', '1531902', '1539400'], uf: 'SP', regime: 'presumido', validFrom: today(), by: 'modelo inicial',
        notes: 'Valores usados na NF-e de teste do sandbox. Conferir com o contador antes de aprovar: alíquota interna de ICMS, CST e alíquota de IPI pela TIPI, cClassTrib e, para notas a partir de 01/03/2027, se CBS e IBS entram na base do ICMS.',
        rules: { operations: [{ op: 'venda_producao', cfopInternal: '5101', cfopInterstate: '6101' }],
          nfe: { icmsCst: '00', icmsRate: 18, ipiCst: '51', pisCst: '01', pisRate: 0.65, cofinsCst: '01', cofinsRate: 3, ibsCbs: { cst: '000', classification: '000001' } }, ncm: [] } })
    },
  }
}
