/**
 * @fileoverview The error every workspace service operation raises for an expected failure.
 *
 * It lives in its own module so the audit service can raise it without importing
 * the workspace service that imports the audit service. The license service, whose
 * seats are workspace memberships', raises it too. `workspace.service`
 * re-exports it, which is where callers import it from.
 */

export type WorkspaceErrorCode =
  | "not_found"
  | "forbidden"
  | "last_owner"
  | "membership_changed"
  | "invalid_role"
  | "invalid_request"
  | "workspace_deleted"
  | "already_member"
  | "already_in_workspace"
  | "email_mismatch"
  | "email_unverified"
  | "invitation_expired"
  | "invitation_not_found"
  | "rate_limited"
  | "invitations_unavailable"
  | "user_not_found"
  | "account_deleted"
  | "workspace_has_holds"
  | "leave_not_allowed"
  | "join_not_allowed"
  // The workspace requires Microsoft sign-in (`services/microsoft/company-sign-in.service.ts`).
  | "microsoft_sign_in_required"
  // Disconnecting a directory every Owner signs in with (same file).
  | "no_other_owner_sign_in"
  // Licenses (`services/licenses/license.service.ts`).
  | "stale_revision"
  | "owner_not_found"
  | "license_not_found"
  | "license_ended"
  | "no_seats_available"
  // A form setting's Process (`services/registry/form-process.service.ts`).
  | "form_not_processed"
  | "miniapp_unavailable"

const STATUS_BY_CODE: Record<WorkspaceErrorCode, number> = {
  not_found: 404,
  forbidden: 403,
  last_owner: 409,
  membership_changed: 409,
  invalid_role: 400,
  invalid_request: 400,
  workspace_deleted: 410,
  already_member: 409,
  already_in_workspace: 409,
  email_mismatch: 403,
  email_unverified: 403,
  invitation_expired: 410,
  invitation_not_found: 404,
  rate_limited: 429,
  invitations_unavailable: 503,
  user_not_found: 404,
  account_deleted: 403,
  workspace_has_holds: 409,
  leave_not_allowed: 403,
  join_not_allowed: 403,
  microsoft_sign_in_required: 403,
  no_other_owner_sign_in: 409,
  stale_revision: 409,
  owner_not_found: 404,
  license_not_found: 404,
  license_ended: 409,
  no_seats_available: 409,
  form_not_processed: 422,
  miniapp_unavailable: 503,
}

/**
 * `details` are further fields of the error body, beside `error` and `error_description`: the holds of a
 * 409 `workspace_has_holds`, for one.
 */
export class WorkspaceError extends Error {
  constructor(
    public code: WorkspaceErrorCode,
    public status: number,
    message?: string,
    public details?: Record<string, unknown>,
  ) {
    super(message ?? code)
    this.name = "WorkspaceError"
  }
}

export function fail(code: WorkspaceErrorCode, message?: string, details?: Record<string, unknown>): never {
  throw new WorkspaceError(code, STATUS_BY_CODE[code], message, details)
}
