/**
 * admin/auth.js — login da tela de gestão. Pessoas ficam em AURAFISCAL_ADMIN_USERS (JSON), com senha em scrypt:
 *   [{"email":"…","name":"…","role":"admin","hash":"scrypt:…"}]
 * Gere cada entrada com:  node src/admin/auth.js <email> "<nome>" <admin|contador>   (pede a senha pela entrada padrão)
 * Sem usuários configurados, a tela fica desligada. Papéis: admin faz tudo; contador cria, edita e aprova perfis, mas não carrega tabelas.
 *
 * Sessão: cookie httpOnly SameSite=Strict com JWT de 8 h, assinado por chave derivada do segredo-mestre e amarrado ao hash
 * da senha: trocar a senha ou remover a pessoa derruba as sessões dela. Não serve como token de serviço, e vice-versa.
 */
import crypto from 'node:crypto'
import { promisify } from 'node:util'
import { SignJWT, jwtVerify } from 'jose'

const scrypt = promisify(crypto.scrypt)
const COOKIE = 'aurafiscal_admin', TTL_S = 8 * 3600, ROLES = ['admin', 'contador'], OPTS = { N: 16384, r: 8, p: 1 }
export async function hashPassword(pw) { const salt = crypto.randomBytes(16); return `scrypt:${salt.toString('hex')}:${(await scrypt(pw, salt, 32, OPTS)).toString('hex')}` }
async function verifyPassword(pw, stored) {
  const [k, salt, hash] = String(stored).split(':')
  if (k !== 'scrypt' || !salt || !/^[0-9a-f]{64}$/.test(hash ?? '')) return false
  return crypto.timingSafeEqual(await scrypt(String(pw), Buffer.from(salt, 'hex'), 32, OPTS), Buffer.from(hash, 'hex'))
}
export function parseAdminUsers(raw) {
  if (!raw) return []
  let list; try { list = JSON.parse(raw) } catch { throw new Error('AURAFISCAL_ADMIN_USERS não é um JSON válido.') }
  if (!Array.isArray(list)) throw new Error('AURAFISCAL_ADMIN_USERS deve ser uma lista.')
  return list.map((u) => {
    if (!u?.email || !ROLES.includes(u.role) || !/^scrypt:[0-9a-f]+:[0-9a-f]{64}$/.test(u.hash ?? '')) throw new Error('AURAFISCAL_ADMIN_USERS: cada pessoa precisa de email, role (admin|contador) e hash.')
    return { email: String(u.email).toLowerCase(), name: u.name || u.email, role: u.role, hash: u.hash }
  })
}

export function createAdminAuth({ master, users, secure }) {
  const key = crypto.createHmac('sha256', String(master)).update('aurafiscal-admin-session').digest()
  const print = (u) => crypto.createHash('sha256').update(u.hash).digest('hex').slice(0, 16)
  const decoy = `scrypt:${'00'.repeat(16)}:${'00'.repeat(32)}`       // e-mail inexistente gasta o mesmo tempo
  const cookie = (v, age) => `${COOKIE}=${v}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`
  const view = (u) => ({ email: u.email, name: u.name, role: u.role })
  return {
    enabled: users.length > 0, view, clearCookie: () => cookie('', 0),
    async login(email, password) {
      const u = users.find((x) => x.email === String(email ?? '').trim().toLowerCase())
      if (!(await verifyPassword(String(password ?? '').slice(0, 200), u?.hash ?? decoy)) || !u) return null
      const jwt = await new SignJWT({ p: print(u) }).setProtectedHeader({ alg: 'HS256' }).setSubject(u.email).setAudience('aurafiscal-admin').setIssuedAt().setExpirationTime(`${TTL_S}s`).sign(key)
      return { user: view(u), cookie: cookie(jwt, TTL_S) }
    },
    async session(req) {
      const raw = String(req.headers.cookie ?? '').split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
      if (!raw) return null
      try {
        const { payload } = await jwtVerify(raw, key, { algorithms: ['HS256'], audience: 'aurafiscal-admin' })
        const u = users.find((x) => x.email === payload.sub)
        return u && print(u) === payload.p ? view(u) : null
      } catch { return null }
    },
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [email, name, role] = process.argv.slice(2)
  if (!email || !name || !ROLES.includes(role)) { console.error('uso: node src/admin/auth.js <email> "<nome>" <admin|contador>'); process.exit(1) }
  if (process.stdin.isTTY) process.stderr.write('Senha: ')
  let pw = ''; for await (const c of process.stdin) { pw += c; if (pw.includes('\n')) break }
  pw = pw.replace(/\r?\n[\s\S]*$/, '')
  if (pw.length < 10) { console.error('A senha precisa de pelo menos 10 caracteres.'); process.exit(1) }
  console.log(JSON.stringify({ email, name, role, hash: await hashPassword(pw) })); process.exit(0)
}
