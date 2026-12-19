import {ISLAND_SETTINGS_KEYS} from "../runtime/config"
import {useSettingsStore} from "../stores/settings"
import {DeviceTypes} from "../types/enums"
import {getModelCapabilities} from "../types/hardware"

/**
 * What the paired glasses (or none) have, from the default-wearable setting: what miniapps get as
 * `session.capabilities` (CONNECT_ACK), what installs are checked against, and what every glasses
 * stream request is held to. One source, so they can't disagree about which glasses these are.
 */
export function pairedGlassesCapabilities() {
  const model = useSettingsStore.getState().getSetting(ISLAND_SETTINGS_KEYS.defaultWearable) as DeviceTypes | undefined
  return getModelCapabilities(model || DeviceTypes.NONE)
}
