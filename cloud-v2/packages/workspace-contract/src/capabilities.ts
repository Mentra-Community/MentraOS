/** Workspace roles, capabilities and the role-change rules shared by Core, the Store and the CLI. */

export const WORKSPACE_ROLES = ["member", "developer", "admin", "owner"] as const
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number]

export const WORKSPACE_CAPABILITIES = [
  "workspace.read",
  "miniapps.access",
  "miniapps.publish",
  "miniapps.credentials.create",
  "workspace.credentials.revoke",
  "workspace.members.read",
  "workspace.members.manage",
  "workspace.settings.manage",
  "workspace.audit.read",
  "workspace.roles.managePrivileged",
  "workspace.memberPolicy.manage",
  "workspace.delete",
  "fleet.read",
  "fleet.devices.manage",
  "miniapps.assign",
  "workspace.licenses.read",
  "workspace.licenses.assign",
  "workspace.billing.manage",
  // Use the workspace's miniapps' read and write tools (the Mentra MCP and its REST face), as the role allows.
  "tools.read",
  "tools.write",
] as const
export type WorkspaceCapability = (typeof WORKSPACE_CAPABILITIES)[number]

export const ORGANIZATION_CAPABILITIES = [
  "organization.workspaces.administer",
  "organization.credentials.manage",
  "organization.incidents.read",
  "organization.supportProfiles.read",
  "organization.fleet.administer",
  "organization.licenses.read",
  "organization.registry.administer",
  // Gives a workspace licenses without a sale (a license grant, Core's `docs/licenses.md`), and ends such a grant early.
  "organization.licenses.grant",
] as const
export type OrganizationCapability = (typeof ORGANIZATION_CAPABILITIES)[number]

/**
 * Scopes an operator key may carry: every organization capability, so a key can do whatever an Organization
 * Admin can, as far as the scopes it was created with allow. A capability added to `ORGANIZATION_CAPABILITIES`
 * later is grantable to keys too. One rule is not a scope: a key never creates a credential (an operator key,
 * a workspace key or a website's client secret), so a leaked key cannot outlive its own revocation.
 */
export const OPERATOR_KEY_SCOPES: readonly OrganizationCapability[] = ORGANIZATION_CAPABILITIES

/** Capabilities each role adds on top of the role below it. */
const ROLE_ADDITIONS: Record<WorkspaceRole, readonly WorkspaceCapability[]> = {
  member: ["workspace.read", "miniapps.access", "tools.read", "tools.write"],
  developer: ["miniapps.publish", "miniapps.credentials.create"],
  admin: [
    "workspace.members.read",
    "workspace.members.manage",
    "workspace.settings.manage",
    "workspace.audit.read",
    "workspace.credentials.revoke",
    "fleet.read",
    "fleet.devices.manage",
    "miniapps.assign",
    "workspace.licenses.read",
    "workspace.licenses.assign",
    "workspace.billing.manage",
  ],
  owner: ["workspace.roles.managePrivileged", "workspace.memberPolicy.manage", "workspace.delete"],
}

const CAPABILITIES_BY_ROLE = (() => {
  const result = {} as Record<WorkspaceRole, ReadonlySet<WorkspaceCapability>>
  const accumulated = new Set<WorkspaceCapability>()
  for (const role of WORKSPACE_ROLES) {
    for (const capability of ROLE_ADDITIONS[role]) accumulated.add(capability)
    result[role] = new Set(accumulated)
  }
  return result
})()

export function capabilitiesForRole(role: WorkspaceRole): ReadonlySet<WorkspaceCapability> {
  return CAPABILITIES_BY_ROLE[role]
}

export function roleAtLeast(role: WorkspaceRole, min: WorkspaceRole): boolean {
  return WORKSPACE_ROLES.indexOf(role) >= WORKSPACE_ROLES.indexOf(min)
}

const isPrivileged = (role: WorkspaceRole | null) => role === "admin" || role === "owner"

/**
 * Whether `actor` may move a member from `from` to `to` (`null` is "not a member", so invite is
 * `null → role` and remove is `role → null`). Owner-only when either side of the transition is
 * admin or owner; otherwise an admin is enough.
 */
export function canChangeRole(actor: WorkspaceRole, from: WorkspaceRole | null, to: WorkspaceRole | null): boolean {
  if (isPrivileged(from) || isPrivileged(to)) return actor === "owner"
  return roleAtLeast(actor, "admin")
}
