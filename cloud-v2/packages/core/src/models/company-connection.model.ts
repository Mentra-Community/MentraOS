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
 * `status: "disconnected"` keeps the row (and who connected it) after the
 * company withdrew its approval or the workspace was deleted: nobody from the
 * directory signs in until it connects again.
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
  },
  {timestamps: true, collection: "company_connections"},
)

export type CompanyConnectionRow = InferSchemaType<typeof CompanyConnectionSchema>
export const CompanyConnectionModel = registerModel("CompanyConnection", CompanyConnectionSchema)
