/**
 * @fileoverview Mentra Live 2 Hardware Capabilities
 *
 * Mentra Live 2 (Thundercomm Veda: Qualcomm SW5100 + BES2700) starts from the
 * Mentra Live profile. Every field is a stand-in until Live 2 hardware is
 * verified, except phone OTA below.
 */

import type { Capabilities } from "../hardware";
import { mentraLive } from "./mentra-live";

/**
 * Mentra Live 2 capability profile
 */
export const mentraLive2: Capabilities = {
  ...mentraLive,
  modelName: "Mentra Live 2",

  // Live 1's OTA is MTK packages plus BES firmware. Live 2 needs SW5100 images that the phone
  // cannot deliver yet, so phone-driven OTA is off (OtaUpdateCheckService refuses it too).
  hasOta: false,
};
