#!/usr/bin/env bun
/**
 * Creates or reconciles Mentra's multitenant Microsoft Entra app: the one app
 * registration behind company sign-in on hosted Mentra. Every company that
 * connects approves this app once, for all its people.
 *
 * It sets, and keeps on every run:
 *   - work and school accounts of any directory (`AzureADMultipleOrgs`);
 *   - the `mentra.session` delegated scope (`api://<app id>/mentra.session`), whose
 *     access token the Mentra App exchanges with Core, in v2 token format;
 *   - the `Connect` application role. It grants no data: Core requires it in an
 *     app token for a directory before linking that directory to a workspace,
 *     because only an admin's approval grants an application permission;
 *   - `wids` in its tokens (`groupMembershipClaims` `DirectoryRole`): the
 *     person's directory roles, which Core reads to let only someone who can
 *     approve Mentra for the directory connect it;
 *   - the Mentra App's redirect URIs (MSAL, with and without the broker) and the
 *     websites' (Core's sign-in server and the Mentra Portal's connect page);
 *   - the permissions a company's admin approves at connect, all of them in
 *     `requiredResourceAccess`, which is what `/adminconsent` grants: sign-in,
 *     the directory, the people they work with and presence (Microsoft Graph), Teams calling (Azure
 *     Communication Services), the `mentra.session` scope the Mentra App asks
 *     for, and the `Connect` role. So nobody at the company sees a consent
 *     screen after the admin's approval. Never Intune's permission
 *     (`COMPANY_INTUNE_PERMISSION`): Microsoft refuses the whole approval in a
 *     directory without the Intune service, so companies that use Intune
 *     approve it on its own, from the Portal;
 *   - a certificate credential, never a client secret. With `--new-certificate`
 *     it creates one when the app has none, and writes its private key and
 *     certificate to the directory given, for the deployment's secret store.
 *
 * Run it with an admin app's client credentials for the directory that owns the
 * registration (Application.ReadWrite.All):
 *   MICROSOFT_ADMIN_TENANT_ID, MICROSOFT_ADMIN_CLIENT_ID, MICROSOFT_ADMIN_CLIENT_SECRET
 *
 *   bun deploy/azure/hosted-app/register.ts [--config hosted-app.json] [--new-certificate <dir>] [--dry-run]
 *
 * Prints the app's client ID. Prints no secret.
 */

import {execFileSync} from "node:child_process"
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"

import {COMPANY_ACS_PERMISSIONS, COMPANY_GRAPH_PERMISSIONS} from "../../../packages/protocol/src/company-sign-in"

const GRAPH = "https://graph.microsoft.com/v1.0"
const GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000"
const ACS_APP_ID = "1fd5118e-2576-4263-8130-9503064c837a"
const TAG = "mentra-hosted-company-sign-in"

// What a company's admin approves at connect, shared with Core, which records it on the directory's connection
// (`@mentra/cloud-protocol/company-sign-in`, imported by path: this script runs outside the packages).
const GRAPH_DELEGATED: readonly string[] = COMPANY_GRAPH_PERMISSIONS
const ACS_DELEGATED: readonly string[] = COMPANY_ACS_PERMISSIONS

export interface HostedAppConfig {
  displayName: string
  /** Android packages and the base64 SHA-1 of each signing certificate MSAL sees. */
  android: {package: string; signatureHashes: string[]}[]
  /** iOS bundle identifiers. */
  ios: string[]
  /** Core sign-in server origins (CLOUD_CORE_OIDC_ISSUER of each environment). */
  coreIssuers: string[]
  /** Mentra Portal origins. */
  portals: string[]
  homepage: string
  privacy: string
  terms: string
}

/** The redirect URIs of the app's platforms. */
export function redirectUris(config: HostedAppConfig): {publicClient: string[]; web: string[]} {
  const publicClient = [
    ...config.android.flatMap(app => app.signatureHashes.map(hash => `msauth://${app.package}/${encodeURIComponent(hash)}`)),
    ...config.ios.map(bundle => `msauth.${bundle}://auth`),
  ]
  const web = [
    ...config.coreIssuers.map(origin => `${trim(origin)}/interaction/callback/microsoft`),
    ...config.portals.flatMap(origin => [`${trim(origin)}/api/portal/connect/callback`, `${trim(origin)}/api/portal/connect/approved`]),
  ]
  return {publicClient: [...new Set(publicClient)].sort(), web: [...new Set(web)].sort()}
}

function trim(origin: string): string {
  const url = new URL(origin)
  if (url.protocol !== "https:" && url.hostname !== "localhost") throw new Error(`${origin} must be https`)
  return url.origin
}

interface Scope {
  id: string
  value: string
}

/** The application's manifest: everything this script owns, built from what it already has (scope and role IDs stay). */
export function desiredManifest(
  config: HostedAppConfig,
  existing: {appId: string; api?: {oauth2PermissionScopes?: Scope[]}; appRoles?: Scope[]},
  graphScopes: Scope[],
  acsScopes: Scope[],
): Record<string, unknown> {
  const sessionScopeId = existing.api?.oauth2PermissionScopes?.find(scope => scope.value === "mentra.session")?.id ?? crypto.randomUUID()
  const connectRoleId = existing.appRoles?.find(role => role.value === "Connect")?.id ?? crypto.randomUUID()
  const find = (scopes: Scope[], value: string, resource: string) => {
    const scope = scopes.find(candidate => candidate.value === value)
    if (!scope) throw new Error(`${resource} has no ${value} permission`)
    return {id: scope.id, type: "Scope"}
  }
  const uris = redirectUris(config)
  return {
    displayName: config.displayName,
    signInAudience: "AzureADMultipleOrgs",
    tags: [TAG],
    identifierUris: [`api://${existing.appId}`],
    // `wids` (directory role template IDs) in ID and access tokens: the connect page requires a role that can approve
    // Mentra for the directory. No group IDs: `DirectoryRole` adds roles alone.
    groupMembershipClaims: "DirectoryRole",
    isFallbackPublicClient: true,
    info: {marketingUrl: config.homepage, privacyStatementUrl: config.privacy, termsOfServiceUrl: config.terms},
    api: {
      requestedAccessTokenVersion: 2,
      oauth2PermissionScopes: [
        {
          id: sessionScopeId,
          value: "mentra.session",
          type: "User",
          isEnabled: true,
          adminConsentDisplayName: "Sign in to Mentra",
          adminConsentDescription: "Lets people sign in to the Mentra App and the Mentra Portal with their work account.",
          userConsentDisplayName: "Sign in to Mentra",
          userConsentDescription: "Lets you sign in to the Mentra App and the Mentra Portal with your work account.",
        },
      ],
    },
    appRoles: [
      {
        id: connectRoleId,
        value: "Connect",
        allowedMemberTypes: ["Application"],
        isEnabled: true,
        displayName: "Connect this organization to Mentra",
        description: "Lets Mentra link this directory to a Mentra workspace. Grants no access to the directory's data.",
      },
    ],
    optionalClaims: {
      // `xms_edov`: whether the directory verified the email's domain. Core trusts the email only when it's true.
      idToken: [{name: "email", essential: false}, {name: "xms_edov", essential: false}],
      // `auth_time`: when the person last actually signed in, so Core can tell a new sign-in, which a company
      // account's deletion needs, from a silent renewal.
      accessToken: [{name: "email", essential: false}, {name: "xms_edov", essential: false}, {name: "auth_time", essential: false}],
    },
    publicClient: {redirectUris: uris.publicClient},
    web: {redirectUris: uris.web, implicitGrantSettings: {enableIdTokenIssuance: false, enableAccessTokenIssuance: false}},
    requiredResourceAccess: [
      {resourceAppId: GRAPH_APP_ID, resourceAccess: GRAPH_DELEGATED.map(value => find(graphScopes, value, "Microsoft Graph"))},
      {resourceAppId: ACS_APP_ID, resourceAccess: ACS_DELEGATED.map(value => find(acsScopes, value, "Azure Communication Services"))},
      // Mentra's own API: the phone's session scope for everyone, and the Connect role for Core's app token.
      {
        resourceAppId: existing.appId,
        resourceAccess: [
          {id: sessionScopeId, type: "Scope"},
          {id: connectRoleId, type: "Role"},
        ],
      },
    ],
  }
}

// --- Graph ------------------------------------------------------------------------------

async function adminToken(): Promise<string> {
  const tenant = required("MICROSOFT_ADMIN_TENANT_ID")
  const body = new URLSearchParams({
    client_id: required("MICROSOFT_ADMIN_CLIENT_ID"),
    client_secret: required("MICROSOFT_ADMIN_CLIENT_SECRET"),
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  })
  const response = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {method: "POST", body})
  const json = (await response.json()) as {access_token?: string; error?: string}
  if (!json.access_token) throw new Error(`could not get a Graph token: ${json.error ?? response.status}`)
  return json.access_token
}

function required(name: string): string {
  const value = (process.env[name] ?? "").trim()
  if (!value) throw new Error(`${name} is not set`)
  return value
}

class Graph {
  constructor(private token: string) {}

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${GRAPH}${path}`, {
        method,
        headers: {authorization: `Bearer ${this.token}`, "content-type": "application/json"},
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      if (response.status === 204) return undefined as T
      const text = await response.text()
      // A new object can take a few seconds to replicate across Graph.
      if ((response.status === 404 || response.status === 400) && attempt < 5 && /does not exist|not found|Resource '.*' does not exist/i.test(text)) {
        await new Promise(resolve => setTimeout(resolve, 3000 * (attempt + 1)))
        continue
      }
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`)
      return (text ? JSON.parse(text) : undefined) as T
    }
  }

  async servicePrincipal(appId: string): Promise<{id: string; oauth2PermissionScopes: Scope[]}> {
    const found = await this.call<{value: {id: string; oauth2PermissionScopes: Scope[]}[]}>(
      "GET",
      `/servicePrincipals?$filter=appId eq '${appId}'&$select=id,oauth2PermissionScopes`,
    )
    if (found.value[0]) return found.value[0]
    return this.call("POST", "/servicePrincipals", {appId})
  }
}

// --- certificate ------------------------------------------------------------------------

/** A new self-signed certificate (RSA 2048, two years), with its private key. */
function newCertificate(displayName: string): {certificatePem: string; privateKeyPem: string; der: Buffer} {
  const dir = mkdtempSync(join(tmpdir(), "mentra-app-cert-"))
  try {
    const key = join(dir, "key.pem")
    const cert = join(dir, "cert.pem")
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "730",
      "-subj", `/CN=${displayName}`, "-keyout", key, "-out", cert,
    ], {stdio: "ignore"})
    const certificatePem = readFileSync(cert, "utf8")
    const privateKeyPem = readFileSync(key, "utf8")
    const der = Buffer.from(certificatePem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64")
    return {certificatePem, privateKeyPem, der}
  } finally {
    rmSync(dir, {recursive: true, force: true})
  }
}

// --- main -------------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const option = (name: string) => {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : undefined
  }
  const configPath = option("--config") ?? join(import.meta.dir, "hosted-app.json")
  const certificateDir = option("--new-certificate")
  const dryRun = args.includes("--dry-run")
  const config = JSON.parse(readFileSync(configPath, "utf8")) as HostedAppConfig

  const graph = new Graph(await adminToken())
  const apps = await graph.call<{value: {id: string; appId: string; api?: {oauth2PermissionScopes?: Scope[]}; appRoles?: Scope[]; keyCredentials?: unknown[]}[]}>(
    "GET",
    `/applications?$filter=tags/any(t:t eq '${TAG}')&$select=id,appId,api,appRoles,keyCredentials,passwordCredentials`,
  )
  if (apps.value.length > 1) throw new Error(`more than one application is tagged ${TAG}`)
  let app = apps.value[0]
  if (!app) {
    if (dryRun) {
      console.log("would create the application")
      return
    }
    app = await graph.call("POST", "/applications", {displayName: config.displayName, signInAudience: "AzureADMultipleOrgs", tags: [TAG]})
    console.log("created the application")
  }

  const graphSp = await graph.servicePrincipal(GRAPH_APP_ID)
  const acsSp = await graph.servicePrincipal(ACS_APP_ID)
  const manifest = desiredManifest(config, app!, graphSp.oauth2PermissionScopes, acsSp.oauth2PermissionScopes)
  if (dryRun) {
    console.log(JSON.stringify(manifest, null, 2))
    return
  }

  // The app's own scope and role must exist before `requiredResourceAccess` can name them: a new app gets them first.
  const hasOwn =
    app!.api?.oauth2PermissionScopes?.some(scope => scope.value === "mentra.session") && app!.appRoles?.some(role => role.value === "Connect")
  if (!hasOwn) {
    const access = manifest.requiredResourceAccess as Array<{resourceAppId: string}>
    await graph.call("PATCH", `/applications/${app!.id}`, {...manifest, requiredResourceAccess: access.filter(entry => entry.resourceAppId !== app!.appId)})
  }
  // A scope or role whose id is reused must be disabled before it changes; ours keep their ids, so one PATCH does it.
  await graph.call("PATCH", `/applications/${app!.id}`, manifest)
  await graph.servicePrincipal(app!.appId)

  const passwords = await graph.call<{passwordCredentials: {keyId: string}[]}>("GET", `/applications/${app!.id}?$select=passwordCredentials`)
  for (const secret of passwords.passwordCredentials) {
    await graph.call("POST", `/applications/${app!.id}/removePassword`, {keyId: secret.keyId})
    console.log("removed a client secret")
  }

  if (certificateDir) {
    if ((app!.keyCredentials ?? []).length > 0) {
      throw new Error("the application already has a certificate; rotate it in Entra, uploading the next one before removing the current one")
    }
    const certificate = newCertificate(config.displayName)
    await graph.call("PATCH", `/applications/${app!.id}`, {
      keyCredentials: [{type: "AsymmetricX509Cert", usage: "Verify", key: certificate.der.toString("base64"), displayName: `CN=${config.displayName}`}],
    })
    writeFileSync(join(certificateDir, "certificate.pem"), certificate.certificatePem, {mode: 0o600})
    writeFileSync(join(certificateDir, "private-key.pem"), certificate.privateKeyPem, {mode: 0o600})
    console.log(`added a certificate; wrote certificate.pem and private-key.pem to ${certificateDir}`)
  }

  console.log(`client ID: ${app!.appId}`)
}

if (import.meta.main) {
  main().catch(err => {
    console.error((err as Error).message)
    process.exit(1)
  })
}
