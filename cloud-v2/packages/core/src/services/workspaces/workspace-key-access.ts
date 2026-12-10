/**
 * @fileoverview Workspace keys made before Read and Write, given the access that keeps them doing what they did.
 *
 * A workspace key's stored scopes are now its access, `["read"]` or `["read", "write"]` (`keyCapabilities` in the
 * workspace contract). Keys made earlier stored capability names instead. At startup Core rewrites each live one:
 *  - a key with `tools.write` or `miniapps.assign` (a tools key that could make changes, or a settings key) becomes
 *    `["read", "write"]`;
 *  - a key with `tools.read` or `fleet.read` and neither of those becomes `["read"]`;
 *  - any other key is revoked: a publish-only key (`miniapps.publish`, optionally restricted to packages) or a key a
 *    service minted (no creating member). Nothing ever consumed publishing, and a key without a creator never reached
 *    Fleet or the tools, so revoking them takes nothing away; turning them into Read keys would instead give a CI
 *    publishing key reads it never had.
 * Either way the key still does exactly what it did: its capabilities are still capped by its creator's role now.
 *
 * Operator keys (`credentialKind: "organization"`) are never touched, nor are revoked keys. A key already in the new
 * shape is left alone, so the step is idempotent and runs on every start. Each change is one transaction that writes
 * the workspace document (as every key change does), changes the key only if its scopes are still the ones read, and
 * records `credential.scopes_changed` or `credential.revoked` as the system: two Cores starting at once change and
 * record each key once. A key that fails is logged and the next start tries again: one key never keeps Core from
 * serving. Until it is rewritten, an old key validates with no capabilities, so it is refused rather than widened.
 */

import {createLogger} from "@mentra/cloud-shared"
import {isWorkspaceKeyAccess, type WorkspaceKeyAccess} from "@mentra/workspace-contract"
import {withTransaction} from "../../connections/mongo.connection"
import {AccessCredentialModel, type AccessCredentialRow} from "../../models/access-credential.model"
import {WorkspaceModel} from "../../models/workspace.model"
import {recordWorkspaceEvent} from "./audit.service"
import {auditTarget, markRevoked} from "./credential.service"
import {touchWorkspace} from "./workspace.service"

const logger = createLogger("core").child({service: "workspace-key-access"})

const SYSTEM = {kind: "system"} as const
const WRITE_SCOPES = ["tools.write", "miniapps.assign"]
const READ_SCOPES = ["tools.read", "fleet.read"]

/** The access an old key's scopes become, or null when the key is revoked instead (see the file header). */
export function accessForOldKey(row: Pick<AccessCredentialRow, "scopes" | "createdByMembershipId">): WorkspaceKeyAccess[] | null {
  if (!row.createdByMembershipId) return null
  if (row.scopes.some(scope => WRITE_SCOPES.includes(scope))) return ["read", "write"]
  if (row.scopes.some(scope => READ_SCOPES.includes(scope))) return ["read"]
  return null
}

/** What one run of {@link migrateWorkspaceKeyAccess} did, by credential id. */
export interface WorkspaceKeyAccessResult {
  read: string[]
  readWrite: string[]
  revoked: string[]
  failed: string[]
}

/**
 * Give every live workspace key made before Read and Write its access, or revoke it (see the file header). Never
 * throws: a key that fails is logged and listed.
 */
export async function migrateWorkspaceKeyAccess(): Promise<WorkspaceKeyAccessResult> {
  const result: WorkspaceKeyAccessResult = {read: [], readWrite: [], revoked: [], failed: []}
  let rows: AccessCredentialRow[]
  try {
    rows = await AccessCredentialModel.find({credentialKind: "workspace", revokedAt: null}).lean<AccessCredentialRow[]>()
  } catch (err) {
    logger.error({err}, "could not read workspace keys to give them Read or Write; the next start tries again")
    return result
  }
  for (const row of rows) {
    if (isWorkspaceKeyAccess(row.scopes)) continue
    try {
      await migrateOne(row, result)
    } catch (err) {
      result.failed.push(row.credentialId)
      logger.error({err, credentialId: row.credentialId}, "could not give a workspace key Read or Write; it does nothing until a later start does")
    }
  }
  if (result.read.length + result.readWrite.length + result.revoked.length > 0) {
    logger.info(
      {read: result.read.length, readWrite: result.readWrite.length, revoked: result.revoked.length},
      "gave workspace keys made before Read and Write their access",
    )
  }
  return result
}

async function migrateOne(row: AccessCredentialRow, result: WorkspaceKeyAccessResult): Promise<void> {
  const access = accessForOldKey(row)
  const workspaceId = row.workspaceId
  // A key of a deleted (or missing) workspace was revoked with it; one written around that is revoked on its own.
  if (!workspaceId || !(await WorkspaceModel.exists({workspaceId, status: "active"}))) {
    await markRevoked(null, row, SYSTEM)
    result.revoked.push(row.credentialId)
    return
  }
  const changed = await withTransaction(async session => {
    const current = await AccessCredentialModel.findOne({credentialId: row.credentialId}).session(session).lean<AccessCredentialRow>()
    // Revoked or rewritten since it was read: someone else has handled it.
    if (!current || current.revokedAt || !sameScopes(current.scopes, row.scopes)) return false
    await touchWorkspace(session, workspaceId)
    if (!access) {
      await markRevoked(session, current, SYSTEM)
      return true
    }
    // The driver's own update, so the fields only old keys carry (their packages, the issuing service) go too.
    const updated = await AccessCredentialModel.collection.updateOne(
      {credentialId: row.credentialId, revokedAt: null, scopes: current.scopes},
      {$set: {scopes: access, updatedAt: new Date()}, $unset: {packageNames: "", issuedByService: ""}},
      {session},
    )
    if (updated.modifiedCount !== 1) return false
    await recordWorkspaceEvent(session, {
      workspaceId,
      action: "credential.scopes_changed",
      actor: SYSTEM,
      target: auditTarget(current),
      before: {scopes: [...current.scopes], packageNames: [...((current as {packageNames?: string[]}).packageNames ?? [])]},
      after: {scopes: access, reason: "read_write_keys"},
    })
    return true
  })
  if (!changed) return
  if (!access) result.revoked.push(row.credentialId)
  else if (access.includes("write")) result.readWrite.push(row.credentialId)
  else result.read.push(row.credentialId)
}

function sameScopes(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((scope, i) => scope === b[i])
}
