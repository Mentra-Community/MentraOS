/**
 * @fileoverview One credential change at a time per account: password reset,
 * password change and the applying of an email change.
 *
 * Supabase applies what it is told last, so two of these at once could leave the
 * older one standing. The lock is on the person's record and timed by the
 * database's clock, so it holds across Core processes and ends by itself.
 *
 * - `write` is the only way to change Supabase under the lock. It renews the
 *   lock right before, and refuses when the lock has run out meanwhile.
 * - A write without a clear answer may still land. Core waits `writeMs` for it
 *   and then leaves the lock to run out, which takes longer than Supabase works
 *   on a request (10 s), so the next change comes after it.
 *   A password write brings `ifUnclear`, which ends the sessions then as well.
 *   Until the lock has run out the old password may still work, so nobody signs
 *   in to the account meanwhile (`passwordUnclear`, `requireSettledPassword`).
 * - `held` limits a write to the person's record to while nobody else has taken
 *   the lock. Every write of `emailPutBack` carries it: whoever takes the lock
 *   next reads that field in the same step, so it is either theirs to act on or
 *   not written.
 * - A waiting reset goes first: while its mark (`resetWaitingUntil`) is fresh, no
 *   other change gets the lock. Only a valid reset code gets that far.
 * - Whoever cannot get the lock is asked to try again (503); nothing was changed.
 */

import {createLogger} from "@mentra/cloud-shared"
import {ulid} from "ulid"

import {UserModel} from "../../models/user.model"
import {AccountError} from "./account-error"
import {markAccountEmailChanged} from "./account-email.service"
import * as gotrue from "./gotrue.client"

const logger = createLogger("core").child({service: "account-lock"})

/**
 * `startMs + writeMs` and Supabase's 10 s have to fit in `ttlMs`. The waits are
 * how long a reset, or a change by the signed-in person, waits for another
 * change of the account to end. Mutable for tests.
 */
export const lockTimes = {ttlMs: 20_000, writeMs: 5_000, startMs: 3_000, resetWaitMs: 10_000, changeWaitMs: 3_000}
const POLL_MS = 150
/** A waiting reset renews its mark on every poll. Shorter than `changeWaitMs`, which a change right after it waits. */
const RESET_MARK_MS = 1_500

export interface AccountLock {
  readonly held: {"credentialLock.id": string}
  write<T>(step: (signal: AbortSignal) => Promise<T>, ifUnclear?: () => Promise<unknown>): Promise<T>
}

export const tryAgain = (description: string) => new AccountError("server_error", description, 503)
const until = () => ({$add: ["$$NOW", lockTimes.ttlMs]})

async function acquire(mentraUserId: string, id: string, waitMs: number, first: boolean) {
  const free = {$not: [{$gt: ["$credentialLock.until", "$$NOW"]}]}
  const noResetWaits = {$not: [{$gt: ["$resetWaitingUntil", "$$NOW"]}]}
  const deadline = Date.now() + waitMs
  for (;;) {
    const user = await UserModel.findOneAndUpdate(
      {mentraUserId, $expr: first ? free : {$and: [free, noResetWaits]}},
      [{$set: {credentialLock: {id, until: until()}}}],
      {new: true},
    ).lean()
    if (user) return user
    if (Date.now() >= deadline) throw tryAgain("another change to this account is in progress, try again in a moment")
    if (first) await UserModel.updateOne({mentraUserId}, [{$set: {resetWaitingUntil: {$add: ["$$NOW", RESET_MARK_MS]}}}])
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
}

export async function withAccountLock<T>(
  args: {mentraUserId: string; tenantUserId: string; waitMs: number; first?: boolean},
  work: (lock: AccountLock) => Promise<T>,
): Promise<T> {
  const {mentraUserId, tenantUserId} = args
  const id = ulid()
  let unclear = false
  const lock: AccountLock = {
    held: {"credentialLock.id": id},
    async write(step, ifUnclear) {
      const askedAt = performance.now()
      const renewed = await UserModel.updateOne(
        {mentraUserId, ...lock.held, $expr: {$gt: ["$credentialLock.until", "$$NOW"]}},
        [{$set: {"credentialLock.until": until()}}],
      )
      if (renewed.matchedCount === 0 || performance.now() - askedAt > lockTimes.startMs) {
        throw tryAgain("the change took too long and was not made, try again")
      }
      try {
        return await step(AbortSignal.timeout(lockTimes.writeMs))
      } catch (err) {
        if (err instanceof AccountError && err.httpStatus < 500) throw err
        unclear = true
        if (ifUnclear) {
          // The mark first: a sign-in that began before it is ended or refused by the revocation.
          const mark = () => UserModel.updateOne({mentraUserId, ...lock.held}, {$set: {"credentialLock.passwordUnclear": true}})
          for (const [step, failure] of [
            [mark, "sign-ins not held back after an unanswered password change"],
            [ifUnclear, "sessions not ended after an unanswered password change"],
          ] as const) {
            try {
              await step()
            } catch (failed) {
              logger.error({errorName: (failed as Error)?.name, mentraUserId}, failure)
            }
          }
        }
        if (err instanceof AccountError) throw err
        logger.warn({errorName: (err as Error)?.name, mentraUserId}, "no answer to an account change")
        throw tryAgain("the change could not be confirmed, try again in a moment")
      }
    },
  }
  const user = await acquire(mentraUserId, id, args.waitMs, args.first ?? false)
  try {
    if (user.emailPutBack) await putEmailBack(lock, {mentraUserId, tenantUserId, email: user.emailPutBack})
    return await work(lock)
  } finally {
    if (!unclear) {
      await UserModel.updateOne({mentraUserId, ...lock.held}, {$unset: {credentialLock: 1}}).catch(err =>
        logger.warn({errorName: (err as Error)?.name, mentraUserId}, "account lock not released; it runs out by itself"),
      )
    }
  }
}

/**
 * Undo an email change that did not go through. `emailPutBack` stays on the
 * record until this has worked, and the next change of the account starts with it.
 */
export async function putEmailBack(
  lock: AccountLock,
  {mentraUserId, tenantUserId, email}: {mentraUserId: string; tenantUserId: string; email: string},
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await lock.write(signal => gotrue.setEmail(tenantUserId, email, signal))
      break
    } catch (err) {
      logger.error({errorName: (err as Error)?.name, mentraUserId, attempt}, "could not put back the address of a cancelled email change")
      if (attempt === 3) throw err
      await new Promise(resolve => setTimeout(resolve, 200 * attempt))
    }
  }
  await UserModel.updateOne({mentraUserId, ...lock.held}, {$unset: {emailPutBack: 1}})
  await markAccountEmailChanged(mentraUserId).catch(() => {})
}
