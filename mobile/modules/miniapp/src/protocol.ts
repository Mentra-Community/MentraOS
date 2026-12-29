/**
 * @fileoverview Wire protocol for @mentra/miniapp.
 *
 * Fresh miniapp-naming enum values. No legacy tpa_/app_/applet_ prefixes.
 * These values are the contract between @mentra/miniapp and LocalMiniappRuntime,
 * both running locally in the Mentra App on the phone.
 *
 * This file has no runtime dependency on the retired cloud SDK.
 */

// ============================================================================
// Miniapp → phone (request, via bridge envelope)
// ============================================================================

/**
 * The Mentra App names the request types it implements in CONNECT_ACK, and the SDK refuses any other before sending it
 * (sdk/README.md, "Compatibility"). A request whose arguments or answer change takes a new name (`..._v2`), so a host
 * that lists a name supports exactly that shape.
 */
export enum MiniappRequestType {
  /** Handshake: miniapp announces itself and asks phone to bind the session. */
  CONNECT = "miniapp_connect",

  /**
   * One-shot: the background's `registerMiniapp` handler has settled, so its
   * `session.ui.handle` handlers exist. Sent only to hosts advertising
   * `hostFeatures.initReady`; the host keeps the UI closed until it arrives.
   */
  READY = "miniapp_ready",

  /** Request a fresh miniapp-scoped backend auth token. */
  AUTH_REFRESH = "miniapp_auth_refresh",

  /**
   * Update the set of streams the miniapp is subscribed to. `subscriptions`
   * lists stream names; a transcription stream is `{stream, processing}`, one
   * entry per processing its listeners ask for, and `transcriptionListeners`
   * lists every transcription listener as `{id, stream, processing}`. Both
   * also carry `forceLocal: true` for `localOnly`, the form hosts before
   * `processing` read. Hosts accept that older form,
   * `{stream, forceLocal?, includeCloud?}`, from SDKs that predate
   * `processing`.
   */
  SUBSCRIBE = "miniapp_subscribe",

  /**
   * Push a legacy display layout to the glasses. The SDK no longer emits this
   * (render()/RENDER replaced it); hosts keep accepting it from bundles packed
   * with older SDKs and from cloud-shaped layouts.
   */
  DISPLAY = "miniapp_display",

  /** Render a whole scene of positioned elements (replace-the-frame). */
  RENDER = "miniapp_render",

  /** Play an arbitrary audio URL through the phone's audio playback service. */
  PLAY_AUDIO = "miniapp_play_audio",

  /** Stop any audio playback this miniapp initiated. */
  STOP_AUDIO = "miniapp_stop_audio",

  /** Speak text via cloud or on-device TTS, as its `processing` says. */
  SPEAK = "miniapp_speak",

  /**
   * Live PCM output stream to the phone's audio playback service
   * (speaker.createStream). OPEN provisions a native chunk player; WRITE
   * appends base64 PCM (replies with {bufferedMs} for backpressure); CLOSE
   * drains and finishes; ABORT drops immediately.
   */
  SPEAKER_STREAM_OPEN = "miniapp_speaker_stream_open",
  SPEAKER_STREAM_WRITE = "miniapp_speaker_stream_write",
  SPEAKER_STREAM_CLOSE = "miniapp_speaker_stream_close",
  SPEAKER_STREAM_ABORT = "miniapp_speaker_stream_abort",

  /** Control the glasses RGB LED. */
  RGB_LED = "miniapp_rgb_led",

  /** One-shot location poll. */
  LOCATION_POLL = "miniapp_location_poll",

  /** Read a bounded snapshot of phone calendar events. */
  CALENDAR_LIST_EVENTS = "miniapp_calendar_list_events",

  /** Search the people and roles of the person's work directory. Needs CONTACTS. */
  CONTACTS_SEARCH = "miniapp_contacts_search",
  /** Everyone in the person's work directory, by name, a page at a time. Needs CONTACTS. */
  CONTACTS_LIST = "miniapp_contacts_list",
  /** Where the signed-in account has contacts, from the phone alone. Needs CONTACTS. */
  CONTACTS_GET_SOURCES = "miniapp_contacts_get_sources",
  /** Presence of contacts a search or list returned, for the ones on screen. Needs CONTACTS. */
  CONTACTS_GET_PRESENCE = "miniapp_contacts_get_presence",

  /** The signed-in person's name, as their account has it. Needs PROFILE. */
  PROFILE_GET = "miniapp_profile_get",

  /** Start a turn-by-turn navigation trip. Android only. */
  NAVIGATION_START = "miniapp_navigation_start",
  /** Stop the active navigation trip (if any). */
  NAVIGATION_STOP = "miniapp_navigation_stop",
  /** Dev-only: nudge the simulator off-route to test rerouting. Android sim only. */
  NAVIGATION_DEVIATE = "miniapp_navigation_deviate",
  /** Dev-only: lock simulated locations to the wrong sidewalk for pivot-trigger testing. */
  NAVIGATION_SET_WRONG_SIDEWALK = "miniapp_navigation_set_wrong_sidewalk",
  /** Dev-only: take over the simulator and walk a polyline with crossings stripped. */
  NAVIGATION_SET_SKIP_CROSSINGS = "miniapp_navigation_set_skip_crossings",
  /** Snapshot of the active trip (or null). Lets a miniapp opening mid-trip hydrate. */
  NAVIGATION_GET_STATE = "miniapp_navigation_get_state",
  /** Compute a route without starting a trip. Replaces hand-rolled Directions calls. */
  NAVIGATION_COMPUTE_ROUTE = "miniapp_navigation_compute_route",
  /** Reverse-geocode a coordinate to a short road name + full formatted
   *  address. `road` backs the engine's fallback for pivots whose Routes-API
   *  instruction didn't include a parseable road; `address` backs UI labels for
   *  dropped pins / POI taps. Resolved in the v2 cloud maps service (Mapbox
   *  today) via the host bridge — the miniapp never holds a maps token. */
  NAVIGATION_REVERSE_GEOCODE = "miniapp_navigation_reverse_geocode",
  /** Type-ahead place search (autocomplete). Resolved in the v2 cloud maps
   *  service (Mapbox Search Box today) via the host bridge — the miniapp never
   *  holds a maps token. Pairs with NAVIGATION_PLACE_DETAILS via a sessionToken. */
  NAVIGATION_PLACE_AUTOCOMPLETE = "miniapp_navigation_place_autocomplete",
  /** Resolve an autocomplete suggestion (placeId + sessionToken) to coordinates,
   *  in the v2 cloud maps service via the host bridge. */
  NAVIGATION_PLACE_DETAILS = "miniapp_navigation_place_details",
  /** Trigger the Google Nav SDK T&C dialog up-front so start() doesn't have to. */
  NAVIGATION_REQUEST_PERMISSION = "miniapp_navigation_request_permission",

  /** Phone-local simple storage. */
  STORAGE_GET = "miniapp_storage_get",
  STORAGE_SET = "miniapp_storage_set",
  STORAGE_DELETE = "miniapp_storage_delete",
  STORAGE_LIST = "miniapp_storage_list",
  STORAGE_CLEAR = "miniapp_storage_clear",
  STORAGE_HAS = "miniapp_storage_has",
  STORAGE_GET_ALL = "miniapp_storage_get_all",
  STORAGE_SET_MULTIPLE = "miniapp_storage_set_multiple",
  STORAGE_FLUSH = "miniapp_storage_flush",

  /** Write camera FOV settings. */
  CAMERA_FOV = "miniapp_camera_fov",

  /**
   * Keep the glasses camera warm so photos are taken at once: `{hold: true, warmUpId, ...settings}` holds it until
   * CAMERA_WARM_UP_RELEASE or the miniapp closes. A 3.4 SDK sends `{durationMs}` instead, a warm-up that expires.
   */
  CAMERA_WARM_UP = "miniapp_camera_warm_up",
  /** Release a held warm-up: `{warmUpId}`. */
  CAMERA_WARM_UP_RELEASE = "miniapp_camera_warm_up_release",

  /**
   * Hold the glasses camera light on, as when the camera is in use: `{holdId}`, until CAMERA_LIGHT_RELEASE or the
   * miniapp closes. Answered once the phone has the hold (the glasses get it as soon as they can).
   */
  CAMERA_LIGHT_HOLD = "miniapp_camera_light_hold",
  /** Release a camera-light hold: `{holdId}`. */
  CAMERA_LIGHT_RELEASE = "miniapp_camera_light_release",

  /**
   * Enable/disable raw accelerometer (IMU) streaming on the glasses. The
   * accel stream also auto-enables on subscribe; this is an explicit override
   * for callers who want to control the sensor directly. G2 only today.
   */
  IMU_SET_ENABLED = "miniapp_imu_set_enabled",

  /** Explicitly enable/disable glasses-side VAD (GX8002). Mirrors the app's mic settings toggle. */
  MIC_SET_VAD_ENABLED = "miniapp_mic_set_vad_enabled",
  /** Explicitly enable/disable the center-mic loudness gate ("Barrier"). */
  MIC_SET_LOUDNESS_GATE_ENABLED = "miniapp_mic_set_loudness_gate_enabled",
  /**
   * How easily the on-device "Hey Mentra" wakes (mic.setWakeWordSensitivity):
   * `level` `low` (fewer false wakes, more misses), `normal` (the default) or
   * `high` (fewer misses), and `strongScore`, `strongFrames`, `cooldownMs`
   * (numbers, or null for the preset's). One setting for the phone, applied
   * within two seconds. SYSTEM-only — host rejects with NOT_PERMITTED for non-system callers.
   */
  MIC_SET_WAKE_WORD_SENSITIVITY = "miniapp_mic_set_wake_word_sensitivity",
  /**
   * Take a semantic microphone session. The host decides what the use case
   * requires of the hardware; the caller never names a gain or a threshold.
   * Host-gated per use case — see `MicModule.acquire`.
   */
  MIC_ACQUIRE = "miniapp_mic_acquire",
  /** Release a session taken with MIC_ACQUIRE. */
  MIC_RELEASE = "miniapp_mic_release",

  /**
   * Enable or disable Wi-Fi ADB (wireless debugging) on Mentra Live.
   * SYSTEM-only — host rejects with NOT_PERMITTED for non-system callers.
   */
  SET_WIFI_ADB_STATE = "miniapp_set_wifi_adb_state",

  /** Share content via the OS share sheet. */
  SHARE = "miniapp_share",
  /** Open a URL in the system browser. */
  OPEN_URL = "miniapp_open_url",
  /** Copy text to the system clipboard. */
  COPY_CLIPBOARD = "miniapp_copy_clipboard",
  /** Download a file (triggers OS share sheet for save location). */
  DOWNLOAD = "miniapp_download",
  /**
   * Open the phone-camera code scanner over the miniapp: `{types?, title?, hint?}`, answered with
   * `{data, type}` or `{cancelled: true}`. Host must not unmount the miniapp (clearing foreground
   * fires UI_CLOSE and can hang up live sessions).
   */
  SCAN_CODE = "miniapp_scan_code",
  /**
   * The QR-only scanner of SDK 3.4 (`scanQr`): `{title?, hint?}`, answered with `{data}` or
   * `{cancelled: true}`. The SDK no longer sends it; the Mentra App answers it for 3.4 miniapps.
   */
  SCAN_QR = "miniapp_scan_qr",

  /**
   * Phone-local persistent binary blob storage, scoped to (userId, packageName).
   * Unlike STORAGE_* (small string KV in MMKV), blobs are arbitrary bytes written
   * to the phone filesystem. Large payloads are moved in chunks (BLOB_WRITE /
   * BLOB_READ) so a single bridge message never carries a multi-MB string.
   */
  BLOB_CREATE = "miniapp_blob_create",
  BLOB_WRITE = "miniapp_blob_write",
  BLOB_COMMIT = "miniapp_blob_commit",
  BLOB_ABORT = "miniapp_blob_abort",
  BLOB_GET = "miniapp_blob_get",
  BLOB_LIST = "miniapp_blob_list",
  BLOB_DELETE = "miniapp_blob_delete",
  BLOB_CLEAR = "miniapp_blob_clear",
  BLOB_USAGE = "miniapp_blob_usage",
  BLOB_OPEN_READ = "miniapp_blob_open_read",
  BLOB_READ = "miniapp_blob_read",
  BLOB_CLOSE_READ = "miniapp_blob_close_read",
  /** Download a URL straight into a blob, host-side (no bytes cross the bridge). */
  BLOB_SET_FROM_URL = "miniapp_blob_set_from_url",
  /** Send a stored blob to a URL, host-side (no bytes cross the bridge). */
  BLOB_UPLOAD = "miniapp_blob_upload",
  /** Open the OS file picker and import the chosen file into a blob, host-side. */
  BLOB_IMPORT = "miniapp_blob_import",
  /** Copy a stored blob under another key, host-side (no bytes cross the bridge). */
  BLOB_COPY = "miniapp_blob_copy",
  /** Make a stored blob cached (outside the quota, evicted least recently read first) or permanent. */
  BLOB_SET_CACHED = "miniapp_blob_set_cached",
  /** Share a stored blob from disk via the OS share sheet (no bytes cross the bridge). */
  BLOB_SHARE = "miniapp_blob_share",

  /** Phone → miniapp liveness probe. Miniapp SDK auto-replies with PONG. */
  PING = "miniapp_ping",

  /**
   * Apply transcription configuration (language hints, vocabulary, diarization).
   * Phone forwards to the cloud STT layer. Fire-and-forget; cached client-side
   * so future reconnect logic can re-send.
   */
  TRANSCRIPTION_CONFIG = "miniapp_transcription_config",
  /**
   * End the current on-device utterance now (transcription.finishUtterance).
   * Result: the final text, "" when nothing was pending, or null when the
   * model can't finish early.
   */
  TRANSCRIPTION_FINISH = "miniapp_transcription_finish",
  /**
   * Learn an intent on the phone (transcription.onIntent): `{intentId, examples, counterExamples}`. Resolves once the
   * phone can score it (its model downloaded and loaded).
   */
  INTENT_WATCH = "miniapp_intent_watch",
  /** Score one final on-device transcript against a watched intent: `{intentId, text}`. Result: 0–1, or null once unwatched. */
  INTENT_SCORE = "miniapp_intent_score",
  /** Stop watching an intent: `{intentId}`. The phone releases the model after the last one. */
  INTENT_UNWATCH = "miniapp_intent_unwatch",

  // ----- Telemetry -----

  /** A miniapp's own analytics event (`session.telemetry.capture`). One-shot; hosts with `hostFeatures.telemetry`. */
  TELEMETRY_CAPTURE = "miniapp_telemetry_capture",

  // ----- Deferred in v1 -----

  /** Dashboard content update. Noop in v1. */
  DASHBOARD_CONTENT_UPDATE = "miniapp_dashboard_content_update",

  // ----- Photos, streaming -----
  /**
   * The glasses photo of SDK 3.4's `takePhoto` (`delivery: "local"`), kept on the phone. The SDK's
   * `takePhoto` sends PHOTO_V2. Cloud photos (no `delivery`, from `takeCloudPhoto`) are refused.
   */
  PHOTO = "miniapp_photo",
  /**
   * `camera.takePhoto`: `{source?: "glasses" | "phone", ...photo options}`, answered with a photo kept
   * on the phone (`PhotoTaken`). Without `source`, the glasses' camera when glasses with one are
   * connected, else the phone's.
   */
  PHOTO_V2 = "miniapp_photo_v2",
  /**
   * Start a photo in stages (`camera.capture`): `{photoId, preview?, ...options}`; answers once it
   * started. Without `preview: true` the glasses send no preview and the `preview` stage is refused.
   */
  PHOTO_CAPTURE = "miniapp_photo_capture",
  /** One stage of a capture: `{photoId, stage: "captured" | "preview" | "photo"}`. */
  PHOTO_CAPTURE_STAGE = "miniapp_photo_capture_stage",
  /** A capture's full photo isn't needed: `{photoId}`; the glasses delete it. */
  PHOTO_RELEASE = "miniapp_photo_release",
  /**
   * Open a camera session (`camera.open`): `{cameraId, preview?, ...photo options}`. The host holds
   * the warm camera until CAMERA_CLOSE or the miniapp closes.
   */
  CAMERA_OPEN = "miniapp_camera_open",
  /** One photo in a camera session's turn (`camera.capture`): `{cameraId, photoId, ...photo options}`; answers once it started. */
  CAMERA_SESSION_CAPTURE = "miniapp_camera_session_capture",
  /** Wait until a camera session has room for another photo (`camera.ready`): `{cameraId}`; fails once it closes. */
  CAMERA_SESSION_READY = "miniapp_camera_session_ready",
  /** Close a camera session (`camera.close`): `{cameraId}`; answers once its photos are released. */
  CAMERA_CLOSE = "miniapp_camera_close",
  /** Open the miniapp's fast link (`link.openFast`); answers once it is up. Held until LINK_CLOSE_FAST or the miniapp closes. */
  LINK_OPEN_FAST = "miniapp_link_open_fast",
  /** Close the miniapp's fast link (`link.closeFast`). */
  LINK_CLOSE_FAST = "miniapp_link_close_fast",
  VIDEO_RECORDING_START = "miniapp_video_recording_start",
  VIDEO_RECORDING_STOP = "miniapp_video_recording_stop",
  STREAM_START = "miniapp_stream_start",
  STREAM_STOP = "miniapp_stream_stop",
  MANAGED_STREAM_START = "miniapp_managed_stream_start",
  MANAGED_STREAM_STOP = "miniapp_managed_stream_stop",
  /**
   * Take the single raw decoded-frame preview lease on a source. See
   * `session.stream.preview()`. Replies `{handleId, previewTraceId, source}`.
   */
  STREAM_PREVIEW_START = "miniapp_stream_preview_start",
  /** Release a preview lease by `handleId`. */
  STREAM_PREVIEW_STOP = "miniapp_stream_preview_stop",

  /** Ask the host to open the glasses Wi-Fi setup flow (mirrors the cloud SDK's requestWifiSetup). */
  REQUEST_WIFI_SETUP = "miniapp_request_wifi_setup",
  /** Read the phone's Wi-Fi radio state (null when the platform cannot determine it). */
  PHONE_IS_WIFI_ENABLED = "miniapp_phone_is_wifi_enabled",
  /** Ask the host to help the user enable phone Wi-Fi, then recheck on return. */
  PHONE_REQUEST_WIFI_ENABLE = "miniapp_phone_request_wifi_enable",

  // ----- Inter-miniapp interop (SYSTEM apps only) -----
  /** List installed miniapps (compatibility-filtered, with declared actions). The SDK sends MINIAPPS_LIST_V2. */
  MINIAPPS_LIST = "miniapp_apps_list",
  /**
   * `miniapps.list`: MINIAPPS_LIST's answer with each entry's `kind` (`"miniapp"`, or `"host-screen"` for one of the
   * Mentra App's own screens such as Settings and Gallery), and a host screen counts as `running` while it is open.
   */
  MINIAPPS_LIST_V2 = "miniapp_apps_list_v2",
  /** Start another miniapp (user-tap semantics). */
  MINIAPPS_START = "miniapp_apps_start",
  /** Stop another miniapp. */
  MINIAPPS_STOP = "miniapp_apps_stop",
  /** Install the miniapp at a miniapp URL. System-list miniapps only. */
  MINIAPPS_INSTALL = "miniapp_apps_install",
  /** Preflight a release's host/SDK/hardware requirements without downloading it. */
  MINIAPPS_INSTALL_CHECK = "miniapp_apps_install_check",
  /** Uninstall a miniapp installed from a miniapp URL. System-list miniapps only. */
  MINIAPPS_UNINSTALL = "miniapp_apps_uninstall",
  /**
   * Show one of the Mentra App's own screens (`{screen: "home" | "settings" | "gallery"}`) on the phone. SYSTEM
   * apps only.
   */
  HOST_SCREEN_OPEN = "miniapp_host_screen_open",
  /**
   * Show one page of the Mentra App's Settings by route (`{route: "/miniapps/settings/privacy"}`, or a miniapp's own
   * settings page `/applet/settings?packageName=<package>`). Answers `{route}`. SYSTEM apps only.
   */
  SETTINGS_PAGE_OPEN = "miniapp_settings_page_open",
  /**
   * Which OS permissions another miniapp requires and which this phone hasn't granted yet (`{packageName}` answers
   * `{required, missing}`, as feature keys such as `microphone`). SYSTEM apps only.
   */
  MINIAPPS_PERMISSIONS = "miniapp_apps_permissions",
  /** Invoke a declared action on another miniapp; headless-wakes it if stopped. */
  ACTION_INVOKE = "miniapp_action_invoke",
  /** Target → host: the result of a delivered ACTION_CALL, correlated by callId. */
  ACTION_RESULT = "miniapp_action_result",

  /**
   * Phone-native meeting (ACS Teams). Join/leave/mute live in the MentraOS
   * host so the miniapp never holds the ACS Calling SDK.
   */
  MEETING_GET_IDENTITY = "miniapp_meeting_get_identity",
  MEETING_GET_CONFIGURATION = "miniapp_meeting_get_configuration",
  MEETING_CREATE = "miniapp_meeting_create",
  MEETING_RETIRE = "miniapp_meeting_retire",
  MEETING_JOIN = "miniapp_meeting_join",
  /** Call a contact from `contacts.search` as the person's own Teams user: it rings them in Teams. */
  MEETING_CALL = "miniapp_meeting_call",
  /** Ring one more contact into a call MEETING_CALL placed: it becomes a group call. */
  MEETING_ADD_CONTACT = "miniapp_meeting_add_contact",
  /**
   * Bring the glasses Wi-Fi link up ahead of a join, for a person on the way to a call. Free: no
   * meeting, no Teams minutes. A join takes the link as it is.
   */
  MEETING_PREPARE = "miniapp_meeting_prepare",
  /** Give back a link MEETING_PREPARE holds, for a person who left without joining. */
  MEETING_PREPARE_RELEASE = "miniapp_meeting_prepare_release",
  /**
   * Sign in to Teams ahead of a join, while the meeting it is for is still being created. The next
   * join with the same credential takes the sign-in.
   */
  MEETING_SIGN_IN = "miniapp_meeting_sign_in",
  /** Drop a MEETING_SIGN_IN no join took. */
  MEETING_SIGN_OUT = "miniapp_meeting_sign_out",
  MEETING_LEAVE = "miniapp_meeting_leave",
  /** Terminate the meeting for everyone, not just this device. See `meeting.end()`. */
  MEETING_END = "miniapp_meeting_end",
  /** Admit one waiting participant, when the host has Teams lobby permission. */
  MEETING_ADMIT = "miniapp_meeting_admit",
  MEETING_SET_MUTED = "miniapp_meeting_set_muted",
  /** Stop or resume the glasses camera the meeting receives, without leaving. */
  MEETING_SET_VIDEO_ENABLED = "miniapp_meeting_set_video_enabled",
  MEETING_UPDATE_VIDEO_SOURCE = "miniapp_meeting_update_video_source",
  MEETING_GET_STATE = "miniapp_meeting_get_state",
  /** Stop the glasses publisher for a photo. The meeting, hotspot, and audio stay up. */
  MEETING_PAUSE_VIDEO_PUBLISHER = "miniapp_meeting_pause_video_publisher",
  MEETING_RESUME_VIDEO_PUBLISHER = "miniapp_meeting_resume_video_publisher",
  /** Full-frame "Taking a photo..." card on the outgoing video. Resolves after the first card frame. */
  MEETING_SHOW_CARD = "miniapp_meeting_show_card",
  /** Replace the card with a still. `durationMs` is counted by the caller from `shownAt`. */
  MEETING_SHOW_IMAGE = "miniapp_meeting_show_image",
  /** Stop holding a card or still so glasses frames reach Teams again. */
  MEETING_SHOW_LIVE = "miniapp_meeting_show_live",
  /**
   * Direct link only: card, full-size glasses photo, still, and live again, all run by the host
   * without stopping the glasses publisher. Resolves after the still has been held `durationMs`.
   */
  MEETING_CAPTURE_STILL = "miniapp_meeting_capture_still",
}

// ============================================================================
// Phone → miniapp (response or push)
// ============================================================================

export enum MiniappResponseType {
  /** Response to CONNECT carrying userId, packageName, capabilities. */
  CONNECT_ACK = "miniapp_connect_ack",

  /** Push: a streamed event for a subscribed stream. */
  EVENT = "miniapp_event",

  /** Response to any request that needs a result (matched by requestId). */
  REQUEST_RESULT = "miniapp_request_result",

  /** Push: glasses capabilities changed. */
  CAPABILITIES_UPDATE = "miniapp_capabilities_update",

  /** Push: miniapp's foreground/background state changed. */
  VISIBILITY_CHANGE = "miniapp_visibility_change",

  /** Push: host color scheme (light/dark) changed. */
  COLOR_SCHEME_CHANGE = "miniapp_color_scheme_change",

  /** Push: the person's preferred language changed. Carries {language}, a registry BCP-47 tag. */
  LANGUAGE_CHANGE = "miniapp_language_change",

  /**
   * Push: speaker playback state transitioned. Per-miniapp; the runtime sends
   * to the owning miniapp only. Carries {state, errorCode?, errorMessage?,
   * durationMs?}. See SpeakerModule.onStateChange().
   */
  SPEAKER_STATE = "miniapp_speaker_state",

  /**
   * Push: manifest-declared permissions changed (e.g. dev miniapp re-scanned
   * with updated manifest). Carries a full PermissionRecord. SDK caches it
   * and fires session.permissions.onUpdate handlers.
   */
  PERMISSIONS_UPDATE = "miniapp_permissions_update",

  /**
   * Push: miniapp-scoped backend auth token changed. Carries a token minted for
   * this packageName only; it is never a Core or runtime access token.
   */
  AUTH_UPDATE = "miniapp_auth_update",

  /**
   * Push: the package's configuration (managed settings) changed, a layer's values or the files they name having
   * arrived. Carries the whole merged `configuration` and its `configurationSources`, as CONNECT_ACK does, and
   * `configurationFiles`, the SHA-256 of files fetched again (evicted from the blob cache) with no value changed.
   */
  CONFIGURATION_UPDATE = "miniapp_configuration_update",

  /** Reply to PING. SDK auto-handles this; developers never see it. */
  PONG = "miniapp_pong",

  /**
   * Host → target: deliver an action call (from another miniapp's
   * session.actions.invoke) to this miniapp's session.actions.handle handler.
   * Carries {callId, actionId, params, callerPackageName}. The SDK runs the
   * handler and replies with an ACTION_RESULT request keyed by callId.
   */
  ACTION_CALL = "miniapp_action_call",

  /**
   * Push: native meeting state changed. Carries {state, muted?, error?}.
   * See MeetingModule.onState().
   */
  MEETING_STATE = "miniapp_meeting_state",

  /**
   * Push: a photo pause hit its ceiling and the publisher was started again.
   * Carries {pauseId, status: "expired"}. A resume the miniapp sends itself is not this event.
   */
  MEETING_VIDEO_PUBLISHER = "miniapp_meeting_video_publisher",

  /**
   * Push: progress of one `meeting.captureStill`. Carries {stillId, phase} with phase `card`
   * (card on the tile), `uploading` (the glasses captured and are uploading), or `shown` (the
   * still is on the tile). The request result still settles the call.
   */
  MEETING_STILL = "miniapp_meeting_still",

  /**
   * Push: a preview lease changed state. Carries {handleId, state: "held" | "ended", reason?}.
   * See PreviewHandle.onStatus().
   */
  STREAM_PREVIEW_STATUS = "miniapp_stream_preview_status",

  /**
   * Push: phone is about to tear down the miniapp's session. Gives the SDK
   * a brief window (~50ms grace on the phone side) to fire one last
   * `sendOneShot` before the transport closes — used to flush final
   * cleanup like `display.render([])`. Synchronous handlers only.
   */
  WILL_DISCONNECT = "miniapp_will_disconnect",

  /** Async error not tied to a specific request. */
  ERROR = "miniapp_error",
}

// ============================================================================
// Stream types a miniapp can subscribe to
// ============================================================================

export enum MiniappStreamType {
  // Hardware / input events
  BUTTON_PRESS = "button_press",
  /**
   * `camera.onButtonPhoto`: `{photoId}` for every short press of the camera button, a capture like PHOTO_CAPTURE's.
   * Subscribed to with its photo options: `{stream: "button_photo", options: {preview?, ...photo options}}`.
   */
  BUTTON_PHOTO = "button_photo",
  TOUCH_EVENT = "touch_event",
  HEAD_POSITION = "head_position",
  /**
   * Raw accelerometer reading from the glasses IMU — `{x, y, z}` in g, plus a
   * timestamp. G2 only today. A richer combined IMU stream (accel + gyro +
   * magnetometer) is future work; this is the single-sensor precursor.
   */
  ACCEL_DATA = "accel_data",

  // Status
  GLASSES_BATTERY = "glasses_battery",
  PHONE_BATTERY = "phone_battery",
  GLASSES_CONNECTION = "glasses_connection",
  /** Glasses Wi-Fi state (connected/ssid). Glasses with Wi-Fi only; needed for streaming. */
  GLASSES_WIFI = "glasses_wifi",
  /**
   * Whether the glasses are worn, and their wear settings (`session.glasses.onWearState`). Sent on
   * subscribe and on every change. Hosts older than the stream accept the subscription and send nothing.
   */
  GLASSES_WEAR = "glasses_wear",

  // Speech / audio (cloud or local)
  TRANSCRIPTION = "transcription", // language variant: "transcription:en-US"
  TRANSLATION = "translation", // language variant: "translation:en-US"
  /** State of the on-device speech-to-text model (session.transcription.onModelStatus). */
  TRANSCRIPTION_MODEL_STATUS = "transcription_model_status",
  /** On-device "Hey Mentra" keyword spotter (session.mic.onWakeWord). */
  WAKE_WORD = "wake_word",
  AUDIO_CHUNK = "audio_chunk",
  VAD = "vad",

  // Phone sensors
  LOCATION_UPDATE = "location_update",
  /** Compass heading in degrees (0=N, 90=E). Android only. */
  HEADING_UPDATE = "heading_update",
  /** Turn-by-turn navigation event (maneuver / rerouting / arrived / error). */
  NAVIGATION_UPDATE = "navigation_update",
  /** Active navigation route polyline — full path, fired once per route build. */
  NAVIGATION_ROUTE = "navigation_route",
  PHONE_NOTIFICATION = "phone_notification",
  /**
   * A previously-posted notification was dismissed by the user.
   *
   * Android-only today. iOS does not expose dismiss callbacks to apps
   * (Apple privacy restriction); subscribing on iOS succeeds but no events
   * fire. See agents/miniapp-speaker-state-and-notif-dismissed-plan.md.
   */
  PHONE_NOTIFICATION_DISMISSED = "phone_notification_dismissed",
  // Photos, streaming
  PHOTO_TAKEN = "photo_taken",
  /**
   * How full photos reach the phone (`session.camera.onTransport`): `{transport: "wifi" | "bluetooth",
   * wifiEnabled, wifiDeclined, timestamp}`. Sent on subscribe and on every change.
   */
  CAMERA_TRANSPORT = "camera_transport",
  /** The links to the glasses (`session.link.onChange`): `{glasses: "connected" | "disconnected", fast: "up" | "down"}`. Sent on subscribe and on every change. */
  LINK_STATE = "link_state",
  STREAM_STATUS = "stream_status",
}

// ============================================================================
// Error codes
// ============================================================================

export enum MiniappErrorCode {
  /** Request arguments failed host-side validation. */
  INVALID_ARGUMENT = "INVALID_ARGUMENT",

  /** The miniapp subscribed to a stream whose required permission wasn't in its manifest. */
  PERMISSION_NOT_DECLARED = "PERMISSION_NOT_DECLARED",

  /** The required phone OS permission is not currently granted. */
  PERMISSION_DENIED = "PERMISSION_DENIED",

  /** Request routed to a method that isn't supported yet. */
  NOT_IMPLEMENTED = "NOT_IMPLEMENTED",

  /** This Mentra App doesn't support the request or setting: the person has to update it (`NeedsNewerMentraAppError`). */
  NEEDS_NEWER_APP = "NEEDS_NEWER_APP",

  /** Request timed out or the session was torn down before it could complete. */
  REQUEST_ABORTED = "REQUEST_ABORTED",

  /** Phone-side code path threw. Check `message`. */
  INTERNAL = "INTERNAL",

  /** Cloud TTS returned a non-2xx for a SPEAK request. */
  TTS_TEXT_TOO_LONG = "TTS_TEXT_TOO_LONG",
  TTS_INVALID_VOICE = "TTS_INVALID_VOICE",
  TTS_UPSTREAM_ERROR = "TTS_UPSTREAM_ERROR",

  /** `speak({processing: "localOnly"})` but the on-device TTS model isn't downloaded/ready. */
  TTS_LOCAL_UNAVAILABLE = "TTS_LOCAL_UNAVAILABLE",

  /** Not connected / pre-ACK and transport closed. */
  NOT_CONNECTED = "NOT_CONNECTED",

  /** A meeting join needs a microphone session the caller does not hold. */
  MIC_SESSION_REQUIRED = "MIC_SESSION_REQUIRED",

  /** A different microphone source is already live; only one can be pinned. */
  MIC_SOURCE_CONFLICT = "MIC_SOURCE_CONFLICT",

  /** `meeting.call` placed no call; the error's `reason` says why (`MeetingCallRefusal`). */
  CALL_REFUSED = "CALL_REFUSED",
  /**
   * The work directory can't be searched now: the phone is offline, or the person's company withdrew its approval
   * for Mentra. Try again later; a Mentra account isn't this (it searches no directory).
   */
  CONTACTS_UNAVAILABLE = "CONTACTS_UNAVAILABLE",

  // ----- Inter-miniapp interop -----
  /**
   * Caller is not a system app — SYSTEM-only APIs (interop list/start/stop/invoke,
   * setWifiAdbState) reject with this code, as installs do from any miniapp off
   * the system list. Also: an uninstall of a miniapp that isn't a URL install.
   */
  NOT_PERMITTED = "NOT_PERMITTED",
  /** Target miniapp is not installed. */
  APP_NOT_FOUND = "APP_NOT_FOUND",
  /** Target miniapp is incompatible with the connected glasses. */
  APP_NOT_COMPATIBLE = "APP_NOT_COMPATIBLE",
  /** The miniapp didn't install; the error's `reason` says why (`InstallMiniappFailureReason`). */
  INSTALL_FAILED = "INSTALL_FAILED",
  /** Target miniapp does not declare the requested action. */
  ACTION_NOT_FOUND = "ACTION_NOT_FOUND",
  /** Target connected but never registered a handler for the action (within the buffer window). */
  NO_ACTION_HANDLER = "NO_ACTION_HANDLER",
  /** Target failed to wake / complete its CONNECT handshake for an invoke. */
  WAKE_FAILED = "WAKE_FAILED",
  /** Action handler did not return within the caller's timeout. */
  ACTION_TIMEOUT = "ACTION_TIMEOUT",
  /** Action params or result exceeded the 256 KB size cap. */
  PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE",

  // ----- Blob storage / recorder -----
  /** No blob with the given id in this miniapp's namespace. */
  BLOB_NOT_FOUND = "BLOB_NOT_FOUND",
  /** Writing this blob would exceed the per-app blob quota. */
  BLOB_QUOTA_EXCEEDED = "BLOB_QUOTA_EXCEEDED",
  /** Blob is larger than the requested in-memory read can hold. */
  BLOB_TOO_LARGE = "BLOB_TOO_LARGE",
  /** Write/read handle is unknown, already settled, or belongs to another app. */
  BLOB_HANDLE_INVALID = "BLOB_HANDLE_INVALID",
  /** Filesystem write failed (out of disk, permissions, etc.). */
  BLOB_WRITE_FAILED = "BLOB_WRITE_FAILED",
  /** `blob.setFromUrl` could not download the URL (network / non-2xx). */
  BLOB_DOWNLOAD_FAILED = "BLOB_DOWNLOAD_FAILED",
  /** `blob.upload` could not send the file (network / non-2xx). */
  BLOB_UPLOAD_FAILED = "BLOB_UPLOAD_FAILED",
  /** `blob.importFile` failed (not the user cancelling — that resolves to null). */
  BLOB_IMPORT_FAILED = "BLOB_IMPORT_FAILED",
}

// ============================================================================
// Stream preview
// ============================================================================

/**
 * Where a raw preview comes from. `"call"` is the decoded video of the phone-native meeting the
 * caller owns. `"glasses"` is reserved and currently rejects with `unsupported`.
 */
export type PreviewSource = "call" | "glasses"

/**
 * Typed preview failures and non-terminal statuses, shared by the background handle, the UI
 * component and the host. `waiting_for_lease` and `paused_background` are statuses, not errors.
 */
export type PreviewErrorCode =
  | "permission_denied"
  | "not_meeting_owner"
  | "preview_busy"
  | "waiting_for_lease"
  | "source_ended"
  | "unsupported"
  | "ack_timeout"
  | "transport_failed"
  | "pack_failed"
  | "paused_background"
  | "diagnostics_disabled"

export const PREVIEW_ERROR_CODES: readonly PreviewErrorCode[] = [
  "permission_denied",
  "not_meeting_owner",
  "preview_busy",
  "waiting_for_lease",
  "source_ended",
  "unsupported",
  "ack_timeout",
  "transport_failed",
  "pack_failed",
  "paused_background",
  "diagnostics_disabled",
]

export function isPreviewErrorCode(value: unknown): value is PreviewErrorCode {
  return typeof value === "string" && (PREVIEW_ERROR_CODES as readonly string[]).includes(value)
}

/** Lease state pushed to the background with `STREAM_PREVIEW_STATUS`. */
export interface PreviewStatus {
  handleId: string
  state: "held" | "ended"
  /** Why the lease ended: `stopped`, `source_ended`, `runtime_stopped`, ... */
  reason?: string
}

/** The single reserved UI channel the host answers itself for preview control. */
export const PREVIEW_UI_CHANNEL = "_preview"
