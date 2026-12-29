/**
 * @fileoverview "Work email" → the company to sign in with: one answer for the
 * Mentra App's company screen, the sign-in website and the Portal.
 *
 * `findCompany` refuses personal email providers, asks Microsoft which
 * directory the domain is in (`discovery.ts`, cached) and reads from Core's
 * database whether that directory has connected. See `discovery.ts` for the
 * answers. A connected company is named by its workspace; for one that
 * hasn't connected, the answer carries the Portal's connect link to send to
 * IT, and for the admin the start of Microsoft's sign-in to connect it.
 *
 * `findCompanyToConnect` is the same question from the Portal's connect page,
 * where the person came to connect the company rather than to sign in. For one
 * that has connected already it answers what this browser can do about it:
 * open the workspace, when its Portal account is a member, or sign in with the
 * work email. Anyone can type any email there, so the workspace is named to
 * its members only. A company whose directory no longer approves Mentra is
 * `not_approved`: its admin connects it again from there, which is the only way
 * back for an Owner who signs in with Microsoft and nothing else.
 */

import type {CompanyDiscovery} from "@mentra/cloud-protocol/company-sign-in"

import type {CompanyConnectionRow} from "../../models/company-connection.model"
import {WorkspaceModel} from "../../models/workspace.model"
import {IdentityProviderUnavailableError} from "../signin/idp-tokens"
import {portalSite} from "../signin/portal-signin.service"
import {actingRole} from "../workspaces/workspace.service"
import {microsoftAppConfigured} from "./app"
import {directoryApproval} from "./connect.service"
import {connectedDirectory} from "./connection.service"
import {emailDomain, isPersonalDomain, lookUpDomain} from "./discovery"

/** The answer, shared with the Mentra App through the protocol package. */
export type FoundCompany = CompanyDiscovery

/** The Portal's connect page, or null when this Core has no Portal. It is a link to send on, so it names nobody. */
export function connectUrl(): string | null {
  const site = portalSite("portal")
  return site && new URL("/connect", site.origin).href
}

/**
 * For someone who just gave this address and connects the company themselves: straight to Microsoft's sign-in with it
 * (`GET /api/portal/connect/start`), which comes back to the connect page. Null when this Core has no Portal.
 */
export function connectStartUrl(email: string | null): string | null {
  const site = portalSite("portal")
  if (!site) return null
  const url = new URL("/api/portal/connect/start", site.origin)
  if (email) url.searchParams.set("email", email)
  return url.href
}

export async function findCompany(rawEmail: unknown): Promise<FoundCompany> {
  return (await lookUpCompany(rawEmail)).found
}

/** The answer, with the connection behind a `connected` one. */
async function lookUpCompany(rawEmail: unknown): Promise<{found: FoundCompany; connection?: CompanyConnectionRow}> {
  if (!microsoftAppConfigured()) return {found: {result: "not_offered"}}
  const domain = emailDomain(rawEmail)
  if (!domain) return {found: {result: "invalid_email"}}
  if (isPersonalDomain(domain)) return {found: {result: "personal", domain}}
  const lookup = await lookUpDomain(domain)
  switch (lookup.kind) {
    case "personal":
    case "unsupported_cloud":
    case "not_found":
    case "unavailable":
      return {found: {result: lookup.kind, domain}}
    case "directory": {
      const connection = await connectedDirectory(lookup.tid)
      const workspace = connection && (await WorkspaceModel.findOne({workspaceId: connection.workspaceId, status: "active"}, {name: 1}).lean())
      if (!connection || !workspace) {
        const email = String(rawEmail).trim().toLowerCase()
        return {found: {result: "not_connected", domain, connectUrl: connectUrl(), connectStartUrl: connectStartUrl(email)}}
      }
      return {found: {result: "connected", domain, organizationName: workspace.name, signIn: "microsoft"}, connection}
    }
  }
}

/** The Portal account this browser is signed in to, as the connect page shows it to the person themselves. */
export interface PortalAccount {
  email: string | null
}

/** The person behind a Portal session; null for a signed-out browser. */
export type PortalPerson = {mentraUserId: string; email: string | null} | null

export type CompanyToConnect =
  | Exclude<FoundCompany, {result: "connected"}>
  | {result: "not_approved"; domain: string}
  | {
      result: "connected"
      domain: string
      /** The company's workspace, when the Portal account is a member of it; never otherwise. */
      workspace: {workspaceId: string; name: string} | null
      portalAccount: PortalAccount | null
    }

export async function findCompanyToConnect(rawEmail: unknown, person: PortalPerson): Promise<CompanyToConnect> {
  const {found, connection} = await lookUpCompany(rawEmail)
  if (found.result !== "connected" || !connection) return found as Exclude<FoundCompany, {result: "connected"}>
  if (!(await stillApproved(connection.tid))) return {result: "not_approved", domain: found.domain}
  const {workspaceId} = connection
  return {
    result: "connected",
    domain: found.domain,
    workspace: (await isMember(person, workspaceId)) ? {workspaceId, name: found.organizationName} : null,
    portalAccount: person && {email: person.email},
  }
}

/** Whether `person` acts in the workspace as a member of it. An Organization Admin who isn't one doesn't count. */
export async function isMember(person: PortalPerson, workspaceId: string): Promise<boolean> {
  if (!person) return false
  const actor = {kind: "user" as const, mentraUserId: person.mentraUserId, email: person.email, emailVerified: false, isOrganizationAdmin: false}
  return (await actingRole(null, actor, workspaceId)) !== null
}

/** Whether the directory still approves Mentra. Yes when Microsoft can't be asked: signing in will tell. */
async function stillApproved(tid: string): Promise<boolean> {
  try {
    return (await directoryApproval(tid)).approved
  } catch (err) {
    if (err instanceof IdentityProviderUnavailableError) return true
    throw err
  }
}
