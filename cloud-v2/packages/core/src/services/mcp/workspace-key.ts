/**
 * @fileoverview A workspace key (`msk_`) as a caller of the Mentra MCP and its REST face (design:
 * design_docs/platform/mentra-mcp/spec.md, "Auth end to end"). For a company's IT system, a script, or an AI client
 * that can't sign a person in.
 *
 * A key is accepted when it validates now (`validateCredentialToken`: not revoked or expired, its workspace active,
 * its creator still a member whose role holds the scope) and holds `tools.read` or `tools.write`. It acts as the member who created
 * it, in the key's own workspace: never the creator's current one, so a key made in one workspace never yields a
 * token naming another. The role is the creator's role there now, read on every call, so demoting them narrows the
 * key at once. Its tools are the workspace's assigned miniapps' tools that role is shown (`catalog.ts`): the read ones
 * with `tools.read`, the write ones with `tools.write`.
 */

import {WORKSPACE_ROLES, type WorkspaceRole} from "@mentra/workspace-contract"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {getUser} from "../user.service"
import {validateCredentialToken} from "../workspaces/credential.service"
import type {McpCaller} from "./catalog"

/** The scopes that let a workspace key call tools: the read ones, and the write ones. */
export const TOOLS_READ_SCOPE = "tools.read"
export const TOOLS_WRITE_SCOPE = "tools.write"

/** The caller a workspace key stands for now, or null for a key that can't call tools. */
export async function workspaceKeyCaller(token: string): Promise<McpCaller | null> {
  const credential = await validateCredentialToken(token)
  if (!credential || credential.credentialKind !== "workspace" || !credential.workspaceId) return null
  const read = credential.scopes.includes(TOOLS_READ_SCOPE)
  const write = credential.scopes.includes(TOOLS_WRITE_SCOPE)
  if (!read && !write) return null
  // A service's key has no person to act as.
  const mentraUserId = credential.createdByMentraUserId
  if (!mentraUserId) return null
  const [membership, user] = await Promise.all([
    WorkspaceMembershipModel.findOne({workspaceId: credential.workspaceId, mentraUserId, status: "active"})
      .select({_id: 0, role: 1})
      .lean<{role?: string} | null>(),
    getUser(mentraUserId),
  ])
  const role = membership?.role
  if (!user || !role || !(WORKSPACE_ROLES as readonly string[]).includes(role)) return null
  const keyId = `key:${credential.credentialId}`
  return {
    mentraUserId,
    tenantId: user.tenantId,
    clientId: keyId,
    grantId: keyId,
    granted: {read: new Set(), write: new Set()},
    workspace: {workspaceId: credential.workspaceId, role: role as WorkspaceRole, credentialId: credential.credentialId, read, write},
  }
}
