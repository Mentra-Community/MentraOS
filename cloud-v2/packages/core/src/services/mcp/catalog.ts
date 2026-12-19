/**
 * @fileoverview Which tools the Mentra MCP and its REST face list to a caller (design:
 * design_docs/platform/mentra-mcp/spec.md, "Discovery"), and where each one's calls go. One rule, for a person who
 * signed an AI client in and for a workspace key alike, and for any miniapp, Mentra's or another developer's:
 *
 *  - the miniapps listed are the person's own, those their phones reported installed (`registry/installs.service.ts`)
 *    at a URL the registry verified and hasn't archived, the most recently reported one when several URLs serve a
 *    package; plus those the workspaces in play assign ("Install automatically"), read from the build each workspace
 *    runs. A package both installed and assigned is read from the person's own phone's build;
 *  - the person is the one who signed in, or for a workspace key the member who created it. The workspaces in play are
 *    the person's active memberships for a sign-in, as on the phone, and for a key only the key's own workspace;
 *  - each tool names the workspace its calls' tokens name, with the person's role there: set exactly when that
 *    workspace assigns the package, as on the phone (`workspaces/assigned-packages.service.ts`). For a sign-in it is
 *    the workspace `assigningMembership` picks for the package; for a key, the key's workspace when it assigns the
 *    package, and never another workspace of its creator's. Otherwise none, and the token names no workspace;
 *  - its actions as the access allows (`grants.ts`; for a key, its capabilities): the `read` ones with Read, the
 *    `write` ones with Write, and one with a `role` only when the tool names a workspace where the person holds that
 *    role or more;
 *  - served by a backend: the verified manifest names a `backendUrl`, read as form Process reads it.
 *
 * Portal's Integrations shows a member what a key they made would reach (`workspaceTools`). The list is read again at
 * every call, so an install, an uninstall, an archive, a new assignment or a changed role takes effect at once.
 */

import {readConfigurationDeclaration} from "@mentra/cloud-protocol/miniapp-configuration"
import type {WorkspaceRole} from "@mentra/workspace-contract"
import {createLogger} from "@mentra/cloud-shared"
import {MiniappRegistryEntryModel} from "../../models/miniapp-registry.model"
import {backendUrlOf} from "../registry/form-process.service"
import {installedUrls, newestInstalledUrl} from "../registry/installs.service"
import {archivedUrls, type RegistryEntryRow} from "../registry/registry.service"
import {assigningMembership} from "../workspaces/assigned-packages.service"
import {WorkspaceAssignedPackagesModel} from "../../models/workspace-assigned-packages.model"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {roleAtLeast, routedActionsOf, type RoutedAction} from "./declarations"
import type {GrantedAccess} from "./grants"

const logger = createLogger("core").child({service: "mcp-catalog"})

/** Who is calling the Mentra MCP. */
export interface McpCaller {
  /** The person, or for a workspace key the member who created it. */
  mentraUserId: string
  tenantId: string
  /** The AI client's registered client ID; for a workspace key, `key:<credentialId>`. */
  clientId: string
  /** The grant the call is made under (for a workspace key, the key): limits count per grant. */
  grantId: string
  /**
   * Which tools the caller may list and call: the read ones, and the write ones. For an AI client, its grant's Read and
   * Write; for a workspace key, its capabilities (`tools.read`, `tools.write`).
   */
  access: GrantedAccess
  /**
   * Set for a workspace key (`workspace-key.ts`): the key's own workspace and its creator's role there now. The only
   * workspace whose assigned miniapps the key reaches, and the only one its tokens may name.
   */
  workspace?: {workspaceId: string; role: WorkspaceRole; credentialId: string}
}

/** The workspace a tool's calls' tokens name, and the person's role there. */
export interface ToolWorkspace {
  workspaceId: string
  role: WorkspaceRole
}

/** A tool as the MCP lists it, with where its calls go. */
export interface CatalogTool {
  /** `<short>__<id>`, as MCP clients show it. */
  name: string
  packageName: string
  /** The miniapp's name, from its manifest. */
  miniappName: string
  /** The miniapp's icon, as the registry resolved it; null when it has none. */
  miniappIconUrl: string | null
  action: RoutedAction
  /** The backend's origin and path, without a trailing slash. */
  backendUrl: string
  /**
   * The workspace each call's token names, with the person's role there: the workspace that assigns the package, or
   * null when none in play does, and the token names no workspace.
   */
  workspace: ToolWorkspace | null
}

/** The longest tool name MCP clients accept. */
const MAX_TOOL_NAME_LENGTH = 64
const MENTRA_PACKAGE_PREFIX = "com.mentra."

/** Whether a package is Mentra's own. */
export function isMentraPackage(packageName: string): boolean {
  return packageName.startsWith(MENTRA_PACKAGE_PREFIX) && packageName.length > MENTRA_PACKAGE_PREFIX.length
}

/**
 * The short name of a package in its tools' names: a Mentra miniapp's last part (`com.mentra.notes` → `notes`),
 * which the `com.mentra.` domain keeps unique; any other package in full, with `.` as `_`.
 */
export function toolPrefix(packageName: string): string {
  const short = isMentraPackage(packageName) ? packageName.slice(MENTRA_PACKAGE_PREFIX.length) : packageName
  return short.replace(/[^A-Za-z0-9_-]/g, "_")
}

/** One miniapp as the catalog reads it: a build of a package, and the workspace its tokens name. */
export interface CatalogMiniapp {
  packageName: string
  manifest: Record<string, unknown>
  /** Its icon's URL, from its registry entry. */
  iconUrl?: string | null
  /** The workspace that assigns it, with the person's role there; null when none in play does. */
  workspace: ToolWorkspace | null
}

/**
 * The tools of these miniapps (pure: every lookup is done by {@link catalogFor} and {@link workspaceTools}), each
 * package once, from its first build: the read actions with Read, the write ones with Write, and one with a `role`
 * only when the miniapp names a workspace where the person's role is at least that. A name already listed (two
 * packages whose prefixes meet) is listed once, the first.
 */
export function catalogFrom(miniapps: CatalogMiniapp[], access: GrantedAccess): CatalogTool[] {
  const tools: CatalogTool[] = []
  const seenPackages = new Set<string>()
  const seenNames = new Set<string>()
  for (const {packageName, manifest, iconUrl, workspace} of miniapps) {
    if (seenPackages.has(packageName)) continue
    seenPackages.add(packageName)
    const backendUrl = backendUrlOf(manifest, readConfigurationDeclaration(manifest)?.declaration ?? [])
    const actions = routedActionsOf(manifest).filter(
      (action) =>
        (action.access === "read" ? access.read : access.write) &&
        (action.role === null || (workspace !== null && roleAtLeast(workspace.role, action.role))),
    )
    if (actions.length === 0) continue
    if (!backendUrl) {
      logger.warn({packageName}, "a miniapp declares routed actions but no backendUrl")
      continue
    }
    const miniappName = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : packageName
    for (const action of actions) {
      const name = `${toolPrefix(packageName)}__${action.id}`
      if (name.length > MAX_TOOL_NAME_LENGTH || seenNames.has(name)) continue
      seenNames.add(name)
      tools.push({name, packageName, miniappName, miniappIconUrl: iconUrl ?? null, action, backendUrl, workspace})
    }
  }
  return tools
}

/** The tools this caller is listed now. */
export async function catalogFor(caller: McpCaller): Promise<CatalogTool[]> {
  if (!caller.access.read && !caller.access.write) return []
  if (caller.workspace) {
    const {workspaceId, role} = caller.workspace
    return workspaceTools({workspaceId, role, mentraUserId: caller.mentraUserId, ...caller.access})
  }
  return catalogFrom(await reachableMiniapps(caller.mentraUserId, await signedInAssignments(caller.mentraUserId)), caller.access)
}

/**
 * The tools a key reaches in one workspace, made by a member holding `role` there: `mentraUserId`'s own miniapps and
 * the workspace's assigned ones, as `read` and `write` allow. What `catalogFor` lists a workspace key, and what Portal's
 * Integrations shows a member as what a key they made would reach. `mentraUserId` is null for a viewer with no account
 * (an operator key), who has no miniapps of their own.
 */
export async function workspaceTools({
  workspaceId,
  role,
  mentraUserId,
  read,
  write,
}: {workspaceId: string; role: WorkspaceRole; mentraUserId: string | null} & GrantedAccess): Promise<CatalogTool[]> {
  const assignments = new Map<string, ToolWorkspace>()
  for (const packageName of await assignedPackageNames(workspaceId)) assignments.set(packageName, {workspaceId, role})
  return catalogFrom(await reachableMiniapps(mentraUserId, assignments), {read, write})
}

/**
 * For a person signed in, each package a workspace of theirs assigns, with the workspace its tokens name: the one
 * `assigningMembership` picks, as the phone's token does.
 */
async function signedInAssignments(mentraUserId: string): Promise<Map<string, ToolWorkspace>> {
  const memberships = await WorkspaceMembershipModel.find({mentraUserId, status: "active"})
    .select({_id: 0, workspaceId: 1})
    .lean<Array<{workspaceId: string}>>()
  const packageNames = new Set((await Promise.all(memberships.map(({workspaceId}) => assignedPackageNames(workspaceId)))).flat())
  const chosen = await Promise.all([...packageNames].map((packageName) => assigningMembership(mentraUserId, packageName)))
  const assignments = new Map<string, ToolWorkspace>()
  ;[...packageNames].forEach((packageName, index) => {
    const membership = chosen[index]
    if (membership) assignments.set(packageName, {workspaceId: membership.workspaceId, role: membership.role})
  })
  return assignments
}

/**
 * The person's own miniapps, then each assigned package they don't have, read from the build its workspace runs, each
 * with the workspace that assigns it (or null).
 */
async function reachableMiniapps(mentraUserId: string | null, assignments: Map<string, ToolWorkspace>): Promise<CatalogMiniapp[]> {
  const own = mentraUserId ? await installedMiniapps(mentraUserId) : []
  const ownPackages = new Set(own.map(({packageName}) => packageName))
  const missingByWorkspace = new Map<string, string[]>()
  for (const [packageName, {workspaceId}] of assignments) {
    if (ownPackages.has(packageName)) continue
    missingByWorkspace.set(workspaceId, [...(missingByWorkspace.get(workspaceId) ?? []), packageName])
  }
  const assigned = (
    await Promise.all([...missingByWorkspace].map(([workspaceId, packageNames]) => workspaceBuilds(workspaceId, packageNames)))
  ).flat()
  return [...own, ...assigned].map((miniapp) => ({...miniapp, workspace: assignments.get(miniapp.packageName) ?? null}))
}

/** A build of a package, before the catalog knows which workspace its tokens name. */
type MiniappBuild = Omit<CatalogMiniapp, "workspace">

/** The miniapps this person's phones reported installed, at verified URLs that aren't archived. */
async function installedMiniapps(mentraUserId: string): Promise<MiniappBuild[]> {
  const urls = await installedUrls(mentraUserId)
  if (urls.length === 0) return []
  const rows = await MiniappRegistryEntryModel.find({url: {$in: urls}, verification: "verified"}).lean<RegistryEntryRow[]>()
  const archived = await archivedUrls(rows)
  const byUrl = new Map(rows.filter((row) => !archived.has(row.url)).map((row) => [row.url, row]))
  const miniapps: MiniappBuild[] = []
  for (const url of urls) {
    const row = byUrl.get(url)
    if (!row?.manifest) continue
    try {
      const manifest = JSON.parse(row.manifest) as unknown
      if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
        miniapps.push({packageName: row.packageName, manifest: manifest as Record<string, unknown>, iconUrl: row.iconUrl})
      }
    } catch {
      logger.warn({url}, "a verified registry entry holds a manifest that isn't JSON")
    }
  }
  return miniapps
}

/** The packages a workspace assigns ("Install automatically"), in its order. */
async function assignedPackageNames(workspaceId: string): Promise<string[]> {
  const assigned = await WorkspaceAssignedPackagesModel.findOne({workspaceId})
    .select({_id: 0, packageNames: 1})
    .lean<{packageNames?: string[]} | null>()
  return assigned?.packageNames ?? []
}

/**
 * These packages, each read from the build a workspace runs: the URL a member's phone reported most recently (a
 * company's variant names its own backend), else the package's most recently verified URL when no member's phone has
 * reported one. A package with no verified, unarchived build is left out.
 */
async function workspaceBuilds(workspaceId: string, packageNames: readonly string[]): Promise<MiniappBuild[]> {
  if (packageNames.length === 0) return []
  const verified = await MiniappRegistryEntryModel.find({packageName: {$in: packageNames}, verification: "verified"}).lean<RegistryEntryRow[]>()
  const archived = await archivedUrls(verified)
  const rows = verified.filter((row) => !archived.has(row.url) && row.manifest)
  if (rows.length === 0) return []
  const members = await WorkspaceMembershipModel.find({workspaceId, status: "active"})
    .select({_id: 0, mentraUserId: 1})
    .lean<Array<{mentraUserId?: string | null}>>()
  const memberIds = members.map((member) => member.mentraUserId).filter((id): id is string => typeof id === "string" && id.length > 0)
  const miniapps: MiniappBuild[] = []
  for (const packageName of packageNames) {
    const candidates = rows.filter((row) => row.packageName === packageName)
    if (candidates.length === 0) continue
    const installed = await newestInstalledUrl(memberIds, candidates.map((row) => row.url))
    const row =
      candidates.find((candidate) => candidate.url === installed) ??
      [...candidates].sort((a, b) => (b.lastVerifiedAt?.getTime() ?? 0) - (a.lastVerifiedAt?.getTime() ?? 0))[0]!
    try {
      const manifest = JSON.parse(row.manifest!) as unknown
      if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
        miniapps.push({packageName, manifest: manifest as Record<string, unknown>, iconUrl: row.iconUrl})
      }
    } catch {
      logger.warn({url: row.url}, "a verified registry entry holds a manifest that isn't JSON")
    }
  }
  return miniapps
}
