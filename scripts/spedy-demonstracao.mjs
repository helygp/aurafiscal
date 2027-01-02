// Prova das notas da condicional na SEFAZ-SP de homologação, pela conta de teste da Spedy. Só ambiente 'development'.
import { validateInvoicePayload } from '/app/src/validate.js'
import { createSpedyGateway } from '/app/src/gateways/spedy.js'
const key = process.env.K, B = 'https://sandbox-api.spedy.com.br/v1', ID = '7bda0964-2b67-42cf-a0fe-b5270120cc99', wait = (ms) => new Promise((r) => setTimeout(r, ms))
const set = await (await fetch(`${B}/companies/${ID}/settings`, { headers: { 'X-Api-Key': key } })).json(); if (set.productInvoice?.environmentType !== 'development') throw new Error('não é homologação: parado')
const limiter = { schedule: async (_k, fn) => { await wait(700); return fn() }, acquire: () => wait(700) }, gw = createSpedyGateway({ baseUrls: { sandbox: B }, limiter })
const addr = { street: 'RUA DINAMERICO BAPTISTA PEREIRA', number: '1545', district: 'RESIDENCIAL MEIRELLES', city: 'Franca', state: 'SP', zip: '14407260', cityIbge: '3516200' }
const company = { id: 'aw', cnpj: '69677407000154', legalName: 'PASQUAL TECNOLOGIA & SERVICOS LTDA', taxRegime: 'simples', stateRegistration: '162698730114', address: addr, config: {} }, ctx = { company, secrets: { apiKey: key }, environment: 'sandbox' }
const run = Date.now().toString(36), item = (o = {}) => ({ code: 'FASH-TESTE', description: 'Vestido de teste', ncm: '62044300', origin: 0, unit: 'UN', qty: 2, unitPrice: 50, total: 100, cfop: '5102', csosn: '102', ...o })
async function send(tag, o) {
  const v = validateInvoicePayload({ orderId: tag, purpose: o.purpose, referencedKeys: o.ref ? [o.ref] : undefined, total: o.items.reduce((a, i) => a + i.total, 0), interstate: false, isFinalCustomer: true, note: 'Teste em homologacao. Condicional 1.', buyer: { name: 'Cliente de Teste', document: '52998224725', ieIndicator: 9, address: { ...addr, number: '10' } }, items: o.items }, company)
  if (!v.ok) return console.log(tag, 'RECUSADA AQUI', v.problems)
  let r = await gw.emit(ctx, { ...v.payload, invoiceId: `t-${run}-${tag}` }); const ext = r.externalId
  for (let i = 0; i < 25 && r.status === 'processing' && ext; i++) { await wait(2500); r = await gw.refresh(ctx, { externalId: ext, payload: { model: 'nfe' }, status: 'processing' }) }
  console.log(tag, JSON.stringify({ status: r.status, n: r.number, key: r.accessKey, prot: r.protocol, err: r.error, ps: r.providerStatus })); if (ext && r.status === 'authorized' && process.env.XML) { const f = await gw.document(ctx, { externalId: ext, payload: { model: 'nfe' } }, 'xml'); const x = f.buffer.toString(); console.log('  ', ['tpNF', 'finNFe', 'natOp', 'CFOP', 'CSOSN', 'cBenef', 'tPag', 'refNFe', 'tpAmb', 'infCpl'].map((t) => `${t}=${x.match(new RegExp(`<${t}>([^<]*)`))?.[1]}`).join(' | ')) }
  return r
}
const out = await send('saida', { purpose: 'demonstration', items: [item()] }); if (out?.status !== 'authorized') process.exit(1)
await send('volta', { purpose: 'demonstrationReturn', ref: out.accessKey, items: [item({ qty: 1, total: 50 })] }); await send('compra', { purpose: 'demonstrationSale', ref: out.accessKey, items: [item({ qty: 1, total: 50 })] })
