/**
 * The miniapps that come off this phone when its person leaves the workspace managing it: what the leave confirm
 * lists before they decide.
 *
 * It is the assignment reconciler's own rule, read ahead of time. Leaving makes the account's next desired state
 * `unmanaged` (or another workspace's), which withdraws every assignment the workspace made; a package left with no
 * other reason to be installed (the person installed it themselves, the build ships it, a deployment manifest names
 * it) then uninstalls. So the list is each installed package whose only reason is an assignment recorded for that
 * workspace. A package whose assignment records no workspace (one from before assignments recorded theirs) counts
 * too: the same withdrawal removes it.
 *
 * It is what this phone holds now, not a promise: a workspace that takes over managing the phone may assign some of
 * the same miniapps again, which the phone cannot know before the leave.
 */

export interface LeavingMiniapp {
  packageName: string
  /** The miniapp's name as its installed manifest gives it; the package name when it gives none. */
  name: string
}

/** What the rule reads of the phone's miniapps. */
export interface LeavingMiniappsPort {
  /** Every installed package holding an `assignment` reason. */
  assignedPackages(): string[]
  /** The workspace the package's assignment recorded, or null when it recorded none. */
  assignmentWorkspace(packageName: string): string | null
  /** True when the package holds any reason besides `assignment`. */
  hasOtherReason(packageName: string): boolean
  /** The installed miniapp's display name, or null when it has none to show. */
  displayName(packageName: string): string | null
}

/** The miniapps leaving `workspaceId` takes off this phone, by name. */
export function miniappsLeavingWith(workspaceId: string, port: LeavingMiniappsPort): LeavingMiniapp[] {
  const leaving: LeavingMiniapp[] = []
  for (const packageName of port.assignedPackages()) {
    const assignedBy = port.assignmentWorkspace(packageName)
    if (assignedBy !== null && assignedBy !== workspaceId) continue
    if (port.hasOtherReason(packageName)) continue
    leaving.push({packageName, name: port.displayName(packageName)?.trim() || packageName})
  }
  return leaving.sort((a, b) => a.name.localeCompare(b.name) || a.packageName.localeCompare(b.packageName))
}
