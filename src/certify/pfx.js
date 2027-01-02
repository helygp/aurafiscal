/**
 * certify/pfx.js — abre o arquivo .pfx (PKCS#12) e lê o que interessa do certificado. Não grava nem registra nada.
 * Usa node-forge porque boa parte dos A1 vem com RC2/3DES, que o OpenSSL 3 do Node recusa.
 * CNPJ do titular: OID 2.16.76.1.3.3 da ICP-Brasil (no subjectAltName); na falta, o "NOME:CNPJ" do CN.
 * `icpBrasil` olha só o nome da autoridade emissora; quem confere a cadeia de verdade é a SEFAZ.
 */
import forge from 'node-forge'
import crypto from 'node:crypto'

const OID_CNPJ = '2.16.76.1.3.3'
export const MAX_PFX = 100 * 1024
export class PfxError extends Error { constructor(code, message) { super(message); this.code = code } }

/** Textos dos "otherName" do subjectAltName: [{ oid, text }]. */
function otherNames(cert) {
  const ext = cert.getExtension('subjectAltName'); if (!ext?.value) return []
  const out = []
  try {
    for (const n of forge.asn1.fromDer(ext.value).value) {
      if (n.tagClass !== forge.asn1.Class.CONTEXT_SPECIFIC || n.type !== 0 || !Array.isArray(n.value)) continue
      let v = n.value[1]; while (Array.isArray(v?.value)) v = v.value[0]
      out.push({ oid: forge.asn1.derToOid(n.value[0].value), text: String(v?.value ?? '') })
    }
  } catch { /* extensão fora do padrão: cai no CN */ }
  return out
}

export function readPfx(buffer, password) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new PfxError('empty', 'Envie o arquivo do certificado (.pfx ou .p12).')
  if (buffer.length > MAX_PFX) throw new PfxError('too_large', 'Arquivo grande demais para um certificado A1.')
  let p12
  try { p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(buffer.toString('binary')), false, String(password ?? '')) }
  catch (e) {
    if (/password|MAC/i.test(e.message)) throw new PfxError('bad_password', 'A senha não abre este certificado.')
    if (/OID is not RSA|private key/i.test(e.message)) throw new PfxError('unsupported', 'Tipo de chave ainda não aceito neste certificado.')
    throw new PfxError('bad_file', 'O arquivo não é um certificado A1 válido (.pfx ou .p12).')
  }
  const bags = (t) => p12.getBags({ bagType: t })[t] ?? [], o = forge.pki.oids
  const key = [...bags(o.pkcs8ShroudedKeyBag), ...bags(o.keyBag)].map((b) => b.key).find(Boolean)
  if (!key) throw new PfxError('no_key', 'O arquivo não traz a chave privada. Exporte o certificado com a chave.')
  const cert = bags(o.certBag).map((b) => b.cert).find((c) => c?.publicKey?.n && c.publicKey.n.equals(key.n))
  if (!cert) throw new PfxError('no_match', 'O certificado do arquivo não corresponde à chave privada.')
  const cn = cert.subject.getField('CN')?.value ?? '', m = cn.match(/^(.*?):\s*(\d{14}|\d{11})$/)
  const doc = otherNames(cert).find((n) => n.oid === OID_CNPJ)?.text.replace(/\D/g, '') || m?.[2] || ''
  const der = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary')
  return {
    holderDoc: doc, holderName: (m?.[1] ?? cn).trim() || 'Sem nome', issuer: cert.issuer.getField('CN')?.value ?? '',
    icpBrasil: /^ICP-?Brasil$/i.test(cert.issuer.getField('O')?.value ?? ''), serial: cert.serialNumber,
    fingerprint: crypto.createHash('sha256').update(der).digest('hex'), notBefore: cert.validity.notBefore, notAfter: cert.validity.notAfter,
  }
}
