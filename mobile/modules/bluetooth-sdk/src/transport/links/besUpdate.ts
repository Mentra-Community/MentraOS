// The Bluetooth link owner's BES update channel, for the transport only.
// eslint-disable-next-line no-restricted-imports
import MentraBesBleOta from "../../bes-ble-ota"
// eslint-disable-next-line no-restricted-imports
import {isReadyGlassesConnectionStatus} from "../../BluetoothSdk.types"
// eslint-disable-next-line no-restricted-imports
import {glassesConnection, onGlassesConnection, watchGlassesConnection} from "../../glasses-wifi/connection"
import type {FileLink} from "./types"

/**
 * Files to the BES updater: the BES firmware image, over the BES update channel of the glasses'
 * Bluetooth link. The image is the update itself, so a file here ends with the BES applying it.
 */
export function besUpdateFileLink(): FileLink {
  void watchGlassesConnection()
  const up = () => isReadyGlassesConnectionStatus(glassesConnection())
  return {
    name: "bes-update",
    up,
    onChange(listener) {
      let last = up()
      return onGlassesConnection(() => {
        if (up() === last) return
        last = up()
        listener(last)
      })
    },
    carries: (file) => !file.needsFastLink,
    async send(_endpoint, file, onProgress) {
      if (!MentraBesBleOta) throw new Error("the BES update channel is not in this native build")
      const subscription = onProgress
        ? MentraBesBleOta.addListener("besBleOtaProgress", (event) => {
            if (event.total > 0) onProgress(event.sent, event.total)
          })
        : null
      try {
        // Rejects when the update fails.
        await MentraBesBleOta.install(file.path)
      } finally {
        subscription?.remove()
      }
    },
  }
}
