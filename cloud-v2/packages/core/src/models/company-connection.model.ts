/**
 * @fileoverview `company_connections`: the Microsoft directories that have
 * connected Mentra on this Core, one row per directory.
 *
 * A directory connects when one of its admins approves Mentra's app and Core
 * sees the `Connect` role in an app token for that directory
 * (`services/microsoft/connect.service.ts`). From then on its people sign in
 * as `(entra:<tid>, oid)` and land in `workspaceId`. A workspace may have
 * several directories; a directory has one workspace.
 *
 * `status: "disconnected"` keeps the row (and who connected it) after an Owner
 * disconnected the directory in Settings (`disconnectDirectory`, `company-sign-in.service.ts`): nobody from
 * the directory signs in until it connects again, through the connect page.
 *
 * `approvedPermissions` is the set of Microsoft permissions Mentra's app asked
 * for when the directory last connected (`COMPANY_APPROVED_PERMISSIONS`), which
 * its admin approved. When Mentra's app asks for more, Settings tells the
 * directory to reconnect. A connection from before Core recorded it has none:
 * what it approved is unknown, and it is asked to reconnect too. A directory
 * whose admin approved Intune app protection, which is asked for on its own,
 * has `mam/<name>` as well, until its next connect: Microsoft's approval of a
 * connect drops the separate Intune one. `intuneNeedsApproval` then says that
 * the directory had it, so Settings and the connect page ask for it again.
 * Both are the directory's, as Microsoft's approvals and the phones Intune
 * protects are, so they stay with it when it connects to another workspace.
 */

import {Schema, type InferSchemaType} from "mongoose"
import {registerModel} from "./register-model"

export const COMPANY_CONNECTION_STATUSES = ["connected", "disconnected"] as const
export type CompanyConnectionStatus = (typeof COMPANY_CONNECTION_STATUSES)[number]

const CompanyConnectionSchema = new Schema(
  {
    /** The Microsoft directory (tenant) ID. */
    tid: {type: String, required: true, unique: true},
    workspaceId: {type: String, required: true, index: true},
    status: {type: String, enum: COMPANY_CONNECTION_STATUSES, required: true},
    /** A domain of the directory the admin signed in with, for display ("contoso.com"). */
    domain: {type: String, default: null},
    connectedByMentraUserId: {type: String, required: true},
    connectedAt: {type: Date, required: true},
    /** When Core last saw the `Connect` role in the directory's app token. */
    approvalCheckedAt: {type: Date, default: null},
    disconnectedAt: {type: Date, default: null},
    /** The permissions approved at the last connect (`graph/<name>`, `acs/<name>`) and since (`mam/<name>`); absent when unknown. */
    approvedPermissions: {type: [String], default: undefined},
    /** The directory had approved Intune app protection, and Microsoft doesn't have that approval any more. */
    intuneNeedsApproval: {type: Boolean, default: false},
  },
  {timestamps: true, collection: "company_connections"},
)

export type CompanyConnectionRow = InferSchemaType<typeof CompanyConnectionSchema>
export const CompanyConnectionModel = registerModel("CompanyConnection", CompanyConnectionSchema)
