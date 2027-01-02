/** Certificado de mentira, no formato do e-CNPJ A1 (CNPJ no otherName 2.16.76.1.3.3). Gerado na hora: nada de .pfx no repositório. */
import forge from 'node-forge'
import crypto from 'node:crypto'
const a = forge.asn1, C = a.Class, T = a.Type
const keyPair = () => { const k = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }); return { privateKey: forge.pki.privateKeyFromPem(k.privateKey), publicKey: forge.pki.publicKeyFromPem(k.publicKey) } }
const shared = keyPair()
export function makePfx({ doc = '11222333000181', name = 'FAST MALHAS LTDA', password = 'senha-do-teste', from = -864e5, to = 300 * 864e5, icp = true, san = true, algorithm = '3des', newKey = false, now = Date.now() } = {}) {
  const keys = newKey ? keyPair() : shared, c = forge.pki.createCertificate()
  c.publicKey = keys.publicKey; c.serialNumber = '0' + crypto.randomBytes(8).toString('hex'); c.validity.notBefore = new Date(now + from); c.validity.notAfter = new Date(now + to)
  c.setSubject([{ name: 'commonName', value: san ? name : `${name}:${doc}` }]); c.setIssuer([{ name: 'commonName', value: 'AC TESTE' }, { name: 'organizationName', value: icp ? 'ICP-Brasil' : 'Outra' }])
  if (san) {
    const other = a.create(C.CONTEXT_SPECIFIC, 0, true, [a.create(C.UNIVERSAL, T.OID, false, a.oidToDer('2.16.76.1.3.3').getBytes()), a.create(C.CONTEXT_SPECIFIC, 0, true, [a.create(C.UNIVERSAL, T.OCTETSTRING, false, doc)])])
    c.setExtensions([{ id: '2.5.29.17', value: a.toDer(a.create(C.UNIVERSAL, T.SEQUENCE, true, [other])).getBytes() }])
  }
  c.sign(keys.privateKey, forge.md.sha256.create())
  return Buffer.from(a.toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey, [c], password, { algorithm })).getBytes(), 'binary')
}
