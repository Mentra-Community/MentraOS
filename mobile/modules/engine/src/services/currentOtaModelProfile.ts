import {useGlassesStore} from "../stores/glasses"
import {SETTINGS, useSettingsStore} from "../stores/settings"
import {getOtaModelProfile, type OtaModelProfile} from "./otaModelProfile"

/** The connected glasses' OTA profile. Unknown and Live 2 both refuse a Live 1 install. */
export function currentOtaModelProfile(): OtaModelProfile {
  const paired = useSettingsStore.getState().getSetting(SETTINGS.default_wearable.key)
  return getOtaModelProfile(useGlassesStore.getState().deviceModel, typeof paired === "string" ? paired : null)
}
