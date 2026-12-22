/**
 * @fileoverview The identity provider behind Core's sign-in server.
 *
 * Core's sign-in server (`services/oidc`) shows no credential form of its own;
 * one identity provider checks who the person is:
 *  - hosted Core: Supabase Auth (the Mentra account), configured with
 *    `CLOUD_CORE_SUPABASE_ISSUER`. The sign-in page hands its access token
 *    to the provider's interaction;
 *  - a Mentra Private Cloud: the one provider in `CLOUD_CORE_OIDC_PROVIDERS`
 *    that carries `browser` settings (the customer's Entra, say), of which
 *    Core's sign-in server is a confidential client.
 *
 * Everything is read from the environment at use time, so tests and a changed
 * environment take effect on the next call. With none of it set, sign-in
 * answers "not configured".
 *
 * `assertSigninConfiguration` runs at startup and refuses configuration that
 * would let one source vouch for another's people.
 */

import {ClientCertificateError, loadClientCertificate} from "@mentra/cloud-shared/client-certificate"

import {EnterpriseOrgModel} from "../../models/enterprise-org.model"
import {OemModel} from "../../models/oem.model"
import {configuredOidcProviders, type ConfiguredOidcProvider} from "../oem.service"
import {isCanonicalDomain} from "./email-trust"

export const MENTRA_TENANT_ID = "mentra"
export const MENTRA_SOURCE_ID = "mentra"
/** Mentra's multitenant Microsoft app: `services/microsoft/tokens.ts` `MICROSOFT_SOURCE_ID`. */
export const MICROSOFT_APP_SOURCE_ID = "microsoft"

/** Asymmetric algorithms accepted on Supabase tokens, verified against the project's key set. HS256 uses the JWT secret. */
export const SUPABASE_ASYMMETRIC_ALGORITHMS = ["RS256", "ES256"] as const

const RESERVED_TENANT_IDS = new Set(["mentra"])
const MENTRA_EMAIL_DOMAINS = ["mentra.glass", "mentraglass.com"]
const DEPLOYED_ENVIRONMENTS: ReadonlySet<string> = new Set(["dev", "staging", "prod", "production"])

export interface BrowserSourceSettings {
  clientId: string
  /** Names the env var holding the certificate credential (private key and certificate, PEM) Core signs in with. */
  clientCertificateEnv: string
  scopes: string[]
  emailClaim: string
  displayName: string
}

export type IdentityProviderKind = "supabase" | "oidc_provider"

export interface WebIdentityProvider {
  kind: IdentityProviderKind
  /** "mentra" for Supabase; the provider id otherwise. */
  sourceId: string
  /** "mentra", or the provider's tenantId: the first half of the Core user key. */
  tenantId: string
  issuer: string
  jwksUrl: string
  /** "sub" for Supabase. */
  subjectClaim: string
  directoryTenantClaim: string | null
  expectedDirectoryTenantId: string | null
  /** Supabase: RS256 and ES256 (HS256 is verified with the JWT secret). Providers: their configured list. */
  algorithms: string[]
  /** Providers only. */
  verifiedEmailDomains: string[]
  browser: BrowserSourceSettings | null
}

export class ConfigurationError extends Error {
  override name = "ConfigurationError"
}

/**
 * Whether this process is a deployed Core: `NODE_ENV=production`, or
 * `CLOUD_CORE_ENVIRONMENT` is dev, staging, prod or production. Local runs and
 * tests are not. `env` is the process environment unless a caller that reads a
 * snapshot of it (`services/fleet/fleet-config.ts`) passes its own.
 */
export function isDeployedEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NODE_ENV === "production") return true
  return DEPLOYED_ENVIRONMENTS.has((env.CLOUD_CORE_ENVIRONMENT ?? "").trim().toLowerCase())
}

// Each variable is read as a literal process.env property so the production config
// contract check (.github/scripts/validate-production-cloud-config.mjs) sees it.
function clean(value: string | undefined): string {
  return (value ?? "").trim()
}

function withoutTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "")
}

/** The Supabase issuer this Core trusts, or null when hosted web sign-in is not configured. */
export function supabaseIssuer(): string | null {
  const issuer = clean(process.env.CLOUD_CORE_SUPABASE_ISSUER)
  return issuer ? withoutTrailingSlash(issuer) : null
}

/** Supabase's key set: `CLOUD_CORE_SUPABASE_JWKS_URL`, by default `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`. */
export function supabaseJwksUrl(issuer: string | null = supabaseIssuer()): string | null {
  const explicit = clean(process.env.CLOUD_CORE_SUPABASE_JWKS_URL)
  if (explicit) return explicit
  const projectUrl = clean(process.env.SUPABASE_URL)
  if (projectUrl) return `${withoutTrailingSlash(projectUrl)}/auth/v1/.well-known/jwks.json`
  return issuer ? `${issuer}/.well-known/jwks.json` : null
}

/** Supabase as a web identity provider, or null unless `CLOUD_CORE_SUPABASE_ISSUER` is set. */
export function supabaseProvider(): WebIdentityProvider | null {
  const issuer = supabaseIssuer()
  if (!issuer) return null
  return {
    kind: "supabase",
    sourceId: MENTRA_SOURCE_ID,
    tenantId: MENTRA_TENANT_ID,
    issuer,
    jwksUrl: supabaseJwksUrl(issuer)!,
    subjectClaim: "sub",
    directoryTenantClaim: null,
    expectedDirectoryTenantId: null,
    algorithms: [...SUPABASE_ASYMMETRIC_ALGORITHMS],
    verifiedEmailDomains: [],
    browser: null,
  }
}

function toWebProvider(provider: ConfiguredOidcProvider): WebIdentityProvider {
  return {
    kind: "oidc_provider",
    sourceId: provider.id,
    tenantId: provider.tenantId,
    issuer: provider.issuer,
    jwksUrl: provider.jwksUrl,
    subjectClaim: provider.subjectClaim,
    directoryTenantClaim: provider.directoryTenantClaim ?? null,
    expectedDirectoryTenantId: provider.expectedDirectoryTenantId ?? null,
    algorithms: provider.algorithms ?? ["RS256"],
    verifiedEmailDomains: provider.verifiedEmailDomains,
    browser: provider.browser,
  }
}

/** The deployment OIDC providers, as web identity providers. */
export function oidcProviders(): WebIdentityProvider[] {
  return configuredOidcProviders().map(toWebProvider)
}

/**
 * The identity provider behind Core's sign-in server: Supabase on hosted Core,
 * otherwise the one deployment provider with `browser` settings. Throws
 * ConfigurationError when there is neither.
 */
export function signInSource(): WebIdentityProvider {
  const supabase = supabaseProvider()
  if (supabase) return supabase
  const browser = oidcProviders().filter(provider => provider.browser)
  if (browser.length === 1) return browser[0]!
  throw new ConfigurationError("sign-in is not configured: set CLOUD_CORE_SUPABASE_ISSUER or a provider's browser settings")
}

export function findProviderBySourceId(sourceId: string): WebIdentityProvider | null {
  if (sourceId === MENTRA_SOURCE_ID) return supabaseProvider()
  return oidcProviders().find(provider => provider.sourceId === sourceId) ?? null
}

export function findProviderByIssuer(issuer: string): WebIdentityProvider | null {
  const supabase = supabaseProvider()
  if (supabase && supabase.issuer === withoutTrailingSlash(issuer)) return supabase
  return oidcProviders().find(provider => provider.issuer === issuer) ?? null
}

/**
 * Whether a sign-in source is still configured. A removed provider's people
 * lose their portal sessions, provider sessions and Core access tokens on
 * their next request.
 */
export function isSourceEnabled(tenantId: string, sourceId: string): boolean {
  // Mentra's multitenant Microsoft app (`services/microsoft`), where it is configured: its people are `entra:<tid>`
  // from any directory. A directory that disconnects ends its people's sessions there (`revokePortalSessionsForSource`).
  // Without the app, "microsoft" is free for a Private Cloud's own provider, checked like any other below
  // (`assertSigninConfiguration` refuses the clash when both are configured).
  if (sourceId === MICROSOFT_APP_SOURCE_ID && clean(process.env.CLOUD_CORE_MICROSOFT_APP_CLIENT_ID) !== "") {
    return /^entra:[0-9a-f-]{36}$/.test(tenantId)
  }
  const provider = findProviderBySourceId(sourceId)
  return provider !== null && provider.tenantId === tenantId
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password && !url.hash
  } catch {
    return false
  }
}

function isUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && !url.hash
  } catch {
    return false
  }
}

function isMentraDomain(domain: string): boolean {
  return MENTRA_EMAIL_DOMAINS.some(mentra => domain === mentra || domain.endsWith(`.${mentra}`))
}

/**
 * Refuse sign-in configuration that is incomplete or would let a source vouch
 * for people it does not own. Each error names the field. Runs at startup,
 * after migrations; `skipDatabase` skips the tenant-collision check against
 * OEMs and enterprises (for tests without a database).
 */
export async function assertSigninConfiguration(opts: {skipDatabase?: boolean} = {}): Promise<void> {
  let configured: ConfiguredOidcProvider[]
  try {
    configured = configuredOidcProviders()
  } catch (err) {
    throw new ConfigurationError(`CLOUD_CORE_OIDC_PROVIDERS: ${(err as Error).message}`)
  }
  const deployed = isDeployedEnvironment()
  const domainOwner = new Map<string, string>()
  let browserProviders = 0

  for (const provider of configured) {
    const label = `CLOUD_CORE_OIDC_PROVIDERS provider "${provider.id}"`
    if (provider.id === MICROSOFT_APP_SOURCE_ID && clean(process.env.CLOUD_CORE_MICROSOFT_APP_CLIENT_ID)) {
      throw new ConfigurationError(`${label}: the id "${MICROSOFT_APP_SOURCE_ID}" is Mentra's Microsoft app's (CLOUD_CORE_MICROSOFT_APP_CLIENT_ID)`)
    }
    if (RESERVED_TENANT_IDS.has(provider.tenantId)) {
      throw new ConfigurationError(`${label} tenantId "${provider.tenantId}" is reserved`)
    }
    const seen = new Set<string>()
    for (const domain of provider.verifiedEmailDomains) {
      if (!isCanonicalDomain(domain)) {
        throw new ConfigurationError(`${label} verifiedEmailDomains entry "${domain}" must be a lowercase domain without a trailing dot`)
      }
      if (seen.has(domain)) throw new ConfigurationError(`${label} verifiedEmailDomains lists "${domain}" twice`)
      seen.add(domain)
      if (isMentraDomain(domain)) {
        throw new ConfigurationError(`${label} verifiedEmailDomains must not list the Mentra domain "${domain}"`)
      }
      const owner = domainOwner.get(domain)
      if (owner) throw new ConfigurationError(`${label} verifiedEmailDomains "${domain}" is also listed by provider "${owner}"`)
      domainOwner.set(domain, provider.id)
    }
    const browser = provider.browser
    if (!browser) continue
    browserProviders++
    if (!browser.clientId) throw new ConfigurationError(`${label} browser.clientId is required`)
    if (!browser.displayName) throw new ConfigurationError(`${label} browser.displayName is required`)
    if (!browser.clientCertificateEnv) throw new ConfigurationError(`${label} browser.clientCertificateEnv is required`)
    const certificate = clean(process.env[browser.clientCertificateEnv])
    if (!certificate) {
      throw new ConfigurationError(`${label} browser.clientCertificateEnv names ${browser.clientCertificateEnv}, which is not set`)
    }
    try {
      loadClientCertificate({bundle: certificate}, browser.clientCertificateEnv)
    } catch (err) {
      if (err instanceof ClientCertificateError) throw new ConfigurationError(`${label} ${err.message}`)
      throw err
    }
    if (!browser.scopes.includes("openid")) throw new ConfigurationError(`${label} browser.scopes must include "openid"`)
    if (!browser.emailClaim) throw new ConfigurationError(`${label} browser.emailClaim is required`)
  }
  if (browserProviders > 1) {
    throw new ConfigurationError("CLOUD_CORE_OIDC_PROVIDERS: at most one provider may have browser settings")
  }

  const issuer = supabaseIssuer()
  if (issuer) {
    if (browserProviders > 0) {
      throw new ConfigurationError("CLOUD_CORE_SUPABASE_ISSUER and a provider's browser settings are both set; Core's sign-in server fronts one identity provider")
    }
    const jwksUrl = supabaseJwksUrl(issuer)!
    for (const [name, value] of [
      ["CLOUD_CORE_SUPABASE_ISSUER", issuer],
      ["CLOUD_CORE_SUPABASE_JWKS_URL", jwksUrl],
    ] as const) {
      if (deployed ? !isHttpsUrl(value) : !isUrl(value)) {
        throw new ConfigurationError(`${name} must be ${deployed ? "an HTTPS" : "a"} URL`)
      }
    }
  }

  for (const [name, raw] of [
    ["CLOUD_CORE_ADMIN_PORTAL_URL", process.env.CLOUD_CORE_ADMIN_PORTAL_URL],
    ["CLOUD_CORE_ENTERPRISE_PORTAL_URL", process.env.CLOUD_CORE_ENTERPRISE_PORTAL_URL],
  ] as const) {
    const value = clean(raw)
    if (value && (deployed ? !isHttpsUrl(value) : !isUrl(value))) {
      throw new ConfigurationError(`${name} must be ${deployed ? "an HTTPS" : "a"} URL`)
    }
  }

  if (!opts.skipDatabase && configured.length > 0) {
    const tenantIds = configured.map(provider => provider.tenantId)
    const [oem, enterprise] = await Promise.all([
      OemModel.findOne({tenantId: {$in: tenantIds}}, {tenantId: 1}).lean(),
      EnterpriseOrgModel.findOne({tenantId: {$in: tenantIds}}, {tenantId: 1}).lean(),
    ])
    const collision = oem?.tenantId ?? enterprise?.tenantId
    if (collision) {
      throw new ConfigurationError(`CLOUD_CORE_OIDC_PROVIDERS tenantId "${collision}" is already an ${oem ? "OEM" : "enterprise"} tenant`)
    }
  }
}
