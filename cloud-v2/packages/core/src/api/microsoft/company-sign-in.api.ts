/**
 * @fileoverview A workspace's "Company sign-in" settings, mounted at
 * `/api/portal/company-sign-in`, behind the Portal's sign-in.
 *
 *   GET /:workspaceId   the connected directories, whether Mentra is still
 *                       approved in each, and "Require Microsoft sign-in"
 *                       (`workspace.settings.manage`: Admins and Owners)
 *   PUT /:workspaceId   `{requireMicrosoftSignIn: boolean}` (Owners:
 *                       `workspace.memberPolicy.manage`)
 *
 * Connecting and reconnecting go through the connect page
 * (`/api/portal/connect/start?workspaceId=`).
 */

import {Hono} from "hono"

import {companySignInStatus, setRequireMicrosoftSignIn} from "../../services/microsoft/company-sign-in.service"
import {connectUrl} from "../../services/microsoft/find-company.service"
import type {AppEnv} from "../../types/hono.types"
import {requireWorkspaceCapability, userActor} from "../middleware/principal.middleware"

export function createCompanySignInApi(): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  app.get("/:workspaceId", requireWorkspaceCapability("workspace.settings.manage"), async c => {
    const workspaceId = c.req.param("workspaceId")
    const status = await companySignInStatus(workspaceId)
    const connect = connectUrl(null)
    return c.json({
      ...status,
      connectUrl: connect ? `${connect}?workspaceId=${encodeURIComponent(workspaceId)}` : null,
      shareUrl: connect,
    })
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
    return c.json(await setRequireMicrosoftSignIn(userActor(c), c.req.param("workspaceId"), value))
  })

  return app
}
