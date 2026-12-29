/**
 * @fileoverview `cloud.core.account`: what the phone keeps on the signed-in person's Core account, over Core's
 * `/api/account` router.
 *
 *   GET /declared-age           the age the person declared and when, both null until they answer
 *   PUT /declared-age   {age}   keep a new answer, dated now
 *   POST /delete/company {microsoftToken}
 *                               delete a company account's Mentra data (an account company sign-in made), confirmed
 *                               by a Microsoft token of the same person's sign-in in the last ten minutes
 *
 * The engine asks a person's age once, when a miniapp rated above the host app's own App Store rating first installs
 * or opens, and keeps it here (`declared-age.ts` in `@mentra/cloud-protocol`). It is never sent to a miniapp.
 *
 * Each call is made as the account whose Core token it carries (see `account-call.ts`): an answer that comes back after
 * the account changed is discarded as `SessionChangedError` (a deletion's success isn't), and a 401 refreshes the token once. A failure keeps
 * Core's status and error code on a `CoreRequestError` (`invalid_request`, `rate_limited`, `network_error`); an answer
 * of another shape is a `CoreResponseError`.
 */
import {DeclaredAgeSchema, type DeclaredAge} from "@mentra/cloud-protocol"
import type {HttpClient} from "../../http"
import {AccountCaller, CoreResponseError, type AccountCallOptions, type CoreTokenSource} from "./account-call"

const DECLARED_AGE_PATH = "/api/account/declared-age"
const DELETE_COMPANY_ACCOUNT_PATH = "/api/account/delete/company"

export class Account {
  private readonly caller: AccountCaller

  constructor(
    private readonly http: HttpClient,
    auth?: CoreTokenSource,
  ) {
    this.caller = new AccountCaller(auth)
  }

  /** The age the signed-in person declared, and when; both null until they answer. */
  async declaredAge(opts?: AccountCallOptions): Promise<DeclaredAge> {
    const body = await this.caller.run(
      (bearer) =>
        this.http.get<unknown>(DECLARED_AGE_PATH, {
          bearer,
          // A read: safe to retry.
          idempotent: true,
          ...(opts?.signal ? {signal: opts.signal} : {}),
        }),
      opts,
    )
    return readDeclaredAge(body)
  }

  /** Keep `age` as the signed-in person's declared age, dated now. Resolves with what Core kept. */
  async setDeclaredAge(age: number, opts?: AccountCallOptions): Promise<DeclaredAge> {
    const body = await this.caller.run(
      (bearer) =>
        this.http.put<unknown>(
          DECLARED_AGE_PATH,
          {age},
          {
            bearer,
            // Sending the same answer again keeps the same age.
            idempotent: true,
            ...(opts?.signal ? {signal: opts.signal} : {}),
          },
        ),
      opts,
    )
    const kept = readDeclaredAge(body)
    if (kept.declaredAge !== age) throw new CoreResponseError("invalid_shape")
    return kept
  }

  /**
   * Delete the signed-in company account's Mentra data, not its Microsoft account. `microsoftToken` is a Mentra
   * session token Microsoft issued for the same person just now (ask MSAL with a forced refresh): Core refuses one
   * older than ten minutes, or another person's, as `invalid_grant`, and a Mentra account as `unauthorized_client`.
   * The Core session ends with it. The person can sign in with Microsoft again, as a new account.
   *
   * Core's yes is final. Unlike other calls' answers it isn't discarded when the session is another one, or over, by
   * the time it arrives: the deletion itself ends the session, and a renewal in the background can notice first.
   */
  async deleteCompanyAccount(microsoftToken: string, opts?: AccountCallOptions): Promise<void> {
    let deleted = false
    try {
      await this.caller.run(async (bearer) => {
        await this.http.post<unknown>(
          DELETE_COMPANY_ACCOUNT_PATH,
          {microsoftToken},
          {bearer, ...(opts?.signal ? {signal: opts.signal} : {})},
        )
        deleted = true
      }, opts)
    } catch (error) {
      if (!deleted) throw error
    }
  }
}

function readDeclaredAge(body: unknown): DeclaredAge {
  const parsed = DeclaredAgeSchema.safeParse(body)
  if (!parsed.success) throw new CoreResponseError("invalid_shape")
  return {declaredAge: parsed.data.declaredAge, declaredAgeAt: parsed.data.declaredAgeAt}
}
