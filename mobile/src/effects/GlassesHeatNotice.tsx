import {useEffect, useRef} from "react"
import Toast from "react-native-toast-message"

import {useEngineSnapshot} from "@/hooks/useEngineSnapshot"
import {translate} from "@/i18n"
import {engine} from "@mentra/engine"

/**
 * Tells the person once when the glasses get too hot and pause the camera ("hot"). The glasses
 * send the heat state on every change (`glasses.heat`).
 */
export function GlassesHeatNotice() {
  const {heat} = useEngineSnapshot(engine.glasses.status, (onChange) => engine.glasses.onStatus(onChange))
  const shown = useRef(heat)

  useEffect(() => {
    if (heat === shown.current) return
    shown.current = heat
    if (heat === "hot") Toast.show({type: "error", text1: translate("glasses:tooHot")})
  }, [heat])

  return null
}
