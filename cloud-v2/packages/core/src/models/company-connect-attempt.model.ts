/**
 * @fileoverview `company_connect_attempts`: an admin's connect, between their
 * Microsoft sign-in and Microsoft's answer to the admin approval.
 *
 * The browser holds an opaque cookie for the attempt; Core stores its
 * SHA-256. The attempt carries the Microsoft sign-in's `state`, `nonce` and
 * PKCE verifier, then the admin it proved (`tid`, `oid`, and that a directory
 * role of theirs can approve Mentra), then the workspace they chose and the
 * `state` sent to `/adminconsent`, and whether Microsoft answered that it
 * approved. It expires after twenty minutes and is
 * consumed once.
 *
 * An Owner's separate Intune approval (`intune-approval.service.ts`) is an
 * attempt too, in its one step, `approving_intune`: `tid` and `workspaceChoice`
 * are the connected directory and its workspace, `startedByMentraUserId` the
 * Owner. No step of a connect accepts it. So is the check that follows it, or
 * follows a reconnect that may have dropped it, in the step `checking_intune`.
 */

import {Schema, type InferSchemaType} from "mongoose"
import {registerModel} from "./register-model"

export const CONNECT_ATTEMPT_STEPS = ["signing_in", "signed_in", "approving", "approving_intune", "checking_intune"] as const
export type ConnectAttemptStep = (typeof CONNECT_ATTEMPT_STEPS)[number]

const CompanyConnectAttemptSchema = new Schema(
  {
    attemptHash: {type: String, required: true, unique: true},
    step: {type: String, enum: CONNECT_ATTEMPT_STEPS, required: true},
    /** The workspace a signed-in Portal admin started from (Settings, Company sign-in), if any. */
    startedFromWorkspaceId: {type: String, default: null},
    /** The Portal person who started it, when they were signed in. */
    startedByMentraUserId: {type: String, default: null},
    state: {type: String, required: true},
    nonce: {type: String, required: true},
    pkceVerifier: {type: String, required: true},
    tid: {type: String, default: null},
    oid: {type: String, default: null},
    email: {type: String, default: null},
    emailVerified: {type: Boolean, default: false},
    name: {type: String, default: null},
    username: {type: String, default: null},
    /** The person holds a directory role that can approve Mentra for the directory (`wids`, at sign-in). */
    consentAdmin: {type: Boolean, default: false},
    /** The mentraUserId of `(entra:<tid>, oid)`. */
    mentraUserId: {type: String, default: null},
    /** The workspace chosen, or "new" with `newWorkspaceName`. */
    workspaceChoice: {type: String, default: null},
    newWorkspaceName: {type: String, default: null},
    /**
     * When Microsoft answered this attempt's approval with success, though Core couldn't see the `Connect` role yet:
     * the page's "Check again" may then finish the connect without another trip to Microsoft.
     */
    approvalAnsweredAt: {type: Date, default: null},
    /** What an Intune check follows, which is where the browser goes next. */
    checkAfter: {type: String, enum: ["connect", "intune_approval", null], default: null},
    expiresAt: {type: Date, required: true},
  },
  {timestamps: {createdAt: true, updatedAt: false}, collection: "company_connect_attempts"},
)

CompanyConnectAttemptSchema.index({expiresAt: 1}, {expireAfterSeconds: 0})
CompanyConnectAttemptSchema.index({state: 1})

export type CompanyConnectAttemptRow = InferSchemaType<typeof CompanyConnectAttemptSchema>
export const CompanyConnectAttemptModel = registerModel("CompanyConnectAttempt", CompanyConnectAttemptSchema)
