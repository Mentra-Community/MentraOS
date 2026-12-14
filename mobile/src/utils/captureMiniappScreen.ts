import {File} from "expo-file-system"

import {useCapsuleStore} from "@/stores/capsule"
import {captureMiniappPreview} from "@/utils/captureMiniappPreview"

/**
 * A miniapp's screen as the person sees it now, as a base64 JPEG: the engine's `captureMiniappScreen` seam, which a
 * development build's DevTools use for `Page.captureScreenshot`. Rejects when that miniapp isn't the one on screen.
 */
export async function captureMiniappScreen(appId: string): Promise<string> {
  const active = useCapsuleStore.getState().active
  if (active?.packageName !== appId) throw new Error(`${appId} isn't on screen`)
  const file = new File(await captureMiniappPreview(active.viewShotRef, {quality: 0.7}))
  try {
    return await file.base64()
  } finally {
    file.delete()
  }
}
