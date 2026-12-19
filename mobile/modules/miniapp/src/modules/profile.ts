/**
 * @fileoverview ProfileModule — the signed-in person's name, as their account has it.
 *
 *   session.profile.get()   {name}
 *
 * The Mentra App answers with the name the person's sign-in gives: their
 * Microsoft Entra display name for a company account, the name Google or Apple
 * gave a Mentra account. An account with no name (one made with an email and
 * a password) answers `name: null`; a miniapp then asks the person, or names
 * them some other way. Use it as a default the person can change: what they
 * type in your miniapp wins.
 *
 * The name can change (the person renames themselves, or their company does),
 * so read it when you need it rather than keeping it. Store data against
 * `session.userId`, never the name.
 *
 * Declare `{"type": "PROFILE"}` in miniapp.json. It asks the person nothing:
 * it is the name they already show the people they meet. Without it, `get`
 * rejects with `PERMISSION_NOT_DECLARED`. A Mentra App older than this request
 * rejects with `NeedsNewerMentraAppError`.
 */

import {MiniappRequestType} from "../protocol"
import {MiniappSession} from "../session"

export interface MiniappProfile {
  /** The person's name, as their account has it, or null when it has none. */
  name: string | null
}

export class ProfileModule {
  constructor(private readonly session: MiniappSession) {}

  /** The signed-in person's name. PROFILE must be declared in miniapp.json. */
  async get(): Promise<MiniappProfile> {
    const answer = await this.session.sendRequest<Partial<MiniappProfile> | null>({
      type: MiniappRequestType.PROFILE_GET,
    })
    const name = typeof answer?.name === "string" ? answer.name.trim() : ""
    return {name: name || null}
  }

  /** True iff `PROFILE` is declared in the miniapp's manifest. */
  get hasPermission(): boolean {
    return this.session._hasManifestPermission("PROFILE")
  }
}
