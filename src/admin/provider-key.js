/** Grava a chave titular sem passar pela tela. A chave entra pela entrada padrão: … | node src/admin/provider-key.js spedy sandbox "quem" */
import { buildApp } from '../server.js'
const [provider, environment, by = 'servidor'] = process.argv.slice(2), chunks = []
for await (const c of process.stdin) chunks.push(c)
const { accounts, repo } = await buildApp()
try { const r = await accounts.save(provider, environment, Buffer.concat(chunks).toString(), by); console.log(`Chave gravada. Empresas na conta: ${r.companies}.`) } catch (e) { console.error(e.message); process.exitCode = 1 } finally { await repo.close?.() }
process.exit()
