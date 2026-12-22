/**
 * @fileoverview A workspace's "Company sign-in" settings, mounted at
 * `/api/portal/company-sign-in`, behind the Portal's sign-in.
 *
 *   GET /:workspaceId   the connected directories, whether Mentra is still
 *                       approved in each, and "Require Microsoft sign-in"
 *                       (`workspace.settings.manage`: Admins and Owners)
 *   PUT /:workspaceId   `{requireMicrosoftSignIn: boolean}` (Owners:
 *                       `workspace.memberPolicy.manage`); answers as GET does
 *   DELETE /:workspaceId/directories/:directoryId
 *                       disconnect the directory (Owners:
 *                       `workspace.memberPolicy.manage`); answers as GET does,
 *                       404 when it isn't connected to the workspace
 *   POST /:workspaceId/directories/:directoryId/intune
 *                       approve Intune app protection for the directory
 *                       (Owners: `workspace.memberPolicy.manage`):
 *                       `{approvalUrl}`, Microsoft's admin approval page, with
 *                       the attempt's cookie. Microsoft answers at
 *                       `/api/portal/connect/approved`. 404 where this Core
 *                       doesn't offer it (`intuneApprovalOffered`)
 *
 * Connecting and reconnecting go through the connect page
 * (`/api/portal/connect/start?workspaceId=`), after a disconnect too.
 */

import {Hono} from "hono"

import {microsoftAppConfigured} from "../../services/microsoft/app"
import {companySignInStatus, disconnectDirectory, setRequireMicrosoftSignIn, type CompanySignInStatus} from "../../services/microsoft/company-sign-in.service"
import {connectRedirects} from "../../services/microsoft/connect.service"
import {connectUrl} from "../../services/microsoft/find-company.service"
import {intuneApprovalOffered, startIntuneApproval} from "../../services/microsoft/intune-approval.service"
import {portalSite} from "../../services/signin/portal-signin.service"
import type {AppEnv} from "../../types/hono.types"
import {requireWorkspaceCapability, userActor} from "../middleware/principal.middleware"
import {setConnectCookie} from "./connect-cookie"

/** What GET and PUT both answer: the workspace's status with the connect page's links. */
function settingsAnswer(workspaceId: string, status: CompanySignInStatus) {
  const connect = connectUrl(null)
  return {
    ...status,
    connectUrl: connect ? `${connect}?workspaceId=${encodeURIComponent(workspaceId)}` : null,
    shareUrl: connect,
  }
}

export function createCompanySignInApi(): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  app.get("/:workspaceId", requireWorkspaceCapability("workspace.settings.manage"), async c => {
    const workspaceId = c.req.param("workspaceId")
    return c.json(settingsAnswer(workspaceId, await companySignInStatus(workspaceId, userActor(c))))
  })

  app.put("/:workspaceId", requireWorkspaceCapability("workspace.memberPolicy.manage"), async c => {
    let body: Record<string, unknown> | null = null
    try {
      body = (await c.req.json()) as Record<string, unknown>
    } catch {
      // answered below
    }
    const value = body?.requireMicrosoftSignIn
    if (typeof value !== "boolean") return c.json({error: "invalid_request", error_description: "requireMicrosoftSignIn must be true or false"}, 400)
    const workspaceId = c.req.param("workspaceId")
    return c.json(settingsAnswer(workspaceId, await setRequireMicrosoftSignIn(userActor(c), workspaceId, value)))
  })

  app.delete("/:workspaceId/directories/:directoryId", requireWorkspaceCapability("workspace.memberPolicy.manage"), async c => {
    const workspaceId = c.req.param("workspaceId")
    return c.json(settingsAnswer(workspaceId, await disconnectDirectory(userActor(c), workspaceId, c.req.param("directoryId"))))
  })

  app.post("/:workspaceId/directories/:directoryId/intune", requireWorkspaceCapability("workspace.memberPolicy.manage"), async c => {
    const portal = portalSite("portal")
    if (!portal || !microsoftAppConfigured() || !intuneApprovalOffered()) return c.json({error: "not_found"}, 404)
    const {cookieValue, approvalUrl} = await startIntuneApproval(
      userActor(c),
      c.req.param("workspaceId"),
      c.req.param("directoryId"),
      connectRedirects(portal.origin).approvalRedirectUri,
    )
    setConnectCookie(c, portal, cookieValue)
    c.header("cache-control", "no-store")
    return c.json({approvalUrl: approvalUrl.href})
  })

  return app
}
