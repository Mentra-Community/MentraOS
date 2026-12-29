/**
 * @fileoverview `company_account_deletions`: that a person of a Microsoft directory deleted their Mentra data, and
 * when, so that nothing but the person signing in again makes them a new account.
 *
 * Company sign-in makes an account for anyone of a connected directory at first sight, and phones renew a company
 * session silently, by exchanging a Microsoft token again. A deletion moves the deleted account off the person's
 * key, so without this row the next silent renewal, from this phone or another, would look like a first sign-in.
 * Core compares the token's `auth_time`, when the person last actually signed in to Microsoft, with `deletedAt`
 * (`services/microsoft/company-account-deletion.service.ts`).
 *
 * `_id` is a SHA-256 of the person's key, never the key: deleting their data leaves no directory ID of theirs here.
 * The row goes after 90 days, the longest an idle phone's Microsoft sign-in can still renew.
 */

import {Schema, type InferSchemaType} from "mongoose"
import {registerModel} from "./register-model"

const CompanyAccountDeletionSchema = new Schema(
  {
    /** SHA-256 (hex) of `entra:<tid>|<oid>`. */
    _id: {type: String, required: true},
    deletedAt: {type: Date, required: true},
    expiresAt: {type: Date, required: true},
  },
  {versionKey: false, collection: "company_account_deletions"},
)

CompanyAccountDeletionSchema.index({expiresAt: 1}, {expireAfterSeconds: 0})

export type CompanyAccountDeletionRow = InferSchemaType<typeof CompanyAccountDeletionSchema>
export const CompanyAccountDeletionModel = registerModel("CompanyAccountDeletion", CompanyAccountDeletionSchema)
