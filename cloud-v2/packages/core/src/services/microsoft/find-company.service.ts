/**
 * @fileoverview "Work email" → the company to sign in with: one answer for the
 * Mentra App's company screen, the sign-in website and the Portal.
 *
 * `findCompany` refuses personal email providers, asks Microsoft which
 * directory the domain is in (`discovery.ts`, cached) and reads from Core's
 * database whether that directory has connected. See `discovery.ts` for the
 * answers. A connected company is named by its workspace; for one that
 * hasn't connected, the answer carries the Portal's connect link to send to
 * IT (and for the admin to open).
 */

import {WorkspaceModel} from "../../models/workspace.model"
import {portalSite} from "../signin/portal-signin.service"
import {microsoftAppConfigured} from "./app"
import {connectedDirectory} from "./connection.service"
import {emailDomain, isPersonalDomain, lookUpDomain} from "./discovery"

export type FoundCompany =
  | {result: "connected"; domain: string; organizationName: string; signIn: "microsoft"}
  | {result: "not_connected"; domain: string; connectUrl: string | null}
  | {result: "personal"; domain: string}
  | {result: "unsupported_cloud"; domain: string}
  | {result: "not_found"; domain: string}
  | {result: "unavailable"; domain: string}
  | {result: "invalid_email"}
  | {result: "not_offered"}

/** The Portal's connect page for this address, or null when this Core has no Portal. */
export function connectUrl(email: string | null): string | null {
  const site = portalSite("portal")
  if (!site) return null
  const url = new URL("/connect", site.origin)
  if (email) url.searchParams.set("email", email)
  return url.href
}

export async function findCompany(rawEmail: unknown): Promise<FoundCompany> {
  if (!microsoftAppConfigured()) return {result: "not_offered"}
  const domain = emailDomain(rawEmail)
  if (!domain) return {result: "invalid_email"}
  if (isPersonalDomain(domain)) return {result: "personal", domain}
  const lookup = await lookUpDomain(domain)
  switch (lookup.kind) {
    case "personal":
    case "unsupported_cloud":
    case "not_found":
    case "unavailable":
      return {result: lookup.kind, domain}
    case "directory": {
      const connection = await connectedDirectory(lookup.tid)
      if (!connection) return {result: "not_connected", domain, connectUrl: connectUrl(String(rawEmail).trim().toLowerCase())}
      const workspace = await WorkspaceModel.findOne({workspaceId: connection.workspaceId, status: "active"}, {name: 1}).lean()
      if (!workspace) return {result: "not_connected", domain, connectUrl: connectUrl(String(rawEmail).trim().toLowerCase())}
      return {result: "connected", domain, organizationName: workspace.name, signIn: "microsoft"}
    }
  }
}
