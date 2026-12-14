import {NativeModule, requireOptionalNativeModule} from "expo"

import type {BesBleOtaImageInfo, MentraBesBleOtaModuleEvents} from "./MentraBesBleOta.types"

/**
 * Checks a Mentra Live 2 BES firmware image before it is sent. The image goes to the BES through
 * the glasses transport (`@mentra/bluetooth-sdk/transport`, endpoint `bes-updater`).
 */
declare class MentraBesBleOtaModule extends NativeModule<MentraBesBleOtaModuleEvents> {
  /** Check that `filePath` is a Vela BES `update_ota.bin` (framing, LZMA headers, CRC32). */
  validateImage(filePath: string): Promise<BesBleOtaImageInfo>
}

/** Android and iOS; null on web. */
export default requireOptionalNativeModule<MentraBesBleOtaModule>("MentraBesBleOta")
