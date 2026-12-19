/**
 * @fileoverview The workspace API. One set of handlers, mounted three times:
 *  - `/api/workspaces`, for identity-provider access tokens (the Developer
 *    Console's server and the CLI);
 *  - `/api/portal/workspaces`, for the workspace portal's session;
 *  - `/api/admin/workspaces`, for the admin portal's session.
 * Each route group reads only its own session cookie (`principal.middleware`).
 *
 * Who may call. A workspace key (`msk_` of a workspace) is refused on every
 * route here (403 `{error: "forbidden"}`) before anything else runs. The routes
 * about the caller's own standing are for signed-in people only, and an
 * operator key gets 403 there too: the caller's workspaces (`GET`/`POST /`,
 * `/ensure`), the invitations addressed to them (`/invitations/mine`, `peek`,
 * `accept`, `decline`), and leaving. Creating a workspace key is a person's
 * too: a key never creates a credential. Every other route administers one
 * workspace and accepts a person or an operator key; an operator key holding
 * `organization.workspaces.administer` acts there as an Owner, as an
 * Organization Admin does, and one without it is refused (403 `not_a_member`).
 *
 * Each workspace route has a capability gate (`requireWorkspaceCapability`),
 * which decides from the caller's standing in the workspace; the services
 * behind it enforce the finer rules (who may change which role, the last-owner
 * guard, who may revoke a credential), so the gates here are deliberately the
 * coarse "may you be looking at this at all". The services act for the person
 * or the key (`requestActor`), and the audit log names the key and the person
 * who created it.
 *
 * Bodies are validated by hand (`request.ts`), failures of an expected kind
 * arrive as `WorkspaceError` and are rendered by the app's error handler.
 *
 * Response conventions: a list is `{items}` (with `next` where it pages), a
 * single resource is the object itself, a create that hands out a secret
 * (credentials, invitation links) is 201 with `cache-control: no-store`, and a
 * DELETE (or any other call with nothing to say) is 204. The response types are
 * the contract's (`@mentra/workspace-contract`), shared with the portals and the Developer Console.
 *
 * Tools: `GET /:workspaceId/tools` answers every member the tools a workspace key they made would reach, read and
 * write, by their role there (`services/mcp/catalog.ts`), each as `GET /api/tools` lists it (`items`), and apart
 * (`unassigned`) the deployment's default miniapps with tools that the workspace doesn't assign, which no key reaches.
 *
 * Members: `GET /:workspaceId/members` names each member with the last name a sign-in through Core's
 * provider carried, trimmed (`name`, null when none has), all of them read in one query, and marks those company
 * sign-in adds (`companySignIn`). Removing one of them keeps their next company sign-in from adding them back
 * (`microsoft/removal.service`): `GET /:workspaceId/removed-members` lists those people, and
 * `DELETE /:workspaceId/removed-members/:removalId` allows one back, both with `workspace.members.manage`.
 *
 * Licenses: `GET /:workspaceId/licenses` answers every license and seat to a
 * caller with `workspace.licenses.read` (Admins and Owners), and to any other
 * member only the licenses they hold a seat in, each with only their own seat.
 * `PUT` and `DELETE /:workspaceId/licenses/:licenseId/seats/:membershipId`
 * assign and unassign a seat, with `workspace.licenses.assign`, and
 * `POST /:workspaceId/seat-assignments` assigns several seats at once, all of
 * them or none (409 `no_seats_available` lists each license that falls short),
 * with the same capability.
 *
 * The automatic workspace: `POST /ensure` answers the caller's workspace, 200 with the workspace of their
 * oldest membership or 201 with a new automatic one (`automatic-workspace.service`), as a `WorkspaceDetail`.
 * `GET /` marks each workspace `replaceable` while it is the caller's own automatic workspace holding nothing.
 *
 * The member policy: `PATCH /:workspaceId/member-policy` sets what the workspace's Owners let its members do
 * about their own membership (leave, join other workspaces, opt out of being managed by it), with
 * `workspace.memberPolicy.manage` (Owners). A `WorkspaceDetail` carries it as `memberPolicy`.
 *
 * Route order matters: `/ensure` and `/invitations/...` are registered before `/:workspaceId`
 * so a literal segment is never read as a workspace id.
 */

import {
  capabilitiesForRole,
  DEFAULT_MEMBER_POLICY,
  MEMBER_POLICY_KEYS,
  WORKSPACE_ROLES,
  type AuditEventView,
  type InvitationPreview,
  type InvitationView,
  type LicenseView,
  type SeatAssignmentsResponse,
  type WorkspaceDetail,
  type WorkspaceMemberPolicy,
  type WorkspaceRole,
  type WorkspaceSummary,
  type WorkspaceToolsResponse,
} from "@mentra/workspace-contract"
import {Hono} from "hono"
import type {WorkspaceAuditEventRow} from "../../models/workspace-audit-event.model"
import {unassignedWorkspaceTools, workspaceTools} from "../../services/mcp/catalog"
import {allowBack, listRemovedMembers} from "../../services/microsoft/removal.service"
import {listed, unassignedListed} from "../tools/tools.api"
import {
  assignSeat,
  assignSeats,
  listWorkspaceLicenses,
  parseSeatAssignments,
  releaseSeat,
} from "../../services/licenses/license.service"
import {listWorkspaceAudit, redactSecrets} from "../../services/workspaces/audit.service"
import {organizationCapabilities} from "../../services/workspaces/authorization.service"
import {ensureWorkspace} from "../../services/workspaces/automatic-workspace.service"
import {
  createWorkspaceCredential,
  findCredentialOwner,
  listWorkspaceCredentials,
  revokeCredential,
} from "../../services/workspaces/credential.service"
import {listDeletionHolds} from "../../services/workspaces/deletion-hold.service"
import {toMemberViews} from "../../services/workspaces/member-view.service"
import {
  acceptInvitation,
  acceptInvitationById,
  createInvitation,
  declineInvitation,
  listPendingInvitations,
  listInvitationsForPerson,
  peekInvitation,
  revokeInvitation,
  type InvitationRow,
} from "../../services/workspaces/invitation.service"
import {fail} from "../../services/workspaces/workspace-error"
import {
  changeRole,
  createWorkspace,
  deleteWorkspace,
  getActiveMembership,
  getMemberPolicy,
  isWorkspaceRole,
  leaveWorkspace,
  listMembers,
  listWorkspacesForUser,
  removeMember,
  renameWorkspace,
  setMemberPolicy,
} from "../../services/workspaces/workspace.service"
import type {AppContext, AppEnv} from "../../types/hono.types"
import {
  requestActor,
  requirePersonOrOperatorKey,
  requireUserPrincipal,
  requireWorkspaceCapability,
  userActor,
} from "../middleware/principal.middleware"
import {
  expectedRevision,
  optionalDate,
  optionalStringArray,
  pageLimit,
  readJsonObject,
  requiredString,
  type JsonObject,
} from "./request"

/** The workspace routes, for mounting under a route group. */
export function createWorkspacesApi(): Hono<AppEnv> {
  const app = new Hono<AppEnv>()

  // People and operator keys; a workspace key is refused. This also authenticates the request (401 without a
  // principal), so no route is open. The routes about the caller's own standing add `person`.
  app.use("*", requirePersonOrOperatorKey())
  const person = requireUserPrincipal()

  // --- The caller's workspaces -----------------------------------------------

  app.get("/", person, async (c) => {
    const items = await listWorkspacesForUser(userActor(c).mentraUserId)
    return c.json({items})
  })

  app.post("/", person, async (c) => {
    const actor = userActor(c)
    const body = await readJsonObject(c)
    const summary = await createWorkspace(actor, {name: requiredString(body, "name")})
    // The creator is the workspace's owner, and its only member so far.
    const detail: WorkspaceDetail = {
      ...summary,
      membership: await ownerMembership(summary.workspaceId, actor.mentraUserId),
      capabilities: [...capabilitiesForRole("owner")],
      organizationAdmin: actor.isOrganizationAdmin,
      // Nothing can hold a workspace that did not exist a moment ago.
      deletionHolds: [],
      memberPolicy: DEFAULT_MEMBER_POLICY,
    }
    return c.json(detail, 201)
  })

  // The caller's workspace, made for them when they have none: 201 and the new automatic workspace, or 200
  // and the workspace of their oldest membership. No body. Two at once, or a retry, still make one.
  app.post("/ensure", person, async (c) => {
    const actor = userActor(c)
    const {created, workspace, membership} = await ensureWorkspace(actor)
    const detail: WorkspaceDetail = {
      ...workspace,
      membership,
      // As the workspace's own routes decide it: an Organization Admin acts as Owner whatever their role.
      capabilities: [...capabilitiesForRole(actor.isOrganizationAdmin ? "owner" : membership.role)],
      organizationAdmin: actor.isOrganizationAdmin,
      deletionHolds: created ? [] : await listDeletionHolds(workspace.workspaceId),
      memberPolicy: created ? DEFAULT_MEMBER_POLICY : await getMemberPolicy(workspace.workspaceId),
    }
    return c.json(detail, created ? 201 : 200)
  })

  // --- Invitations to the caller (before `/:workspaceId`) ---------------------
  // An invitation is found by its link's token or, for the person it is addressed to, by their verified
  // email. A token travels in the body, never the path: request logs record the path. (`invitations` is
  // never a workspace id, which all start `ws_`.)

  // The invitations addressed to the caller's verified email that they can accept now.
  app.get("/invitations/mine", person, async (c) => {
    const items: InvitationPreview[] = await listInvitationsForPerson(userActor(c))
    c.header("cache-control", "no-store")
    return c.json({items})
  })

  app.post("/invitations/peek", person, async (c) => {
    const body = await readJsonObject(c)
    const invitation: InvitationPreview | null = await peekInvitation(requiredString(body, "token"))
    if (!invitation) fail("invitation_not_found", "invitation not found")
    c.header("cache-control", "no-store")
    return c.json(invitation)
  })

  // Accept by the link's `token`, or by `invitationId` (one of `/invitations/mine`): the same checks either way.
  app.post("/invitations/accept", person, async (c) => {
    const actor = userActor(c)
    const body = await readJsonObject(c)
    if ((body.token === undefined) === (body.invitationId === undefined)) {
      fail("invalid_request", "send either token or invitationId")
    }
    return c.json(
      body.token !== undefined
        ? await acceptInvitation(actor, requiredString(body, "token"))
        : await acceptInvitationById(actor, requiredString(body, "invitationId")),
    )
  })

  // Turn down one of `/invitations/mine` by its id (idempotent; no membership changes). Authorized as accepting is.
  app.post("/invitations/decline", person, async (c) => {
    const body = await readJsonObject(c)
    c.header("cache-control", "no-store")
    return c.json(await declineInvitation(userActor(c), requiredString(body, "invitationId")))
  })

  // --- One workspace ---------------------------------------------------------

  app.get("/:workspaceId", requireWorkspaceCapability("workspace.read"), async (c) => c.json(await workspaceDetail(c)))

  app.patch("/:workspaceId", requireWorkspaceCapability("workspace.settings.manage"), async (c) => {
    const body = await readJsonObject(c)
    const summary = await renameWorkspace(
      requestActor(c),
      c.req.param("workspaceId"),
      requiredString(body, "name"),
      expectedRevision(body),
    )
    return c.json(await workspaceDetail(c, summary))
  })

  // What members may do about their own membership: the body names the settings to change, each a boolean.
  app.patch("/:workspaceId/member-policy", requireWorkspaceCapability("workspace.memberPolicy.manage"), async (c) => {
    const body = await readJsonObject(c)
    const {summary, memberPolicy} = await setMemberPolicy(
      requestActor(c),
      c.req.param("workspaceId"),
      memberPolicyChanges(body),
      expectedRevision(body),
    )
    return c.json(await workspaceDetail(c, summary, memberPolicy))
  })

  // Refused with 409 `workspace_has_holds` (and the holds) while any service holds the workspace.
  app.delete("/:workspaceId", requireWorkspaceCapability("workspace.delete"), async (c) => {
    const body = await readJsonObject(c)
    await deleteWorkspace(requestActor(c), c.req.param("workspaceId"), {confirmName: requiredString(body, "confirmName")})
    return c.body(null, 204)
  })

  // --- Members ---------------------------------------------------------------

  app.get("/:workspaceId/members", requireWorkspaceCapability("workspace.members.read"), async (c) => {
    const rows = await listMembers(c.req.param("workspaceId"))
    return c.json({items: await toMemberViews(rows)})
  })

  app.patch("/:workspaceId/members/:membershipId", requireWorkspaceCapability("workspace.read"), async (c) => {
    const body = await readJsonObject(c)
    const summary = await changeRole(
      requestActor(c),
      c.req.param("workspaceId"),
      c.req.param("membershipId"),
      workspaceRole(body),
      expectedRevision(body),
    )
    return c.json(summary)
  })

  app.delete("/:workspaceId/members/:membershipId", requireWorkspaceCapability("workspace.read"), async (c) => {
    const body = await readJsonObject(c)
    await removeMember(requestActor(c), c.req.param("workspaceId"), c.req.param("membershipId"), expectedRevision(body))
    return c.body(null, 204)
  })

  app.get("/:workspaceId/removed-members", requireWorkspaceCapability("workspace.members.manage"), async (c) => {
    return c.json({items: await listRemovedMembers(c.req.param("workspaceId"))})
  })

  app.delete("/:workspaceId/removed-members/:removalId", requireWorkspaceCapability("workspace.members.manage"), async (c) => {
    await allowBack(requestActor(c), c.req.param("workspaceId"), c.req.param("removalId"))
    return c.body(null, 204)
  })

  app.post("/:workspaceId/leave", person, requireWorkspaceCapability("workspace.read"), async (c) => {
    await leaveWorkspace(userActor(c), c.req.param("workspaceId"))
    return c.body(null, 204)
  })

  // --- Invitations -----------------------------------------------------------

  app.get("/:workspaceId/invitations", requireWorkspaceCapability("workspace.members.manage"), async (c) => {
    const rows = await listPendingInvitations(c.req.param("workspaceId"))
    return c.json({items: rows.map(invitationView)})
  })

  app.post("/:workspaceId/invitations", requireWorkspaceCapability("workspace.members.manage"), async (c) => {
    const body = await readJsonObject(c)
    const created = await createInvitation(requestActor(c), c.req.param("workspaceId"), {
      email: requiredString(body, "email"),
      role: workspaceRole(body),
    })
    // The link carries the only copy of the invitation token.
    c.header("cache-control", "no-store")
    return c.json(
      {invitationId: created.invitationId, inviteUrl: created.inviteUrl, expiresAt: created.expiresAt.toISOString()},
      201,
    )
  })

  app.delete(
    "/:workspaceId/invitations/:invitationId",
    requireWorkspaceCapability("workspace.members.manage"),
    async (c) => {
      await revokeInvitation(requestActor(c), c.req.param("workspaceId"), c.req.param("invitationId"))
      return c.body(null, 204)
    },
  )

  // --- Credentials -----------------------------------------------------------

  // Everyone who may revoke any key sees every key; a developer sees only their own (making keys is not
  // directory access, so other creators' emails stay hidden).
  app.get("/:workspaceId/credentials", requireWorkspaceCapability("miniapps.credentials.create"), async (c) => {
    const workspaceId = c.req.param("workspaceId")
    const decision = c.get("workspaceAuthorization")
    const items = decision?.capabilities.includes("workspace.credentials.revoke")
      ? await listWorkspaceCredentials(workspaceId)
      : await listWorkspaceCredentials(workspaceId, {createdByMembershipId: decision?.membership?.membershipId ?? null})
    return c.json({items})
  })

  // A person only: a key never creates a credential, so a leaked key cannot outlive its own revocation.
  app.post("/:workspaceId/credentials", person, requireWorkspaceCapability("miniapps.credentials.create"), async (c) => {
    const body = await readJsonObject(c)
    // Keys made before Read and Write had scopes and packages; a client still sending them is refused rather than
    // given a key it did not ask for.
    if ("scopes" in body || "packageNames" in body) fail("invalid_request", 'a key has access ["read"] or ["read", "write"], not scopes or packages')
    const input: {name: string; access?: string[]; expiresAt: Date | null} = {
      name: requiredString(body, "name"),
      expiresAt: optionalDate(body, "expiresAt"),
    }
    const access = optionalStringArray(body, "access")
    if (access) input.access = access
    const created = await createWorkspaceCredential(userActor(c), c.req.param("workspaceId"), input)
    // The token is shown exactly once.
    c.header("cache-control", "no-store")
    return c.json(created, 201)
  })

  // The route's gate is plain membership: the service decides whether this caller may revoke this key.
  app.delete("/:workspaceId/credentials/:credentialId", requireWorkspaceCapability("workspace.read"), async (c) => {
    const workspaceId = c.req.param("workspaceId")
    const credentialId = c.req.param("credentialId")
    // The service decides by the credential's own workspace, so the URL must name that workspace too.
    const owner = await findCredentialOwner(credentialId)
    if (owner?.credentialKind !== "workspace" || owner.workspaceId !== workspaceId) {
      fail("not_found", "credential not found")
    }
    await revokeCredential(requestActor(c), credentialId)
    return c.body(null, 204)
  })

  // --- Tools -----------------------------------------------------------------

  // What a key the caller made here would reach, read and write: the tools of the workspace's assigned miniapps that
  // their role is shown (`items`, the list `GET /api/tools` gives such a key), and, apart, the deployment's default
  // miniapps with tools that the workspace doesn't assign (`unassigned`): no key reaches those until it does. Every
  // member sees their own. An Organization Admin or operator key that isn't a member acts as an Owner
  // (`authorization.service`).
  app.get("/:workspaceId/tools", requireWorkspaceCapability("workspace.read"), async (c) => {
    const workspaceId = c.req.param("workspaceId")
    const role = c.get("workspaceAuthorization")?.membership?.role ?? "owner"
    const [tools, unassigned] = await Promise.all([
      workspaceTools({workspaceId, role, read: true, write: true}),
      unassignedWorkspaceTools({workspaceId, role}),
    ])
    const body: WorkspaceToolsResponse = {items: tools.map(listed), unassigned: unassignedListed(unassigned)}
    return c.json(body)
  })

  // --- Licenses --------------------------------------------------------------

  // Every member sees the seats they hold; `workspace.licenses.read` sees every license and every seat.
  app.get("/:workspaceId/licenses", requireWorkspaceCapability("workspace.read"), async (c) => {
    const decision = c.get("workspaceAuthorization")
    const seatsOf = decision?.capabilities.includes("workspace.licenses.read")
      ? "everyone"
      : (decision?.membership?.membershipId ?? null)
    const items: LicenseView[] = await listWorkspaceLicenses(c.req.param("workspaceId"), seatsOf)
    return c.json({items})
  })

  // Assigning a seat a member already holds changes nothing; either way the answer is the license with its seats.
  app.put(
    "/:workspaceId/licenses/:licenseId/seats/:membershipId",
    requireWorkspaceCapability("workspace.licenses.assign"),
    async (c) => {
      const license: LicenseView = await assignSeat(
        requestActor(c),
        c.req.param("workspaceId"),
        c.req.param("licenseId"),
        c.req.param("membershipId"),
      )
      return c.json(license)
    },
  )

  // Unassigning a seat nobody holds changes nothing.
  app.delete(
    "/:workspaceId/licenses/:licenseId/seats/:membershipId",
    requireWorkspaceCapability("workspace.licenses.assign"),
    async (c) => {
      await releaseSeat(requestActor(c), c.req.param("workspaceId"), c.req.param("licenseId"), c.req.param("membershipId"))
      return c.body(null, 204)
    },
  )

  // Several seats at once, all of them or none: the answer is every license the pairs name, with its seats.
  app.post("/:workspaceId/seat-assignments", requireWorkspaceCapability("workspace.licenses.assign"), async (c) => {
    const assignments = parseSeatAssignments(await readJsonObject(c))
    const answer: SeatAssignmentsResponse = {
      licenses: await assignSeats(requestActor(c), c.req.param("workspaceId"), assignments),
    }
    return c.json(answer)
  })

  // --- Audit -----------------------------------------------------------------

  app.get("/:workspaceId/audit", requireWorkspaceCapability("workspace.audit.read"), async (c) => {
    const size = pageLimit(c)
    const before = c.req.query("before")
    // One more than the page, to know whether there is another page without a trailing empty one.
    const rows = await listWorkspaceAudit(c.req.param("workspaceId"), {limit: size + 1, ...(before ? {before} : {})})
    const page = rows.slice(0, size)
    return c.json({
      items: page.map(auditEventView),
      next: rows.length > size ? page[page.length - 1]!.eventId : null,
    })
  })

  return app
}

// --- Helpers ---------------------------------------------------------------

/**
 * The workspace as the caller sees it: the summary (the one the gate loaded, or a fresh one from a
 * mutation) with the caller's membership and capabilities from the gate's decision, and what holds it
 * from deletion, so a screen can say why it cannot be deleted before anyone tries.
 */
async function workspaceDetail(
  c: AppContext,
  summary?: WorkspaceSummary,
  memberPolicy?: WorkspaceMemberPolicy,
): Promise<WorkspaceDetail> {
  const decision = c.get("workspaceAuthorization")
  const workspace = summary ?? decision?.workspace
  if (!decision?.allowed || !workspace) throw new Error("a workspace route ran without its authorization decision")
  const principal = c.get("principal")
  return {
    ...workspace,
    membership: decision.membership ?? null,
    capabilities: decision.capabilities,
    // The caller's own standing, so a screen can say why they hold more than their membership's role: an
    // Organization Admin, or an operator key that administers workspaces.
    organizationAdmin:
      !!principal && organizationCapabilities(principal).has("organization.workspaces.administer"),
    deletionHolds: await listDeletionHolds(workspace.workspaceId),
    memberPolicy: memberPolicy ?? (await getMemberPolicy(workspace.workspaceId)),
  }
}

/** The settings a `PATCH /:workspaceId/member-policy` body names: at least one, each a boolean. */
function memberPolicyChanges(body: JsonObject): Partial<WorkspaceMemberPolicy> {
  const changes: Partial<WorkspaceMemberPolicy> = {}
  for (const key of MEMBER_POLICY_KEYS) {
    const value = body[key]
    if (value === undefined) continue
    if (typeof value !== "boolean") fail("invalid_request", `${key} must be a boolean`)
    changes[key] = value
  }
  if (Object.keys(changes).length === 0) {
    fail("invalid_request", `send at least one of ${MEMBER_POLICY_KEYS.join(", ")}`)
  }
  return changes
}

async function ownerMembership(workspaceId: string, mentraUserId: string): Promise<WorkspaceDetail["membership"]> {
  const row = await getActiveMembership(workspaceId, mentraUserId)
  return row ? {membershipId: row.membershipId, role: "owner"} : null
}

function workspaceRole(body: JsonObject): WorkspaceRole {
  const role = body.role
  if (!isWorkspaceRole(role)) fail("invalid_role", `role must be one of ${WORKSPACE_ROLES.join(", ")}`)
  return role
}

function invitationView(row: InvitationRow): InvitationView {
  return {
    invitationId: row.invitationId,
    email: row.email,
    role: row.role,
    expiresAt: row.expiresAt.toISOString(),
    invitedByMembershipId: row.invitedByMembershipId,
  }
}

/** An audit snapshot for display, with anything credential-looking stripped even if a writer ever put it there. */
function snapshot(value: unknown): Record<string, unknown> | null {
  return value ? (redactSecrets(value) as Record<string, unknown>) : null
}

function auditEventView(row: WorkspaceAuditEventRow): AuditEventView {
  return {
    eventId: row.eventId,
    action: row.action,
    actor: {
      kind: row.actor.kind,
      email: row.actor.email ?? null,
      credentialId: row.actor.credentialId ?? null,
      credentialName: row.actor.credentialName ?? null,
      service: row.actor.service ?? null,
    },
    target: snapshot(row.target),
    before: snapshot(row.before),
    after: snapshot(row.after),
    occurredAt: row.occurredAt.toISOString(),
  }
}
