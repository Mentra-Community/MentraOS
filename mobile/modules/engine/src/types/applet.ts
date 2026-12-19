/**
 * App and miniapp types owned by @mentra/engine.
 */

import type {ReactNode} from "react"

import {type HardwareRequirement} from "./hardware"

import type {CompatibilityResult} from "../utils/hardware/hardware"

/**
 * App execution model types
 */
export type AppletType = "standard" | "background" | "system_dashboard"

/**
 * Permission types that apps can request
 */
export type AppPermissionType =
  | "ALL"
  | "MICROPHONE"
  /** The glasses camera. */
  | "CAMERA"
  /**
   * This phone's own camera.
   *
   * Separate from `CAMERA` because that one has always meant the glasses, for every miniapp, and
   * is never prompted for as an OS permission. A miniapp that publishes video *from the phone*
   * (an ACS Teams call does, even though the frames originate on the glasses) needs the Android
   * `CAMERA` runtime permission, and asking for it under the existing type would start prompting
   * every miniapp on the platform for a camera it does not use.
   */
  | "PHONE_CAMERA"
  | "CALENDAR"
  /** The person's work directory, for `session.contacts` and `session.meeting.call`. Not an OS permission. */
  | "CONTACTS"
  /** The person's name, as their account has it, for `session.profile`. Not an OS permission. */
  | "PROFILE"
  | "LOCATION"
  | "BACKGROUND_LOCATION"
  | "READ_NOTIFICATIONS"
  | "POST_NOTIFICATIONS"

/**
 * Permission object with type and description
 */
export interface AppletPermission {
  type: AppPermissionType
  description?: string
  required?: boolean
}

/**
 * Minimal app interface for client home screen display
 * Optimized for fast rendering - only essential fields
 *
 * This is the client-facing interface used by mobile apps.
 * Internal cloud services use AppI from models (more fields).
 */
export interface AppletInterface {
  packageName: string
  name: string
  webviewUrl: string
  logoUrl: string
  iconComponent?: ReactNode
  type: AppletType
  permissions: AppletPermission[]
  running: boolean
  /**
   * True while this app's UI WebView is mounted in the Compositor overlay.
   * At most one app is foregrounded at a time. Distinct from `running`:
   * a foregrounded app is always running, but a running app may be
   * backgrounded (JSContext alive, WebView torn down). Normalized to a
   * concrete boolean by the apps store's projectApps; literal call sites
   * may omit it.
   */
  foregrounded?: boolean
  healthy: boolean
  hardwareRequirements: HardwareRequirement[]
  /** ISO date string when the app was installed */
  installedDate?: string
  /** ISO date string when the app was last run. Undefined if never run (app is "new") */
  lastActiveAt?: string
}

/**
 * Runtime applet shape used by the engine apps store and OEM hosts.
 *
 * Extends AppletInterface with the host-side fields the manager / OEM tracks
 * outside the manifest: offline routing, hardware compatibility result,
 * loading/hidden/local flags, lifecycle hooks, screenshot, and
 * `isMiniappDev`, which marks a development build (one installed from a local
 * address, such as the URL `mentra-miniapp dev` prints).
 */
/**
 * A manifest-declared action a miniapp exposes for other (system) miniapps to
 * invoke via `session.actions`. Populated from `miniapp.json`'s `actions` field.
 * Shape maps 1:1 onto an MCP tool (id→name, description, parameters→inputSchema).
 */
export interface DeclaredAction {
  id: string
  description: string
  /** JSON-Schema input descriptor (MCP-compatible subset). */
  parameters?: Record<string, unknown>
  /** JSON-Schema descriptor for the action's structured result. */
  outputSchema?: Record<string, unknown>
  /**
   * `persistent` (default): invoking starts the miniapp as normal, user-visible
   * activity. `transient`: an invisible, invocation-scoped wake.
   */
  lifecycle: "persistent" | "transient"
  /** `host` actions are invoked only by the Mentra App and never listed to miniapps. */
  audience: "system" | "host"
  /**
   * A path on the miniapp's `backendUrl` that serves the action. The Mentra App calls it there, as the person, instead
   * of waking the miniapp: the one implementation Mentra AI and the Mentra MCP share.
   */
  route?: string
}

export interface ClientApp extends AppletInterface {
  offline: boolean
  offlineRoute: string
  compatibility?: CompatibilityResult
  loading: boolean
  /** An update is downloading or activating; user opens are refused until it settles. */
  updating?: boolean
  local: boolean
  hidden: boolean
  /**
   * When a native built-in (an offline app with no JS context) is executing, for usage reporting. `"open"`: while it
   * is running and on screen (foregrounded, with the Mentra App in the foreground), the way a screen such as Gallery
   * works. `"running"`: whenever it is running, the way a helper such as Notify works without a screen. A native
   * built-in without it is part of the Mentra App's own interface (Settings, Feedback), not a miniapp, and none of
   * its launches or run time is reported. Local miniapps ignore it: they execute while their JS context runs.
   */
  nativeExecution?: "open" | "running"
  onStart?: () => void
  onStop?: () => void
  screenshot?: string
  runtimePermissions?: string[]
  declaredPermissions?: string[]
  version?: string
  needsPcm?: boolean
  needsTranscript?: boolean
  isMiniappDev?: boolean
  /** What the miniapp says it does: its manifest's `description`. */
  description?: string
  /** Manifest-declared actions (for session.miniapps.list + invoke gating). */
  actions?: DeclaredAction[]
}
