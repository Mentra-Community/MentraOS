import {getTimeZone} from "react-native-localize"
import {useCallback} from "react"
import {AsyncResult, result as Res, type Result} from "typesafe-ts"
import {create} from "zustand"
import {subscribeWithSelector} from "zustand/middleware"

import {storage} from "../utils/storage"
import {getBluetoothSettingKeysForDevice} from "./bluetoothSettingKeys"
import {useGlassesStore} from "./glasses"

export {MENTRA_LIVE_SETTING_KEYS, getBluetoothSettingKeysForDevice} from "./bluetoothSettingKeys"

export interface Setting {
  key: string
  defaultValue: () => any
  writable: boolean
  saveOnServer: boolean
  // change the key to a different key based on the indexer
  // NEVER do any network calls in the indexer (or performance will suffer greatly
  indexer?: (key: string) => string
  // optionally override the value of the setting when it's accessed
  override?: () => any
  // onWrite?: () => void
  persist: boolean
  // Pairing-identity keys are NATIVE-authoritative: the native layer writes
  // them on pairing success (handleDeviceReady) / forget and echoes them down
  // via save_setting; JS鈫抧ative they travel only in the explicit SEEDS
  // (hydration, pre-connect, post-demotion, abandon re-seed) — never the
  // change-push and never the on-connect replay, whose mid-relay snapshot can
  // overwrite a just-promoted identity. PAIRING_IDENTITY_KEYS is derived from
  // this flag so the sync exclusions can't drift from the descriptors.
  nativeAuthoritative?: true
  /**
   * Clear this setting when the build's environment changes.
   *
   * A persisted override normally outranks both the build's env and the
   * compiled default, which is right within one environment: a developer's
   * METRO_AUTO pin should survive a rebuild. It is wrong across environments,
   * where an override pinned under a dev build would silently follow the
   * install onto a store build pointed at production.
   *
   * Note this keys off the build's environment label, so it does NOT fire on a
   * TestFlight to App Store promotion: that ships the same binary with the same
   * label. Promotion is safe because the publishing lane bakes prod URLs, not
   * because this reset runs. See the resolution block in loadSettings.
   *
   * Absent means the value is never invalidated automatically.
   */
  resetOnBuildEnvChange?: true
  /**
   * The value is a credential (for example a bearer token). Surfaces that show
   * or hand settings to the user, such as Data Export, must redact it.
   */
  credential?: true
}

export const SETTINGS: Record<string, Setting> = {
  // Optional detailed app usage only. Basic Bluetooth SDK usage reporting is independent.
  telemetry_enabled: {
    key: "telemetry_enabled",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // feature flags / mantle settings:
  dev_mode: {key: "dev_mode", defaultValue: () => __DEV__, writable: true, saveOnServer: true, persist: true}, // deprecated
  debug_mode: {key: "debug_mode", defaultValue: () => __DEV__, writable: true, saveOnServer: true, persist: true},
  show_notify_ios: {
    key: "show_notify_ios",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  android_notification_listener_enabled: {
    key: "android_notification_listener_enabled",
    // Operational kill switch. The listener now runs in a guarded lightweight
    // process, so normal installs can safely capture notifications by default.
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  super_mode: {
    key: "super_mode",
    defaultValue: () => process.env.EXPO_PUBLIC_SUPER_MODE === "true",
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  appearance_menu_enabled: {
    key: "appearance_menu_enabled",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  app_boot_extra_info: {
    key: "app_boot_extra_info",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  miniapp_dev_mode: {
    key: "miniapp_dev_mode",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // System miniapp development: the one package whose dev-server build (`<pkg>@dev` or `@local`) this phone treats as
  // a system miniapp. Honored only by the dev app and __DEV__ builds (isSystemDevelopmentApp). Empty: off.
  system_miniapp_dev_package: {
    key: "system_miniapp_dev_package",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // Wake-word handler (developer setting): the one package whose miniapp alone receives "Hey Mentra" detections
  // (`loading`/`ready`/`error` still reach every subscriber). Honored only by the dev app and __DEV__ builds
  // (wakeWordDevelopment.ts). Empty: every subscriber gets every detection.
  wake_word_handler_package: {
    key: "wake_word_handler_package",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // Wake-word keywords (developer setting): replaces the built-in keywords.txt for the "Hey Mentra" spotter, one
  // sherpa-onnx keyword line per line (`<phones> :<boost> #<threshold> @<label>`). Honored only by the dev app and
  // __DEV__ builds. Empty: the built-in list.
  wake_word_keywords: {
    key: "wake_word_keywords",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // Wake-word engine (developer setting): true wakes on the sherpa-onnx keyword spotter alone, without the Hey Mentra
  // model confirming each detection. Honored only by the dev app and __DEV__ builds, on Android (iOS has
  // only the classic engine).
  wake_word_classic: {
    key: "wake_word_classic",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  enable_squircles: {
    key: "enable_squircles",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  android_blur: {
    key: "android_blur",
    defaultValue: () => {
      return false
    },
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  android_inner_shadow: {
    key: "android_inner_shadow",
    defaultValue: () => {
      return false
    },
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  ios_glass_effect: {
    key: "ios_glass_effect",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  ios_app_switcher_bottom_swipe: {
    key: "ios_app_switcher_bottom_swipe",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  debug_console: {
    key: "debug_console",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  debug_navigation_history: {
    key: "debug_navigation_history",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  debug_core_status_bar: {
    key: "debug_core_status_bar",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // Mentra Nex feature flags (off by default; toggled from Nex Developer Settings).
  // When on, the Nex display skips ASCII-only text sanitization so CJK/Chinese
  // captions render on glasses. Synced to the Bluetooth SDK via BLUETOOTH_SETTING_KEYS.
  nex_chinese_captions: {
    key: "nex_chinese_captions",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // When on, LC3 audio received from Nex glasses is played back (Android only).
  // Local-only dev toggle: defaults off and never synced to the cloud account
  // (saveOnServer: false); persists locally so it survives app restarts.
  // Key renamed from the legacy `nex_audio_playback` so stale server/local
  // values (saved back when this was saveOnServer:true) can't re-enable it.
  nex_lc3_audio_playback: {
    key: "nex_lc3_audio_playback",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // Select firmware-owned presentation instead of the Mentra card. Notify still
  // controls whether presentation is running on either phone platform.
  native_notifications_enabled: {
    key: "native_notifications_enabled",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  native_notifications_auto_display: {
    key: "native_notifications_auto_display",
    defaultValue: () => true,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  native_notifications_duration: {
    key: "native_notifications_duration",
    defaultValue: () => 5,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  native_notifications_do_not_disturb: {
    key: "native_notifications_do_not_disturb",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  china_deployment: {
    key: "china_deployment",
    defaultValue: () => (process.env.EXPO_PUBLIC_DEPLOYMENT_REGION === "china" ? true : false),
    override: () => (process.env.EXPO_PUBLIC_DEPLOYMENT_REGION === "china" ? true : false),
    writable: false,
    saveOnServer: false,
    persist: true,
  },
  // Cloud V2 endpoint OVERRIDES. Empty = no override; cloudClient's resolveUrl
  // owns the full precedence (override -> env -> Metro-derived dev default).
  // The value may be an explicit URL or the METRO_AUTO sentinel ("my dev
  // laptop", resolved live from Metro so it survives network changes). Never
  // bake an env var or a personal LAN IP into the default here: that makes the
  // override branch always-truthy and strands devs on a stale address.
  cloud_core_url: {
    key: "cloud_core_url",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    resetOnBuildEnvChange: true,
  },
  cloud_runtime_url: {
    key: "cloud_runtime_url",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    resetOnBuildEnvChange: true,
  },
  cloud_url_deployment: {
    key: "cloud_url_deployment",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    resetOnBuildEnvChange: true,
  },
  // Bookmarked Cloud V2 endpoint pairs. Each entry is {label, coreUrl,
  // runtimeUrl} — core + runtime are saved together because they are always
  // applied as a matched set (presets fill both; Save & Test verifies both).
  saved_cloud_url_pairs: {
    key: "saved_cloud_url_pairs",
    defaultValue: () => [],
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // Developer overrides of each glasses model's OTA manifest (super mode): an OTA index or that model's
  // manifest. null/empty = the release's pin for that model. See otaManifestUrl.ts.
  ota_manifest_override_mentra_live: {
    key: "ota_manifest_override_mentra_live",
    defaultValue: () => null,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  ota_manifest_override_mentra_live_2: {
    key: "ota_manifest_override_mentra_live_2",
    defaultValue: () => null,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  saved_ota_version_urls: {
    key: "saved_ota_version_urls",
    defaultValue: () => [],
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  reconnect_on_app_foreground: {
    key: "reconnect_on_app_foreground",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  location_tier: {key: "location_tier", defaultValue: () => "", writable: true, saveOnServer: true, persist: true},
  // Volatile bearer synced to Bluetooth for glasses-side Cloud V2 calls. The
  // key name is kept for BLE compatibility, but the value must never be loaded
  // from or saved to the legacy Cloud V1 settings store.
  core_token: {
    key: "core_token",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: false,
    credential: true,
  },
  auth_email: {key: "auth_email", defaultValue: () => "", writable: true, saveOnServer: false, persist: true},
  // Pairing identity is per-phone, not per-account: two phones on one account
  // can be paired to different glasses, so none of these keys may sync to the
  // server (saveOnServer: false — a stale server copy resurrecting a local
  // pairing identity is exactly the desync this group's flags prevent).
  //
  // Two-phase identity: pending_wearable is the model the user last STARTED
  // pairing (written at selection, rendered as a finish-pairing card);
  // default_wearable + device_name + device_address are only promoted by the
  // native layer when pairing actually succeeds (handleDeviceReady).
  // pending_wearable persists so an abandoned selection still shows its
  // finish-pairing card after an app restart.
  pending_wearable: {
    key: "pending_wearable",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  default_wearable: {
    key: "default_wearable",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  // The person disconnected the glasses in the app: nothing reconnects them until they connect,
  // pair, unpair or forget. Per phone, like the identity above.
  glasses_user_disconnected: {
    key: "glasses_user_disconnected",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  device_name: {
    key: "device_name",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  device_address: {
    key: "device_address",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  project_name: {
    key: "project_name",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  // Set from the saved glasses' `pairing_info` (native `secure_pairing_capable`).
  // Native uses it to treat repeated connect-time rejections as a takeover only
  // for secure-pairing firmware; legacy firmware never rejects a non-owner on
  // purpose. Cleared on forget; refreshed by the next `pairing_info`.
  mentra_live_secure_firmware: {
    key: "mentra_live_secure_firmware",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
    // Native owns this flag and echoes it down via save_setting; a stale JS
    // value must not overwrite what the glasses just reported on connect.
    nativeAuthoritative: true,
  },
  // Set from the saved glasses' `pairing_info` (native `former_owner_keys`): the
  // glasses keep a former owner's keys for a reclaim in pairing mode, so the app
  // keeps its bond on owner loss and Unpair, and iOS skips the forget-in-Settings
  // screen after Unpair. Cleared on forget; refreshed by the next `pairing_info`.
  mentra_live_former_owner_keys: {
    key: "mentra_live_former_owner_keys",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  default_controller: {
    key: "default_controller",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  pending_controller: {
    key: "pending_controller",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  controller_device_name: {
    key: "controller_device_name",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  controller_address: {
    key: "controller_address",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
    nativeAuthoritative: true,
  },
  // ui state:
  home_background: {
    key: "home_background",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  theme_preference: {
    key: "theme_preference",
    defaultValue: () => "light",
    // Force light mode - i mode is not complete yet
    // override: () => "light",
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  enable_phone_notifications: {
    key: "enable_phone_notifications",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  settings_access_count: {
    key: "settings_access_count",
    defaultValue: () => 0,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  show_advanced_settings: {
    key: "show_advanced_settings",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  onboarding_completed: {
    key: "onboarding_completed",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  onboarding_live_completed: {
    key: "onboarding_live_completed",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  onboarding_os_completed: {
    key: "onboarding_os_completed",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  has_ever_activated_app: {
    key: "has_ever_activated_app",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },

  // Bluetooth SDK settings:
  sensing_enabled: {
    key: "sensing_enabled",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  power_saving_mode: {
    key: "power_saving_mode",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // Keep glasses mic audio continuous by default: Mentra Live's VAD clips the
  // first words after a pause, including the Mentra AI wake word. Off also
  // vetoes miniapp VAD requests (MicStateCoordinator). Users can opt in.
  voice_activity_detection_enabled: {
    key: "voice_activity_detection_enabled",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  /*
   * Mentra Live center-mic loudness / "Barrier" gate (cs_swit type 10). The
   * firmware only applies it while the glasses speaker is playing (plus a short
   * decay tail), so it keeps the wearer's mic from hearing the glasses' own
   * speech without touching quiet audio the rest of the time.
   */
  loudness_gate_enabled: {
    key: "loudness_gate_enabled",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  /*
   * Mentra Live 2 mic pickup mode ("voice_isolation" | "everywhere").
   * Not in BLUETOOTH_SETTING_KEYS: native owns the BLE request/confirm path via
   * BluetoothSdk.setMicPickupMode and restores the last confirmed mode on connect.
   */
  mic_pickup_mode: {
    key: "mic_pickup_mode",
    defaultValue: () => "voice_isolation",
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  /*
   * Mentra Live wear detection (cs_swit type 11): the put-on sound, no taps or
   * swipes while unworn, media paused on removal and resumed on put-on, calls
   * moved to the phone. On by default. Re-pushed on connect, so this default is
   * what a new install sends to the glasses, and it overwrites a value saved on
   * the glasses. A pair marked persist.mentra.wear_detection_off=1 over adb
   * keeps it off whatever this says (lab and desk pairs).
   */
  wear_detection_enabled: {
    key: "wear_detection_enabled",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  /*
   * Mentra Live powers off after 20 minutes unworn (cs_swit type 12). Off by
   * default, and held off with wear detection by the same adb marker.
   */
  unworn_power_off_enabled: {
    key: "unworn_power_off_enabled",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  /*
   * Mentra Live mic tuning, split in two on purpose.
   *
   * `mic_tuning_desired` is what the super user set. It persists so that
   * turning super mode off and on again does not lose the calibration, and it
   * stays out of BLUETOOTH_SETTING_KEYS so it can never reach the glasses on
   * its own. It is device-local: this is a hardware calibration aid, not
   * something that should follow an account onto another pair of glasses.
   *
   * `mic_tuning` is the effective value, derived in getBluetoothSettings as
   * `super_mode ? desired : {}`. It is the only one native ever sees. Because
   * it is not persisted and native seeds no default for it, a process that
   * connects before the engine has authorized anything can only send a reset
   * -- the super-mode guarantee is then a property of what native can hold,
   * not of which initialiser happened to run first.
   *
   * `{}` rather than null for "no tuning": the native store drops null writes,
   * so null would leave a previously applied value in place.
   *
   * The empty object is a stable singleton so GlassesSettingsSync's reference
   * diff does not treat every unrelated settings write as a mic_tuning change.
   */
  mic_tuning_desired: {
    key: "mic_tuning_desired",
    defaultValue: () => null,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  mic_tuning: {
    key: "mic_tuning",
    defaultValue: () => ({}),
    writable: true,
    saveOnServer: false,
    persist: false,
  },
  always_on_status_bar: {
    key: "always_on_status_bar",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  /*
   * Send cloud transcription only what the phone's own speech detector (Silero) hears as speech, plus padding
   * (AudioCloudUplink). The cloud's connection.ack can turn it off for everyone; this switch only turns it off on
   * this phone. On-device consumers (raw audio, recording, calls, wake word, on-device transcription) always get
   * every frame.
   */
  cloud_speech_gate_enabled: {
    key: "cloud_speech_gate_enabled",
    defaultValue: () => true,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // Legacy cloud/mobile setting name. Locally it maps to glasses-side Voice Activity Detection.
  bypass_vad_for_debugging: {
    key: "bypass_vad_for_debugging",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  bypass_audio_encoding_for_debugging: {
    key: "bypass_audio_encoding_for_debugging",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  metric_system: {
    key: "metric_system",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  twelve_hour_time: {
    key: "twelve_hour_time",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // The person's language, a registry BCP-47 tag ("es-ES"). Empty follows the phone's language. Miniapps read it
  // through `session.language`, and speech uses it when a miniapp names no language (services/preferredLanguage.ts).
  preferred_language: {
    key: "preferred_language",
    defaultValue: () => "",
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  enforce_local_transcription: {
    key: "enforce_local_transcription",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // LC3 audio quality setting (frame size in bytes)
  // 20 = 16kbps (low bandwidth), 40 = 32kbps (balanced), 60 = 48kbps (high quality)
  lc3_frame_size: {
    key: "lc3_frame_size",
    defaultValue: () => 60,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  preferred_mic: {
    key: "preferred_mic",
    defaultValue: () => "auto",
    writable: true,
    indexer: (key: string) => {
      const glasses = useSettingsStore.getState().getSetting(SETTINGS.default_wearable.key)
      if (glasses) {
        return `${key}:${glasses}`
      }
      return key
    },
    saveOnServer: true,
    persist: true,
  },
  screen_disabled: {
    key: "screen_disabled",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // glasses settings:
  contextual_dashboard: {
    key: "contextual_dashboard",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  use_native_dashboard: {
    key: "use_native_dashboard",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  head_up_angle: {key: "head_up_angle", defaultValue: () => 45, writable: true, saveOnServer: true, persist: true},
  brightness: {key: "brightness", defaultValue: () => 50, writable: true, saveOnServer: true, persist: true},
  auto_brightness: {
    key: "auto_brightness",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  dashboard_height: {
    key: "dashboard_height",
    defaultValue: () => 4,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  dashboard_depth: {
    key: "dashboard_depth",
    defaultValue: () => 2,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  menu_apps: {
    key: "menu_apps",
    defaultValue: () => null,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  calendar_events: {
    key: "calendar_events",
    defaultValue: () => [],
    writable: true,
    saveOnServer: false,
    persist: false,
  },
  // button settings
  // Legacy persisted/cloud key; hardware behavior is now controlled by gallery_mode plus capture settings.
  button_mode: {key: "button_mode", defaultValue: () => "photo", writable: true, saveOnServer: true, persist: true},
  button_photo_size: {
    key: "button_photo_size",
    defaultValue: () => "max",
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  button_video_settings: {
    key: "button_video_settings",
    defaultValue: () => ({width: 1920, height: 1080, fps: 30}),
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  button_max_recording_time: {
    key: "button_max_recording_time",
    defaultValue: () => 10,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  camera_fov: {
    key: "camera_fov",
    defaultValue: () => ({fov: 118, roi_position: 0}),
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  media_post_processing: {
    key: "media_post_processing",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },

  // time zone settings
  time_zone: {
    key: "time_zone",
    defaultValue: () => "",
    writable: true,
    override: () => {
      const override = useSettingsStore.getState().getSetting(SETTINGS.time_zone_override.key)
      if (override) {
        return override
      }
      return getTimeZone()
    },
    saveOnServer: true,
    persist: true,
  },
  time_zone_override: {
    key: "time_zone_override",
    defaultValue: () => "",
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // offline applets
  offline_mode: {key: "offline_mode", defaultValue: () => false, writable: true, saveOnServer: true, persist: true},
  // Runtime flag: coordinator flips this on when cloud STT has failed and fallback is active.
  // Native GlassesStore watches it to gate PCM 鈫?Sherpa feeding. Not user-facing.
  local_stt_fallback_active: {
    key: "local_stt_fallback_active",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: false,
  },
  gallery_mode: {key: "gallery_mode", defaultValue: () => true, writable: true, saveOnServer: true, persist: true},
  gallery_sync_explained: {
    key: "gallery_sync_explained",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  offline_camera_running: {
    key: "offline_camera_running",
    defaultValue: () => false,
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // offline translation
  offline_translation_running: {
    key: "offline_translation_running",
    defaultValue: () => false,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  offline_translation_source: {
    key: "offline_translation_source",
    defaultValue: () => "en",
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  offline_translation_target: {
    key: "offline_translation_target",
    defaultValue: () => "es",
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // button action settings
  default_button_action_enabled: {
    key: "default_button_action_enabled",
    defaultValue: () => true,
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  default_button_action_app: {
    key: "default_button_action_app",
    defaultValue: () => "com.mentra.camera",
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // notifications
  notifications_blocklist: {
    key: "notifications_blocklist",
    defaultValue: () => [],
    writable: true,
    saveOnServer: true,
    persist: true,
  },
  // Cached required version from server - used to enforce updates even when offline
  cached_required_version: {
    key: "cached_required_version",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
  },
  // OTA update dismissal - stores the version code user dismissed (not persisted so resets on app restart)
  dismissed_ota_version: {
    key: "dismissed_ota_version",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: false,
  },
  // Contact email for feedback (persisted for Apple private relay users)
  contact_email: {
    key: "contact_email",
    defaultValue: () => "",
    writable: true,
    saveOnServer: false,
    persist: true,
  },
} as const

export const OFFLINE_APPLETS: string[] = ["com.mentra.livecaptions", "com.mentra.camera"]

// These settings are automatically synced to the Bluetooth SDK.
// Keep this list hardware-facing; app/UI/cloud-only preferences should stay in JS/Crust.
export const BLUETOOTH_SETTING_KEYS: string[] = [
  // Bluetooth settings:
  SETTINGS.sensing_enabled.key,
  SETTINGS.power_saving_mode.key,
  SETTINGS.voice_activity_detection_enabled.key,
  SETTINGS.loudness_gate_enabled.key,
  SETTINGS.wear_detection_enabled.key,
  SETTINGS.unworn_power_off_enabled.key,
  // Effective tuning only; mic_tuning_desired deliberately stays engine-side.
  SETTINGS.mic_tuning.key,
  SETTINGS.lc3_frame_size.key,
  SETTINGS.preferred_mic.key,
  SETTINGS.screen_disabled.key,
  SETTINGS.auth_email.key,
  SETTINGS.core_token.key,
  // glasses settings:
  SETTINGS.contextual_dashboard.key,
  SETTINGS.head_up_angle.key,
  SETTINGS.brightness.key,
  SETTINGS.auto_brightness.key,
  SETTINGS.dashboard_height.key,
  SETTINGS.dashboard_depth.key,
  SETTINGS.menu_apps.key,
  SETTINGS.calendar_events.key,
  SETTINGS.use_native_dashboard.key,
  SETTINGS.twelve_hour_time.key,
  SETTINGS.metric_system.key,
  // button:
  SETTINGS.button_photo_size.key,
  // Legacy MentraLive native code reads the object form when syncing video settings.
  SETTINGS.button_video_settings.key,
  SETTINGS.button_max_recording_time.key,
  SETTINGS.camera_fov.key,
  // device / pairing:
  SETTINGS.pending_wearable.key,
  SETTINGS.default_wearable.key,
  SETTINGS.device_name.key,
  SETTINGS.device_address.key,
  SETTINGS.project_name.key,
  SETTINGS.mentra_live_secure_firmware.key,
  SETTINGS.mentra_live_former_owner_keys.key,
  // The SDK's own reconnect (Bluetooth back on) leaves glasses the person disconnected.
  SETTINGS.glasses_user_disconnected.key,
  SETTINGS.default_controller.key,
  SETTINGS.pending_controller.key,
  SETTINGS.controller_device_name.key,
  SETTINGS.controller_address.key,
  // offline applets:
  SETTINGS.offline_mode.key,
  // Runtime flag flipped by LocalSttFallbackCoordinator. Native reads it from
  // GlassesStore to gate PCM 鈫?Sherpa feeding in handlePcm and to keep the
  // mic on while local STT is the active engine.
  SETTINGS.local_stt_fallback_active.key,
  SETTINGS.gallery_mode.key,
  // Mentra Nex feature flags:
  SETTINGS.nex_chinese_captions.key,
  SETTINGS.nex_lc3_audio_playback.key,
]

// Pairing identity is NATIVE-authoritative: the native layer writes it on
// pairing success (handleDeviceReady) / forget and echoes it down via
// save_setting; JS persists those echoes. JS鈫抧ative, identity travels ONLY in
// the explicit full seeds (device-store hydration, pre-connect push,
// post-demotion re-push) — never in the change-push subscription. Relaying an
// echoed identity change back up would make the sync bidirectional with loop
// gain 1: two identity values in flight (e.g. a boot demotion crossing a
// native promotion) then chase each other through push鈫抋pply鈫抏cho鈫抪ush
// forever, flapping the UI.
//
// Derived from the `nativeAuthoritative` descriptor flag (not maintained as a
// parallel list) so the change-push exclusion in GlassesSettingsSync can't
// drift from the setting declarations.
export const PAIRING_IDENTITY_KEYS: string[] = Object.values(SETTINGS)
  .filter((setting) => setting.nativeAuthoritative)
  .map((setting) => setting.key)

/**
 * Persisted settings that belong to this phone, kept whoever signs in: developer and debug switches, cloud and
 * update URLs, the app's look, phone notifications, location and time zone. Every other persisted setting belongs
 * to the signed-in account and is kept in that account's set when it signs out, except the ones below.
 */
export const PHONE_WIDE_SETTING_KEYS: ReadonlySet<string> = new Set([
  // developer and debug
  "dev_mode",
  "debug_mode",
  "super_mode",
  "miniapp_dev_mode",
  "system_miniapp_dev_package",
  "wake_word_handler_package",
  "wake_word_keywords",
  "wake_word_classic",
  "app_boot_extra_info",
  "debug_console",
  "debug_navigation_history",
  "debug_core_status_bar",
  "bypass_vad_for_debugging",
  "bypass_audio_encoding_for_debugging",
  "cloud_speech_gate_enabled",
  "nex_lc3_audio_playback",
  // cloud and updates
  "china_deployment",
  "cloud_core_url",
  "cloud_runtime_url",
  "cloud_url_deployment",
  "saved_cloud_url_pairs",
  "ota_manifest_override_mentra_live",
  "ota_manifest_override_mentra_live_2",
  "saved_ota_version_urls",
  "cached_required_version",
  "dismissed_ota_version",
  "reconnect_on_app_foreground",
  // the app's look
  "theme_preference",
  "home_background",
  "appearance_menu_enabled",
  "enable_squircles",
  "android_blur",
  "android_inner_shadow",
  "ios_glass_effect",
  "ios_app_switcher_bottom_swipe",
  // phone notifications
  "enable_phone_notifications",
  "notifications_blocklist",
  "show_notify_ios",
  "android_notification_listener_enabled",
  "native_notifications_enabled",
  "native_notifications_auto_display",
  "native_notifications_duration",
  "native_notifications_do_not_disturb",
  // location and time
  "location_tier",
  "time_zone",
  "time_zone_override",
  // The pairing identity (see default_wearable): the glasses belong to the phone. Log Out unpairs them, so
  // these keys only outlive a sign-out that keeps the glasses, such as a backend switch.
  "pending_wearable",
  "default_wearable",
  "device_name",
  "device_address",
  "project_name",
  "mentra_live_secure_firmware",
  "mentra_live_former_owner_keys",
  "glasses_user_disconnected",
  "default_controller",
  "pending_controller",
  "controller_device_name",
  "controller_address",
])

/**
 * The debug settings a test run provides whole, over adb (DebugSettings effect): what it doesn't name
 * goes back to its default. Debug mode, super mode, and each glasses model's custom OTA manifest, which the app
 * follows only in super mode. The Core URLs stay out: changing them signs out, which Debug settings asks about first.
 */
export const DEBUG_SETTING_KEYS: readonly string[] = [
  "debug_mode",
  "super_mode",
  "ota_manifest_override_mentra_live",
  "ota_manifest_override_mentra_live_2",
]

/** Persisted settings erased at sign-out instead of kept for the account. */
export const SIGN_OUT_ERASED_SETTING_KEYS: ReadonlySet<string> = new Set(["auth_email", "core_token"])

/** Stable empty effective tuning. Native reads this as `{"reset":1}`. */
const EMPTY_MIC_TUNING: Record<string, number> = Object.freeze({})

// const PER_GLASSES_SETTINGS_KEYS: string[] = [SETTINGS.preferred_mic.key]

export interface SettingsState {
  // Settings values
  settings: Record<string, any>
  // Loading states
  isInitialized: boolean
  // Actions
  setSetting: (key: string, value: any, updateServer?: boolean) => AsyncResult<void, Error>
  setManyLocally: (settings: Record<string, any>) => AsyncResult<void, Error>
  getSetting: (key: string) => any
  // loadSetting: (key: string) => AsyncResult<void, Error>
  loadAllSettings: () => AsyncResult<void, Error>
  // Utility methods
  getBluetoothSettings: () => Record<string, any>
  /**
   * The mic tuning native is allowed to send: the desired value while super
   * mode is on, `{}` (meaning "reset to firmware defaults") otherwise.
   */
  getEffectiveMicTuning: () => Record<string, number>
  resetAllSettingsLocally: () => void
  /** Replace every setting in memory with what storage holds now, defaults for the rest, without writing. */
  reloadAllSettings: () => void
}

const getDefaultSettings = () =>
  Object.keys(SETTINGS).reduce(
    (acc, key) => {
      acc[key] = SETTINGS[key].defaultValue()
      return acc
    },
    {} as Record<string, any>,
  )

// Single-flight for loadAllSettings: the host fires it at module load and
// engine.start()'s device-store hydration awaits it — without the memo the
// second caller runs a duplicate full disk load while the first is still in
// flight. Cleared on failure so a later call can retry.
let loadAllSettingsInFlight: AsyncResult<void, Error> | null = null

function printableSettingValue(key: string, value: unknown): string {
  return key.includes("token") || key.includes("email") ? "<redacted>" : JSON.stringify(value)
}

/** Every persisted setting stored on this phone, by storage key (an indexed setting's subkeys included). */
function readPersistedSettings(): Record<string, any> {
  let loadedSettings: Record<string, any> = {}
  for (const setting of Object.values(SETTINGS)) {
    // if the settings should not persist, don't load it:
    if (!setting.persist) {
      continue
    }

    // load all subkeys for an indexed setting:
    if (setting?.indexer) {
      console.log(`SETTINGS: LOAD: ${setting.key} with indexer!`)

      let res: Result<Record<string, unknown>, Error> = storage.loadSubKeys(setting.key)
      if (res.is_error()) {
        console.log(`SETTINGS: LOAD: ${setting.key}`, res.error)
        continue
      }

      let subKeys: Record<string, unknown> = res.value
      console.log(`SETTINGS: LOAD: ${setting.key} subkeys are set!`, subKeys)
      loadedSettings = {...loadedSettings, ...subKeys}
      continue
    }

    let res = storage.load<any>(setting.key)
    if (res.is_error()) {
      console.log(`SETTINGS: LOAD: ${setting.key} is not set!`, res.error)
      // this setting isn't set from the default, so we don't load anything
      continue
    }
    // normal key:value pair:
    let value = res.value
    // res.value IS the stored value; logging value.value printed
    // "undefined" for every loaded setting and disguised present
    // values as missing. Redact token- and email-bearing keys: console
    // logs are uploaded in bug-report artifacts (same keys
    // diagnosticContext's SENSITIVE_SETTINGS_KEYS strips, minus an
    // import that would cycle stores <-> utils).
    console.log(`SETTINGS: LOAD: ${setting.key} = ${printableSettingValue(setting.key, value)}`)
    loadedSettings[setting.key] = value
  }
  return loadedSettings
}

export const useSettingsStore = create<SettingsState>()(
  subscribeWithSelector((set, get) => ({
    settings: getDefaultSettings(),
    isInitialized: false,
    loadingKeys: new Set(),
    setSetting: (key: string, value: any, _updateServer = true): AsyncResult<void, Error> => {
      return Res.try_async(async () => {
        const setting = SETTINGS[key]
        const originalKey = key

        if (!setting) {
          throw new Error(`SETTINGS: SET: ${originalKey} is not a valid setting!`)
        }

        if (setting.indexer) {
          key = setting.indexer(originalKey)
        }

        if (!setting.writable) {
          throw new Error(`SETTINGS: ${originalKey} is not writable!`)
        }

        // Update store immediately for optimistic UI
        console.log(`SETTINGS: SET: ${key} = ${printableSettingValue(key, value)}`)
        set((state) => ({
          settings: {...state.settings, [key]: value},
        }))

        if (setting.persist) {
          let res = await storage.save(key, value)
          if (res.is_error()) {
            throw new Error(`SETTINGS: couldn't save setting to storage: ${res.error}`)
          }

          // Cloud V1 per-change server sync removed with the V1 ripout (issue
          // #3392). Settings are local-first until a V2 sync lands; the
          // saveOnServer flags are retained as intent markers for that work.
        }
      })
    },
    getSetting: (key: string) => {
      const state = get()
      const originalKey = key
      const setting = SETTINGS[originalKey]

      if (!setting) {
        console.error(`SETTINGS: GET: ${originalKey} is not a valid setting!`)
        return undefined
      }

      if (setting.override) {
        let override = setting.override()
        if (override !== undefined) {
          return override
        }
      }

      if (setting.indexer) {
        key = setting.indexer(originalKey)
      }

      // console.log(`GET SETTING: ${key} = ${state.settings[key]}`)

      try {
        const raw = state.settings[key] ?? SETTINGS[originalKey].defaultValue()
        return raw
      } catch (e) {
        // for dynamically created settings, we need to create a new setting in SETTINGS:
        console.log(`Failed to get setting, creating new setting:(${key}):`, e)
        SETTINGS[key] = {key: key, defaultValue: () => undefined, writable: true, saveOnServer: false, persist: true}
        return SETTINGS[key].defaultValue()
      }
    },
    // batch update many settings from the server:
    setManyLocally: (settings: Record<string, any>): AsyncResult<void, Error> => {
      return Res.try_async(async () => {
        const settingsToLoad: Record<string, any> = {}
        // if a setting should not persist, don't load it:
        for (const [key, value] of Object.entries(settings)) {
          const stg: Setting | undefined = SETTINGS[key.toLowerCase()]
          if (!stg) {
            continue
          }
          if (!stg.persist) {
            continue
          }
          settingsToLoad[key.toLowerCase()] = value
        }
        // console.log("SETTINGS: SET MANY LOCALLY: ", settingsToLoad)

        // MMKV writes are synchronous Results, not rejecting Promises. Check
        // each result before publishing the new in-memory settings.
        for (const [key, value] of Object.entries(settingsToLoad)) {
          const saved = storage.save(key, value)
          if (saved.is_error()) throw saved.error
        }
        set((state) => ({settings: {...state.settings, ...settingsToLoad}}))
      })
    },
    // loads any preferences that have been changed from the default and saved to DISK!
    loadAllSettings: (): AsyncResult<void, Error> => {
      console.log("SETTINGS: loadAllSettings()")
      if (loadAllSettingsInFlight) {
        return loadAllSettingsInFlight
      }
      const inFlight = Res.try_async(async () => {
        const state = get()

        if (state.isInitialized) {
          return undefined
        }

        const loadedSettings = readPersistedSettings()

        // console.log("##############################################")
        // console.log(loadedSettings)
        // console.log("##############################################")

        set((state) => ({
          isInitialized: true,
          settings: {...state.settings, ...loadedSettings},
        }))

        // This hidden debug switch originally shipped default-off while the
        // notification-listener cold-start ANR was being investigated. Now
        // that the listener runs in its own guarded process, migrate existing
        // installs to the new default once; later explicit debug changes still
        // persist normally.
        // Reset the cloud backend override when the build's environment changes.
        //
        // cloud_core_url / cloud_runtime_url are persist:true and outrank both
        // the build's env and the compiled default (see resolveUrl in
        // cloudClient.ts). That is what we want inside one environment: a
        // developer's METRO_AUTO pin should survive a rebuild. It is wrong
        // across environments.
        //
        // The concrete case is an install that moves BETWEEN environments: an
        // internal tester running a dev build with a pinned override who then
        // installs the store build. The override outranks that build's prod
        // URLs, so without this they keep talking to dev with nothing
        // surfacing it.
        //
        // Note what this deliberately does NOT do, because the distinction is
        // easy to get backwards. TestFlight and the App Store receive the SAME
        // binary, so promotion does not change EXPO_PUBLIC_BUILD_ENV and this
        // reset never fires on it. Promotion is safe for a different reason:
        // the publishing lane bakes the selected release cloud environment, and
        // production promotes the already-tested binary. The same holds for
        // Android beta-track to production.
        //
        // The residual gap is therefore an override pinned while already on a
        // prod-labelled build, which no label comparison can see. That is a
        // deliberate limit: reaching it means typing a URL into a dev-only
        // screen, VersionInfo renders the current value, and the same screen
        // clears it.
        //
        // Comparing the baked EXPO_PUBLIC_BUILD_ENV against the last one seen
        // on this device covers those environment switches and fresh installs
        // without touching the setting write path. A reinstall needs no
        // handling: it drops the marker and the override together
        // (android:allowBackup="false", and iOS deletes the container).
        const BUILD_ENV_KEY = "settings.lastBuildEnv"
        const buildEnv = (process.env.EXPO_PUBLIC_BUILD_ENV ?? "dev").trim() || "dev"
        const lastBuildEnv = storage.load<string>(BUILD_ENV_KEY)
        const previousBuildEnv = lastBuildEnv.is_error() ? undefined : lastBuildEnv.value
        if (previousBuildEnv !== buildEnv) {
          // Clear when there is no marker yet, not just on a recorded change.
          // The first build carrying this code meets every existing install
          // with previousBuildEnv === undefined, and those are exactly the
          // installs that may hold an override set before the pin existed --
          // the population this is here to repair. Treating "no marker" as a
          // fresh install would record the marker and never look again. A
          // genuinely fresh install has nothing persisted, so the clear below
          // writes each default over itself and costs nothing.
          //
          // Driven by the descriptors rather than a hardcoded key list, so a
          // setting that needs this behaviour declares it in one place and
          // cannot be missed here.
          const scoped = Object.values(SETTINGS).filter((setting) => setting.resetOnBuildEnvChange)
          console.log(
            `SETTINGS: build env ${previousBuildEnv ?? "(none recorded)"} -> ${buildEnv}, ` +
              `clearing ${scoped.length} build-scoped setting(s)`,
          )
          let allCleared = true
          for (const setting of scoped) {
            const cleared = await get().setSetting(setting.key, setting.defaultValue(), false)
            if (cleared.is_error()) {
              allCleared = false
              console.log(`SETTINGS: could not clear ${setting.key}:`, cleared.error)
            }
          }
          // Advance the marker only once the reset actually landed. Recording
          // it after a failed write would retire the retry and leave the stale
          // override for the life of the install; leaving it unset costs one
          // repeated attempt per launch until a write succeeds.
          if (allCleared) {
            storage.save(BUILD_ENV_KEY, buildEnv)
          }
        }

        // Wear detection and the 20-minute unworn power-off were one setting, auto_power_off_enabled.
        // Split them once: wear detection on for every install, the power-off kept as that setting
        // was (off unless the person turned it on after migration:wear_detection_disabled_v5).
        const WEAR_SPLIT_KEY = "migration:wear_split_v6"
        const wearSplitDone = storage.load<boolean>(WEAR_SPLIT_KEY)
        if (wearSplitDone.is_error() || !wearSplitDone.value) {
          const old = storage.load<unknown>("auto_power_off_enabled")
          const powerOff = !old.is_error() && old.value === true
          const wear = await get().setSetting(SETTINGS.wear_detection_enabled.key, true, true)
          const off = await get().setSetting(SETTINGS.unworn_power_off_enabled.key, powerOff, true)
          if (wear.is_error()) {
            console.log("SETTINGS: wear detection split migration failed:", wear.error)
          } else if (off.is_error()) {
            console.log("SETTINGS: wear detection split migration failed:", off.error)
          } else {
            storage.save(WEAR_SPLIT_KEY, true)
          }
        }

        // migration:loudness_gate_default_off_v1 reset every install it ran on to off. Turn those
        // installs back on once. Installs that never ran it keep whatever they saved, so an opt-out
        // from before that reset survives, and a later opt-out remains in force.
        const LOUDNESS_GATE_RESET_KEY = "migration:loudness_gate_default_off_v1"
        const LOUDNESS_GATE_MIGRATION_KEY = "migration:loudness_gate_default_on_v1"
        const loudnessGateWasReset = storage.load<boolean>(LOUDNESS_GATE_RESET_KEY)
        const loudnessGateMigrationDone = storage.load<boolean>(LOUDNESS_GATE_MIGRATION_KEY)
        if (
          !loudnessGateWasReset.is_error() &&
          loudnessGateWasReset.value &&
          (loudnessGateMigrationDone.is_error() || !loudnessGateMigrationDone.value)
        ) {
          // updateServer: true, matching the android_blur / camera_fov migrations. The flag is
          // inert until the Cloud V2 settings sync lands, but this setting is saveOnServer, so
          // the intent recorded here is the one that should carry over.
          const result = await get().setSetting(SETTINGS.loudness_gate_enabled.key, true, true)
          if (result.is_error()) {
            console.log("SETTINGS: loudness gate migration failed:", result.error)
          } else {
            storage.save(LOUDNESS_GATE_MIGRATION_KEY, true)
          }
        }

        // Turn VAD off once on every install, whatever it holds. v1 of this migration was removed
        // when the default briefly went back on, so installs from that window saved true; a new key
        // reaches them too. Only a later explicit opt-in survives.
        const VAD_MIGRATION_KEY = "migration:vad_default_off_v2"
        const vadMigrationDone = storage.load<boolean>(VAD_MIGRATION_KEY)
        if (vadMigrationDone.is_error() || !vadMigrationDone.value) {
          const result = await get().setSetting(SETTINGS.voice_activity_detection_enabled.key, false, true)
          if (result.is_error()) {
            console.log("SETTINGS: VAD migration failed:", result.error)
          } else {
            storage.save(VAD_MIGRATION_KEY, true)
          }
        }

        const NOTIFICATION_LISTENER_MIGRATION_KEY = "migration:android_notification_listener_default_on_v1"
        const notificationListenerMigrationDone = storage.load<boolean>(NOTIFICATION_LISTENER_MIGRATION_KEY)
        if (notificationListenerMigrationDone.is_error() || !notificationListenerMigrationDone.value) {
          const result = await get().setSetting(SETTINGS.android_notification_listener_enabled.key, true, false)
          if (result.is_error()) {
            console.log("SETTINGS: notification listener migration failed:", result.error)
          } else {
            storage.save(NOTIFICATION_LISTENER_MIGRATION_KEY, true)
          }
        }

        // One-time migration: force android_blur=false for existing users.
        // The setting's default is already false; this migration covers users
        // who explicitly opted into Android blur effects before we discovered
        // they're a major source of frame drops on cheap Android phones.
        // The dimezisBlurViewSdk31Plus blur each costs ~5-10ms/frame; with
        // multiple blurs on home (top fade + AppSwitcherButton x2) a low-end
        // device misses the 16ms budget consistently. Users can turn it back
        // on under Settings 鈫?Appearance once we've optimized further.
        //
        // The setSetting call also pushes to the server (saveOnServer: true)
        // so the server-stored value flips too — otherwise the next sync
        // from the user's server-stored prefs would re-enable blur.
        // Best-effort: a server failure (offline, 5xx) shouldn't block boot;
        // we still mark the migration done locally so we don't loop.
        const MIGRATION_KEY = "migration:android_blur_default_false_v1"
        const migrationDone = storage.load<boolean>(MIGRATION_KEY)
        if (migrationDone.is_error() || !migrationDone.value) {
          const current = get().getSetting(SETTINGS.android_blur.key)
          if (current === true) {
            const result = await get().setSetting(SETTINGS.android_blur.key, false, true)
            if (result.is_error()) {
              // Server push failed (offline / 5xx). Local storage was still
              // updated, so the user immediately gets the new behavior. The
              // server-side stale `true` will be overwritten the next time
              // the user opens Appearance settings and the auto-sync runs.
              console.log("SETTINGS: android_blur migration server-push failed:", result.error)
            }
          }
          // Mark done unconditionally — even on server-push failure we don't
          // want to retry the migration on every boot. The local value is
          // already correct.
          storage.save(MIGRATION_KEY, true)
        }

        // The old camera default cropped the sensor to 102掳. Move existing
        // default-shaped values to the full 118掳 sensor once; named miniapp
        // requests for the 102掳 "standard" preset remain available.
        const CAMERA_FOV_MIGRATION_KEY = "migration:camera_fov_full_sensor_v1"
        const cameraFovMigrationDone = storage.load<boolean>(CAMERA_FOV_MIGRATION_KEY)
        if (cameraFovMigrationDone.is_error() || !cameraFovMigrationDone.value) {
          const current = get().getSetting(SETTINGS.camera_fov.key) as {fov?: number; roi_position?: number} | undefined
          let migrationSucceeded = true
          if (current?.fov === 102 && (current.roi_position ?? 0) === 0) {
            const result = await get().setSetting(SETTINGS.camera_fov.key, {fov: 118, roi_position: 0}, true)
            if (result.is_error()) {
              console.log("SETTINGS: camera FOV migration failed:", result.error)
              migrationSucceeded = false
            }
          }
          // Unlike the blur migration above, a failed camera set may leave the
          // local value unchanged. Only mark this migration complete once the
          // desired value was applied so a transient failure retries on boot.
          if (migrationSucceeded) storage.save(CAMERA_FOV_MIGRATION_KEY, true)
        }
      })
      loadAllSettingsInFlight = inFlight
      void Promise.resolve(inFlight).then((result) => {
        if (result.is_error()) {
          loadAllSettingsInFlight = null
        }
      })
      return inFlight
    },
    getBluetoothSettings: () => {
      const state = get()
      // Device-model-filtered key set (wire v2): Mentra Live (no display) gets
      // the reduced MENTRA_LIVE_SETTING_KEYS; display glasses get the full set.
      const deviceModel = useGlassesStore.getState().deviceModel || state.getSetting(SETTINGS.default_wearable.key)
      const keys = getBluetoothSettingKeysForDevice(deviceModel, BLUETOOTH_SETTING_KEYS)
      const bluetoothSettings: Record<string, any> = {}
      for (const key of keys) {
        const value = state.getSetting(key)
        if (key === SETTINGS.core_token.key && (typeof value !== "string" || value.trim().length === 0)) {
          continue
        }
        if (key === SETTINGS.mic_tuning.key) {
          // Derived here rather than stored, so there is no path that can push
          // a persisted tuning to the glasses while super mode is off. Every
          // sync route (change diff, on-connect replay, full seed) reads this.
          bluetoothSettings[key] = state.getEffectiveMicTuning()
          continue
        }
        bluetoothSettings[key] = value
      }
      return bluetoothSettings
    },
    getEffectiveMicTuning: () => {
      const state = get()
      if (!state.getSetting(SETTINGS.super_mode.key)) return EMPTY_MIC_TUNING
      const desired = state.getSetting(SETTINGS.mic_tuning_desired.key)
      if (!desired || typeof desired !== "object") return EMPTY_MIC_TUNING
      const effective: Record<string, number> = {}
      for (const [key, value] of Object.entries(desired as Record<string, unknown>)) {
        if (typeof value === "number" && Number.isFinite(value)) {
          effective[key] = Math.round(value)
        }
      }
      return Object.keys(effective).length === 0 ? EMPTY_MIC_TUNING : effective
    },
    resetAllSettingsLocally: () => {
      set((_state) => ({
        settings: getDefaultSettings(),
        isInitialized: true,
      }))
    },
    reloadAllSettings: () => {
      set((_state) => ({
        settings: {...getDefaultSettings(), ...readPersistedSettings()},
        isInitialized: true,
      }))
    },
  })),
)

export const useSetting = <T = any>(key: string): [T, (value: T) => AsyncResult<void, Error>] => {
  const value = useSettingsStore((state) => state.getSetting(key))
  const setSetting = useSettingsStore((state) => state.setSetting)
  const setValue = useCallback((newValue: T) => setSetting(key, newValue), [key, setSetting])
  return [value, setValue]
}
