import type {CoreSignInOutcome} from "@mentra/engine-host-internal"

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
  /** Microsoft's sign-in, with the work email and its domain as hints. */
  signInToMicrosoft: () => Promise<Session>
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
 */
export async function signInWithCompanyAccount<Session>(steps: CompanySignInSteps<Session>): Promise<Session> {
  let session: Session
  try {
    session = await steps.signInToMicrosoft()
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
