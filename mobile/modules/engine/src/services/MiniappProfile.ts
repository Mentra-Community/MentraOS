import {getAuth} from "../runtime/bootstrap"

/** What `session.profile.get()` answers. */
export interface MiniappProfileAnswer {
  name: string | null
}

const MAX_NAME_LENGTH = 200

/**
 * The signed-in person's name for `session.profile`, from the host (`IslandAuth.getProfile`). A host that gives none,
 * or no name, answers `name: null`; a blank name is no name. Only the name crosses to the miniapp: never the email,
 * the account's IDs or a credential.
 */
export async function miniappProfile(): Promise<MiniappProfileAnswer> {
  const getProfile = getAuth()?.getProfile
  if (!getProfile) return {name: null}
  const profile = await getProfile()
  const name = typeof profile?.name === "string" ? profile.name.trim().slice(0, MAX_NAME_LENGTH) : ""
  return {name: name || null}
}
