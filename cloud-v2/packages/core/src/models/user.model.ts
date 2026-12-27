/**
 * @fileoverview `users` collection. One document per `mentraUserId`.
 *
 * Identity-only record. No PII (no email, no display name, no avatar). The
 * sole purpose is to give Mentra a stable internal identifier for an
 * (tenantId, tenantUserId) pair.
 *
 * Created on first sight during token exchange: if the (tenantId, tenantUserId)
 * pair has no existing record, generate a new ULID-prefixed `mentraUserId`
 * and insert. Subsequent exchanges for the same pair reuse the existing row.
 *
 * Spec: docs/issues/001-oem-auth/design.md ("Data model" / "Collection: users")
 */

import {Schema, type InferSchemaType} from "mongoose"
import {registerModel} from "./register-model"

const UserSchema = new Schema(
  {
    /**
     * Opaque Mentra-internal user identifier. Format: `mu_<ULID>`.
     * Stable across the user's lifetime under this OEM.
     */
    mentraUserId: {type: String, required: true, unique: true},

    /** Attesting OEM. Matches `oems.tenantId`. */
    tenantId: {type: String, required: true},

    /** The OEM's own user identifier (their `sub` claim). */
    tenantUserId: {type: String, required: true},

    /** Tombstone set when account deletion is confirmed, once, and never
     * lifted. From then on the account is no principal (`isDeletedAccount`):
     * no sign-in, token exchange or refresh, portal session, identity-provider
     * token or key of it is accepted, and it cannot join a workspace. It also
     * prevents new support telemetry storage or delivery; a capture already in
     * flight when it is set may still reach PostHog, whose retention policy
     * governs delivered data (see confirmAccountDeletion). */
    supportTelemetryDeletedAt: {type: Date, default: null},

    /** When every step of the account's deletion had run (account.service
     * `finishAccountDeletion`). A tombstone without it is a deletion Core
     * still has to finish, which it does on its own. */
    accountDeletionCompletedAt: {type: Date, default: null},

    /**
     * Set by an account-wide revocation (logout everywhere, password change or
     * reset, account deletion). Core refuses identity-provider tokens from a
     * sign-in before it: for Supabase, a session whose start (the earliest
     * `amr[].timestamp`) precedes it, even after a refresh; for other
     * providers, a token issued (`iat`) before it.
     */
    webSignInsRevokedAt: {type: Date, default: null},

    /** The `webSignInsRevokedAt` whose revocation has ended the person's Supabase sessions. Any other value, or none:
     * that step is still running or failed, so a Supabase session from around then may outlive its revocation. */
    idpSessionsEndedFor: {type: Date, default: null},

    /** Set when a password change or reset begins. An email change requested before it is no longer applied. */
    emailChangesCancelledAt: {type: Date, default: null},

    /** Held while the account's password or email is being changed (`account-lock.ts`). */
    credentialLock: {type: new Schema({id: String, until: Date, passwordUnclear: Boolean}, {_id: false}), default: undefined},

    /** A new password whose sessions still have to end. Set right before the password, removed once they have ended;
     * Core's sweep finishes one left behind (account.service `finishDueSessionEnds`). */
    sessionEndDue: {type: new Schema({id: String, exceptSessionId: String}, {_id: false}), default: undefined},

    /** A password reset is waiting for the lock and goes first. Runs out by itself. */
    resetWaitingUntil: {type: Date, default: undefined},

    /**
     * When the person last asked for their workspace (`POST /workspaces/ensure`,
     * `automatic-workspace.service`). The write is what serializes those asks:
     * each one writes this row in its transaction before it looks for the
     * person's memberships, so two at once conflict here and the one retried
     * finds the workspace the other made. Every write moves it forward, so no
     * write is a no-op that would conflict with nothing. Not indexed: it is
     * never searched.
     */
    portalWorkspaceAt: {type: Date, default: null},

    /**
     * The age the person gave when an app first asked (`PUT /api/account/declared-age`), because a miniapp rated
     * above the app's own App Store rating was installing or opening, and when they gave it. Their age now is
     * `declaredAge` plus the whole years since `declaredAgeAt`. Set together, never put in a token, never sent to a
     * miniapp, and cleared when the account is deleted.
     */
    declaredAge: {type: Number, default: null},
    declaredAgeAt: {type: Date, default: null},
  },
  {timestamps: {createdAt: true, updatedAt: false}, collection: "users"},
)

// Compound uniqueness: one user record per (tenantId, tenantUserId) pair. Lookup
// during token exchange to find existing or create on first sight.
UserSchema.index({tenantId: 1, tenantUserId: 1}, {unique: true})
// The deletions Core still has to finish: a tombstone without a completion.
UserSchema.index({supportTelemetryDeletedAt: 1, accountDeletionCompletedAt: 1})
// The sessions Core still has to end after a new password.
UserSchema.index({"sessionEndDue.id": 1}, {sparse: true})

export type User = InferSchemaType<typeof UserSchema>
export const UserModel = registerModel("User", UserSchema)
