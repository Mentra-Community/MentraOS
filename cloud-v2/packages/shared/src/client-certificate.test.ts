import {describe, expect, test} from "bun:test"
import * as jose from "jose"

import {makeTestCertificate} from "./test-certificate"
import {ClientCertificateError, clientAssertion, clientAssertionFields, loadClientCertificate} from "./client-certificate"

const CERTIFICATE = makeTestCertificate("client-certificate unit")

describe("a client certificate credential", () => {
  test("reads a bundle (key, then certificate), separate values, and one-line PEM with literal \\n alike", () => {
    const bundle = loadClientCertificate({bundle: CERTIFICATE.bundlePem}, "X")
    expect(bundle.x5t).toBe(CERTIFICATE.x5t)
    expect(bundle.thumbprint).toMatch(/^[0-9A-F]{40}$/)
    expect(bundle.notAfter.getTime()).toBeGreaterThan(Date.now())
    const separate = loadClientCertificate({certificate: CERTIFICATE.certificatePem, privateKey: CERTIFICATE.privateKeyPem}, "X")
    expect(separate.x5tS256).toBe(bundle.x5tS256)
    const oneLine = loadClientCertificate({bundle: CERTIFICATE.bundlePem.replace(/\n/g, "\\n")}, "X")
    expect(oneLine.x5t).toBe(bundle.x5t)
  })

  test("refuses a missing part, a key of another certificate, or a non-RSA key, naming the setting only", () => {
    const other = makeTestCertificate("other")
    const refusal = (source: Parameters<typeof loadClientCertificate>[0]) => {
      try {
        loadClientCertificate(source, "SETTING")
      } catch (err) {
        expect(err).toBeInstanceOf(ClientCertificateError)
        expect((err as Error).message).not.toContain("BEGIN")
        return (err as Error).message
      }
      throw new Error("expected a refusal")
    }
    expect(refusal({bundle: CERTIFICATE.certificatePem})).toBe("SETTING has no PEM private key")
    expect(refusal({bundle: CERTIFICATE.privateKeyPem})).toBe("SETTING has no PEM certificate")
    expect(refusal({bundle: `${other.privateKeyPem}\n${CERTIFICATE.certificatePem}`})).toContain("does not belong to the certificate")
    const ec = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=ec", "-keyout", "-", "-out", "-"])
    expect(refusal({bundle: ec.stdout.toString()})).toContain("must be an RSA key")
  })

  test("an assertion is RS256 with x5t and x5t#S256, iss = sub = the client, aud the token endpoint, a fresh jti, five minutes", async () => {
    const credential = loadClientCertificate({bundle: CERTIFICATE.bundlePem}, "X")
    const now = new Date()
    const assertion = await clientAssertion({clientId: "client", audience: "https://idp.example/token", credential, now})
    expect(jose.decodeProtectedHeader(assertion)).toEqual({alg: "RS256", typ: "JWT", x5t: credential.x5t, "x5t#S256": credential.x5tS256})
    const {payload} = await jose.jwtVerify(assertion, await jose.importX509(CERTIFICATE.certificatePem, "RS256"), {
      issuer: "client",
      subject: "client",
      audience: "https://idp.example/token",
    })
    expect(payload.exp! - payload.iat!).toBe(300)
    const again = await clientAssertionFields({clientId: "client", tokenEndpoint: "https://idp.example/token", credential})
    expect(Object.keys(again).sort()).toEqual(["client_assertion", "client_assertion_type", "client_id"])
    expect(jose.decodeJwt(again.client_assertion!).jti).not.toBe(payload.jti)
  })
})
