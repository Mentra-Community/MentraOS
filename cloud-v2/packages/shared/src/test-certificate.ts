/**
 * Tests only. A self-signed RSA certificate and its key, made with openssl as a Private
 * Cloud's installer and `register.ts` make real ones: the credential Core and
 * Runtime authenticate to a (fake) Microsoft with.
 */

import {X509Certificate} from "node:crypto"
import {mkdtempSync, readFileSync, rmSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"

export interface TestCertificate {
  certificatePem: string
  /** PKCS#8 PEM. */
  privateKeyPem: string
  /** The private key and then the certificate in one PEM value, as a Private Cloud's Key Vault secret holds them. */
  bundlePem: string
  /** SHA-1 thumbprint, base64url: the assertion's `x5t`. */
  x5t: string
}

export function makeTestCertificate(commonName = "Mentra test app"): TestCertificate {
  const dir = mkdtempSync(join(tmpdir(), "mentra-test-cert-"))
  try {
    const result = Bun.spawnSync([
      "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${commonName}`,
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
    ])
    if (result.exitCode !== 0) throw new Error(`openssl failed: ${result.stderr.toString()}`)
    const certificatePem = readFileSync(join(dir, "cert.pem"), "utf8")
    const privateKeyPem = readFileSync(join(dir, "key.pem"), "utf8")
    const x5t = Buffer.from(new X509Certificate(certificatePem).fingerprint.replace(/:/g, ""), "hex").toString("base64url")
    return {certificatePem, privateKeyPem, bundlePem: `${privateKeyPem.trim()}\n${certificatePem.trim()}\n`, x5t}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}
