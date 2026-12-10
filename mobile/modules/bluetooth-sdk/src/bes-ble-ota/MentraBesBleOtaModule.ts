import {NativeModule, requireOptionalNativeModule} from "expo"

import type {BesBleOtaImageInfo, BesBleOtaResult, MentraBesBleOtaModuleEvents} from "./MentraBesBleOta.types"

declare class MentraBesBleOtaModule extends NativeModule<MentraBesBleOtaModuleEvents> {
  /** Check that `filePath` is a Vela BES `update_ota.bin` (framing, LZMA headers, CRC32). */
  validateImage(filePath: string): Promise<BesBleOtaImageInfo>
  /**
   * Send `filePath` to the BES OTA GATT service of the glasses at `address` and apply it.
   * A blank `address` means the Mentra Live glasses the SDK is connected to right now. Android
   * takes a Bluetooth address, iOS the glasses' iOS identifier (a UUID).
   * Installs whatever image it is given: it does not compare versions.
   */
  install(address: string, filePath: string): Promise<BesBleOtaResult>
  isInstalling(): boolean
}

/** Android and iOS; null on web. */
export default requireOptionalNativeModule<MentraBesBleOtaModule>("MentraBesBleOta")
