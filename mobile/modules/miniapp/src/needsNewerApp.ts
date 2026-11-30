import {MiniappErrorCode} from "./protocol"

/**
 * A request or setting this Mentra App doesn't support. The person has to update the Mentra App; the miniapp itself
 * is fine. Requests reject with it and `configuration.get` throws it, so it is never a silent failure.
 */
export class NeedsNewerMentraAppError extends Error {
  readonly code = MiniappErrorCode.NEEDS_NEWER_APP
  /** What this Mentra App doesn't support: a request type, or `setting "<key>"`. */
  readonly unsupported: string

  constructor(unsupported: string) {
    super(`This needs a newer version of the Mentra App, which supports ${unsupported}. Update the Mentra App.`)
    this.name = "NeedsNewerMentraAppError"
    this.unsupported = unsupported
  }
}

const reported = new Set<string>()

/** The standard error for `unsupported`, logged once per miniapp run so it shows in the miniapp's logs. */
export function needsNewerMentraApp(unsupported: string): NeedsNewerMentraAppError {
  const error = new NeedsNewerMentraAppError(unsupported)
  if (!reported.has(unsupported)) {
    reported.add(unsupported)
    console.error(`[mentra-miniapp] ${error.message}`)
  }
  return error
}
