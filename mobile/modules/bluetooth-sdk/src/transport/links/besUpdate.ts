// The Bluetooth link owner's BES update channel, for the transport only.
// eslint-disable-next-line no-restricted-imports
import MentraBesBleOta from "../../bes-ble-ota"
import type {FileLink} from "./types"

/**
 * Files to the BES updater: the BES firmware image, over the BES update channel of the glasses'
 * Bluetooth link. The image is the update itself, so a file here ends with the BES applying it.
 */
export function besUpdateFileLink(up: () => boolean, onChange: FileLink["onChange"]): FileLink {
  return {
    name: "bes-update",
    up,
    onChange,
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
