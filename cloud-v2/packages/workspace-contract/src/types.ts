/** Wire types for Core's workspace APIs: the signed service API and the public workspace and organization routes. */
import type {OrganizationCapability, WorkspaceCapability, WorkspaceRole} from "./capabilities"

/**
 * Who is calling Core. A person is a Core user (`mentraUserId`): the same user on the phone and in the
 * browser. A credential is a Core key: a workspace key (`msk_`) or an organization operator key (`mak_`,
 * or an `msk_` admin key made before operator keys).
 */
export type CorePrincipal =
  | {
      kind: "user"
      mentraUserId: string
      email: string | null
      /** Whether the identity provider verified `email`. An unverified email is never an authorization. */
      emailVerified: boolean
      isOrganizationAdmin: boolean
    }
  | {
      kind: "credential"
      credentialId: string
      credentialKind: "workspace" | "organization"
      workspaceId: string | null
      scopes: string[]
      /**
       * Non-empty: the key may act only on these packages. A consumer that lists or acts on packages
       * must filter by it, and must pass `packageName` to `/authorize` for anything package-specific
       * (see {@link AuthorizeRequest.packageName}).
       */
      packageNames: string[]
      label: string
    }

export interface WorkspaceSummary {
  workspaceId: string
  name: string
  status: "active" | "deleted"
  authorizationRevision: number
}

export interface MembershipSummary {
  membershipId: string
  role: WorkspaceRole
}

export type AuthorizeCredential = {type: "bearer"; token: string} | {type: "mentra_user"; mentraUserId: string}

export interface AuthorizeRequest {
  credential: AuthorizeCredential
  workspaceId?: string
  capability?: WorkspaceCapability
  /**
   * The package the request acts on. A package-scoped credential (non-empty
   * `principal.packageNames`) is refused with `package_out_of_scope` for any other package.
   *
   * Omitting it authorizes the capability workspace-wide, package-scoped keys included: Core cannot
   * apply a package restriction to a request that names no package. So every route that reads or
   * changes one package must pass it, and a route that lists packages must itself filter the result
   * by `principal.packageNames`. People and workspace-wide keys are never package-scoped.
   */
  packageName?: string
}

export type DenyReason =
  | "unauthenticated"
  | "not_a_member"
  | "capability_missing"
  | "workspace_not_found"
  | "workspace_deleted"
  | "package_out_of_scope"
  | "credential_invalid"

export interface AuthorizeResponse {
  allowed: boolean
  reason?: DenyReason
  principal: CorePrincipal | null
  workspace?: WorkspaceSummary | null
  membership?: MembershipSummary | null
  capabilities: WorkspaceCapability[]
}

export interface PrincipalResponse {
  principal: CorePrincipal
  /**
   * The person's workspaces, oldest first. `replaceable` is true for their own automatic workspace (the one
   * Core made for them, which they own) while it holds nothing: they are its only member, and it has no
   * pending invitation, key, license that has not ended, or deletion hold. Core deletes such a workspace in
   * the transaction that gives them a membership in another one (accepting an invitation, claiming an
   * imported membership, recovering ownership). An older Core leaves it out.
   *
   * A person may belong to several workspaces. `managesDevice` is true for the one that manages their device
   * (`ManagingWorkspace`): its Fleet installs miniapps on their phone and sees it. An older Core leaves it out.
   */
  workspaces: Array<
    WorkspaceSummary & {
      membership: MembershipSummary
      capabilities: WorkspaceCapability[]
      replaceable?: boolean
      managesDevice?: boolean
    }
  >
}

export interface MembershipCheckEntry {
  role: WorkspaceRole
  capabilities: WorkspaceCapability[]
}

/** Response of `POST /memberships/check`: one entry per requested workspace, null for a non-member. */
export interface MembershipCheckResponse {
  memberships: Record<string, MembershipCheckEntry | null>
}

/**
 * The workspace managing a person's device: their earliest-joined membership in a workspace other than their own
 * automatic one, else their own automatic workspace. A person may belong to several workspaces; only this one's
 * Fleet installs miniapps on their phone and sees it.
 */
export interface ManagingWorkspace {
  workspaceId: string
  name: string
  /** The person's role there. */
  role: WorkspaceRole
  /** Whether it is the person's own automatic workspace, which manages them only while they have no other. */
  automatic: boolean
}

/** Response of `GET /users/:mentraUserId/managing-workspace` (Fleet only): null when the person belongs to none. */
export interface ManagingWorkspaceResponse {
  managing: ManagingWorkspace | null
}

/** Response of `POST /credentials`. The token is shown once. */
export interface ServiceCredentialResponse {
  credentialId: string
  token: string
}

/** Response of `POST /users/resolve-email`: the Mentra user behind a verified account email. */
export interface ResolveEmailResponse {
  mentraUserId: string
}

// --- Deletion holds ---------------------------------------------------------

/**
 * A service's hold on a workspace. While a workspace has any hold, nobody can delete it, an
 * Organization Admin included: the delete is refused with 409 {@link WORKSPACE_HAS_HOLDS_ERROR}
 * until the service clears its hold. Each service has at most one hold per workspace, which it sets
 * with `PUT /workspaces/:workspaceId/deletion-holds/:service` (replacing its previous one) and clears
 * with `DELETE` on the same path.
 *
 * Every set and clear carries `asOf`, the instant the service computed it ({@link DeletionHoldUpdate}),
 * so a call Core applies late never overwrites a newer one.
 *
 * `service` is the service that placed it (`store`); `reason` is a lowercase code
 * ({@link DELETION_HOLD_REASON_PATTERN}, for example `owns_miniapps`); `count`, when present, is how
 * many of the things the reason names the workspace still has. `describeDeletionHold` puts a hold in
 * words.
 */
export interface WorkspaceDeletionHold {
  service: string
  reason: string
  count?: number
}

/**
 * What every set and clear of a hold carries (`PUT` and `DELETE` bodies both): `asOf`, the instant at
 * which the service computed the hold, as an ISO 8601 UTC string with at most millisecond precision
 * (`Date.prototype.toISOString`). Take it just before reading what the hold counts, so the count
 * reflects every change made before it, and make it later than every `asOf` the service sent for the
 * workspace before: an equal `asOf` with a different hold is stale too, and wall clocks repeat, step
 * back and differ between hosts.
 *
 * Core keeps, for each service, the newest `asOf` it has applied, a clear's included, and ignores a
 * set or clear that is not newer (see {@link DeletionHoldsResponse.ignored}): a call that timed out
 * and reached Core late cannot undo a newer one. The same call again, with the same `asOf`, is
 * answered as applied. An `asOf` more than {@link DELETION_HOLD_MAX_FUTURE_SKEW_MS} ahead of Core's
 * clock is 400 `invalid_request`, as is a missing or malformed one.
 */
export interface DeletionHoldUpdate {
  asOf: string
}

/** How far ahead of Core's clock a hold's `asOf` may be: five minutes. */
export const DELETION_HOLD_MAX_FUTURE_SKEW_MS = 5 * 60_000

/** Response of `PUT` and `DELETE /workspaces/:workspaceId/deletion-holds/:service`: every hold on the workspace after the call. */
export interface DeletionHoldsResponse {
  workspaceId: string
  holds: WorkspaceDeletionHold[]
  /**
   * True when Core ignored the call because it has already applied a set or clear from this service
   * with a newer `asOf`, or the same `asOf` and a different hold. Core wrote and recorded nothing, and
   * `holds` are the holds it keeps. A stale call changes nothing, so it is not a failure, but a caller
   * that needs the workspace held (before a publication takes effect) must find its own hold in
   * `holds`: an ignored set leaves whatever the newer call did, a clear included.
   */
  ignored: boolean
}

/** What a hold's `reason` must match: a lowercase code of at most 64 letters, digits and underscores, starting with a letter. */
export const DELETION_HOLD_REASON_PATTERN = /^[a-z][a-z0-9_]{0,63}$/

/** The Store's hold `reason` while a workspace still owns a miniapp that is not deleted; its `count` is how many. */
export const OWNS_MINIAPPS_HOLD_REASON = "owns_miniapps"

/**
 * `error` of the 409 that deleting a workspace answers while any service holds it. The body is
 * {@link WorkspaceHasHoldsErrorBody}: `error_description` says why in words and `holds` lists every hold.
 */
export const WORKSPACE_HAS_HOLDS_ERROR = "workspace_has_holds"

export interface WorkspaceHasHoldsErrorBody {
  error: typeof WORKSPACE_HAS_HOLDS_ERROR
  error_description: string
  holds: WorkspaceDeletionHold[]
}

// --- Change feed ------------------------------------------------------------

/**
 * One entry of Core's change feed (`GET /changes`). `eventId` identifies the event; `seq` is its
 * position in the feed, assigned in commit order, and is the only thing to page by: pass the last
 * `seq` you processed, as a decimal string, as the next request's `after`. The feed leaves out
 * organization-level events (operator keys), so consecutive events can skip `seq` numbers. A
 * skipped number is never a missed event.
 *
 * `workspaceId` is null only for user-level tombstones ({@link USER_DELETED_ACTION}). `action`
 * names the change (`"user.deleted"`, `"workspace.created"`, ...); a receiver treats an action it
 * does not know as a no-op. `target`, `before` and `after` are snapshots whose shape depends on
 * `action` (see the event catalog in Core's `docs/fleet-integration.md`), null when the event has
 * none, with every credential-looking key (`token`, `secret`, `hash`, `password`) removed at any
 * depth.
 */
export interface WorkspaceChangeEvent {
  eventId: string
  seq: number
  workspaceId: string | null
  action: string
  occurredAt: string
  target: Record<string, unknown> | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
}

/**
 * Response of `GET /changes`: events in `seq` order. `next` is the cursor for the following page
 * (the last event's `seq`), or null when the page was not full and there is nothing more yet.
 */
export interface WorkspaceChangesResponse {
  events: WorkspaceChangeEvent[]
  next: string | null
}

/**
 * `action` of the tombstone recorded when a Mentra account is deleted: `workspaceId` is null and
 * `target` is `{mentraUserId}`. A service that keeps data keyed by that user deletes it. Each
 * membership the deletion ended was recorded before it, as a `membership.removed` event.
 */
export const USER_DELETED_ACTION = "user.deleted"

// --- Forwarded principals (Core -> Fleet) ----------------------------------

/**
 * The headers Core adds to a request it forwards to the Fleet integration or to a portal module, beyond the service
 * signature headers (`SERVICE_HEADERS`, with `x-mentra-service: core`). `principal` is the caller as
 * base64url JSON ({@link ForwardedPrincipal}); `principalSignature` is a base64url HMAC-SHA256,
 * keyed with the same secret as the service signature, over `<timestamp>\n<principal header>`.
 * Verify both with `verifyForwardedPrincipal` from `@mentra/workspace-contract/server`.
 */
export const FORWARDED_PRINCIPAL_HEADERS = {
  principal: "x-mentra-principal",
  principalSignature: "x-mentra-principal-signature",
} as const

/** The `x-mentra-service` value of every request Core forwards. */
export const FORWARDING_SERVICE = "core"

/**
 * What a forwarded request covers, decided by Core. A signed-in person's request ({@link UserScope}) covers
 * the whole organization, one workspace (a team), or the person's own account. `public` is a request Core
 * forwards for anyone, signed in or not, and it names no person: only a `public` principal carries it.
 */
export type ForwardedScope =
  | {kind: "organization"}
  | {kind: "workspace"; workspaceId: string}
  | {kind: "person"}
  | {kind: "public"}

/** What a signed-in person's request covers: every scope but `public`, which names no person. */
export type UserScope = Exclude<ForwardedScope, {kind: "public"}>

/** The scope under its first name, when Fleet was the only service Core forwarded to. */
export type FleetScope = ForwardedScope

/**
 * Who a forwarded request is from. Fleet's `/v1/client` only ever receives `phone` principals, and Fleet's
 * `/v1/admin` and a portal module's `/v1/portal` `user` principals, but for a module's public reads, which
 * receive only `public` ones. Which kinds a route accepts is the route's decision: one that serves people
 * refuses a `public` principal, and the one that serves a public read refuses everything else.
 *
 * - `phone`: a signed-in phone session. `email` is the account's verified email, or null; it is a
 *   display attribute and never an identity key.
 * - `user`: a signed-in person. `isOrganizationAdmin` comes from a verified identity email; `email`
 *   may be unverified (`emailVerified`) and is never an authorization. `organizationCapabilities` is
 *   what Core decided the person may do to the organization, and `scope` is what this request covers.
 * - `public`: a request Core forwards for anyone, signed in or not. It names no person, not even one who is
 *   signed in, and covers the `public` scope only: Core vouches that it sent the request, and for nobody.
 * - `credential`: a Core key, which names no person: its ID, its name (`label`), its creator's address
 *   (`createdByEmail`, who answers for it, not who is calling), what Core decided it may do to
 *   the organization, and what this request covers (the organization or one workspace, never a person's own
 *   account). Only an operator key holds organization capabilities. Only a route that takes keys accepts it:
 *   billing's license grants, today; every other route refuses it.
 */
export type ForwardedPrincipal =
  | {kind: "phone"; mentraUserId: string; tenantId: string; sessionId: string; email: string | null}
  | {
      kind: "user"
      mentraUserId: string
      email: string | null
      emailVerified: boolean
      isOrganizationAdmin: boolean
      organizationCapabilities: OrganizationCapability[]
      scope: UserScope
    }
  | {kind: "public"; scope: {kind: "public"}}
  | {
      kind: "credential"
      credentialId: string
      label: string
      /** The address of the person who created the key, answerable for what it does; null when Core has none. */
      createdByEmail: string | null
      organizationCapabilities: OrganizationCapability[]
      scope: Exclude<UserScope, {kind: "person"}>
    }

/**
 * `error` values on 401 responses from the internal service API. The client treats only `invalid_token`
 * from `/principal` as "this bearer token is not valid"; anything else is a service-level failure.
 */
export const INVALID_TOKEN_ERROR = "invalid_token"
export const SERVICE_UNAUTHORIZED_ERROR = "service_unauthorized"

/**
 * `error` value of the 404 that `GET /workspaces/:workspaceId` answers for an unknown workspace. The
 * client reads only this 404 as "no such workspace": a 404 from anything else (a proxy, a wrong base URL,
 * a Core without this API) says nothing about the workspace and is an error.
 */
export const WORKSPACE_NOT_FOUND_ERROR = "workspace_not_found"

/**
 * `error` value of the 404 that `POST /users/resolve-email` answers when no Mentra account has that
 * email verified. As with `workspace_not_found`, the client reads only this 404 as "no such person".
 */
export const USER_NOT_FOUND_ERROR = "user_not_found"

// --- Public workspace API --------------------------------------------------
// The response bodies of Core's workspace and organization routes. Every date is an ISO 8601 string,
// so the same types serve the workspace portal, the admin portal and the Store's Developer Console.

/** A workspace, the caller's membership in it (null for an Organization Admin who is not a member) and what the caller may do there. */
export interface WorkspaceDetail extends WorkspaceSummary {
  /** The caller's own membership, null when they have none. Their role is this, whatever `capabilities` say. */
  membership: MembershipSummary | null
  capabilities: WorkspaceCapability[]
  /**
   * Whether the caller acts as an Owner in every workspace by its standing in the organization: an
   * Organization Admin, or an operator key holding `organization.workspaces.administer`. When their
   * membership's role grants less (or they have none, as a key never does), that is where `capabilities`
   * come from. Optional for servers that predate it.
   */
  organizationAdmin?: boolean
  /**
   * What holds the workspace from deletion: deleting it is refused while this is not empty. Optional for
   * servers that predate holds.
   */
  deletionHolds?: WorkspaceDeletionHold[]
  /**
   * What the workspace's Owners let its members do about their own membership. Optional for servers that
   * predate it, where everything is allowed ({@link DEFAULT_MEMBER_POLICY}).
   */
  memberPolicy?: WorkspaceMemberPolicy
}

/**
 * What a workspace's Owners let its members do about their own membership. Each is allowed until an Owner
 * turns it off (`PATCH /:workspaceId/member-policy`, with `workspace.memberPolicy.manage`). It binds every
 * member who cannot change it: whoever holds `workspace.memberPolicy.manage` there (an Owner, an
 * Organization Admin) is never held by it. It never stops an Admin removing a member, or a person deleting
 * their account.
 */
export interface WorkspaceMemberPolicy {
  /** Members may leave the workspace. Off: leaving is refused with `leave_not_allowed`. */
  membersMayLeave: boolean
  /**
   * Members may join other workspaces. Off: a member accepting another workspace's invitation is refused
   * with `join_not_allowed`, and is not offered such invitations.
   */
  membersMayJoinOthers: boolean
  /**
   * Members whose device this workspace manages may opt out of being managed by it while staying members:
   * have another of their workspaces, or none, manage the device instead. Core stores no such choice yet (the managing workspace follows from join order), so nothing reads this
   * today: it is recorded so that the choice honors it from the day it exists.
   */
  managedMembersMayOptOut: boolean
}

/** A workspace whose Owners set nothing: everything is allowed. */
export const DEFAULT_MEMBER_POLICY: WorkspaceMemberPolicy = {
  membersMayLeave: true,
  membersMayJoinOthers: true,
  managedMembersMayOptOut: true,
}

/** The settings of a {@link WorkspaceMemberPolicy}, in the order a screen lists them. */
export const MEMBER_POLICY_KEYS = [
  "membersMayLeave",
  "membersMayJoinOthers",
  "managedMembersMayOptOut",
] as const satisfies ReadonlyArray<keyof WorkspaceMemberPolicy>

/** The policy a stored (possibly partial or absent) value means: anything not set to `false` is allowed. */
export function memberPolicyOf(stored: Partial<Record<keyof WorkspaceMemberPolicy, unknown>> | null | undefined): WorkspaceMemberPolicy {
  return {
    membersMayLeave: stored?.membersMayLeave !== false,
    membersMayJoinOthers: stored?.membersMayJoinOthers !== false,
    managedMembersMayOptOut: stored?.managedMembersMayOptOut !== false,
  }
}

/** `action` of the audit event recorded when the member policy changes. */
export const MEMBER_POLICY_CHANGED_ACTION = "workspace.member_policy_changed"

/**
 * One row of a workspace's member list. `email` is display-only and never an authorization. `pending`
 * marks a membership imported from the Store whose person has not signed in yet: it has no
 * `mentraUserId` until they do, and holds its role meanwhile.
 */
export interface MemberView {
  membershipId: string
  mentraUserId: string | null
  email: string | null
  /**
   * The person's name from their sign-in, null when Core has none or they haven't signed in. Optional so a
   * portal still works against a Core that doesn't send it.
   */
  name?: string | null
  role: WorkspaceRole
  startedAt: string
  pending: boolean
}

/**
 * What `POST /api/organization/workspaces` answers (201): the new workspace and the person who is its first
 * Owner. The caller, an Organization Admin or an operator key, is not a member of it. `owner` is null for a
 * workspace made with no `owner`, which has no members until the Owner the caller invites accepts.
 */
export interface OrganizationWorkspaceCreated extends WorkspaceSummary {
  owner: {membershipId: string; mentraUserId: string; email: string | null} | null
}

/**
 * A workspace in `GET /api/organization/workspaces`: its summary and how many live Owners it has. 0 for one
 * made with no `owner` until the Owner invited accepts, for one whose last Owner's account was deleted, and
 * for a deleted workspace. Optional for a reader of an older Core, which does not send it.
 */
export interface OrganizationWorkspaceListItem extends WorkspaceSummary {
  owners?: number
}

/** A pending invitation as listed to administrators. It never carries the token or its hash. */
export interface InvitationView {
  invitationId: string
  email: string
  role: WorkspaceRole
  expiresAt: string
  invitedByMembershipId: string | null
}

/**
 * An invitation as the invitee sees it before accepting: what an invitation link is for
 * (`POST /invitations/peek`), and each of the invitations addressed to the signed-in person
 * (`GET /invitations/mine`). It never carries the token or its hash.
 */
export interface InvitationPreview {
  invitationId: string
  workspaceId: string
  workspaceName: string
  /** The invited address. */
  email: string
  role: WorkspaceRole
  /** Who sent it, by email address; null when the system did, or the address is no longer known. */
  invitedByEmail: string | null
  expiresAt: string
}

// --- Mentra App workspace calls (`/api/client/workspaces`) ------------------
// A person may belong to several workspaces; a phone sees the one that manages it (`ManagingWorkspace`), or none.

/** The workspace managing the signed-in phone's person (`GET /api/client/workspaces/mine`), or null when none. */
export interface MyWorkspace {
  workspaceId: string
  name: string
  role: WorkspaceRole
  membershipId: string
  /**
   * Whether it is the person's own automatic workspace, which manages the phone only while they have no other: a
   * workspace they join then manages it instead. Otherwise it keeps managing the phone when they join another. An
   * older Core leaves it out.
   */
  automatic?: boolean
  /**
   * Whether the person may leave it: false when its Owners don't let members leave
   * ({@link WorkspaceMemberPolicy.membersMayLeave}) and the person cannot change that. An older Core leaves it out,
   * which means they may.
   */
  mayLeave?: boolean
}

/** `GET /api/client/workspaces/mine`. */
export interface MyWorkspaceResponse {
  workspace: MyWorkspace | null
}

/** `GET /api/client/workspaces/invitations/mine`: the invitations addressed to the signed-in person. */
export interface PendingInvitationsResponse {
  invitations: InvitationPreview[]
}

/** `POST /api/client/workspaces/invitations/:invitationId/accept`. */
export interface AcceptInvitationResult {
  workspace: MyWorkspace
}

/**
 * `POST /api/client/workspaces/invitations/:invitationId/decline`. Declining twice is idempotent. Decline opens and
 * closes no membership interval.
 */
export interface DeclineInvitationResult {
  invitationId: string
  declined: true
}

/**
 * `POST /api/client/workspaces/leave`. A body is optional: with `workspaceId`, Core leaves that workspace only while
 * the person is in it, and answers `membership_changed` (409) otherwise; without one, the person's workspace.
 */
export interface LeaveWorkspaceRequest {
  workspaceId?: string
}

/** Codes a client workspace call can fail with, so the Mentra App can map each to its own words. */
export const CLIENT_WORKSPACE_ERRORS = {
  /** The person already belongs to a workspace; leave it first. */
  alreadyInWorkspace: "already_in_workspace",
  /** The only Owner cannot leave. */
  lastOwner: "last_owner",
  invitationExpired: "invitation_expired",
  invitationNotFound: "invitation_not_found",
  emailUnverified: "email_unverified",
  /** The membership changed under the call: its role, or the workspace a leave named is no longer the person's. */
  membershipChanged: "membership_changed",
  /** The workspace's Owners don't let members leave it. */
  leaveNotAllowed: "leave_not_allowed",
  /** A workspace the person is in doesn't let its members join other workspaces. */
  joinNotAllowed: "join_not_allowed",
} as const
export type ClientWorkspaceErrorCode = (typeof CLIENT_WORKSPACE_ERRORS)[keyof typeof CLIENT_WORKSPACE_ERRORS]

/** `action` of the change-feed event recorded when an invitee declines. It opens and closes no interval. */
export const INVITATION_DECLINED_ACTION = "invitation.declined"

// --- Membership interval history (Core -> Fleet) -----------------------------

/** Why a membership interval ended. */
export type MembershipIntervalEndReason = "left" | "removed" | "workspace_deleted" | "account_deleted"

/**
 * One continuous stretch of an account's membership in a workspace: one membership generation. It begins when
 * the membership's account is known: for a membership imported from the Store and waiting for its person that is
 * the claim (`membership.claimed`), never the import, so records observed earlier are never counted. A membership
 * that has no account yet is not an interval at all. `end` is null while the membership is open. `role` is the role
 * held now, or the last one before the end; a role change does not split an interval (visibility follows
 * membership, not role), and `roles` lists the role intervals within it. A leave and a later re-join are two
 * intervals with two `membershipId`s.
 * `membership.merged_duplicate` and `membership.replaced` act on memberships with no account and so end no interval.
 */
export interface MembershipInterval {
  membershipId: string
  workspaceId: string
  mentraUserId: string
  role: WorkspaceRole
  /** ISO 8601 UTC. */
  start: string
  /** ISO 8601 UTC, or null while the membership is open. */
  end: string | null
  endReason: MembershipIntervalEndReason | null
  /**
   * The role intervals within this one that overlap the lookback window, oldest first: each role from when it took
   * effect (never before `start`) until the next took effect, the last until `end`. Never empty.
   */
  roles: MembershipRoleInterval[]
  /**
   * Whether the workspace is this person's own automatic workspace (the one Core made for them). It manages their
   * device only while no other membership does, so Fleet ranks it last when it decides which workspace manages them
   * (`ManagingWorkspace`). An older Core leaves it out.
   */
  ownAutomatic?: boolean
}

/** One role held within a membership interval. */
export interface MembershipRoleInterval {
  role: WorkspaceRole
  /** ISO 8601 UTC. */
  start: string
  /** ISO 8601 UTC, or null while the role is still held. */
  end: string | null
}

/** `GET /api/internal/workspaces/workspaces/:workspaceId/members` (service `fleet` only): who is in the workspace now. */
export interface WorkspaceMembersResponse {
  /** Active memberships, oldest first. `name` is null when Core has none; Fleet then shows the full email. */
  members: MemberView[]
}

/**
 * One page of `GET /api/internal/workspaces/membership-intervals` (service `fleet` only).
 *
 * Core returns every interval that overlaps `[windowStart, now]`, where `windowStart` is `now` minus
 * `lookbackDays` (`CLOUD_CORE_FLEET_HISTORY_MAX_DAYS`). An interval still open whose `start` is older than the
 * window is returned with its real `start` and `end: null`, so long-standing members never vanish. One that ended
 * before `windowStart` is not returned. `feedSeq` is the change-feed position the read is consistent with: a
 * consumer applies feed events after it. `next` is an opaque cursor, or null on the last page.
 */
export interface MembershipIntervalsResponse {
  lookbackDays: number
  windowStart: string
  feedSeq: number
  intervals: MembershipInterval[]
  next: string | null
}

/** A credential as shown to people (a workspace `msk_` key or an organization `mak_` operator key). It never includes the token or its hash. */
export interface CredentialView {
  credentialId: string
  prefix: "msk" | "mak"
  name: string
  /** `<prefix>_<env>_…<last4>`, e.g. `msk_prod_…abcd`. */
  display: string
  workspaceId: string | null
  scopes: string[]
  packageNames: string[]
  createdByEmail: string | null
  issuedByService: string | null
  expiresAt: string | null
  lastUsedAt: string | null
  createdAt: string
}

/**
 * A tool of a workspace's miniapps, read from their manifests' routed actions, as a workspace key reaches it over REST
 * (`GET /api/tools` lists a key's; `GET /api/workspaces/:id/tools` lists what a key the caller made would reach).
 */
export interface WorkspaceToolView {
  /** The tool name's prefix: `documentation` for `com.mentra.documentation`. */
  miniapp: string
  /** The action's id. */
  tool: string
  /** `<miniapp>__<tool>`, as MCP clients show it. */
  name: string
  /** The miniapp's name, from its manifest. */
  miniappName: string
  /** The miniapp's icon, as the registry resolved it; null when it has none. An older Core leaves it out. */
  miniappIconUrl?: string | null
  description: string
  /** `read` needs a key with `tools.read`; `write` one with `tools.write`. */
  access: "read" | "write"
  /** A JSON Schema object of the arguments. */
  inputSchema: Record<string, unknown>
  /** A JSON Schema object of the answer's `result`, when the miniapp declares one. */
  outputSchema?: Record<string, unknown>
  /** Where to POST a call, under the tools URL's origin: `/api/tools/<miniapp>/<tool>`. */
  path: string
}

/**
 * A miniapp that offers tools but that the workspace doesn't assign ("Install automatically" is off): one of the
 * deployment's default miniapps. A key reaches none of its tools until the workspace assigns it; these are the tools
 * a key the caller made would reach then, by their role.
 */
export interface UnassignedToolsMiniappView {
  /** The tool names' prefix, as `WorkspaceToolView.miniapp`. */
  miniapp: string
  packageName: string
  /** The miniapp's name, from its manifest. */
  miniappName: string
  /** The miniapp's icon, as the registry resolved it; null when it has none. */
  miniappIconUrl: string | null
  tools: Array<Pick<WorkspaceToolView, "tool" | "name" | "description" | "access">>
}

/**
 * `GET /api/workspaces/:id/tools`: `items`, what a key the caller made would reach (the list `GET /api/tools` gives
 * it), and `unassigned`, the miniapps it would reach too once the workspace assigns them. An older Core leaves
 * `unassigned` out.
 */
export interface WorkspaceToolsResponse {
  items: WorkspaceToolView[]
  unassigned?: UnassignedToolsMiniappView[]
}

/**
 * One entry of a workspace's audit log, newest first. `target`, `before` and `after` are snapshots whose shape
 * depends on `action`.
 *
 * `actor` is who did it: a person (`user`, by `email`), an operator key (`credential`: `credentialId`, the key's
 * name `credentialName`, and `email`, the address of the person who created the key), a service acting for
 * someone (`service`, with their `email`), or Core itself (`system`).
 */
export interface AuditEventView {
  eventId: string
  action: string
  actor: {
    kind: "user" | "credential" | "service" | "system"
    email: string | null
    credentialId: string | null
    /** The key's name when `kind` is `credential`, else null. An older Core leaves it out. */
    credentialName?: string | null
    service: string | null
  }
  target: Record<string, unknown> | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  occurredAt: string
}

/**
 * What the caller may do to this deployment (the organization). `workspaceCreation` says whether this
 * caller may create a workspace: on hosted Core anyone with a verified email may; a Private Cloud may
 * limit creation to Organization Admins (`CLOUD_CORE_WORKSPACE_CREATION`).
 */
export interface OrganizationView {
  capabilities: OrganizationCapability[]
  workspaceCreation: {allowed: boolean; reason: "email_unverified" | "organization_admins_only" | "not_a_person" | null}
}

// --- The miniapp registry ----------------------------------------------------
//
// Core's miniapp registry, over the signed service API at `/api/internal/registry/*`. Fleet checks and names
// miniapps (`check`, `lookup`); the directory reads and archives entries (`entries`, `archive`). The phone's own
// registry calls, and the wire types they share with these, are in `@mentra/cloud-protocol` (`miniapp-registry.ts`).

/** The most URLs one `check` may name. */
export const REGISTRY_CHECK_MAX_URLS = 50
/** The most package names one `lookup` may name. */
export const REGISTRY_LOOKUP_MAX_PACKAGES = 500
/** `403`: the workspace `check` names isn't active, or the person it names isn't a live account. */
export const NOT_A_MEMBER_ERROR = "not_a_member"
/** `404` from `entries`: the registry has no entry for the URL. */
export const REGISTRY_ENTRY_NOT_FOUND_ERROR = "not_found"

/** The age ratings a `miniapp.json` may declare. */
export type RegistryAgeRating = "4+" | "9+" | "13+" | "16+" | "18+"

/**
 * One registry entry, as Core shows it. The same shape as `RegistryEntryView` in `@mentra/cloud-protocol`, which
 * the phone's registry calls answer with.
 */
export interface RegistryEntryView {
  /** The normalized miniapp URL: the entry's key. */
  url: string
  packageName: string
  registrableDomain: string
  /** Null when Core knows only the package name, or doesn't show this caller more (see each route). */
  name: string | null
  version: string | null
  ageRating: RegistryAgeRating | null
  iconUrl: string | null
  /** `verified`: Core read the URL's `miniapp.json` itself. `phone_reported`: Core couldn't; a phone reported it. */
  verification: "verified" | "phone_reported"
  /** Its server asks for sign-in. */
  private: boolean
  /** `archived` when its own status is, or when an archive rule covers it. */
  status: "active" | "archived"
  /** ISO 8601. */
  firstRegisteredAt: string
  /** ISO 8601, or null when Core has never read it. */
  lastVerifiedAt: string | null
}

/**
 * Core's verified copy of a served `miniapp.json`. The fields every copy has are typed here; the rest are kept as
 * served. `ServedMiniappManifestSchema` in `@mentra/cloud-protocol` parses it in full.
 */
export interface RegistryManifest {
  packageName: string
  version: string
  name: string
  description?: string
  /** Relative to the miniapp URL, or an absolute URL. */
  icon?: string
  ageRating?: RegistryAgeRating
  /** The directory's listing: the optional category and screenshots. Not checked by Core. */
  listing?: unknown
  bundle: {url: string; sha256: string}
  [field: string]: unknown
}

/** `GET /api/internal/registry/entries?url=` (the directory): an entry and Core's verified `miniapp.json`. */
export interface RegistryEntryDetail extends RegistryEntryView {
  /** Null unless the entry is verified, and always for a private entry. */
  manifest: RegistryManifest | null
}

export interface RegistryEntryResponse {
  entry: RegistryEntryDetail
}

/**
 * What `check` found at a URL:
 * - `accepted`: Core read a valid `miniapp.json` whose package name passes the domain rule;
 * - `accepted_unverified`: Core couldn't read it, and holds a phone's report of it, or its server asks for sign-in
 *   and refused the assigning admin's token;
 * - `archived`: an archive rule covers it;
 * - `not_a_miniapp`: an invalid `miniapp.json`, a package name its domain doesn't own, or not a public HTTPS URL;
 * - `unreachable`: Core couldn't read it and no phone has reported it;
 * - `unknown`: Core didn't finish checking it in time, or the admin has registered too many URLs this hour. Never a
 *   yes: ask again later.
 */
export type RegistryCheckStatus =
  | "accepted"
  | "accepted_unverified"
  | "archived"
  | "not_a_miniapp"
  | "unreachable"
  | "unknown"

export const REGISTRY_CHECK_STATUSES: readonly RegistryCheckStatus[] = [
  "accepted",
  "accepted_unverified",
  "archived",
  "not_a_miniapp",
  "unreachable",
  "unknown",
]

/** `POST /api/internal/registry/check` (Fleet): the URLs an admin is assigning, at most 50. */
export interface RegistryCheckRequest {
  /** Each a miniapp URL, normalized as `normalizeMiniappUrl` does. */
  urls: string[]
  /** The assigning workspace: a private miniapp's token names it. */
  workspaceId: string
  /** The assigning admin: the person registering an unknown URL. */
  mentraUserId: string
}

/** One URL's answer, in the order asked, with the URL as it was sent. */
export interface RegistryCheckResult {
  url: string
  status: RegistryCheckStatus
  /** The URL's package; null when Core doesn't know it. */
  packageName: string | null
  /** The miniapp's name; null when Core doesn't know it, or for a private miniapp whose server refused the admin. */
  name: string | null
  /** The icon's absolute HTTPS URL, under the same rule as `name`. */
  iconUrl: string | null
  /** Its server asks for sign-in. */
  private: boolean
  /** ISO 8601: when Core answered for this URL. */
  checkedAt: string
}

export interface RegistryCheckResponse {
  results: RegistryCheckResult[]
}

/** `POST /api/internal/registry/lookup` (Fleet): names for a workspace's views, for at most 500 packages. */
export interface RegistryLookupRequest {
  workspaceId: string
  packageNames: string[]
}

/**
 * A package as a workspace's views name it: from the package's most recently verified active entry (a
 * phone-reported one when none is verified). `archived` is true when every entry for the package is archived. A
 * private miniapp's `name` and `iconUrl` are null unless the workspace assigned the package through Fleet.
 */
export interface RegistryLookupEntry {
  name: string | null
  iconUrl: string | null
  private: boolean
  archived: boolean
}

export interface RegistryLookupResponse {
  /** Every package asked about; null for one the registry has no entry for. */
  entries: Record<string, RegistryLookupEntry | null>
}

/**
 * One of the miniapps this Core's deployment gives every phone (`GET /api/client/deployment`), and the address phones
 * install it from: `@mentra/cloud-protocol`'s `firstPartyMiniappUrl` on the deployment's miniapp host
 * (`CLOUD_CORE_MINIAPPS_URL`). `url` is null when Core isn't told that host.
 */
export interface RegistryDeploymentDefault {
  packageName: string
  url: string | null
}

/** `GET /api/internal/registry/defaults` (Fleet): every default miniapp of this deployment, in Core's order. */
export interface RegistryDeploymentDefaultsResponse {
  defaults: RegistryDeploymentDefault[]
}

/** `429` from `versions`: the admin has had Core read too many URLs this hour. `Retry-After` says when to ask again. */
export const REGISTRY_RATE_LIMITED_ERROR = "rate_limited"

/** `POST /api/internal/registry/versions` (Fleet): the miniapp URL an admin is choosing a version of. */
export interface RegistryVersionsRequest {
  /** A miniapp URL, normalized as `normalizeMiniappUrl` does. */
  url: string
  /** The workspace that assigns it: a private miniapp's token names it, as for `check`. */
  workspaceId: string
  /** The admin choosing: the person the read is made for and counted against. */
  mentraUserId: string
}

/** One build a `miniapp.json` names: a version, its ZIP's URL as served (relative to the miniapp URL, or absolute) and its SHA-256 in lowercase hex. */
export interface RegistryMiniappBuild {
  version: string
  url: string
  sha256: string
}

/**
 * Why Core has no `miniapp.json` to list versions from:
 * - `sign_in_required`: the URL's server asks for sign-in and didn't serve the miniapp to the admin's token;
 * - `unreachable`: Core couldn't read the URL (a host only phones reach, a timeout, a server that turns Core away);
 * - `not_a_miniapp`: an invalid `miniapp.json`, a package name its domain doesn't own, or not a public HTTPS URL;
 * - `archived`: an archive rule covers it.
 */
export type RegistryVersionsUnreadableReason = "sign_in_required" | "unreachable" | "not_a_miniapp" | "archived"

export const REGISTRY_VERSIONS_UNREADABLE_REASONS: readonly RegistryVersionsUnreadableReason[] = [
  "sign_in_required",
  "unreachable",
  "not_a_miniapp",
  "archived",
]

/**
 * What a miniapp URL serves now, read by Core for this request and never answered from its stored entry:
 * - `read`: its package, the latest build (`bundle`) and the versions it lists, highest first as served. `versions`
 *   is null when its `miniapp.json` lists none, or lists something that isn't a list of versions. `private` says its
 *   server asked for sign-in and admitted the admin. `deploymentDefault` says the package is one of the miniapps this
 *   Core's deployment gives every phone (`GET /api/client/deployment`), which phones keep current from the
 *   deployment's own host whatever URL a workspace assigns;
 * - `unreadable`: Core has nothing to list, and why.
 * `configuration` is the managed settings the latest build declares, which MFM checks before it uses them.
 * `readAt` is when Core answered, ISO 8601.
 */
export type RegistryVersionsResponse =
  | {
      url: string
      status: "read"
      packageName: string
      private: boolean
      deploymentDefault: boolean
      latest: RegistryMiniappBuild
      versions: RegistryMiniappBuild[] | null
      /** The latest `miniapp.json`'s `configuration` (managed settings) as served, unchecked; null or absent when it has none (absent from a Core before managed settings). */
      configuration?: unknown
      readAt: string
    }
  | {url: string; status: "unreadable"; reason: RegistryVersionsUnreadableReason; readAt: string}

/** What an archive rule names: a miniapp URL, a package name, a registrable domain, or a `mentraUserId`. */
export type RegistryArchiveRuleKind = "url" | "package" | "domain" | "account"

export interface RegistryArchiveRule {
  kind: RegistryArchiveRuleKind
  value: string
}

/** `POST /api/internal/registry/archive` (the directory): a staff member archives through the directory. */
export interface RegistryArchiveRequest {
  rule: RegistryArchiveRule
  reason: string
  /** The staff member, recorded as the actor (`store:<actorEmail>`) in Core's admin audit log. */
  actorEmail: string
}

export interface RegistryArchiveResponse {
  /** The rule as Core stores it (a URL normalized, a domain lowercased). */
  rule: RegistryArchiveRule
  /** False when the rule already existed; it keeps its first reason and author. */
  created: boolean
  /** How many entries this call moved to archived. */
  entriesArchived: number
}

/**
 * What registering a miniapp URL came to (`POST /api/internal/registry/register`, the directory): `accepted` (Core
 * read and verified it), `accepted_unverified` (Core couldn't read it, and only a phone has reported it), `archived`,
 * or why it isn't a miniapp Core can register: `invalid_manifest`, `domain_mismatch` (its package name isn't on its
 * domain), `not_https`, `local_network_url`, or `unreachable` (Core couldn't read it and no phone has reported it).
 */
export type RegistryRegisterOutcome =
  | "accepted"
  | "accepted_unverified"
  | "archived"
  | "invalid_manifest"
  | "domain_mismatch"
  | "not_https"
  | "local_network_url"
  | "unreachable"

export const REGISTRY_REGISTER_OUTCOMES: readonly RegistryRegisterOutcome[] = [
  "accepted",
  "accepted_unverified",
  "archived",
  "invalid_manifest",
  "domain_mismatch",
  "not_https",
  "local_network_url",
  "unreachable",
]

/**
 * Why Core registered nothing for the person: their token isn't one Core accepts (`invalid_token`), it is a key and
 * not a person (`not_a_person`), their email isn't verified (`email_unverified`), or they registered the hour's
 * allowance of URLs already (`rate_limited`, with the seconds until they may again).
 */
export type RegistryRegisterRefusal = "invalid_token" | "not_a_person" | "email_unverified" | "rate_limited"

/** The directory's registration, as the client answers it: Core's outcome, or why it registered nothing. */
export type RegistryRegisterAnswer =
  | {outcome: RegistryRegisterOutcome}
  | {refused: RegistryRegisterRefusal; retryAfterSeconds?: number}
