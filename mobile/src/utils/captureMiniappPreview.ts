import type {ComponentRef, RefObject} from "react"
import {findNodeHandle, Platform, type View} from "react-native"
import {captureRef} from "react-native-view-shot"

import Crust from "@mentra/crust"

/**
 * Capture before moving the miniapp; Android copies the rendered window pixels. A JPEG file; on iOS at `quality`
 * (a small preview by default).
 */
export async function captureMiniappPreview(
  viewRef: RefObject<ComponentRef<typeof View> | null>,
  {quality = 0.1}: {quality?: number} = {},
): Promise<string> {
  if (Platform.OS === "android") {
    const viewTag = findNodeHandle(viewRef.current)
    if (viewTag == null) throw new Error("Miniapp screenshot view is unavailable")
    return Crust.captureMiniappPreview(viewTag)
  }

  return captureRef(viewRef, {
    format: "jpg",
    quality,
    result: "tmpfile",
  })
}
