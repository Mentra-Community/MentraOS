import type {CoreSignInOutcome} from "@mentra/engine-host-internal"

import {isMicrosoftConsentRequired} from "@/services/deployment/auth/MicrosoftEntraDeploymentAuthProvider"
import type {ActiveDeployment} from "@/services/deployment/types"

/**
 * Why a company sign-in was turned down, for the screen that tells the person so.
 *
 * - `not_connected`: Core has no connected directory for the organization (it answers the exchange with
 *   `unauthorized_client`): the same "hasn't set up Mentra yet" screen discovery leads to.
 * - `not_allowed`: the organization hasn't given this person Mentra (Microsoft refuses the sign-in itself with
 *   AADSTS50105, a person not assigned to the app).
 * - `refused`: Core refused the Microsoft account for another reason (`invalid_grant`: a token it can't verify, an
 *   account that was deleted, a directory that no longer matches).
 */
export type CompanySignInRefusal = "not_connected" | "not_allowed" | "refused"

/** A company sign-in that Microsoft or Core turned down: nothing of it stays on the phone. */
export class CompanySignInRefusedError extends Error {
  constructor(readonly refusal: CompanySignInRefusal) {
    super(`Company sign-in was refused: ${refusal}`)
    this.name = "CompanySignInRefusedError"
  }
}

export function isCompanySignInRefused(error: unknown): error is CompanySignInRefusedError {
  return error instanceof CompanySignInRefusedError
}

/** The refusal for Core's OAuth error code on the company sign-in's first exchange. */
export function companyRefusalFromCore(code: string): CompanySignInRefusal {
  return code === "unauthorized_client" ? "not_connected" : "refused"
}

/** Microsoft's AADSTS code for a person who isn't assigned to an app that requires assignment. */
const NOT_ASSIGNED = "AADSTS50105"

/** The refusal for Microsoft's sign-in failing, or null when the failure isn't a refusal (cancelled, offline). */
export function companyRefusalFromMicrosoft(error: unknown): CompanySignInRefusal | null {
  const message = (error as {message?: unknown} | null)?.message
  return typeof message === "string" && message.includes(NOT_ASSIGNED) ? "not_allowed" : null
}

/** The steps of a company sign-in, from Microsoft's page to Core's first exchange. */
export interface CompanySignInSteps<Session> {
  /**
   * Microsoft's sign-in, with the work email and its domain as hints. With `askAgain`, Microsoft asks for the
   * password even when the phone still has a sign-in of theirs.
   */
  signInToMicrosoft: (askAgain: boolean) => Promise<Session>
  /** Makes the phone hosted Mentra signed in with the company, and starts Engine with that sign-in. */
  enter: (session: Session) => Promise<void>
  /** Core's first exchange of the Microsoft token, through Engine's Cloud Client. */
  signInToCore: () => Promise<CoreSignInOutcome>
  /** Takes everything the sign-in put on the phone back off: Engine's session, the Microsoft account, the marker. */
  undo: () => Promise<void>
  /** Removes whatever Microsoft account MSAL kept from a sign-in Microsoft refused. */
  forgetMicrosoftAccount: () => Promise<void>
}

/**
 * Signs in with a company's Microsoft account and has Core exchange its token before the app opens, so a refusal is
 * told on the sign-in screens: a `CompanySignInRefusedError` once nothing of the sign-in is left on the phone. When
 * Core can't be reached (offline, Core unavailable) the person goes in, and the Cloud Client keeps trying.
 *
 * Microsoft may answer from a sign-in the phone or browser still has. After the person deleted their Mentra data, Core
 * makes them an account only for a sign-in they made since, and refuses an older one (`invalid_grant`). So a refused
 * sign-in is tried once more with Microsoft asking for the password.
 */
export async function signInWithCompanyAccount<Session>(steps: CompanySignInSteps<Session>): Promise<Session> {
  signInsUnderway += 1
  try {
    try {
      return await signInSteps(steps, false)
    } catch (error) {
      if (!isCompanySignInRefused(error) || error.refusal !== "refused") throw error
      return await signInSteps(steps, true)
    }
  } finally {
    signInsUnderway -= 1
  }
}

let signInsUnderway = 0

/**
 * Whether a company sign-in is under way. Its first exchange can be refused, which Engine also reports as the sign-in
 * ending; the sign-in screens tell the person about that one themselves.
 */
export function companySignInUnderway(): boolean {
  return signInsUnderway > 0
}

async function signInSteps<Session>(steps: CompanySignInSteps<Session>, askAgain: boolean): Promise<Session> {
  let session: Session
  try {
    session = await steps.signInToMicrosoft(askAgain)
  } catch (error) {
    const refusal = companyRefusalFromMicrosoft(error)
    if (!refusal) throw error
    await steps.forgetMicrosoftAccount().catch((cleanupError: unknown) => {
      console.warn("Company sign-in: could not remove the refused Microsoft account", cleanupError)
    })
    throw new CompanySignInRefusedError(refusal)
  }

  let outcome: CoreSignInOutcome
  try {
    await steps.enter(session)
    outcome = await steps.signInToCore()
  } catch (error) {
    // A sign-in that could not start leaves nothing behind either; the person tries again from the same screen.
    await steps.undo()
    throw error
  }
  if (outcome.kind === "refused") {
    await steps.undo()
    throw new CompanySignInRefusedError(companyRefusalFromCore(outcome.code))
  }
  return session
}

/** The screen that tells the person about a refusal: discovery's "hasn't set up Mentra yet" one, or the refusal's. */
export function companyRefusalRoute(
  refusal: CompanySignInRefusal,
  work: {email: string; domain: string},
): {path: "/auth/company-not-connected" | "/auth/company-refused"; params: Record<string, string>} {
  return refusal === "not_connected"
    ? {path: "/auth/company-not-connected", params: {email: work.email, domain: work.domain}}
    : {path: "/auth/company-refused", params: {email: work.email, refusal}}
}

/**
 * Why a company session that was signed in ended, for the signed-out screen that tells the person so:
 *
 * - `not_connected`: the company disconnected Mentra. Core no longer has its directory connected (it answers the
 *   renewal with `unauthorized_client`), or Microsoft says the directory no longer approves Mentra.
 * - `not_allowed`: the company took Mentra away from this person (Microsoft's AADSTS50105, not assigned).
 * - `sign_in_again`: Microsoft won't renew the sign-in without the person (their sign-in was revoked or expired, their
 *   password changed, Conditional Access asks again), or its account is gone from the phone.
 * - `refused`: Core refused the account for another reason (`invalid_grant`).
 */
export type CompanySessionEnd = "not_connected" | "not_allowed" | "sign_in_again" | "refused"

/** Microsoft's codes for a directory that doesn't have Mentra any more: its app deleted (700016) or disabled (7000112). */
const APP_GONE = /\bAADSTS(700016|7000112)\b/

/**
 * The code for a silent Microsoft token request that failed because the person's sign-in has ended, or null when the
 * failure says nothing about it (offline, a timeout, the broker busy): those are retried, never a reason to sign out.
 */
export function microsoftSignInEndedCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null
  const {code, message} = error as {code?: unknown; message?: unknown}
  const text = typeof message === "string" ? message : ""
  if (text.includes(NOT_ASSIGNED)) return NOT_ASSIGNED
  if (APP_GONE.test(text)) return "ENTRA_APP_GONE"
  // Older native builds say consent only in the message.
  if (isMicrosoftConsentRequired(error)) return "ENTRA_CONSENT_REQUIRED"
  if (code === "ENTRA_INTERACTION_REQUIRED" || code === "ENTRA_NO_ACCOUNT") return code
  return null
}

/**
 * The code that ends this deployment's session for a failed Microsoft subject token, or null to pass the failure on
 * unchanged, to be retried. Only hosted Mentra's company sign-in ends: it has the screen that signs the person out and
 * says why (`CompanySessionEnded`). A workspace (Private Cloud) has none yet, so its failures stay retried.
 */
export function companySessionEndedCode(deployment: Pick<ActiveDeployment, "kind">, error: unknown): string | null {
  return deployment.kind === "consumer" ? microsoftSignInEndedCode(error) : null
}

/** Why the session ended, from the code Engine heard it with: Core's OAuth error or `microsoftSignInEndedCode`'s. */
export function companySessionEnd(code: string | null): CompanySessionEnd {
  switch (code) {
    case "unauthorized_client":
    case "ENTRA_CONSENT_REQUIRED":
    case "ENTRA_APP_GONE":
      return "not_connected"
    case NOT_ASSIGNED:
      return "not_allowed"
    case "ENTRA_INTERACTION_REQUIRED":
    case "ENTRA_NO_ACCOUNT":
      return "sign_in_again"
    default:
      return "refused"
  }
}
