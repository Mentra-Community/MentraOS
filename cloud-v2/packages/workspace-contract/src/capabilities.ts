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

/**
 * What a workspace key may be given: `read`, always, and `write` on top of it. A key's stored scopes are
 * exactly `["read"]` or `["read", "write"]`.
 */
export const WORKSPACE_KEY_ACCESS = ["read", "write"] as const
export type WorkspaceKeyAccess = (typeof WORKSPACE_KEY_ACCESS)[number]

/**
 * Which access each capability a key can exercise needs: the one mapping from key access to capabilities. Every
 * other capability (managing members, licenses, keys...) is never a key's, whatever its creator's role.
 */
const KEY_ACCESS_BY_CAPABILITY: Partial<Record<WorkspaceCapability, WorkspaceKeyAccess>> = {
  // The workspace's miniapps' read tools (the Mentra MCP and /api/tools).
  "tools.read": "read",
  // Every Fleet read of the workspace: overview, members, devices, phones, usage, miniapps and their settings.
  "fleet.read": "read",
  // The workspace's miniapps' write tools.
  "tools.write": "write",
  // Every Fleet change: assign, withdraw and pin miniapps, save their settings, process a form setting.
  "miniapps.assign": "write",
}

/** The access a key needs to exercise `capability`, or null when no key ever may. */
export function keyAccessFor(capability: string): WorkspaceKeyAccess | null {
  return KEY_ACCESS_BY_CAPABILITY[capability as WorkspaceCapability] ?? null
}

/**
 * What a workspace key may do now: each capability its creator's role holds now whose access the key was given. A
 * key acts as its creator, so it never exceeds their role: a Developer's Write key adds tool writes only, since a
 * Developer's role lacks `miniapps.assign`. Fleet forwarding, the Mentra MCP and `/api/tools` all read a key's
 * capabilities from here (Core resolves them when it validates the key), never from its stored scopes.
 */
export function keyCapabilities(access: readonly string[], creatorRole: WorkspaceRole): WorkspaceCapability[] {
  // Anything but Read or Read/Write as stored (an old capability list, Write alone) grants nothing.
  if (!isWorkspaceKeyAccess(access)) return []
  const held = capabilitiesForRole(creatorRole)
  return WORKSPACE_CAPABILITIES.filter(capability => {
    const needed = keyAccessFor(capability)
    return needed !== null && access.includes(needed) && held.has(capability)
  })
}

/** Whether `value` is a key's access as stored: `["read"]` or `["read", "write"]`, in that order. */
export function isWorkspaceKeyAccess(value: unknown): value is WorkspaceKeyAccess[] {
  if (!Array.isArray(value)) return false
  return (value.length === 1 && value[0] === "read") || (value.length === 2 && value[0] === "read" && value[1] === "write")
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
