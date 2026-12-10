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

  // Live 2 takes a firmware-only manifest (SW5100 system plus BES): the engine resolves the
  // `mentra_live_2` entry of the release's OTA index or the super-mode developer override
  // (otaManifestUrl.ts); a release without one offers Live 2 nothing.
  hasOta: true,
};
