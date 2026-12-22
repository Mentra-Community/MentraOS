/**
 * @fileoverview "Connect your organization": the Portal's connect page's API,
 * mounted at `/api/portal/connect`, ahead of the Portal's sign-in gate (an
 * admin connecting needs no Mentra account first).
 *
 *   POST /discover   `{email}` → the company to connect, and for one that is
 *                    connected already, whether this browser's Portal account is
 *                    in its workspace (`findCompanyToConnect`)
 *   GET  /start      `?email=&workspaceId=` → 302 to Microsoft's sign-in, with
 *                    the attempt's cookie. A Portal person signed in already
 *                    (Settings, Company sign-in) is remembered, so their
 *                    workspaces can be chosen.
 *   GET  /callback   Microsoft's sign-in answer → 302 to `/connect` (or
 *                    `/connect?error=<reason>`). An Intune check's answer comes
 *                    here too, and goes on to where the check came from
 *   GET  /attempt    what the page shows (`describeConnect`, and the Portal
 *                    account this browser is signed in to), or 204 when
 *                    this browser has no attempt (never started, used or
 *                    expired): the page's start, not an error
 *   POST /approve    `{workspaceId}` or `{newWorkspaceName}` → `{approvalUrl}`,
 *                    Microsoft's admin approval page. Same origin only.
 *   GET  /approved   Microsoft's approval answer → 302 to
 *                    `/connect?connected=<workspaceId>` (or `?error=<reason>`),
 *                    with `&intune=again` when the directory has to approve
 *                    Intune again. When it may have to, Microsoft is asked
 *                    first (`startIntuneCheck`), which shows no page.
 *                    An Intune approval started in Settings
 *                    (`company-sign-in.api.ts`) comes back here too, and goes
 *                    to Settings: `?tab=sign-in&intune=<outcome>`
 *   POST /check      after `?error=approval_pending`: checks the approval again
 *                    → `{workspaceId, intuneNeedsApproval}`, or `{error}`. Same origin only.
 *
 * The attempt's cookie is `connect-cookie.ts`'s. Every redirect goes to the
 * Portal's own origin, from configuration.
 */

import {createLogger} from "@mentra/cloud-shared"
import {Hono} from "hono"

import {microsoftAppConfigured} from "../../services/microsoft/app"
import {
  approveConnect,
  checkConnectApproval,
  type ConnectDone,
  connectRedirects,
  ConnectRefused,
  describeConnect,
  finishConnectApproval,
  finishConnectSignIn,
  startConnect,
} from "../../services/microsoft/connect.service"
import {findCompanyToConnect, isMember, type PortalPerson} from "../../services/microsoft/find-company.service"
import {
  finishIntuneApproval,
  finishIntuneCheck,
  intuneApprovalOffered,
  type IntuneApprovalResult,
  startIntuneCheck,
} from "../../services/microsoft/intune-approval.service"
import {IdentityProviderUnavailableError} from "../../services/signin/idp-tokens"
import {isSameOrigin, type PortalSite, portalSite} from "../../services/signin/portal-signin.service"
import {principalFromBearerOrSession} from "../../services/signin/principal.service"
import {consumeRateLimit} from "../../services/signin/rate-limit.service"
import {WorkspaceError} from "../../services/workspaces/workspace-error"
import type {AppContext, AppEnv} from "../../types/hono.types"
import {clearConnectCookie, readConnectCookie, setConnectCookie} from "./connect-cookie"
import {discoverResponse, requestIp} from "./discover"

const logger = createLogger("core").child({service: "company-connect-api"})
const START_LIMIT_PER_MINUTE = 20
const CALLBACK_LIMIT_PER_MINUTE = 30

function site(c: AppContext) {
  const portal = portalSite("portal")
  if (!portal || !microsoftAppConfigured()) return null
  return portal
}

function toPage(c: AppContext, origin: string, params: Record<string, string>): Response {
  const url = new URL("/connect", origin)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  c.header("cache-control", "no-store")
  return c.redirect(url.href, 302)
}

/** The workspace's Company sign-in settings, which say how its Intune approval ended. */
function toSettings(c: AppContext, origin: string, result: Pick<IntuneApprovalResult, "workspaceId" | "outcome" | "microsoftCode">): Response {
  const url = new URL("/settings", origin)
  url.searchParams.set("workspace", result.workspaceId)
  url.searchParams.set("tab", "sign-in")
  url.searchParams.set("intune", result.outcome)
  if (result.microsoftCode) url.searchParams.set("code", result.microsoftCode)
  c.header("cache-control", "no-store")
  return c.redirect(url.href, 302)
}

/** The connect page's "connected". */
function toConnected(c: AppContext, origin: string, done: Pick<ConnectDone, "workspaceId" | "intuneNeedsApproval">): Response {
  return toPage(c, origin, {
    connected: done.workspaceId,
    ...(done.intuneNeedsApproval && intuneApprovalOffered() ? {intune: "again"} : {}),
  })
}

/** To Microsoft, which answers at `/callback` without showing a page whether the directory has approved Intune. */
async function toIntuneCheck(c: AppContext, portal: PortalSite, check: Omit<Parameters<typeof startIntuneCheck>[0], "signInRedirectUri">): Promise<Response> {
  const {cookieValue, checkUrl} = await startIntuneCheck({...check, signInRedirectUri: connectRedirects(portal.origin).signInRedirectUri})
  setConnectCookie(c, portal, cookieValue)
  c.header("cache-control", "no-store")
  return c.redirect(checkUrl.href, 302)
}

async function withinLimit(c: AppContext, name: string, limit: number): Promise<boolean> {
  return consumeRateLimit(`company-connect-${name}:ip:${requestIp(c)}`, limit, 60)
}

/** The Portal account this browser is signed in to, or null. The connect page needs none. */
async function portalPerson(c: AppContext): Promise<PortalPerson> {
  const principal = await principalFromBearerOrSession(c, {sessionCookie: "portal"}).catch(() => null)
  return principal?.kind === "user" ? {mentraUserId: principal.mentraUserId, email: principal.email} : null
}

export function createConnectApi(): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  app.post("/discover", c => discoverResponse(c, async email => findCompanyToConnect(email, await portalPerson(c))))

  app.get("/start", async c => {
    const portal = site(c)
    if (!portal) return c.json({error: "not_found"}, 404)
    if (!(await withinLimit(c, "start", START_LIMIT_PER_MINUTE))) return toPage(c, portal.origin, {error: "too_many_requests"})
    const person = await portalPerson(c)
    const workspaceId = c.req.query("workspaceId")?.trim() || null
    try {
      const {cookieValue, authorizationUrl} = await startConnect({
        redirects: connectRedirects(portal.origin),
        startedByMentraUserId: person?.mentraUserId ?? null,
        startedFromWorkspaceId: person && workspaceId && /^ws_[0-9A-Z]{26}$/.test(workspaceId) ? workspaceId : null,
        loginHint: c.req.query("email")?.trim() || null,
      })
      setConnectCookie(c, portal, cookieValue)
      c.header("cache-control", "no-store")
      return c.redirect(authorizationUrl.href, 302)
    } catch (err) {
      logger.error({errorName: (err as Error)?.name}, "could not start a connect")
      return toPage(c, portal.origin, {error: "unavailable"})
    }
  })

  app.get("/callback", async c => {
    const portal = site(c)
    if (!portal) return c.json({error: "not_found"}, 404)
    if (!(await withinLimit(c, "callback", CALLBACK_LIMIT_PER_MINUTE))) return toPage(c, portal.origin, {error: "too_many_requests"})
    try {
      const cookieValue = readConnectCookie(c, portal)
      const checked = await finishIntuneCheck({
        cookieValue,
        query: {code: c.req.query("code"), state: c.req.query("state"), error: c.req.query("error"), error_description: c.req.query("error_description")},
      })
      if (checked) {
        clearConnectCookie(c, portal)
        if (checked.after === "connect") return toConnected(c, portal.origin, {...checked, intuneNeedsApproval: checked.needsApproval})
        return toSettings(c, portal.origin, {workspaceId: checked.workspaceId, outcome: checked.approved === false ? "unconfirmed" : "approved", microsoftCode: null})
      }
      await finishConnectSignIn({
        cookieValue,
        redirects: connectRedirects(portal.origin),
        query: {code: c.req.query("code"), state: c.req.query("state"), error: c.req.query("error")},
      })
      return toPage(c, portal.origin, {})
    } catch (err) {
      return refusedPage(c, portal.origin, err)
    }
  })

  app.get("/attempt", async c => {
    const portal = site(c)
    if (!portal) return c.json({error: "not_found"}, 404)
    c.header("cache-control", "no-store")
    try {
      const view = await describeConnect(readConnectCookie(c, portal))
      const person = await portalPerson(c)
      return c.json({
        ...view,
        // Whether the Portal, as this browser is signed in to it, opens the workspace the directory is connected to.
        connected: view.connected && {...view.connected, member: await isMember(person, view.connected.workspaceId)},
        portalAccount: person && {email: person.email},
      })
    } catch (err) {
      if (err instanceof ConnectRefused) return c.body(null, 204)
      throw err
    }
  })

  app.post("/approve", async c => {
    const portal = site(c)
    if (!portal) return c.json({error: "not_found"}, 404)
    if (!isSameOrigin(c, portal.origin)) return c.json({error: "forbidden", error_description: "cross-origin request refused"}, 403)
    c.header("cache-control", "no-store")
    let body: Record<string, unknown> | null = null
    try {
      body = (await c.req.json()) as Record<string, unknown>
    } catch {
      // answered below
    }
    const workspaceId = typeof body?.workspaceId === "string" ? body.workspaceId : null
    const newWorkspaceName = typeof body?.newWorkspaceName === "string" ? body.newWorkspaceName : null
    if (!workspaceId === !newWorkspaceName) return c.json({error: "invalid_request", error_description: "send workspaceId or newWorkspaceName"}, 400)
    try {
      const {approvalUrl} = await approveConnect({
        cookieValue: readConnectCookie(c, portal),
        redirects: connectRedirects(portal.origin),
        choice: workspaceId ? {workspaceId} : {newWorkspaceName: newWorkspaceName!},
      })
      return c.json({approvalUrl: approvalUrl.href})
    } catch (err) {
      if (err instanceof ConnectRefused) return c.json({error: err.reason}, err.reason === "expired" ? 404 : 409)
      if (err instanceof WorkspaceError) return c.json({error: err.code, error_description: err.message}, err.status as 400)
      throw err
    }
  })

  app.get("/approved", async c => {
    const portal = site(c)
    if (!portal) return c.json({error: "not_found"}, 404)
    if (!(await withinLimit(c, "callback", CALLBACK_LIMIT_PER_MINUTE))) return toPage(c, portal.origin, {error: "too_many_requests"})
    try {
      const cookieValue = readConnectCookie(c, portal)
      const query = {state: c.req.query("state"), error: c.req.query("error"), error_description: c.req.query("error_description")}
      const intune = await finishIntuneApproval({cookieValue, query: {...query, admin_consent: c.req.query("admin_consent")}})
      if (intune) {
        if (intune.outcome === "approved") return await toIntuneCheck(c, portal, {...intune, after: "intune_approval"})
        clearConnectCookie(c, portal)
        return toSettings(c, portal.origin, intune)
      }
      const done = await finishConnectApproval({cookieValue, query})
      if (done.intuneNeedsApproval && intuneApprovalOffered()) return await toIntuneCheck(c, portal, {...done, after: "connect"})
      clearConnectCookie(c, portal)
      return toConnected(c, portal.origin, done)
    } catch (err) {
      return refusedPage(c, portal.origin, err)
    }
  })

  app.post("/check", async c => {
    const portal = site(c)
    if (!portal) return c.json({error: "not_found"}, 404)
    if (!isSameOrigin(c, portal.origin)) return c.json({error: "forbidden", error_description: "cross-origin request refused"}, 403)
    c.header("cache-control", "no-store")
    if (!(await withinLimit(c, "callback", CALLBACK_LIMIT_PER_MINUTE))) return c.json({error: "too_many_requests"}, 429)
    try {
      const done = await checkConnectApproval(readConnectCookie(c, portal))
      clearConnectCookie(c, portal)
      // The page asked with fetch, so there is no trip to Microsoft to check with: a dropped approval is asked for again.
      return c.json({workspaceId: done.workspaceId, intuneNeedsApproval: done.intuneNeedsApproval && intuneApprovalOffered()})
    } catch (err) {
      if (err instanceof ConnectRefused) {
        logger.warn({reason: err.reason}, "connect check refused")
        return c.json({error: err.reason}, err.reason === "expired" ? 404 : 409)
      }
      if (err instanceof IdentityProviderUnavailableError) return c.json({error: "unavailable"}, 503)
      throw err
    }
  })

  return app
}

function refusedPage(c: AppContext, origin: string, err: unknown): Response {
  if (err instanceof ConnectRefused) {
    logger.warn({reason: err.reason, microsoftCode: err.microsoftCode}, "connect refused")
    return toPage(c, origin, {error: err.reason, ...(err.microsoftCode ? {code: err.microsoftCode} : {})})
  }
  if (err instanceof IdentityProviderUnavailableError) {
    logger.warn("Microsoft could not be reached during a connect")
    return toPage(c, origin, {error: "unavailable"})
  }
  logger.error({errorName: (err as Error)?.name}, "connect failed")
  return toPage(c, origin, {error: "unavailable"})
}
