# Workspaces and keys

Core owns who belongs to which team and what they may do there.

- An **organization** is one Core deployment and its database. It has no
  identifier: services reach it at its URL.
- A **workspace** is a team inside the organization. Core stores its id
  (`ws_…`), name, memberships, invitations, keys and audit trail.
- A person is a Core user (`mentraUserId`), the same one the Mentra App has. A
  person can belong to any number of workspaces, with an independent role in
  each. One of them manages their device ([The managing
  workspace](#the-managing-workspace)).

## Roles and capabilities

Roles are cumulative: each holds everything the one before it holds.

| Capability | Member | Developer | Admin | Owner |
| --- | --- | --- | --- | --- |
| `workspace.read`, `miniapps.access` | Yes | Yes | Yes | Yes |
| `miniapps.publish`, `miniapps.credentials.create` | | Yes | Yes | Yes |
| `workspace.members.read`, `workspace.members.manage`, `workspace.settings.manage`, `workspace.audit.read`, `workspace.credentials.revoke`, `fleet.read`, `miniapps.assign`, `workspace.licenses.read`, `workspace.licenses.assign`, `workspace.billing.manage` | | | Yes | Yes |
| `workspace.roles.managePrivileged`, `workspace.memberPolicy.manage`, `workspace.delete` | | | | Yes |

- Admins invite, remove and change Members and Developers. Only Owners grant,
  demote or remove Admins and Owners, on either side of the change.
- A workspace keeps at least one Owner: the last Owner cannot leave, be demoted
  or be removed. Concurrent changes are serialized in a transaction on the
  workspace, so two Owners demoting each other at once leave one Owner. A
  workspace can still be without an Owner: one an organization administrator
  made for an Owner who is invited next ([APIs](#apis)), and one whose last
  Owner deleted their account. Organization Admins act as an Owner there, and
  `/api/organization/workspaces/:workspaceId/owners` or an Owner invitation
  gives it one.
- Owners decide what members may do on their own (the **member policy**): leave
  this workspace, join other workspaces, and, for those it manages, opt out
  of being managed by it. All three are allowed until an Owner turns one off
  (`PATCH /:workspaceId/member-policy`, with `workspace.memberPolicy.manage`),
  and each change is in the audit log (`workspace.member_policy_changed`). The
  policy holds everyone who cannot change it: Members, Developers and Admins,
  never an Owner or an Organization Admin. With leaving off, a leave is refused
  (`403 leave_not_allowed`); an Admin still removes a member, and a person still
  deletes their account. With joining off, accepting another workspace's
  invitation is refused (`403 join_not_allowed`) and none is listed to the
  person. The third is recorded for when a person can choose their managing
  workspace; nothing reads it yet. A workspace's detail carries the policy
  (`memberPolicy`), and the phone's `GET /api/client/workspaces/mine` says
  whether the person may leave (`mayLeave`).
- Renaming, changing the member policy, changing a role and removing a member carry the workspace revision
  the caller last saw (`expectedRevision`); a stale one answers
  `409 membership_changed`.
- Membership rows are never deleted. Leaving or removal ends the membership and
  keeps it as history, with every role it held; rejoining starts a new one.
- The member list (`GET /:workspaceId/members`, the same on the workspace and
  admin portals' routes) names each member. `name` is the last one a sign-in
  through Core's provider carried, trimmed, read for the whole list in one
  query; a sign-in that carries no name keeps the one Core has. It is `null`
  when no sign-in has carried a name, when the person has not signed in through
  the provider, and for a pending imported membership; the `email` stays the
  one the membership was made for. `signInProvider` is `"microsoft"` for an
  account from a Microsoft directory and `null` for a Mentra account, read from
  the account and never from its email.
- Every member sees the licenses they hold; Admins and Owners see every product and
  assign its licenses ([Licenses](licenses.md)). Ending a membership frees
  its licenses, and deleting a workspace ends its products.

**Organization Admins** are the people whose verified email is on
`CLOUD_CORE_ADMIN_EMAILS` or in a domain on `CLOUD_CORE_ADMIN_EMAIL_DOMAINS`.
They hold every organization capability (`organization.workspaces.administer`,
`organization.credentials.manage`, `organization.incidents.read`,
`organization.supportProfiles.read`, `organization.fleet.administer`,
`organization.licenses.read`, `organization.registry.administer`,
`organization.licenses.grant`) and act as
Owner in every workspace, which is how they recover a workspace whose Owners
are gone. Recovery names an existing account; a deleted account is refused
(`404 user_not_found`). An operator key may be given any of these capabilities
and then does the same, never creating a credential ([Keys](#keys)).

## The workspace portal

The workspace portal (Mentra Portal, a separate site built on `/api/portal/*`) is centred on the current workspace. A switcher at
the top of the sidebar shows it and your role (your membership's; "Member · Organization
Admin" when an Organization Admin's powers go beyond it), and its menu lists your workspaces,
each with your role, the one that manages your device marked "Manages your device". Choosing one
opens it (`/?workspace=<workspaceId>`, which then becomes the bare address). Under the switcher,
"Pending invitations" links to `/invitation` while you have any.

**Addresses.** Your own workspace is never in the address: `/licenses`
([Licenses](licenses.md#in-the-workspace-portal)), `/members` (members, with pending
invitations under them) and `/settings` are its pages. The sidebar lists Licenses, Members and
Settings, in that order, and offers only what your role opens; Fleet Management (`/fleet`), where
Fleet is installed, is its own group under them. `/` opens the current workspace's first sidebar
page. Another workspace is named
by `?workspace=<workspaceId>` on any of them, which is how an Organization Admin opens a
customer's; the sidebar's links carry it exactly when the workspace is not the one the bare
address opens, and a `?workspace=` that names the bare address is dropped from the address in
place. A `?workspace=` you cannot open is "Workspace not found". The older
`/w/<workspaceId>[/<page>]` addresses redirect to these, keeping their query
(`?purchase=`, `?fleet=`). There is no personal page: `/account/billing` is "Page not found".

**Admin tools.** An Organization Admin also sees an "Organization Admin" group in every
workspace's sidebar with one page, **Admin tools** (`/admin`): the workspace's licenses with
**Grant licenses** and **End grant** ([Licenses](licenses.md#granting-licenses)), **Make owner**
(by account email or Mentra user id, `POST /api/portal/organization/workspaces/:workspaceId/owners`),
the workspace's keys, to see (Read or Read/Write) and revoke (members create them under Integrations → Keys), **Reset licenses & billing** on dev and staging, and the workspace's audit
log. Where an Organization Admin's powers are what let them manage the workspace (they are not
its Owner), and on Admin tools, a blue "Organization Admin" ribbon runs across the top of the
page. The admin portal's Workspaces page lists every workspace with **Manage workspace ↗**, which
opens it here; it learns this portal's address from `GET /api/admin/me` (`portal.url`, from
`CLOUD_CORE_ENTERPRISE_PORTAL_URL`).

**The current workspace** is `?workspace=` when the address has one; else the workspace this
browser tab last opened from your own list while it is still there (remembered in the browser,
never an authority, and another tab's pick does not move this one); else your first (oldest)
workspace; else none. A workspace you reach only as an Organization Admin is never remembered.

**The first run.** With no current workspace, the portal shows the invitations you can accept in
place, at the address you came to; another account's invitation does not count. With none, it
asks Core for your workspace (`POST /api/portal/workspaces/ensure`) and shows "Setting up your
workspace" while it does, then opens it at the same address, so a `?buy=` link survives.
Core answers with your workspace if you have one and makes one named for you ("Dana Reyes's
Workspace") if not. If that fails, or Core answers but your list still has no workspace, the page
says "Couldn't set up your workspace." with **Try again**. Nothing is made while the portal cannot
tell whether an invitation waits (a dropped connection or a server error reading your invitations
or the link's): the page says so, with **Try again**, and **Dismiss** for a link. Someone who may
not have a workspace (an unverified email, or a deployment where only Organization Admins create
them), or whom Core refuses with a `403` because the rules changed after the page loaded, sees
"You're not in a workspace yet." with the reason ("You can't create a workspace with this
account." when Core gave none) and "Open an invitation link someone sent you to join their
workspace." Accepting an invitation from the first run keeps
the address, now in the joined workspace.

An invitation link lands on `/invitation`, which reads the token from the tab's session storage.
A link Core reports as no longer valid is shown as such once and then forgotten. Pending
invitations are the link's and those addressed to your verified email, each shown once;
**Dismiss** hides one in this browser only (Core does not record a refusal, and its link keeps
working). The sidebar has no link to the Developer Console. Company sign-in
(enterprise orgs and trusted issuers) is not in the navigation; its pages stay reachable
at `/enterprise` until it returns as workspace settings.

The sign-in page's button reads "Sign into Mentra account", with nothing under it.

**Members** lists each member by name over email (the email alone where Core has no
name), with a "You" mark on your own row, "Pending first sign-in" on an imported
membership, their role, the licenses they hold and when they joined (the date is left
out on a tablet or a phone, where each row stacks). Nothing on a row opens anything;
licenses are assigned from the Licenses page.

- **Licenses.** Where billing's catalog can be read, and you hold
  `workspace.licenses.read` in a workspace with a product that has not ended, the list
  has a Licenses column: a chip per product the member holds a license for (three chips
  and "+n" past four), "None", or "After first sign-in" for a pending membership. The
  chips only show: licenses are assigned from the Licenses page ([the portal's
  Licenses](licenses.md#in-the-workspace-portal), [Assigning
  licenses](licenses.md#assigning-licenses)). Without the catalog, and on a Private
  Cloud, the list has no column.
- **The row's menu** ("…", named for the member, with `workspace.members.manage`) holds
  Change role to each role you may move that member to, and Remove from workspace,
  which asks first in a dialog ("Remove <name> from this workspace?", Cancel and a
  destructive Remove; a refusal is shown inside it). Neither is offered on your own
  row (you leave in Settings, and another Owner or an Organization Admin changes your
  role), and a row has no menu where neither is yours to do. Both carry the revision
  you last saw (`409 membership_changed`), and a role change that fails says so above
  the list.
- **An Organization Admin** sees each member's Mentra user id and a Copy id button,
  for making someone an Owner on the workspace's Admin tools page (below).

## Creating and joining

- Anyone signed in with a verified email may create a workspace and becomes its
  Owner. A Private Cloud may limit creation to Organization Admins with
  `CLOUD_CORE_WORKSPACE_CREATION=organization-admins`.
- **The automatic workspace.** `POST /ensure` (no body) answers the caller's
  workspace as a workspace detail: `200` with their oldest workspace (the first
  `GET /` gives: the one created first), whatever made it, or, when they have none, `201` with a
  new one made for them, with them as its Owner. The same rules as creating
  apply to that one (`403 email_unverified`, and `403 forbidden` for a
  non-admin under `organization-admins`); someone with a workspace gets it
  either way. The new workspace is marked automatic, and its
  `workspace.created` event carries `after.automatic: true`. Its name is the
  person's last sign-in name, trimmed with inner whitespace collapsed, and
  "'s Workspace" ("Dana Reyes's Workspace"). Without a name it is made from the
  verified email's local part, any `+tag` dropped, split on `.`, `_` and `-`,
  each word capitalized ("john.smith+x@…" is "John Smith's Workspace"); without
  either it is "My Workspace". The person's part is cut so the whole is at most
  80 characters; invisible format characters (zero-width spaces, bidi marks)
  are dropped, and the cut never splits a character or an emoji sequence. Each ensure writes the person's `users` row
  (`portalWorkspaceAt`) in its transaction before it looks for their
  memberships, so two at once (two tabs, or a retry racing its first try)
  conflict there, the one retried finds the other's workspace, and the person
  ends with one. A join (below) writes that row too, so an ensure never answers
  a workspace a join is deleting. Core does not look at invitations here: the portal decides
  when to ask.
- An automatic workspace **holds nothing** while its Owner is its only member
  (an imported membership waiting for sign-in counts as another) and it has no
  pending invitation, unrevoked key, license that has not ended, or deletion
  hold. `GET /` marks each of the caller's workspaces `replaceable`: `true`
  only for their own automatic workspace, which they own, while it holds
  nothing. A workspace made with `POST /` never is.
- **Giving way.** In the transaction that gives a person a membership in
  another workspace, their automatic workspaces that hold nothing are deleted
  (`yieldAutomaticWorkspace`): accepting an invitation (by token or by id,
  after its checks), claiming an imported membership (`claimPendingMemberships`,
  when it moves a membership to the person rather than merging it into one they
  hold), and `recoverOwnership` when it creates the membership. The deletion is
  the workspace deletion's own steps without the typed name: the memberships
  end (`workspace_deleted`), `workspace.deleted` is recorded with
  `after.reason: "joined_another_workspace"` (for the person, or for the system
  in a claim), and the deletion and the join commit together or not at all, so
  both are on the change feed or neither is. The workspace being joined is never
  the one deleted. A workspace that holds anything is kept, as is any the person
  did not make for themselves: one where they are a Member or share ownership,
  or one made with `POST /`. A workspace that is kept stays beside the one
  joined: a person may belong to several, so nothing refuses the join and a
  claim takes every imported membership. (Before multiple workspaces, Core
  refused such a join with `409 already_in_workspace`; an older Core still
  does.)
- <a id="the-managing-workspace"></a>**The managing workspace.** A person's
  phone is managed by at most one of their workspaces: Fleet installs that
  workspace's miniapps, and a miniapp token names it first. It is the
  earliest-joined membership (when the person took it up: `claimedAt` for an
  imported membership, else `startedAt`; then the membership id) in a
  workspace that is not the person's own automatic workspace, else their own
  automatic workspace, else none. So the first real workspace someone joins
  keeps managing them until they leave it; a later join never takes it over;
  leaving passes it to the next by the same rule; and someone else's automatic
  workspace that a person joined is a real one to them. Nothing is stored: it
  follows from the memberships (`managing-workspace.service`). The Mentra App's
  `GET /api/client/workspaces/mine` answers it, with `automatic: true` when it
  is the person's own automatic workspace (a workspace they join then manages
  the phone instead), `GET /` marks it
  `managesDevice: true`, and Fleet reads it from
  `GET /api/internal/workspaces/users/:mentraUserId/managing-workspace`
  ([Fleet integration](fleet-integration.md#the-managing-workspace)). The
  automatic workspace yields to any other only while Fleet is on for every
  workspace.
- An invitation names an email, a role and an expiry (14 days). Admins invite
  Members and Developers, Owners anyone. Core stores only a hash of the
  invitation token; the link carries the token. The email names the inviter.
  The invitee opens the link in the workspace portal, signs in with that
  verified email, and accepts. Signed in with that verified email, they also see
  the invitation without the link (`GET /invitations/mine`) and can accept it by
  its id, with the same checks.
  Accepting adds the membership without touching others. A newer invitation to
  the same address replaces the pending one.
- An invitation is only as good as its inviter, and records the authority it
  was sent with. Sent on a membership whose role grants it, it is revoked when
  that membership ends and refused at acceptance once the role no longer grants
  the invited role. Sent by an Organization Admin on the organization's
  authority, it is refused while the inviter's email is off the admin allowlist,
  and revoked when their account is deleted. Sent by an operator key, it names
  no inviter and is refused once the key no longer validates or administers
  workspaces (revoking the key voids it). A person or key may send 100
  invitations an hour, and a workspace hold 200 pending ones; replacing the
  pending invitation to an address does not count against that.
- Memberships imported from the Mentra Miniapp Store's developer organizations
  ([Store integration](store-integration.md#moving-developer-organizations-from-the-store))
  wait for their person's first sign-in with a matching verified email. Until
  then the member list shows them as pending (`pending: true`, `mentraUserId`
  and `name` null), and the portals mark them "Pending first sign-in". They
  hold their role meanwhile: a pending Owner counts toward the last Owner while
  a verified email can still claim it (its legacy identity exists), Admins
  change or remove them like any other member, and the keys they created
  validate.
- Deleting a workspace ends its memberships and revokes its keys and
  invitations at once, and forgets the miniapps it assigned through Fleet
  ([Fleet integration](fleet-integration.md#assigned-miniapps)). It is refused (`409 workspace_has_holds`) while a
  service holds the workspace, whoever asks, Organization Admins included: the
  Mentra Miniapp Store holds a workspace while it owns any miniapp that is not
  deleted, a draft included, and the portals say so where the delete is ("This
  workspace still owns 3 miniapps. Delete them in the Developer Console
  first."). Once the miniapps are deleted, the Store clears its hold and the
  workspace can be deleted ([Store
  integration](store-integration.md#deletion-holds)).
- Deleting a Mentra account first marks it deleted, which makes it no
  principal at all (see `signin.md`), so it can neither create nor join a
  workspace, and its owner memberships never count toward the last Owner. It
  then ends that person's memberships and revokes the keys (both kinds) and
  pending invitations they created. It then clears their
  identity from the rows that stay as history: the email on their membership
  rows, the creator's email and user id on their keys, their address on keys a
  service issued at their request, and the inviter's email and user id on their
  invitations. Membership rows keep the opaque user id their history is keyed
  by, and audit events keep what they recorded. The last write of the transaction
  that ends the memberships is a `user.deleted` event, on the change feed services
  read ([Fleet integration](fleet-integration.md#account-deletion)).

## Keys

Both kinds are shown once, at creation, and Core keeps only the SHA-256 of the
secret. A token is `<prefix>_<env>_<id>.<secret>`; Core accepts only the
environment labels it is configured for.

- **Workspace keys** (`msk_…`) belong to one workspace and its creator's
  membership, and act as that person. Developers, Admins and Owners create them
  in the workspace portal's **Integrations → Keys**, with **Read** (always) and,
  if they choose, **Write**, and an optional expiry. Read gives the key the read
  capabilities its creator's role holds now (`tools.read`, and `fleet.read` for
  an Admin or Owner); Write adds the write ones (`tools.write`, and
  `miniapps.assign` for an Admin or Owner). So a Developer's Write key changes
  data through miniapp tools but never Fleet's settings, and demoting the creator
  narrows every key they made, while their leaving or removal revokes it. A key
  stores only its access (`["read"]` or `["read", "write"]`); Core works out its
  capabilities from that and the creator's role each time it validates the key
  (`keyCapabilities` in the workspace contract), and Fleet forwarding, the
  Mentra MCP and `/api/tools` all authorize from those capabilities. Developers
  revoke their own keys; Admins and Owners can revoke any, and Organization
  Admins see and revoke them under **Admin tools**. Workspace keys hold no
  organization capability, never publish, and never administer people, keys or
  workspaces. Keys made before Read and Write stored capability names: at
  startup Core rewrites each live one, idempotently and audited as the system
  (`credential.scopes_changed`): one with `tools.write` or `miniapps.assign`
  becomes Read/Write, one with `tools.read` or `fleet.read` becomes Read, and any
  other (a publish-only key, or one no member created) is revoked. Until then an
  old key validates with no capability, so it is refused rather than widened.
- **Operator keys** (`mak_…`) are for tools that act for the organization, such
  as `scripts/fetch-incident-logs.sh` or sales tooling that sets up a customer's
  workspace. An Organization Admin creates one in the admin portal's **Operator
  keys** page with any of the organization capabilities as its scopes, and the
  key can then do what an Organization Admin can, as far as those scopes allow:
  with `organization.workspaces.administer` it lists and creates workspaces,
  names Owners and acts as an Owner in every workspace (members, invitations,
  workspace keys, licenses and seats, settings, audit), without ever being a
  member. One rule is not a scope: **a key never creates a credential**, so no
  key makes an operator key, a workspace key or a website's client secret, and a
  leaked key cannot mint another that would outlive its own revocation. With
  `organization.credentials.manage` a key lists and revokes operator keys. What
  a key does is recorded in the audit logs under the key's id and name and the
  email of the person who created it. It works only while its creator's email
  stays on the Organization Admin allowlist, so create shared keys from an admin
  who will stay. A key whose creator is admitted by
  `CLOUD_CORE_ADMIN_EMAIL_DOMAINS` keeps working while the domain is listed:
  revoke it when that person leaves.
- **Admin keys made before operator keys** (`msk_…` with their address,
  `api-key@<keyId>.local`, on `CLOUD_CORE_ADMIN_EMAILS`) become operator keys
  at Core's startup, with every operator scope, and keep their tokens. One
  converted earlier with fewer scopes is given every one at the next start, and
  the change is recorded as the system (`credential.scopes_changed`). They work
  while that address stays on the allowlist. Operator keys made as such keep
  the scopes they were created with.

## APIs

The same handlers serve each portal under its own route group, so each portal's
session authenticates only its own routes:

| Route group | Who | Authenticates with |
| --- | --- | --- |
| `/api/portal/workspaces/*` | The workspace portal | Its session, or a bearer |
| `/api/portal/billing/*` | The workspace portal | Its session, or a bearer; forwarded to the billing module ([Portal modules](portal-modules.md)) |
| `/api/portal/organization/workspaces/:workspaceId/{owners,license-grants}`, `/api/portal/workspace-license-resets/*` | The workspace portal's Admin tools page, for Organization Admins: only the organization routes it uses, never operator keys or the list of every workspace | Its session, or a bearer |
| `/api/admin/workspaces/*`, `/api/admin/organization/*` | The admin portal | Its session, or a bearer |
| `/api/workspaces/*`, `/api/organization/*` | Servers and tools | Identity-provider access tokens and Core keys |

Workspace routes (`GET`/`POST /`, `POST /ensure`, `GET`/`PATCH`/`DELETE /:workspaceId`,
`/member-policy`, `/members`, `/invitations`, `/invitations/mine`, `/invitations/peek`, `/invitations/accept`
(by `token` or `invitationId`), `/credentials`, `/leave`, `/audit`, and `/licenses` with
its seats and `/seat-assignments`, [Licenses](licenses.md#assigning-licenses)) are for people
and operator keys; a workspace key gets 403. What is about the caller's own standing is a
person's only, and an operator key gets 403 there too: `GET`/`POST /`, `/ensure`,
`/invitations/mine`, `/invitations/peek`, `/invitations/accept`, `/invitations/decline`
and `/leave`; so is creating a workspace key (`POST /:workspaceId/credentials` with `{name, access, expiresAt?}`, `access` being `["read"]` or `["read", "write"]`; a body with `scopes` or `packageNames` is refused). On the
rest, an operator key holding `organization.workspaces.administer` acts as an Owner, and one
without it gets 403 `not_a_member`. A workspace's detail says whether the caller acts as an
Owner by organization standing, an Organization Admin or such a key (`organizationAdmin`).
Audit events name their subject: `target.email` for memberships and invitations,
`target.name` for keys; and their actor: a key as `{kind: "credential", credentialId,
credentialName, email}`, `email` being its creator's. Each checks
the caller's capability in that workspace. A workspace's detail lists what holds it
from deletion (`deletionHolds`), and `DELETE /:workspaceId` answers
`409 workspace_has_holds` with those holds while there are any. `GET /api/organization` tells any
caller, a key included, its organization capabilities and whether it may create
a workspace for itself (a key never may). With `organization.workspaces.administer`,
`GET /api/organization/workspaces` lists every workspace (`?query=` finds those whose name contains
the text, case-insensitively, or whose id is exactly it; with `&emails=true` also those with an active member
(the email too case-insensitively)
or a pending invitation whose email contains it; each with `owners`, how many live Owners
it has; 0 means it has none now, as one still waiting for the Owner invited to it, or one whose
last Owner deleted their account), `POST /api/organization/workspaces`
`{name, owner: {email} | {mentraUserId}}` creates one whose first Owner is that person (the
caller is not a member; the person's empty automatic workspace gives way), or, with no `owner`,
one with no members yet (`owner: null` in the answer), for a person who has no account: the
caller then invites them as its Owner (`POST /api/workspaces/:workspaceId/invitations`,
`role: "owner"`), and they sign up from the invitation. An `owner` that names nobody is still
`404 user_not_found`, and
`/api/organization/workspaces/:workspaceId/owners` makes a person (by Core user id, or on
hosted Core by confirmed email) an Owner. With `organization.credentials.manage`,
`/api/organization/credentials` lists and revokes operator keys; creating one is a person's
only. A person or an operator key holding the capability may call each of them. With `organization.licenses.grant`,
`POST /api/organization/workspaces/:workspaceId/license-grants` gives a workspace
licenses of a product until a date without a sale
([Granting licenses](licenses.md#granting-licenses)), and
`POST /api/organization/workspaces/:workspaceId/license-grants/:product/end` ends
such a grant before its date ([Ending a grant early](licenses.md#ending-a-grant-early)).

`/api/admin/*` checks a capability per area: incidents
(`organization.incidents.read`), support profiles
(`organization.supportProfiles.read`), licenses (`organization.licenses.read`), the
miniapp registry (`organization.registry.administer`; a key registers URLs as itself, no account), and the
websites that sign in with Mentra and the admin audit log (`organization.credentials.manage`;
registering a website and replacing its secret are a person's). Each is open to an operator key
created with the scope. `/api/admin/me` answers any caller with its capabilities and whether
Fleet is installed on this Core (`fleet.installed`). `/api/admin/fleet/*` forwards
to the optional Fleet service for a person or an operator key holding
`organization.fleet.administer` (an Organization Admin, or a key created with the
scope), forwarded to Fleet as the key itself; the workspace portal's Fleet routes
take people only ([Fleet integration](fleet-integration.md)).
The Store calls Core through a signed service API ([Store integration](store-integration.md)),
and its billing module writes licenses through it ([Licenses](licenses.md)).
`/api/portal/billing/*` forwards the workspace portal's billing requests
to that module for a signed-in person, with the workspace or the person's own
account as the scope Core decides ([Portal modules](portal-modules.md)).
`/api/portal/me` says whether to offer it (`modules.billing`), the same for everyone
who signs in.

## Configuration

| Variable | Meaning |
| --- | --- |
| `CLOUD_CORE_ADMIN_EMAILS`, `CLOUD_CORE_ADMIN_EMAIL_DOMAINS` | Organization Admins (verified emails only). |
| `CLOUD_CORE_WORKSPACE_CREATION` | Optional. `open` (default) or `organization-admins`. Any other value stops Core at startup. |
| `CLOUD_CORE_WORKSPACE_INVITE_URL_TEMPLATE` | Optional. The invitation link, an absolute URL containing `{token}`. Default `<CLOUD_CORE_ENTERPRISE_PORTAL_URL origin>/?workspaceInvite={token}`, the workspace portal. With neither set, inviting answers `503 invitations_unavailable`. |
| `CLOUD_CORE_CREDENTIAL_ENVIRONMENTS` | Optional. Comma-separated environment labels keys may carry; the first is the one new keys get. Default: this Core's own label (`CLOUD_CORE_ENVIRONMENT`, else derived from `CONSOLE2_URL`, else `local`), which is the label existing keys carry. |
| `CLOUD_CORE_SERVICE_SECRETS` | Optional. The signed service API's secrets by service (`store`, `fleet`), `{"store": ["<newest>", "<older>"], "fleet": ["<newest>"]}`. Unset: every service call is refused. |
| `CLOUD_CORE_FLEET_URL`, `CLOUD_CORE_FLEET_SECRET`, `CLOUD_CORE_ENABLED_FEATURES` | Optional. The Fleet service Core forwards to, its shared secret, and (on a Private Cloud) the features the deployment has bought, which must list `fleet.managed` (case-sensitive). Unset: Fleet is not installed. See [Fleet integration](fleet-integration.md). |
| `CLOUD_CORE_BILLING_URL`, `CLOUD_CORE_BILLING_SECRET` | Optional, hosted Core only. The billing module Core forwards to, and its shared secret. Unset: billing is not installed. Set: billing is offered to every signed-in person, on every Core. See [Portal modules](portal-modules.md). |
| `RESEND_API_KEY`, `EMAIL_SENDER` | Invitation emails. Without them, inviting still works and returns the link to copy. |

Workspace writes use multi-document transactions across collections, so they
need a MongoDB replica set (Atlas, including a Private Cloud's, or
`docker-compose.test.yml` locally). A standalone `mongod` runs none: there,
workspace writes fail, while sign-in, incidents and operator keys keep working
(an operator key is one document, written without a transaction). Core builds
the workspace collections and their unique indexes before it serves; a database
that refuses one is logged and does not stop Core.
