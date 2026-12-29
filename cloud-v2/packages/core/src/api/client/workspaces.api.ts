/**
 * @fileoverview `/api/client/workspaces`: the Mentra App's own view of the workspace that manages the phone.
 *
 *   GET  /mine                               the workspace managing the person's device, or `{workspace: null}`
 *                                            with `removedFrom`, the workspace an admin last removed them
 *                                            from that their company sign-in no longer adds them to, or null
 *   GET  /invitations/mine                   invitations addressed to their verified email that they can accept
 *   POST /invitations/:invitationId/accept   join the workspace the invitation is for
 *   POST /invitations/:invitationId/decline  turn it down (idempotent; changes no membership)
 *   POST /leave                              leave the managing workspace (the only Owner cannot); an optional
 *                                            `{workspaceId}` body names it, and is 409 `membership_changed`
 *                                            when the person is no longer in that workspace, and 403
 *                                            `leave_not_allowed` while the workspace's Owners don't let
 *                                            members leave
 *
 * The gate is the phone's access token (`userAuth`), which carries no email. The person's verified email is
 * the one the web flow uses for them, so the invitation checks (a verified email equal to the invited
 * address) are exactly the web's: for a Mentra account, Core's copy of the account directory's answer
 * (`accountEmail`); for a company account (`entra:<tid>`), the email their last Microsoft sign-in gave, when
 * the directory verified it (`signin_identities`), and their directory vouches for them as on the web
 * (`directoryId`). An account with no verified email sees no invitations. A missing or invalid token is 401, as on Fleet's phone routes, so
 * the phone refreshes its session instead of treating it as a bad request.
 *
 * A person may belong to several workspaces; the phone sees the one that manages it
 * (`managing-workspace.service`): their first real workspace, else their own automatic one (`automatic: true`,
 * which a workspace they join replaces as the one managing the phone). Accepting adds a
 * membership beside the others, and answers what `/mine` would then say: the workspace joined when it now
 * manages the phone, else the one that still does. An empty automatic workspace of the person's own gives
 * way when they join another, as on the web.
 *
 * Failures of an expected kind arrive as `WorkspaceError` and are rendered by the app's error handler.
 */

import type {
  AcceptInvitationResult,
  DeclineInvitationResult,
  LeaveWorkspaceRequest,
  MyWorkspace,
  MyWorkspaceResponse,
  PendingInvitationsResponse,
} from "@mentra/workspace-contract"
import {Hono} from "hono"
import type {MiddlewareHandler} from "hono"
import {SigninIdentityModel} from "../../models/signin-identity.model"
import {accountEmail} from "../../services/account/account-email.service"
import {isOrganizationAdminEmail} from "../../services/admin-email-policy"
import {companySignInMembers, removalsOf} from "../../services/microsoft/removal.service"
import {directoryOfTenant} from "../../services/microsoft/tokens"
import {isDeletedAccountId} from "../../services/user.service"
import {claimLegacyIdentitiesOnce} from "../../services/workspaces/membership-claim.service"
import {
  acceptInvitationById,
  declineInvitation,
  listInvitationsForPerson,
} from "../../services/workspaces/invitation.service"
import {managingWorkspaceOf} from "../../services/workspaces/managing-workspace.service"
import {
  boundByMemberPolicy,
  getMemberPolicy,
  leaveWorkspace,
  listWorkspacesForUser,
  type Actor,
} from "../../services/workspaces/workspace.service"
import {fail} from "../../services/workspaces/workspace-error"
import type {AppContext, AppEnv} from "../../types/hono.types"
import {InvalidGrant, InvalidRequest} from "../../types/oauth.types"
import {userAuth} from "../middleware/user-auth.middleware"

type UserActor = Actor & {kind: "user"}

const app = new Hono<AppEnv>()

/** The phone's Core access token. Anything missing or invalid is 401, never the OAuth 400 `userAuth` throws. */
const phoneAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  try {
    await userAuth(c, async () => {})
  } catch (err) {
    if (err instanceof InvalidRequest || err instanceof InvalidGrant) {
      return c.json({error: "unauthorized", error_description: "sign-in required"}, 401)
    }
    throw err
  }
  return next()
}

/**
 * The signed-in person as the workspace services' actor, or the response that refuses them: 401 for a
 * deleted account, 503 when the account directory cannot say what their email is and Core has no copy.
 * The email is the account's verified one (`accountEmail`: null when unverified), so an invitation is
 * matched exactly as the web flow matches it. Claims memberships waiting under it, once.
 */
async function requireActor(c: AppContext): Promise<UserActor | Response> {
  const user = c.var.user
  if (!user || (await isDeletedAccountId(user.mentraUserId))) {
    return c.json({error: "unauthorized", error_description: "sign-in required"}, 401)
  }
  const directoryId = directoryOfTenant(user.tenantId)
  let email: string | null
  if (directoryId) {
    email = await companySignInEmail(user.mentraUserId, user.tenantId)
  } else {
    try {
      email = await accountEmail(user.mentraUserId)
    } catch {
      return c.json({error: "unavailable", error_description: "could not confirm your email; try again"}, 503)
    }
  }
  const emailVerified = email !== null
  await claimLegacyIdentitiesOnce({mentraUserId: user.mentraUserId, email, emailVerified})
  return {
    kind: "user",
    mentraUserId: user.mentraUserId,
    email,
    emailVerified,
    isOrganizationAdmin: isOrganizationAdminEmail({tenantId: user.tenantId, email, verified: emailVerified}),
    ...(directoryId ? {directoryId} : {}),
  }
}

/**
 * A company account's verified email: what its last Microsoft sign-in recorded, only when its directory verified
 * the address's domain (`emailVerified`), as the web's session has it. Null otherwise, never the sign-in name.
 */
async function companySignInEmail(mentraUserId: string, tenantId: string): Promise<string | null> {
  const identity = await SigninIdentityModel.findOne({mentraUserId}, {tenantId: 1, email: 1, emailVerified: 1}).lean()
  if (!identity || identity.tenantId !== tenantId || identity.emailVerified !== true) return null
  return identity.email?.trim().toLowerCase() || null
}

/**
 * The workspace the phone shows: the one managing the person's device (`managingWorkspaceOf`). `mayLeave` is what
 * `POST /leave` would decide, so the phone offers Leave only where it works, and `leavingKeepsOut` whether company
 * sign-in would otherwise add them back, so the phone says that leaving lasts.
 */
async function workspaceOf(actor: UserActor): Promise<MyWorkspace | null> {
  const managing = await managingWorkspaceOf(actor.mentraUserId)
  if (!managing) return null
  const held = !actor.isOrganizationAdmin && boundByMemberPolicy(managing.membership.role)
  return {
    workspaceId: managing.workspace.workspaceId,
    name: managing.workspace.name,
    role: managing.membership.role,
    membershipId: managing.membership.membershipId,
    automatic: managing.automatic,
    mayLeave: !held || (await getMemberPolicy(managing.workspace.workspaceId)).membersMayLeave,
    leavingKeepsOut: (await companySignInMembers(managing.workspace.workspaceId, [actor.mentraUserId])).has(actor.mentraUserId),
  }
}

/** The optional body of `POST /leave`. An empty body names no workspace; anything else malformed is 400. */
async function leaveRequest(c: AppContext): Promise<LeaveWorkspaceRequest> {
  const raw = await c.req.text()
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    fail("invalid_request", "request body must be a JSON object")
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("invalid_request", "request body must be a JSON object")
  }
  const {workspaceId} = parsed as {workspaceId?: unknown}
  if (workspaceId === undefined) return {}
  if (typeof workspaceId !== "string" || !workspaceId) fail("invalid_request", "workspaceId must be a string")
  return {workspaceId}
}

app.use("*", phoneAuth)

app.get("/mine", async c => {
  const actor = await requireActor(c)
  if (actor instanceof Response) return actor
  const workspace = await workspaceOf(actor)
  // In no workspace because an admin removed them from their company's, or they left it: the app says which.
  const removedFrom = workspace ? null : ((await removalsOf(actor.mentraUserId))[0] ?? null)
  const body: MyWorkspaceResponse = {workspace, removedFrom}
  c.header("cache-control", "no-store")
  return c.json(body)
})

app.get("/invitations/mine", async c => {
  const actor = await requireActor(c)
  if (actor instanceof Response) return actor
  const body: PendingInvitationsResponse = {invitations: await listInvitationsForPerson(actor)}
  c.header("cache-control", "no-store")
  return c.json(body)
})

app.post("/invitations/:invitationId/accept", async c => {
  const actor = await requireActor(c)
  if (actor instanceof Response) return actor
  // The service yields an empty automatic workspace of the person's own before joining. The answer is what
  // `/mine` now says: the joined workspace when it manages the phone, else the one that still does.
  await acceptInvitationById(actor, c.req.param("invitationId"))
  const workspace = await workspaceOf(actor)
  // The membership was just written in the accepting transaction; a missing one means it was removed since.
  if (!workspace) fail("membership_changed", "your membership changed; try again")
  const body: AcceptInvitationResult = {workspace}
  c.header("cache-control", "no-store")
  return c.json(body)
})

app.post("/invitations/:invitationId/decline", async c => {
  const actor = await requireActor(c)
  if (actor instanceof Response) return actor
  const body: DeclineInvitationResult = await declineInvitation(actor, c.req.param("invitationId"))
  c.header("cache-control", "no-store")
  return c.json(body)
})

app.post("/leave", async c => {
  const actor = await requireActor(c)
  if (actor instanceof Response) return actor
  const {workspaceId} = await leaveRequest(c)
  if (workspaceId) {
    // The workspace the phone showed when the person chose to leave: never another one they also belong to.
    const memberships = await listWorkspacesForUser(actor.mentraUserId)
    if (!memberships.some(workspace => workspace.workspaceId === workspaceId)) {
      fail("membership_changed", "you are no longer in that workspace")
    }
    await leaveWorkspace(actor, workspaceId)
    return c.body(null, 204)
  }
  const workspace = await workspaceOf(actor)
  if (!workspace) fail("not_found", "not a member of any workspace")
  await leaveWorkspace(actor, workspace.workspaceId)
  return c.body(null, 204)
})

export default app
