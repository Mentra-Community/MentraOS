import Share from "react-native-share"

type ShareOptions = Parameters<typeof Share.open>[0]

/** Settles the share sheet still waiting for the person. */
let supersede: (() => void) | null = null

/**
 * Open the OS share sheet for a miniapp. Rejects with "User did not share" when the person closes it, as
 * react-native-share does, and also when another sheet opens over it: on Android that library keeps only the newest
 * sheet's callback, so an earlier one (a double tap on a share button) would never answer, and the miniapp waits for
 * it without a time limit.
 */
export async function openShareSheet(options: ShareOptions): Promise<void> {
  supersede?.()
  let mine: () => void = () => {}
  const superseded = new Promise<never>((_resolve, reject) => {
    mine = () => reject(new Error("User did not share"))
  })
  supersede = mine
  try {
    await Promise.race([Share.open(options), superseded])
  } finally {
    if (supersede === mine) supersede = null
  }
}
