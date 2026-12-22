import {afterEach, beforeEach, describe, expect, test} from "bun:test"

import {makeTestCertificate} from "@mentra/cloud-shared/test-certificate"
import {
  assertSigninConfiguration,
  ConfigurationError,
  findProviderBySourceId,
  isSourceEnabled,
  signInSource,
  supabaseProvider,
} from "./config"

const ENV_KEYS = [
  "CLOUD_CORE_OIDC_PROVIDERS",
  "CLOUD_CORE_SUPABASE_ISSUER",
  "CLOUD_CORE_SUPABASE_JWKS_URL",
  "CLOUD_CORE_ADMIN_PORTAL_URL",
  "CLOUD_CORE_ENTERPRISE_PORTAL_URL",
  "CLOUD_CORE_ENVIRONMENT",
  "NODE_ENV",
  "SUPABASE_URL",
  "ENTRA_BROWSER_CLIENT_CERTIFICATE",
  "CLOUD_CORE_MICROSOFT_APP_CLIENT_ID",
] as const
const CERTIFICATE = makeTestCertificate("Contoso Mentra Core")
const saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
})
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

function entra(overrides: Record<string, unknown> = {}) {
  return {
    id: "entra",
    protocol: "oidc",
    providerKind: "microsoft-entra",
    tenantId: "contoso",
    issuer: "https://login.microsoftonline.com/t/v2.0",
    jwksUrl: "https://login.microsoftonline.com/t/discovery/v2.0/keys",
    audience: "core-api",
    subjectClaim: "oid",
    directoryTenantClaim: "tid",
    expectedDirectoryTenantId: "t",
    verifiedEmailDomains: ["contoso.com"],
    browser: {
      clientId: "core-api",
      clientCertificateEnv: "ENTRA_BROWSER_CLIENT_CERTIFICATE",
      scopes: ["openid", "email", "profile"],
      emailClaim: "email",
      displayName: "Contoso",
    },
    ...overrides,
  }
}

function providers(...list: unknown[]) {
  process.env.CLOUD_CORE_OIDC_PROVIDERS = JSON.stringify(list)
}

async function refusal(): Promise<string> {
  try {
    await assertSigninConfiguration({skipDatabase: true})
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigurationError)
    return (err as Error).message
  }
  throw new Error("expected assertSigninConfiguration to refuse")
}

describe("valid configurations", () => {
  test("nothing configured: Core starts and sign-in is not configured", async () => {
    await assertSigninConfiguration({skipDatabase: true})
    expect(supabaseProvider()).toBeNull()
    expect(() => signInSource()).toThrow(ConfigurationError)
  })

  test("a valid hosted configuration", async () => {
    process.env.CLOUD_CORE_ENVIRONMENT = "prod"
    process.env.SUPABASE_URL = "https://auth.mentra.glass"
    process.env.CLOUD_CORE_SUPABASE_ISSUER = "https://ref.supabase.co/auth/v1/"
    process.env.CLOUD_CORE_ADMIN_PORTAL_URL = "https://admin.mentraglass.com"
    await assertSigninConfiguration({skipDatabase: true})
    const provider = signInSource()
    expect(provider.kind).toBe("supabase")
    expect(provider.issuer).toBe("https://ref.supabase.co/auth/v1")
    expect(provider.jwksUrl).toBe("https://auth.mentra.glass/auth/v1/.well-known/jwks.json")
    expect(isSourceEnabled("mentra", "mentra")).toBe(true)
  })

  test("CLOUD_CORE_SUPABASE_JWKS_URL overrides the derived key set", () => {
    process.env.CLOUD_CORE_SUPABASE_ISSUER = "https://ref.supabase.co/auth/v1"
    process.env.CLOUD_CORE_SUPABASE_JWKS_URL = "https://keys.example/jwks.json"
    expect(supabaseProvider()?.jwksUrl).toBe("https://keys.example/jwks.json")
  })

  test("a valid Private Cloud configuration", async () => {
    process.env.ENTRA_BROWSER_CLIENT_CERTIFICATE = CERTIFICATE.bundlePem
    providers(entra())
    await assertSigninConfiguration({skipDatabase: true})
    const provider = signInSource()
    expect(provider.kind).toBe("oidc_provider")
    expect(provider.tenantId).toBe("contoso")
    expect(provider.browser?.displayName).toBe("Contoso")
    expect(findProviderBySourceId("entra")?.subjectClaim).toBe("oid")
    expect(isSourceEnabled("contoso", "entra")).toBe(true)
    expect(isSourceEnabled("contoso", "other")).toBe(false)
    expect(isSourceEnabled("mentra", "mentra")).toBe(false)
  })

  test("a Private Cloud provider named \"microsoft\" is checked like any other when Mentra's Microsoft app is off", async () => {
    process.env.ENTRA_BROWSER_CLIENT_CERTIFICATE = CERTIFICATE.bundlePem
    providers(entra({id: "microsoft"}))
    await assertSigninConfiguration({skipDatabase: true})
    expect(isSourceEnabled("contoso", "microsoft")).toBe(true)
    expect(isSourceEnabled("entra:4a1c2b3d-0000-4000-8000-00000000a001", "microsoft")).toBe(false)
    // With Mentra's app configured, the id is the app's: the provider is refused at startup.
    process.env.CLOUD_CORE_MICROSOFT_APP_CLIENT_ID = "00000000-0000-4000-8000-000000000001"
    await expect(assertSigninConfiguration({skipDatabase: true})).rejects.toBeInstanceOf(ConfigurationError)
    expect(isSourceEnabled("entra:4a1c2b3d-0000-4000-8000-00000000a001", "microsoft")).toBe(true)
    expect(isSourceEnabled("contoso", "microsoft")).toBe(false)
  })

  test("a provider without browser settings needs no certificate", async () => {
    providers(entra({browser: undefined}))
    await assertSigninConfiguration({skipDatabase: true})
    expect(() => signInSource()).toThrow(ConfigurationError)
  })
})

describe("refusals name the field", () => {
  beforeEach(() => {
    process.env.ENTRA_BROWSER_CLIENT_CERTIFICATE = CERTIFICATE.bundlePem
  })

  test("browser without clientId", async () => {
    providers(entra({browser: {...entra().browser, clientId: ""}}))
    expect(await refusal()).toContain("browser.clientId")
  })

  test("browser without displayName", async () => {
    providers(entra({browser: {...entra().browser, displayName: undefined}}))
    expect(await refusal()).toContain("browser.displayName")
  })

  test("browser certificate env unset", async () => {
    delete process.env.ENTRA_BROWSER_CLIENT_CERTIFICATE
    providers(entra())
    expect(await refusal()).toContain("ENTRA_BROWSER_CLIENT_CERTIFICATE")
  })

  test("a certificate without its private key, or a key of another certificate", async () => {
    providers(entra())
    process.env.ENTRA_BROWSER_CLIENT_CERTIFICATE = CERTIFICATE.certificatePem
    expect(await refusal()).toContain("ENTRA_BROWSER_CLIENT_CERTIFICATE has no PEM private key")
    process.env.ENTRA_BROWSER_CLIENT_CERTIFICATE = `${makeTestCertificate("other").privateKeyPem}\n${CERTIFICATE.certificatePem}`
    expect(await refusal()).toContain("does not belong to the certificate")
  })

  test("a client secret is refused: Core signs in with a certificate only", async () => {
    const {clientCertificateEnv: _, ...browser} = entra().browser
    providers(entra({browser: {...browser, clientSecretEnv: "ENTRA_BROWSER_CLIENT_SECRET"}}))
    expect(await refusal()).toContain("browser.clientSecretEnv is no longer supported")
  })

  test("scopes without openid", async () => {
    providers(entra({browser: {...entra().browser, scopes: ["email", "profile"]}}))
    expect(await refusal()).toContain("openid")
  })

  test.each([["Contoso.com"], ["contoso.com."], ["contosö.com"], ["contoso"]])("non-canonical domain %s", async domain => {
    providers(entra({verifiedEmailDomains: [domain]}))
    expect(await refusal()).toContain("verifiedEmailDomains")
  })

  test("duplicate domain", async () => {
    providers(entra({verifiedEmailDomains: ["contoso.com", "contoso.com"]}))
    expect(await refusal()).toContain("twice")
  })

  test("a domain listed by two providers", async () => {
    providers(
      entra(),
      entra({id: "second", tenantId: "second", issuer: "https://idp.second.example", browser: undefined}),
    )
    expect(await refusal()).toContain("also listed")
  })

  test.each([["mentra.glass"], ["mentraglass.com"], ["eng.mentra.glass"]])("Mentra domain %s", async domain => {
    providers(entra({verifiedEmailDomains: [domain]}))
    expect(await refusal()).toContain("Mentra domain")
  })

  test.each([["mentra"]])("reserved tenant %s", async tenantId => {
    providers(entra({tenantId}))
    expect(await refusal()).toContain("reserved")
  })

  test("more than one provider with browser settings", async () => {
    providers(
      entra(),
      entra({id: "second", tenantId: "second", issuer: "https://idp.second.example", verifiedEmailDomains: ["second.example"]}),
    )
    expect(await refusal()).toContain("at most one provider")
  })

  test("Supabase and a browser provider at once", async () => {
    process.env.CLOUD_CORE_SUPABASE_ISSUER = "https://ref.supabase.co/auth/v1"
    providers(entra())
    expect(await refusal()).toContain("one identity provider")
  })

  test("an HTTP Supabase issuer on a deployed Core", async () => {
    process.env.CLOUD_CORE_ENVIRONMENT = "staging"
    process.env.CLOUD_CORE_SUPABASE_ISSUER = "http://ref.supabase.co/auth/v1"
    expect(await refusal()).toContain("CLOUD_CORE_SUPABASE_ISSUER")
  })

  test("an HTTP key set URL on a deployed Core", async () => {
    process.env.NODE_ENV = "production"
    process.env.CLOUD_CORE_SUPABASE_ISSUER = "https://ref.supabase.co/auth/v1"
    process.env.CLOUD_CORE_SUPABASE_JWKS_URL = "http://keys.example/jwks.json"
    expect(await refusal()).toContain("CLOUD_CORE_SUPABASE_JWKS_URL")
  })

  test("a local Core may use a loopback HTTP issuer", async () => {
    process.env.CLOUD_CORE_SUPABASE_ISSUER = "http://127.0.0.1:54321/auth/v1"
    await assertSigninConfiguration({skipDatabase: true})
  })

  test("an HTTP portal URL on a deployed Core", async () => {
    process.env.CLOUD_CORE_ENVIRONMENT = "prod"
    process.env.CLOUD_CORE_ADMIN_PORTAL_URL = "http://admin.example"
    expect(await refusal()).toContain("CLOUD_CORE_ADMIN_PORTAL_URL")
  })

  test("malformed provider JSON", async () => {
    process.env.CLOUD_CORE_OIDC_PROVIDERS = "{not json"
    expect(await refusal()).toContain("CLOUD_CORE_OIDC_PROVIDERS")
  })
})
