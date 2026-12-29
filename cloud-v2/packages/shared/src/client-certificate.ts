/**
 * @fileoverview A confidential client's certificate credential toward an
 * identity provider (`private_key_jwt`, RFC 7523), the one way Core and Runtime
 * authenticate to Microsoft: Core as Mentra's multitenant app and as a Private
 * Cloud's sign-in client, Runtime as a Private Cloud's Graph meeting app. No
 * client secret exists anywhere.
 *
 * A credential is an X.509 certificate, as uploaded to the app registration,
 * and its RSA private key (PKCS#8 or PKCS#1 PEM). Both may come in one PEM
 * value, the private key and then the certificate, which is how a Private
 * Cloud keeps them: one Key Vault secret, one environment variable.
 *
 * Every token request carries a fresh client assertion: an RS256 JWT whose
 * `x5t` and `x5t#S256` headers name the certificate by its SHA-1 and SHA-256
 * thumbprints, as Microsoft requires. `iss` = `sub` = the client ID, `aud` the
 * token endpoint, a fresh `jti`, five minutes.
 */

import crypto from "node:crypto"

import * as jose from "jose"

const ASSERTION_LIFETIME_SEC = 5 * 60

/** The credential is missing or malformed: a configuration problem, named by `name`. */
export class ClientCertificateError extends Error {
  override name = "ClientCertificateError"
}

export interface ClientCertificate {
  /** SHA-1 and SHA-256 thumbprints of the certificate, base64url, for the assertion's header. */
  x5t: string
  x5tS256: string
  /** SHA-1 thumbprint, uppercase hex, as Entra shows it on the app registration. */
  thumbprint: string
  /** When the certificate expires. */
  notAfter: Date
  /** The private key as PKCS#8 PEM. */
  privateKeyPkcs8: string
}

/** PEM values stored on one line with literal `\n` are accepted too. */
function pem(value: string): string {
  const trimmed = value.trim()
  return trimmed.includes("\\n") && !trimmed.includes("\n") ? trimmed.replace(/\\n/g, "\n") : trimmed
}

const CERTIFICATE_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/
const PRIVATE_KEY_BLOCK = /-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/

const parsed = new Map<string, ClientCertificate>()

/**
 * Read a certificate credential. `bundle` holds the private key and the certificate in one PEM value; or give
 * `certificate` and `privateKey` separately. `name` names the setting in errors (never its value).
 */
export function loadClientCertificate(
  source: {bundle: string} | {certificate: string; privateKey: string},
  name: string,
): ClientCertificate {
  const text = "bundle" in source ? pem(source.bundle) : `${pem(source.privateKey)}\n${pem(source.certificate)}`
  const hit = parsed.get(text)
  if (hit) return hit
  const certificatePem = CERTIFICATE_BLOCK.exec(text)?.[0]
  const privateKeyPem = PRIVATE_KEY_BLOCK.exec(text)?.[0]
  if (!certificatePem) throw new ClientCertificateError(`${name} has no PEM certificate`)
  if (!privateKeyPem) throw new ClientCertificateError(`${name} has no PEM private key`)
  let x509: crypto.X509Certificate
  let privateKey: crypto.KeyObject
  try {
    x509 = new crypto.X509Certificate(certificatePem)
  } catch {
    throw new ClientCertificateError(`${name} has a certificate that is not valid PEM`)
  }
  try {
    privateKey = crypto.createPrivateKey(privateKeyPem)
  } catch {
    throw new ClientCertificateError(`${name} has a private key that is not valid PEM`)
  }
  if (privateKey.asymmetricKeyType !== "rsa") throw new ClientCertificateError(`${name} must be an RSA key (RS256)`)
  if (!x509.checkPrivateKey(privateKey)) throw new ClientCertificateError(`${name}: the private key does not belong to the certificate`)
  const credential: ClientCertificate = {
    x5t: Buffer.from(x509.fingerprint.replace(/:/g, ""), "hex").toString("base64url"),
    x5tS256: Buffer.from(x509.fingerprint256.replace(/:/g, ""), "hex").toString("base64url"),
    thumbprint: x509.fingerprint.replace(/:/g, "").toUpperCase(),
    notAfter: new Date(x509.validTo),
    privateKeyPkcs8: privateKey.export({type: "pkcs8", format: "pem"}).toString(),
  }
  parsed.set(text, credential)
  return credential
}

const signingKeys = new Map<string, Promise<CryptoKey>>()

/** The private key as jose signs with it, imported once per key. */
function signingKey(credential: ClientCertificate): Promise<CryptoKey> {
  let key = signingKeys.get(credential.privateKeyPkcs8)
  if (!key) {
    key = jose.importPKCS8(credential.privateKeyPkcs8, "RS256")
    signingKeys.set(credential.privateKeyPkcs8, key)
  }
  return key
}

/** Forget parsed credentials (tests, and a changed configuration). */
export function resetClientCertificates(): void {
  parsed.clear()
  signingKeys.clear()
}

/** A client assertion for `audience`, the token endpoint it is sent to. */
export async function clientAssertion(args: {clientId: string; audience: string; credential: ClientCertificate; now?: Date}): Promise<string> {
  const iat = Math.floor((args.now ?? new Date()).getTime() / 1000)
  return new jose.SignJWT({})
    .setProtectedHeader({alg: "RS256", typ: "JWT", x5t: args.credential.x5t, "x5t#S256": args.credential.x5tS256})
    .setIssuer(args.clientId)
    .setSubject(args.clientId)
    .setAudience(args.audience)
    .setJti(crypto.randomBytes(24).toString("base64url"))
    .setNotBefore(iat)
    .setIssuedAt(iat)
    .setExpirationTime(iat + ASSERTION_LIFETIME_SEC)
    .sign(await signingKey(args.credential))
}

/** The form fields that authenticate a token request to `tokenEndpoint` (no `client_secret`). */
export async function clientAssertionFields(args: {clientId: string; tokenEndpoint: string; credential: ClientCertificate}): Promise<Record<string, string>> {
  return {
    client_id: args.clientId,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: await clientAssertion({clientId: args.clientId, audience: args.tokenEndpoint, credential: args.credential}),
  }
}
