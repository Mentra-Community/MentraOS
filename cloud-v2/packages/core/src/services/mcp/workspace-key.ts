/**
 * @fileoverview A workspace key (`msk_`) as a caller of the Mentra MCP and its REST face (design:
 * design_docs/platform/mentra-mcp/spec.md, "Auth end to end"). For a company's IT system, a script, or an AI client
 * that can't sign a person in.
 *
 * A key is accepted when it validates now (`validateCredentialToken`: not revoked or expired, its workspace active,
 * its creator still a member) and its capabilities hold `tools.read` or `tools.write`: Core resolves those once, from
 * the key's Read or Write access and its creator's role now (`keyCapabilities`, the same rule Fleet forwarding
 * applies). It acts as the member who created it, in the key's own workspace: never the creator's current one, so a
 * key made in one workspace never yields a token naming another. The role is the creator's role there now, read on
 * every call, so demoting them narrows the key at once. Its tools follow the sign-in's rule (`catalog.ts`), with the
 * creator as the person and the key's workspace as the only one in play: the creator's own miniapps plus the
 * workspace's assigned ones, the read tools with `tools.read` and the write ones with `tools.write`. A tool names the
 * key's workspace and the creator's role only when that workspace assigns its miniapp; role-gated actions need that.
 */

import {WORKSPACE_ROLES, type WorkspaceRole} from "@mentra/workspace-contract"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {getUser} from "../user.service"
import {validateCredentialToken} from "../workspaces/credential.service"
import type {McpCaller} from "./catalog"

/** The capabilities that let a workspace key call tools: the read ones, and the write ones (a Read key, a Write key). */
const TOOLS_READ = "tools.read"
const TOOLS_WRITE = "tools.write"

/** The caller a workspace key stands for now, or null for a key that can't call tools. */
export async function workspaceKeyCaller(token: string): Promise<McpCaller | null> {
  const credential = await validateCredentialToken(token)
  if (!credential || credential.credentialKind !== "workspace" || !credential.workspaceId) return null
  const read = credential.scopes.includes(TOOLS_READ)
  const write = credential.scopes.includes(TOOLS_WRITE)
  if (!read && !write) return null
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
    access: {read, write},
    workspace: {workspaceId: credential.workspaceId, role: role as WorkspaceRole, credentialId: credential.credentialId},
  }
}
