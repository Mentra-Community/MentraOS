/**
 * The miniapp requests that wait for an answer. LocalMiniappRuntime opens a record for each request it receives and
 * closes it with the answer, so a request gets exactly one: its handler's, or ACTION_TIMEOUT once its time is up.
 */
import {MiniappRequestType} from "@mentra/miniapp"

import {BgTimer} from "../utils/timers"
import {STILL_MAX_DURATION_MS} from "./MeetingStillController"

interface RequestLimit {
  /** How long the app works on it before the miniapp is told it took too long; null for no limit on the whole. */
  limitMs: number | null
  /** The person may be asked something on the way: its handler puts that in `waitForPerson`, which stops the clock. */
  asksPerson?: true
  /** The message isn't answered with a result, so there's nothing to keep a record of. */
  oneWay?: true
  /** Why there is no limit on the whole. */
  because?: string
}

const TIMED: RequestLimit = {limitMs: 60_000}
const ASKS_PERSON: RequestLimit = {limitMs: 60_000, asksPerson: true}
const ONE_WAY: RequestLimit = {limitMs: null, oneWay: true}
/** Work that is fine however long it takes. What it waits for must end by itself, or have its own limit. */
const unlimited = (because: string): RequestLimit => ({limitMs: null, because})

const PHOTO = unlimited(
  "The Bluetooth SDK limits each step of a glasses photo (up to 110 s), and the phone's camera waits on the person",
)
const PLAYBACK = unlimited("Answered when the sound ends; starting it has its own limit")
const MEETING = unlimited("Asks for permissions, signs in, and waits for the glasses' video or for people to answer")
const STREAM = unlimited(
  "Asks for permissions, then each step has a limit: joining the glasses' Wi-Fi, cloud, playback",
)

/** Every request type, so that a new one doesn't compile until someone decides how long it may take. */
export const REQUEST_LIMITS: Record<MiniappRequestType, RequestLimit> = {
  [MiniappRequestType.CONNECT]: ONE_WAY, // Answered with CONNECT_ACK, and sent again until it is.
  [MiniappRequestType.READY]: ONE_WAY,
  [MiniappRequestType.PING]: ONE_WAY,
  [MiniappRequestType.OPEN_URL]: ONE_WAY,
  [MiniappRequestType.TELEMETRY_CAPTURE]: ONE_WAY,
  [MiniappRequestType.ACTION_RESULT]: ONE_WAY,

  [MiniappRequestType.BLOB_IMPORT]: ASKS_PERSON,
  [MiniappRequestType.BLOB_SHARE]: ASKS_PERSON,
  [MiniappRequestType.SHARE]: ASKS_PERSON,
  [MiniappRequestType.SCAN_CODE]: ASKS_PERSON,
  [MiniappRequestType.SCAN_QR]: ASKS_PERSON,
  [MiniappRequestType.PHONE_REQUEST_WIFI_ENABLE]: ASKS_PERSON,
  [MiniappRequestType.REQUEST_WIFI_SETUP]: ASKS_PERSON,
  [MiniappRequestType.LOCATION_POLL]: ASKS_PERSON,
  // The age question, when the miniapp they open needs it.
  [MiniappRequestType.MINIAPPS_START]: ASKS_PERSON,
  [MiniappRequestType.HOST_SCREEN_OPEN]: ASKS_PERSON,
  [MiniappRequestType.SETTINGS_PAGE_OPEN]: ASKS_PERSON,

  [MiniappRequestType.PHOTO]: PHOTO,
  [MiniappRequestType.PHOTO_V2]: PHOTO,
  [MiniappRequestType.PHOTO_CAPTURE]: PHOTO,
  [MiniappRequestType.PHOTO_CAPTURE_STAGE]: PHOTO,
  [MiniappRequestType.PLAY_AUDIO]: PLAYBACK,
  [MiniappRequestType.SPEAK]: PLAYBACK,
  [MiniappRequestType.SPEAKER_STREAM_CLOSE]: PLAYBACK,
  [MiniappRequestType.MEETING_SIGN_IN]: MEETING,
  [MiniappRequestType.MEETING_JOIN]: MEETING,
  [MiniappRequestType.MEETING_CALL]: MEETING,
  [MiniappRequestType.MEETING_ADD_CONTACT]: MEETING,
  [MiniappRequestType.MEETING_END]: MEETING,
  [MiniappRequestType.STREAM_START]: STREAM,
  [MiniappRequestType.MANAGED_STREAM_START]: STREAM,
  [MiniappRequestType.LINK_OPEN_FAST]: unlimited("May ask for the phone's Wi-Fi; joining the link has its own limit"),
  [MiniappRequestType.DOWNLOAD]: unlimited(
    "A file of any size, but a stalled transfer ends by itself (10 s without data on Android, 60 s on iOS); then the share sheet",
  ),
  [MiniappRequestType.INTENT_WATCH]: unlimited("Downloads the model first; a stalled download ends by itself"),
  [MiniappRequestType.MINIAPPS_INSTALL]: unlimited("Each download has its own limit"),
  [MiniappRequestType.VIDEO_RECORDING_STOP]: unlimited("Uploads the recording; a stalled transfer ends by itself"),
  [MiniappRequestType.CAMERA_SESSION_READY]: unlimited("Waits for the camera, also while the glasses are away"),
  // Starting the action's miniapp, which may ask the person's age. The action itself has its own limit, which the
  // calling miniapp chooses, and isn't counted.
  [MiniappRequestType.ACTION_INVOKE]: ASKS_PERSON,
  // Taking and sharing the photo, then holding it for as long as the miniapp asked.
  [MiniappRequestType.MEETING_CAPTURE_STILL]: {limitMs: STILL_MAX_DURATION_MS + 75_000},
  // Waits for the session's photos.
  [MiniappRequestType.CAMERA_CLOSE]: {limitMs: 180_000},

  [MiniappRequestType.AUTH_REFRESH]: TIMED,
  [MiniappRequestType.SUBSCRIBE]: TIMED,
  [MiniappRequestType.DISPLAY]: TIMED,
  [MiniappRequestType.RENDER]: TIMED,
  [MiniappRequestType.STOP_AUDIO]: TIMED,
  [MiniappRequestType.SPEAKER_STREAM_OPEN]: TIMED,
  [MiniappRequestType.SPEAKER_STREAM_WRITE]: TIMED,
  [MiniappRequestType.SPEAKER_STREAM_ABORT]: TIMED,
  [MiniappRequestType.RGB_LED]: TIMED,
  [MiniappRequestType.CALENDAR_LIST_EVENTS]: TIMED,
  [MiniappRequestType.CONTACTS_SEARCH]: TIMED,
  [MiniappRequestType.CONTACTS_LIST]: TIMED,
  [MiniappRequestType.CONTACTS_GET_SOURCES]: TIMED,
  [MiniappRequestType.CONTACTS_GET_PRESENCE]: TIMED,
  [MiniappRequestType.PROFILE_GET]: TIMED,
  [MiniappRequestType.NAVIGATION_START]: TIMED,
  [MiniappRequestType.NAVIGATION_STOP]: TIMED,
  [MiniappRequestType.NAVIGATION_DEVIATE]: TIMED,
  [MiniappRequestType.NAVIGATION_SET_WRONG_SIDEWALK]: TIMED,
  [MiniappRequestType.NAVIGATION_SET_SKIP_CROSSINGS]: TIMED,
  [MiniappRequestType.NAVIGATION_GET_STATE]: TIMED,
  [MiniappRequestType.NAVIGATION_COMPUTE_ROUTE]: TIMED,
  [MiniappRequestType.NAVIGATION_REVERSE_GEOCODE]: TIMED,
  [MiniappRequestType.NAVIGATION_PLACE_AUTOCOMPLETE]: TIMED,
  [MiniappRequestType.NAVIGATION_PLACE_DETAILS]: TIMED,
  [MiniappRequestType.NAVIGATION_REQUEST_PERMISSION]: TIMED,
  [MiniappRequestType.STORAGE_GET]: TIMED,
  [MiniappRequestType.STORAGE_SET]: TIMED,
  [MiniappRequestType.STORAGE_DELETE]: TIMED,
  [MiniappRequestType.STORAGE_LIST]: TIMED,
  [MiniappRequestType.STORAGE_CLEAR]: TIMED,
  [MiniappRequestType.STORAGE_HAS]: TIMED,
  [MiniappRequestType.STORAGE_GET_ALL]: TIMED,
  [MiniappRequestType.STORAGE_SET_MULTIPLE]: TIMED,
  [MiniappRequestType.STORAGE_FLUSH]: TIMED,
  [MiniappRequestType.CAMERA_FOV]: TIMED,
  [MiniappRequestType.CAMERA_WARM_UP]: TIMED,
  [MiniappRequestType.CAMERA_WARM_UP_RELEASE]: TIMED,
  [MiniappRequestType.CAMERA_LIGHT_HOLD]: TIMED,
  [MiniappRequestType.CAMERA_LIGHT_RELEASE]: TIMED,
  [MiniappRequestType.IMU_SET_ENABLED]: TIMED,
  [MiniappRequestType.MIC_SET_VAD_ENABLED]: TIMED,
  [MiniappRequestType.MIC_SET_LOUDNESS_GATE_ENABLED]: TIMED,
  [MiniappRequestType.MIC_SET_WAKE_WORD_SENSITIVITY]: TIMED,
  [MiniappRequestType.MIC_ACQUIRE]: TIMED,
  [MiniappRequestType.MIC_RELEASE]: TIMED,
  [MiniappRequestType.SET_WIFI_ADB_STATE]: TIMED,
  [MiniappRequestType.COPY_CLIPBOARD]: TIMED,
  [MiniappRequestType.BLOB_CREATE]: TIMED,
  [MiniappRequestType.BLOB_WRITE]: TIMED,
  [MiniappRequestType.BLOB_COMMIT]: TIMED,
  [MiniappRequestType.BLOB_ABORT]: TIMED,
  [MiniappRequestType.BLOB_GET]: TIMED,
  [MiniappRequestType.BLOB_LIST]: TIMED,
  [MiniappRequestType.BLOB_DELETE]: TIMED,
  [MiniappRequestType.BLOB_CLEAR]: TIMED,
  [MiniappRequestType.BLOB_USAGE]: TIMED,
  [MiniappRequestType.BLOB_OPEN_READ]: TIMED,
  [MiniappRequestType.BLOB_READ]: TIMED,
  [MiniappRequestType.BLOB_CLOSE_READ]: TIMED,
  [MiniappRequestType.BLOB_SET_FROM_URL]: TIMED,
  [MiniappRequestType.BLOB_UPLOAD]: TIMED,
  [MiniappRequestType.BLOB_COPY]: TIMED,
  [MiniappRequestType.BLOB_SET_CACHED]: TIMED,
  [MiniappRequestType.TRANSCRIPTION_CONFIG]: TIMED,
  [MiniappRequestType.TRANSCRIPTION_FINISH]: TIMED,
  [MiniappRequestType.INTENT_SCORE]: TIMED,
  [MiniappRequestType.INTENT_UNWATCH]: TIMED,
  [MiniappRequestType.DASHBOARD_CONTENT_UPDATE]: TIMED,
  [MiniappRequestType.PHOTO_RELEASE]: TIMED,
  [MiniappRequestType.CAMERA_OPEN]: TIMED,
  [MiniappRequestType.CAMERA_SESSION_CAPTURE]: TIMED,
  [MiniappRequestType.LINK_CLOSE_FAST]: TIMED,
  [MiniappRequestType.VIDEO_RECORDING_START]: TIMED,
  [MiniappRequestType.STREAM_STOP]: TIMED,
  [MiniappRequestType.MANAGED_STREAM_STOP]: TIMED,
  [MiniappRequestType.STREAM_PREVIEW_START]: TIMED,
  [MiniappRequestType.STREAM_PREVIEW_STOP]: TIMED,
  [MiniappRequestType.PHONE_IS_WIFI_ENABLED]: TIMED,
  [MiniappRequestType.MINIAPPS_LIST]: TIMED,
  [MiniappRequestType.MINIAPPS_LIST_V2]: TIMED,
  [MiniappRequestType.MINIAPPS_STOP]: TIMED,
  [MiniappRequestType.MINIAPPS_INSTALL_CHECK]: TIMED,
  [MiniappRequestType.MINIAPPS_UNINSTALL]: TIMED,
  [MiniappRequestType.MINIAPPS_PERMISSIONS]: TIMED,
  [MiniappRequestType.MEETING_GET_IDENTITY]: TIMED,
  [MiniappRequestType.MEETING_GET_CONFIGURATION]: TIMED,
  [MiniappRequestType.MEETING_CREATE]: TIMED,
  [MiniappRequestType.MEETING_RETIRE]: TIMED,
  [MiniappRequestType.MEETING_PREPARE]: TIMED,
  [MiniappRequestType.MEETING_PREPARE_RELEASE]: TIMED,
  [MiniappRequestType.MEETING_SIGN_OUT]: TIMED,
  [MiniappRequestType.MEETING_LEAVE]: TIMED,
  [MiniappRequestType.MEETING_ADMIT]: TIMED,
  [MiniappRequestType.MEETING_SET_MUTED]: TIMED,
  [MiniappRequestType.MEETING_SET_VIDEO_ENABLED]: TIMED,
  [MiniappRequestType.MEETING_UPDATE_VIDEO_SOURCE]: TIMED,
  [MiniappRequestType.MEETING_GET_STATE]: TIMED,
  [MiniappRequestType.MEETING_PAUSE_VIDEO_PUBLISHER]: TIMED,
  [MiniappRequestType.MEETING_RESUME_VIDEO_PUBLISHER]: TIMED,
  [MiniappRequestType.MEETING_SHOW_CARD]: TIMED,
  [MiniappRequestType.MEETING_SHOW_IMAGE]: TIMED,
  [MiniappRequestType.MEETING_SHOW_LIVE]: TIMED,
}

/** Runs `ask`, which shows the person something and waits for them, without counting that time against the request. */
export type WaitForPerson = <T>(packageName: string, requestId: string | undefined, ask: () => Promise<T>) => Promise<T>

interface OpenRequest {
  type: string
  limitMs: number | null
  timer: number | null
  /** Steps under way that don't count, such as a question the person hasn't answered; the clock runs only with none. */
  uncounted: number
  /** The miniapp was told it took too long. Kept until its handler finishes, whose answer comes too late. */
  timedOut: boolean
}

export class MiniappRequests {
  private readonly open = new Map<string, Map<string, OpenRequest>>()

  /** `onTimeout` tells the miniapp that its request took too long. */
  constructor(private readonly onTimeout: (packageName: string, requestId: string, message: string) => void) {}

  start(packageName: string, requestId: string, type: string): void {
    const limit = REQUEST_LIMITS[type as MiniappRequestType] ?? TIMED
    if (limit.oneWay) return
    const requests = this.open.get(packageName) ?? new Map<string, OpenRequest>()
    this.open.set(packageName, requests)
    // The answer to the first settles both.
    if (requests.has(requestId)) return
    const request: OpenRequest = {type, limitMs: limit.limitMs, timer: null, uncounted: 0, timedOut: false}
    requests.set(requestId, request)
    this.startClock(packageName, requestId, request)
  }

  /**
   * The handler has its answer. `send` when the miniapp still waits for it, `late` when it was already told the
   * request took too long, `closed` when it was answered before or the miniapp that asked is gone.
   */
  finish(packageName: string, requestId: string): "send" | "late" | "closed" {
    const request = this.open.get(packageName)?.get(requestId)
    if (!request) return "closed"
    this.stopClock(request)
    this.open.get(packageName)!.delete(requestId)
    return request.timedOut ? "late" : "send"
  }

  /**
   * Whether the miniapp was told the request took too long, so that work not started yet must not start. That ends
   * the request: its record goes.
   */
  skipLate(packageName: string, requestId: string | undefined): boolean {
    if (!requestId || !this.open.get(packageName)?.get(requestId)?.timedOut) return false
    return this.finish(packageName, requestId) === "late"
  }

  /** See {@link WaitForPerson}. */
  waitForPerson: WaitForPerson = async (packageName, requestId, ask) => {
    const request = requestId ? this.open.get(packageName)?.get(requestId) : undefined
    if (!requestId || !request) return ask()
    // Not in the table: the request works, but its entry misleads the next reader.
    if (request.limitMs !== null && !REQUEST_LIMITS[request.type as MiniappRequestType]?.asksPerson) {
      console.error(`MiniappRequests: ${request.type} asks the person something; say so in REQUEST_LIMITS`)
    }
    return this.uncounted(packageName, requestId, ask)
  }

  /**
   * Runs `step`, which ends by itself or with a limit of its own, without counting its time against the request. Once
   * no such step is left, the work after it gets the whole limit.
   */
  async uncounted<T>(packageName: string, requestId: string | undefined, step: () => Promise<T>): Promise<T> {
    const request = requestId ? this.open.get(packageName)?.get(requestId) : undefined
    if (!requestId || !request) return step()
    request.uncounted++
    this.stopClock(request)
    try {
      return await step()
    } finally {
      request.uncounted--
      const waiting = this.open.get(packageName)?.get(requestId) === request && !request.timedOut
      if (waiting && request.uncounted === 0) this.startClock(packageName, requestId, request)
    }
  }

  /** The miniapp stopped or was replaced: nothing waits for its answers any more. */
  drop(packageName: string): void {
    for (const request of this.open.get(packageName)?.values() ?? []) this.stopClock(request)
    this.open.delete(packageName)
  }

  private startClock(packageName: string, requestId: string, request: OpenRequest): void {
    const {limitMs, type} = request
    if (limitMs === null) return
    request.timer = BgTimer.setTimeout(() => {
      request.timer = null
      request.timedOut = true
      this.onTimeout(packageName, requestId, `The Mentra App didn't finish ${type} within ${limitMs / 1000} seconds`)
    }, limitMs)
  }

  private stopClock(request: OpenRequest): void {
    if (request.timer !== null) BgTimer.clearTimeout(request.timer)
    request.timer = null
  }
}
