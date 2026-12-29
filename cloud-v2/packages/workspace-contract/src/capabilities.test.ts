import {describe, expect, test} from "bun:test"
import type {WorkspaceCapability, WorkspaceRole} from "./capabilities"
import {
  OPERATOR_KEY_SCOPES,
  ORGANIZATION_CAPABILITIES,
  WORKSPACE_CAPABILITIES,
  WORKSPACE_ROLES,
  canChangeRole,
  capabilitiesForRole,
  isWorkspaceKeyAccess,
  keyAccessFor,
  keyCapabilities,
  roleAtLeast,
} from "./capabilities"

describe("capabilitiesForRole", () => {
  test("roles are cumulative", () => {
    expect(capabilitiesForRole("member").has("miniapps.publish")).toBe(false)
    expect(capabilitiesForRole("developer").has("miniapps.publish")).toBe(true)
    expect(capabilitiesForRole("developer").has("workspace.members.read")).toBe(false)
    expect(capabilitiesForRole("admin").has("fleet.read")).toBe(true)
    expect(capabilitiesForRole("admin").has("workspace.roles.managePrivileged")).toBe(false)
    expect(capabilitiesForRole("owner").has("workspace.delete")).toBe(true)
  })

  test("the owner holds every workspace capability and each role holds all the capabilities of the one below", () => {
    expect([...capabilitiesForRole("owner")].sort()).toEqual([...WORKSPACE_CAPABILITIES].sort())
    for (let i = 1; i < WORKSPACE_ROLES.length; i++) {
      const lower = capabilitiesForRole(WORKSPACE_ROLES[i - 1])
      const higher = capabilitiesForRole(WORKSPACE_ROLES[i])
      for (const capability of lower) expect(higher.has(capability)).toBe(true)
      expect(higher.size).toBeGreaterThan(lower.size)
    }
  })

  test("each role holds exactly the documented capability set", () => {
    const member: WorkspaceCapability[] = ["workspace.read", "miniapps.access", "tools.read", "tools.write"]
    const developer: WorkspaceCapability[] = [...member, "miniapps.publish", "miniapps.credentials.create"]
    const admin: WorkspaceCapability[] = [
      ...developer,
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
    ]
    const owner: WorkspaceCapability[] = [
      ...admin,
      "workspace.roles.managePrivileged",
      "workspace.memberPolicy.manage",
      "workspace.delete",
    ]
    const expected: Record<WorkspaceRole, WorkspaceCapability[]> = {member, developer, admin, owner}
    for (const role of WORKSPACE_ROLES) {
      expect([...capabilitiesForRole(role)].sort()).toEqual([...expected[role]].sort())
    }
  })
})

describe("roleAtLeast", () => {
  test("orders roles from member up to owner", () => {
    expect(roleAtLeast("owner", "admin")).toBe(true)
    expect(roleAtLeast("admin", "admin")).toBe(true)
    expect(roleAtLeast("developer", "admin")).toBe(false)
    expect(roleAtLeast("member", "member")).toBe(true)
    expect(roleAtLeast("member", "developer")).toBe(false)
  })
})

describe("canChangeRole", () => {
  test("admins move members and developers only; owners guard privileged roles on both sides", () => {
    expect(canChangeRole("admin", "member", "developer")).toBe(true)
    expect(canChangeRole("admin", null, "member")).toBe(true) // invite
    expect(canChangeRole("admin", "developer", null)).toBe(true) // remove
    expect(canChangeRole("admin", "member", "admin")).toBe(false) // grant privileged
    expect(canChangeRole("admin", "admin", "member")).toBe(false) // demote privileged
    expect(canChangeRole("admin", null, "admin")).toBe(false) // invite privileged
    expect(canChangeRole("owner", "admin", "owner")).toBe(true)
    expect(canChangeRole("developer", "member", "developer")).toBe(false)
  })

  test("only owners can remove or grant owner and admin", () => {
    expect(canChangeRole("admin", "owner", null)).toBe(false)
    expect(canChangeRole("admin", null, "owner")).toBe(false)
    expect(canChangeRole("owner", "owner", null)).toBe(true)
    expect(canChangeRole("owner", null, "owner")).toBe(true)
    expect(canChangeRole("member", null, "member")).toBe(false)
  })
})

describe("operator key scopes", () => {
  test("are every organization capability, so a key can be given whatever an Organization Admin can do", () => {
    expect([...OPERATOR_KEY_SCOPES]).toEqual([...ORGANIZATION_CAPABILITIES])
    for (const capability of [
      "organization.workspaces.administer",
      "organization.credentials.manage",
      "organization.fleet.administer",
      "organization.licenses.read",
      "organization.registry.administer",
    ] as const) {
      expect(OPERATOR_KEY_SCOPES).toContain(capability)
    }
  })

  test("follow the organization capabilities: the list is the same one, not a copy", () => {
    expect(OPERATOR_KEY_SCOPES).toBe(ORGANIZATION_CAPABILITIES)
  })
})

describe("license capabilities", () => {
  test("Admins and Owners read licenses, assign seats and manage billing; Members and Developers do none of it", () => {
    for (const capability of ["workspace.licenses.read", "workspace.licenses.assign", "workspace.billing.manage"] as const) {
      expect({capability, member: capabilitiesForRole("member").has(capability)}).toEqual({capability, member: false})
      expect({capability, developer: capabilitiesForRole("developer").has(capability)}).toEqual({capability, developer: false})
      expect({capability, admin: capabilitiesForRole("admin").has(capability)}).toEqual({capability, admin: true})
      expect({capability, owner: capabilitiesForRole("owner").has(capability)}).toEqual({capability, owner: true})
    }
  })

  test("granting a workspace licenses is an organization capability, apart from reading them, and no workspace role's", () => {
    expect(ORGANIZATION_CAPABILITIES).toContain("organization.licenses.grant")
    expect(ORGANIZATION_CAPABILITIES).toContain("organization.licenses.read")
    expect([...capabilitiesForRole("owner")] as string[]).not.toContain("organization.licenses.grant")
  })
})

describe("workspace key access", () => {
  test("maps each capability a key can exercise to read or write, and every other capability to none", () => {
    expect(keyAccessFor("tools.read")).toBe("read")
    expect(keyAccessFor("fleet.read")).toBe("read")
    expect(keyAccessFor("tools.write")).toBe("write")
    expect(keyAccessFor("miniapps.assign")).toBe("write")
    for (const capability of WORKSPACE_CAPABILITIES) {
      if (["tools.read", "fleet.read", "tools.write", "miniapps.assign"].includes(capability)) continue
      expect({capability, access: keyAccessFor(capability)}).toEqual({capability, access: null})
    }
    expect(keyAccessFor("miniapps.publish")).toBeNull()
    expect(keyAccessFor("nonsense")).toBeNull()
  })

  test("a Read key holds the read capabilities its creator's role holds, and nothing that changes anything", () => {
    expect(keyCapabilities(["read"], "member")).toEqual(["tools.read"])
    expect(keyCapabilities(["read"], "developer")).toEqual(["tools.read"])
    expect(keyCapabilities(["read"], "admin")).toEqual(["fleet.read", "tools.read"])
    expect(keyCapabilities(["read"], "owner")).toEqual(["fleet.read", "tools.read"])
  })

  test("Write adds the write capabilities the creator's role holds: tool writes for a Developer, Fleet changes for an Admin", () => {
    expect(keyCapabilities(["read", "write"], "developer")).toEqual(["tools.read", "tools.write"])
    expect(keyCapabilities(["read", "write"], "developer")).not.toContain("miniapps.assign")
    expect(keyCapabilities(["read", "write"], "admin")).toEqual(["fleet.read", "miniapps.assign", "tools.read", "tools.write"])
    expect(keyCapabilities(["read", "write"], "owner")).toEqual(["fleet.read", "miniapps.assign", "tools.read", "tools.write"])
  })

  test("old scope names grant nothing", () => {
    for (const role of WORKSPACE_ROLES) {
      expect(keyCapabilities(["miniapps.publish", "fleet.read", "miniapps.assign", "tools.read", "tools.write"], role)).toEqual([])
    }
  })

  test("a key's stored access is exactly read, or read and write", () => {
    expect(isWorkspaceKeyAccess(["read"])).toBe(true)
    expect(isWorkspaceKeyAccess(["read", "write"])).toBe(true)
    for (const value of [[], ["write"], ["write", "read"], ["read", "read"], ["read", "write", "x"], ["tools.read"], "read", null]) {
      expect(isWorkspaceKeyAccess(value)).toBe(false)
    }
  })
})
