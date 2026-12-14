import {NativeModule, requireOptionalNativeModule} from "expo"

import type {BesBleOtaImageInfo, BesBleOtaResult, MentraBesBleOtaModuleEvents} from "./MentraBesBleOta.types"

declare class MentraBesBleOtaModule extends NativeModule<MentraBesBleOtaModuleEvents> {
  /** Check that `filePath` is a Vela BES `update_ota.bin` (framing, LZMA headers, CRC32). */
  validateImage(filePath: string): Promise<BesBleOtaImageInfo>
  /**
   * Send `filePath` to the BES of the connected Mentra Live glasses over their BES update channel,
   * and apply it. Installs whatever image it is given: it does not compare versions.
   */
  install(filePath: string): Promise<BesBleOtaResult>
  isInstalling(): boolean
}

/** Android and iOS; null on web. */
export default requireOptionalNativeModule<MentraBesBleOtaModule>("MentraBesBleOta")
