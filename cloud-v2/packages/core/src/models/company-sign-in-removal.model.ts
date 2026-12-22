/**
 * @fileoverview `company_sign_in_removals`: the people who were removed from, or left, a workspace that
 * their company's Microsoft directory signs them in to, one row per person and workspace.
 *
 * Company sign-in makes anyone from a connected directory a member of its workspace at each sign-in
 * (`services/microsoft/connection.service.ts`). A row here stops that for one person: their next sign-in still
 * signs them in, but doesn't add them back. The row is keyed by the person's identity, `(entra:<tid>, oid)` as
 * `tenantId` and `tenantUserId`, and the workspace; `mentraUserId` is the same person's account, for reading
 * their own rows. `membershipId` is the membership the removal ended, which names them in the Portal's list.
 *
 * A row goes when the person is back: they accept an invitation to the workspace, an Organization Admin makes
 * them its Owner, or an Owner or Admin allows them back (`services/microsoft/removal.service.ts`). Deleting the
 * person's Mentra data keeps them: the account they get when they sign in again takes them over.
 */

import {Schema, type InferSchemaType} from "mongoose"
import {registerModel} from "./register-model"

const CompanySignInRemovalSchema = new Schema(
  {
    /** `csr_<ulid>`. */
    removalId: {type: String, required: true, unique: true},
    /** `entra:<tid>`: the person's directory. */
    tenantId: {type: String, required: true},
    /** The person's object ID in that directory (`oid`). */
    tenantUserId: {type: String, required: true},
    workspaceId: {type: String, required: true, index: true},
    mentraUserId: {type: String, required: true, index: true},
    /** The membership the removal ended. */
    membershipId: {type: String, required: true},
    removedAt: {type: Date, required: true},
    /** They left by themselves, rather than an Owner or Admin removing them. */
    left: {type: Boolean, default: false},
  },
  {timestamps: true, collection: "company_sign_in_removals"},
)

// One row per person and workspace: removing someone again after they came back writes it again.
CompanySignInRemovalSchema.index({tenantId: 1, tenantUserId: 1, workspaceId: 1}, {unique: true})

export type CompanySignInRemovalRow = InferSchemaType<typeof CompanySignInRemovalSchema>
export const CompanySignInRemovalModel = registerModel("CompanySignInRemoval", CompanySignInRemovalSchema)
