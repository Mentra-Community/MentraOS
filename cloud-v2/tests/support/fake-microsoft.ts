/**
 * @fileoverview A fake of Microsoft's sign-in service, for Mentra's
 * multitenant Microsoft app (company sign-in) tests.
 *
 * It intercepts `fetch` to `https://login.microsoftonline.com` in this process
 * and answers what Core asks for:
 *   - the public lookup `/<domain>/v2.0/.well-known/openid-configuration`
 *     (a directory, AADSTS90002 "not found", or a US Government issuer);
 *   - the common key set `/common/discovery/v2.0/keys`;
 *   - the token endpoint `/<tenant>/oauth2/v2.0/token`, which accepts only
 *     a client assertion (`private_key_jwt`) signed with the app's
 *     certificate, named by `x5t`, for that endpoint: client credentials
 *     (an app token as Microsoft issues one for an app's own API with
 *     `requestedAccessTokenVersion: 2`: `aud` the client ID, `azp` the app,
 *     `iss` the directory's v2.0 issuer, and `roles` holding `Connect` once an
 *     admin approved the directory) and authorization codes (an ID token with the sign-in's
 *     nonce, after S256 PKCE, and the person's directory roles in `wids`).
 * `signIn` plays the person at Microsoft's sign-in page and `adminConsent` the
 * admin at its approval pages (`/adminconsent`, for all the registration lists,
 * and `/v2.0/adminconsent`, for the `scope` asked for, refused with AADSTS650052
 * in a directory without the service); both answer the redirect back. As Microsoft
 * did on Mentra's own directory (Dec 22), `/adminconsent` drops the Intune
 * approval, and Intune's leaves the others alone. `silentSignIn` answers a
 * `prompt=none` sign-in for the Intune permission. `sessionToken`
 * mints the phone's access token for `mentra.session`, and `teamsToken` its
 * token for Azure Communication Services' Teams scopes. A person without
 * `email` gets tokens with no `email` claim, as an account with no mailbox does.
 * An `email` with `edov: false` is one the directory set on a domain it hasn't
 * verified.
 *
 * `acs` fakes the ACS identity service Runtime calls (`AcsIdentityClient`):
 * `getTokenForTeamsUser` checks the Microsoft token as ACS does (Microsoft's
 * signature, ACS's audience, issued to the app and the person Runtime names,
 * and the directory still approving Mentra's app), then answers Microsoft's
 * missing-license error for a person in `teamsUnlicensed`.
 */

import {createHash, randomBytes, randomUUID, X509Certificate} from "node:crypto"

import * as jose from "jose"

import {makeTestCertificate} from "../../packages/shared/src/test-certificate"

export const LOGIN = "https://login.microsoftonline.com"
/** Azure Communication Services' resource, the audience of a Teams token for it. */
export const ACS_RESOURCE = "https://auth.msft.communication.azure.com"

/** Intune's one permission, as `/v2.0/adminconsent` is asked for it. */
export const INTUNE_SCOPE = "0a5f63c0-b750-4f38-a71c-4fc0d58b89e2/DeviceManagementManagedApps.ReadWrite"

export interface MsPerson {
  tid: string
  oid?: string
  name?: string
  /**
   * `email`. Leave it out for an account with no mailbox (`mail` empty in Entra): Microsoft then sends no `email`
   * claim, and no `xms_edov` either, only the sign-in name (`username`).
   */
  email?: string
  /** `xms_edov`: the email's domain is verified in the directory. Default true when there is an email. */
  edov?: boolean
  /** `preferred_username`, the sign-in name (the UPN). Defaults to the email, or `person@example.com`. */
  username?: string
  /** `wids`: template IDs of the person's active directory roles (the app asks for `DirectoryRole`). None by default. */
  roles?: string[]
  /** Claims that override the token's. */
  claims?: Record<string, unknown>
}

export interface FakeMicrosoft {
  clientId: string
  /** PEM certificate and PKCS#8 private key of the app's credential, for Core's environment. */
  certificatePem: string
  privateKeyPem: string
  /** Domain → directory ID, "not_found", "gov" or "error" (a 503). */
  domains: Map<string, string>
  /** Directories whose admin approved Mentra: their app tokens carry `Connect`. */
  approved: Set<string>
  /**
   * Directories whose approval Microsoft's token service doesn't show yet: their app tokens lack `Connect`, though the
   * admin approved. Remove one to let Microsoft catch up.
   */
  approvalLagging: Set<string>
  /** Directories where Mentra's app exists without an admin's approval (someone consented for themselves). */
  userConsented: Set<string>
  /** Directories without Azure Communication Services: Microsoft refuses their `/adminconsent` with AADSTS650052. */
  withoutAcs: Set<string>
  /** Directories with Microsoft Intune: they have its Mobile Application Management service. */
  intune: Set<string>
  /** Directories whose admin approved the Intune permission. */
  intuneApproved: Set<string>
  /** Directories where Microsoft keeps the Intune approval through a new `/adminconsent`. */
  keepsIntune: Set<string>
  /** Every lookup Microsoft answered (domains). */
  lookups: string[]
  /** Every token request: its tenant, grant and whether its client assertion was valid. */
  tokenRequests: Array<{tenant: string; grantType: string; assertionValid: boolean}>
  /** Play the person at Microsoft's sign-in page for `authorizeUrl`: the redirect back with a code. */
  signIn(authorizeUrl: string | URL, person: MsPerson): URL
  /** Play an admin at `/adminconsent`: `approve` grants Mentra for the directory. The redirect back. */
  adminConsent(consentUrl: string | URL, opts: {approve: boolean; error?: string}): URL
  /**
   * Microsoft's answer, without a page, to a `prompt=none` sign-in for the Intune permission: a code when the directory
   * approved it, else `consent_required`. `error` is another answer it can give (`interaction_required`...).
   */
  silentSignIn(authorizeUrl: string | URL, opts?: {error?: string}): URL
  /** The phone's access token for Mentra's session scope. */
  sessionToken(person: MsPerson, overrides?: Record<string, unknown>): Promise<string>
  /** The phone's access token for ACS's Teams scopes (`Teams.ManageCalls`, `Teams.ManageChats`). */
  teamsToken(person: MsPerson, overrides?: Record<string, unknown>): Promise<string>
  /** People (`oid`) with no Teams license: ACS refuses them with `UserLicenseNotPresentForbidden`. */
  teamsUnlicensed: Set<string>
  /** Every Teams-user exchange ACS was asked for, and whether it gave a token. */
  acsExchanges: Array<{clientId: string; userObjectId: string; issued: boolean}>
  /** The ACS identity service, as Runtime's `AcsIdentityClient`. */
  acs: {
    getTokenForTeamsUser(input: {teamsUserAadToken: string; clientId: string; userObjectId: string}): Promise<{token: string; expiresOn: Date}>
    createUserAndToken(scopes: string[], options: {tokenExpiresInMinutes: number}): Promise<{token: string; expiresOn: Date; user: {communicationUserId: string}}>
  }
  /** An ID token, signed with Microsoft's key, with any claims. */
  idToken(person: MsPerson, claims?: Record<string, unknown>): Promise<string>
  restore(): void
}

export async function installFakeMicrosoft(opts: {clientId?: string} = {}): Promise<FakeMicrosoft> {
  const clientId = opts.clientId ?? randomUUID()
  const {certificatePem, privateKeyPem} = makeTestCertificate()
  const certificate = new X509Certificate(certificatePem)
  const appPublicKey = await jose.importX509(certificatePem, "RS256")
  const x5t = Buffer.from(certificate.fingerprint.replace(/:/g, ""), "hex").toString("base64url")

  // Microsoft's own signing key.
  const signing = await jose.generateKeyPair("RS256", {extractable: true})
  const kid = randomBytes(8).toString("hex")
  const jwk = {...(await jose.exportJWK(signing.publicKey)), kid, use: "sig", alg: "RS256"}

  const codes = new Map<string, {person: MsPerson; nonce: string; challenge: string; redirectUri: string}>()
  const seenAssertions = new Set<string>()

  const fake: FakeMicrosoft = {
    clientId,
    certificatePem,
    privateKeyPem,
    domains: new Map(),
    approved: new Set(),
    approvalLagging: new Set(),
    userConsented: new Set(),
    withoutAcs: new Set(),
    intune: new Set(),
    intuneApproved: new Set(),
    keepsIntune: new Set(),
    lookups: [],
    tokenRequests: [],
    signIn(authorizeUrl, person) {
      const url = new URL(authorizeUrl)
      if (url.searchParams.get("client_id") !== clientId) throw new Error("unknown client")
      if (url.searchParams.get("code_challenge_method") !== "S256") throw new Error("PKCE required")
      const code = randomBytes(16).toString("hex")
      const redirectUri = url.searchParams.get("redirect_uri")!
      codes.set(code, {person, nonce: url.searchParams.get("nonce")!, challenge: url.searchParams.get("code_challenge")!, redirectUri})
      const back = new URL(redirectUri)
      back.searchParams.set("code", code)
      back.searchParams.set("state", url.searchParams.get("state")!)
      return back
    },
    adminConsent(consentUrl, {approve, error}) {
      const url = new URL(consentUrl)
      const tid = url.pathname.split("/")[1]!
      const back = new URL(url.searchParams.get("redirect_uri")!)
      back.searchParams.set("state", url.searchParams.get("state")!)
      if (url.pathname.endsWith("/v2.0/adminconsent")) {
        if (url.searchParams.get("scope") !== INTUNE_SCOPE) throw new Error("unknown scope")
        // Microsoft's v2.0 answers say `admin_consent=True` with an error too.
        back.searchParams.set("admin_consent", "True")
        if (!fake.intune.has(tid)) {
          back.searchParams.set("error", "invalid_client")
          back.searchParams.set("error_description", `AADSTS650052: The app is trying to access a service '0a5f63c0-b750-4f38-a71c-4fc0d58b89e2'(Microsoft Mobile Application Management) that your organization '${tid}' lacks a service principal for.`)
        } else if (!approve) {
          back.searchParams.set("error", error ?? "access_denied")
          back.searchParams.set("error_description", "AADSTS65004: User declined to consent to access the app.")
        } else {
          fake.intuneApproved.add(tid)
          back.searchParams.set("tenant", tid)
          back.searchParams.set("scope", INTUNE_SCOPE)
        }
        return back
      }
      if (fake.withoutAcs.has(tid)) {
        back.searchParams.set("error", "invalid_client")
        back.searchParams.set("error_description", `AADSTS650052: The app is trying to access a service '1fd5118e-2576-4263-8130-9503064c837a'(Azure Communication Services) that your organization '${tid}' lacks a service principal for.`)
      } else if (approve) {
        fake.approved.add(tid)
        if (!fake.keepsIntune.has(tid)) fake.intuneApproved.delete(tid)
        back.searchParams.set("admin_consent", "True")
        back.searchParams.set("tenant", tid)
      } else {
        back.searchParams.set("error", error ?? "access_denied")
        back.searchParams.set("error_description", "AADSTS65004: User declined to consent to access the app.")
      }
      return back
    },
    silentSignIn(authorizeUrl, {error} = {}) {
      const url = new URL(authorizeUrl)
      const [, tid, ...endpoint] = url.pathname.split("/")
      if (endpoint.join("/") !== "oauth2/v2.0/authorize" || url.searchParams.get("prompt") !== "none") throw new Error("not a silent sign-in")
      if (url.searchParams.get("client_id") !== clientId) throw new Error("unknown client")
      if (url.searchParams.get("scope") !== INTUNE_SCOPE) throw new Error("unknown scope")
      const back = new URL(url.searchParams.get("redirect_uri")!)
      back.searchParams.set("state", url.searchParams.get("state")!)
      if (error) {
        back.searchParams.set("error", error)
      } else if (fake.intuneApproved.has(tid!)) {
        back.searchParams.set("code", randomBytes(16).toString("hex"))
      } else {
        back.searchParams.set("error", "consent_required")
        back.searchParams.set("error_description", "AADSTS65001: The user or administrator has not consented to use the application.")
      }
      return back
    },
    async sessionToken(person, overrides = {}) {
      // Mentra's app registration asks for `auth_time`: a fresh sign-in unless set (or `undefined`, for none).
      const iat = typeof overrides.iat === "number" ? overrides.iat : Math.floor(Date.now() / 1000)
      return sign(person, {aud: clientId, azp: clientId, scp: "mentra.session", ver: "2.0", auth_time: iat, ...overrides})
    },
    async idToken(person, claims = {}) {
      return sign(person, {aud: clientId, ver: "2.0", ...claims})
    },
    async teamsToken(person, overrides = {}) {
      return sign(person, {aud: ACS_RESOURCE, azp: clientId, appid: clientId, scp: "Teams.ManageCalls Teams.ManageChats", ver: "2.0", ...overrides})
    },
    teamsUnlicensed: new Set(),
    acsExchanges: [],
    acs: {
      async getTokenForTeamsUser({teamsUserAadToken, clientId: expectedClient, userObjectId}) {
        const refuse = (statusCode: number, code: string) => {
          fake.acsExchanges.push({clientId: expectedClient, userObjectId, issued: false})
          // Like Azure's errors, the request (and the bearer) rides along: Runtime must never forward it.
          return Object.assign(new Error(code), {statusCode, code, request: {body: teamsUserAadToken}})
        }
        let claims: jose.JWTPayload
        try {
          ;({payload: claims} = await jose.jwtVerify(teamsUserAadToken, signing.publicKey, {audience: ACS_RESOURCE, algorithms: ["RS256"]}))
        } catch {
          throw refuse(401, "InvalidAccessToken")
        }
        if (claims.appid !== expectedClient && claims.azp !== expectedClient) throw refuse(400, "AppIdMismatch")
        if (claims.oid !== userObjectId) throw refuse(400, "UserObjectIdMismatch")
        if (!fake.approved.has(String(claims.tid))) throw refuse(403, "ConsentRequired")
        if (fake.teamsUnlicensed.has(userObjectId)) throw refuse(403, "UserLicenseNotPresentForbidden")
        fake.acsExchanges.push({clientId: expectedClient, userObjectId, issued: true})
        return {token: `acs-teams-user:${claims.tid}:${userObjectId}`, expiresOn: new Date(Date.now() + 3600_000)}
      },
      async createUserAndToken() {
        const user = `8:acs:${randomUUID()}`
        return {token: `acs-guest:${user}`, expiresOn: new Date(Date.now() + 3600_000), user: {communicationUserId: user}}
      },
    },
    restore() {
      globalThis.fetch = inner
    },
  }

  async function sign(person: MsPerson, claims: Record<string, unknown>): Promise<string> {
    const now = Math.floor(Date.now() / 1000)
    // `iat` and `exp` can be set (a cached or long-lived token); an hour from now otherwise.
    const iat = typeof claims.iat === "number" ? claims.iat : now
    const exp = typeof claims.exp === "number" ? claims.exp : iat + 3600
    return new jose.SignJWT({
      tid: person.tid,
      oid: person.oid ?? randomUUID(),
      name: person.name ?? "Test Person",
      ...(person.email ? {email: person.email} : {}),
      ...(person.email && person.edov !== false ? {xms_edov: true} : {}),
      preferred_username: person.username ?? person.email ?? "person@example.com",
      ...(person.roles?.length ? {wids: person.roles} : {}),
      uti: randomBytes(8).toString("base64url"),
      ...claims,
      ...person.claims,
    })
      .setProtectedHeader({alg: "RS256", kid, typ: "JWT"})
      .setIssuer(`${LOGIN}/${person.tid}/v2.0`)
      .setIssuedAt(iat)
      .setNotBefore(iat)
      .setExpirationTime(exp)
      .sign(signing.privateKey)
  }

  async function assertionValid(assertion: string | null, tenant: string): Promise<boolean> {
    if (!assertion || seenAssertions.has(assertion)) return false
    try {
      const header = jose.decodeProtectedHeader(assertion)
      if (header.x5t !== x5t) return false
      await jose.jwtVerify(assertion, appPublicKey, {
        issuer: clientId,
        subject: clientId,
        audience: `${LOGIN}/${tenant}/oauth2/v2.0/token`,
        algorithms: ["RS256"],
      })
      seenAssertions.add(assertion)
      return true
    } catch {
      return false
    }
  }

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}})

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parts = url.pathname.split("/").filter(Boolean)
    if (request.method === "GET" && url.pathname === "/common/discovery/v2.0/keys") return json(200, {keys: [jwk]})
    if (request.method === "GET" && parts[1] === "v2.0" && parts[2] === ".well-known") {
      const domain = decodeURIComponent(parts[0]!)
      fake.lookups.push(domain)
      const answer = fake.domains.get(domain) ?? "not_found"
      if (answer === "error") return json(503, {})
      if (answer === "not_found") {
        return json(400, {error: "invalid_tenant", error_description: `AADSTS90002: Tenant '${domain}' not found.`, error_codes: [90002]})
      }
      if (answer === "gov") return json(200, {issuer: `https://login.microsoftonline.us/${randomUUID()}/v2.0`, tenant_region_scope: "USGov"})
      return json(200, {issuer: `${LOGIN}/${answer}/v2.0`, tenant_region_scope: "NA", cloud_instance_name: "microsoftonline.com"})
    }
    if (request.method === "POST" && parts[1] === "oauth2" && parts[3] === "token") {
      const tenant = decodeURIComponent(parts[0]!)
      const form = new URLSearchParams(await request.text())
      const grantType = form.get("grant_type") ?? ""
      const valid =
        form.get("client_id") === clientId &&
        form.get("client_assertion_type") === "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" &&
        !form.has("client_secret") &&
        (await assertionValid(form.get("client_assertion"), tenant))
      fake.tokenRequests.push({tenant, grantType, assertionValid: valid})
      if (!valid) return json(401, {error: "invalid_client", error_codes: [7000215]})
      if (grantType === "client_credentials") {
        if (form.get("scope") !== `api://${clientId}/.default`) return json(400, {error: "invalid_scope", error_codes: [70011]})
        if (!fake.approved.has(tenant) && !fake.userConsented.has(tenant)) {
          return json(400, {error: "unauthorized_client", error_description: "AADSTS700016: Application not found in the directory", error_codes: [700016]})
        }
        const now = Math.floor(Date.now() / 1000)
        const approved = fake.approved.has(tenant) && !fake.approvalLagging.has(tenant)
        const token = await new jose.SignJWT({tid: tenant, roles: approved ? ["Connect"] : undefined, azp: clientId, azpacr: "2", ver: "2.0"})
          .setProtectedHeader({alg: "RS256", kid})
          .setIssuer(`${LOGIN}/${tenant}/v2.0`)
          .setAudience(clientId)
          .setIssuedAt(now)
          .setExpirationTime(now + 3600)
          .sign(signing.privateKey)
        return json(200, {token_type: "Bearer", expires_in: 3599, access_token: token})
      }
      if (grantType === "authorization_code") {
        const code = codes.get(form.get("code") ?? "")
        codes.delete(form.get("code") ?? "")
        if (!code || tenant !== "organizations") return json(400, {error: "invalid_grant", error_codes: [70008]})
        const verifier = form.get("code_verifier") ?? ""
        if (createHash("sha256").update(verifier).digest("base64url") !== code.challenge) return json(400, {error: "invalid_grant", error_codes: [501481]})
        if (form.get("redirect_uri") !== code.redirectUri) return json(400, {error: "invalid_grant", error_codes: [50011]})
        return json(200, {token_type: "Bearer", id_token: await fake.idToken(code.person, {nonce: code.nonce}), access_token: "graph-token"})
      }
      return json(400, {error: "unsupported_grant_type"})
    }
    return json(404, {error: "not_found"})
  }

  const inner = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    if (new URL(request.url).origin === LOGIN) return handle(request)
    return inner(input as RequestInfo, init)
  }) as typeof fetch
  return fake
}
