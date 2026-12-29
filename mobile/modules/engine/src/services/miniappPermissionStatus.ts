/**
 * @fileoverview Which OS permissions a miniapp requires before it opens, and which of them aren't granted yet: what a
 * tap on its icon checks (`checkPermissionsUI` in the Mentra App), for `session.miniapps.checkPermissions`. The feature
 * keys are `engine.permissions`' (`PermissionFeatures`), plus `read_notifications` (Android's notification access).
 */

/** A manifest permission type to the OS permission feature a tap on the miniapp's icon checks (`checkPermissionsUI`). */
const REQUIRED_PERMISSION_FEATURE: Record<string, string> = {
  MICROPHONE: "microphone",
  PHONE_CAMERA: "camera",
  CALENDAR: "calendar",
  LOCATION: "location",
  BACKGROUND_LOCATION: "background_location",
  POST_NOTIFICATIONS: "post_notifications",
  READ_NOTIFICATIONS: "read_notifications",
}

/** `ALL` stands for every permission the icon tap checks, as `checkPermissionsUI` expands it. */
const ALL_REQUIRED_PERMISSIONS = [
  "MICROPHONE",
  "CALENDAR",
  "POST_NOTIFICATIONS",
  "READ_NOTIFICATIONS",
  "LOCATION",
  "BACKGROUND_LOCATION",
]

/**
 * The Android permissions that satisfy a feature when the person opens a miniapp from its icon (`PERMISSION_CONFIG` +
 * `checkFeaturePermissions` in the Mentra App): any one of them granted means the icon tap shows no prompt. An empty
 * list means the tap asks for nothing on this Android version, so it never blocks. `null` for a feature checked another
 * way (`read_notifications`: notification-listener access).
 *
 * This is not `engine.permissions.check`'s mapping: that one wants ACCESS_BACKGROUND_LOCATION for `background_location`
 * and every calendar grant, which the icon tap never asks for (the Mentra App doesn't even declare background
 * location), so a voice open would be refused for a permission no open could ever grant.
 */
export function openPromptAndroidPermissions(feature: string, apiLevel: number): string[] | null {
  switch (feature) {
    case "microphone":
      return ["android.permission.RECORD_AUDIO"]
    case "camera":
      return ["android.permission.CAMERA"]
    case "calendar":
      return ["android.permission.READ_CALENDAR", "android.permission.WRITE_CALENDAR"]
    case "location":
    case "background_location":
      // Foreground location is all the icon tap asks for on Android, background location included.
      return ["android.permission.ACCESS_FINE_LOCATION"]
    case "post_notifications":
      return apiLevel >= 33 ? ["android.permission.POST_NOTIFICATIONS"] : []
    case "read_notifications":
      return null
    default:
      return []
  }
}

/**
 * The OS permissions a miniapp's manifest requires (optional ones and the glasses' `CAMERA` left out), and which of
 * them this phone hasn't granted. Mirrors the host's `checkPermissionsUI`, which a tap on the icon runs.
 */
export async function miniappPermissionStatus(
  declared: Array<{type: string; required?: boolean}>,
  check: (feature: string) => Promise<boolean>,
): Promise<{required: string[]; missing: string[]}> {
  const types =
    declared.length === 1 && declared[0]!.type === "ALL"
      ? ALL_REQUIRED_PERMISSIONS
      : declared.filter((p) => p.required ?? true).map((p) => p.type)
  const required: string[] = []
  for (const type of types) {
    const feature = REQUIRED_PERMISSION_FEATURE[type]
    if (feature && !required.includes(feature)) required.push(feature)
  }
  const missing: string[] = []
  for (const feature of required) if (!(await check(feature))) missing.push(feature)
  return {required, missing}
}
