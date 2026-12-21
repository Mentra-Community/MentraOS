/**
 * The company's open-from policy, for a file a miniapp brings into the app (`blob.importFile`, a phone photo). The
 * host's data protection decides (`engine.configure({dataProtection})`); without it nothing is restricted.
 */

import {getDataProtection, type DataOpenLocation} from "../runtime/bootstrap"

const TAG = "[DataProtection]"

/**
 * Whether a file may come into the app from `location`. When it may not, the host has told the person why. A check
 * that fails counts as refused: under a policy, a file that couldn't be checked stays out.
 */
export async function admitOpenFrom(location: DataOpenLocation): Promise<boolean> {
  const protection = getDataProtection()
  if (!protection) return true
  let allowed: boolean
  try {
    allowed = await protection.canOpenFrom(location)
  } catch (error) {
    console.warn(`${TAG} Could not check opening from ${location}; refusing it:`, error)
    allowed = false
  }
  if (allowed) return true
  console.log(`${TAG} The company's policy keeps files from ${location} out of the app`)
  try {
    await protection.showBlocked()
  } catch (error) {
    console.warn(`${TAG} Could not show why opening from ${location} was blocked:`, error)
  }
  return false
}
