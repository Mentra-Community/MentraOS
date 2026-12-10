/**
 * @fileoverview Which tools the Mentra MCP lists to a caller (design: design_docs/platform/mentra-mcp/spec.md,
 * "Discovery"), and where each one's calls go.
 *
 * For a person signed in through an AI client, the MCP lists the routed actions of each miniapp that is:
 *  - installed on one of their phones (`registry/installs.service.ts`), at a URL the registry verified and hasn't
 *    archived; when several URLs serve one package, the most recently reported one; or assigned by a workspace they
 *    are an active member of, read from the build that workspace runs, as for its keys;
 *  - Mentra's own (`com.mentra.*`, which the registry's domain rule only accepts from Mentra's hosts). Third-party
 *    miniapps aren't listed yet (spec open question 4);
 *  - in the person's grant to that client: its `read` actions with `read:<package>`, its `write` ones with
 *    `write:<package>`;
 *  - served by a backend: the verified manifest names a `backendUrl`, read as form Process reads it.
 * A miniapp a workspace of theirs assigns counts whether or not a phone reported it: people sign in to Mentra with their
 * corporate account, so their AI client reaches the miniapps their workspace gives them, and each call's token names
 * that workspace and their role there (spec open question 3). An action with a `role` is listed only to workspace keys, which carry a role.
 *
 * The list is read again at every call, so an uninstall, an archive or a narrowed grant takes effect at once.
 *
 * `unassignedWorkspaceTools` is never a caller's list: it is what Portal shows, greyed, of the deployment's default
 * miniapps a workspace doesn't assign, so a member sees what turning on "Install automatically" would give a key.
 */

import {readConfigurationDeclaration} from "@mentra/cloud-protocol/miniapp-configuration"
import type {WorkspaceRole} from "@mentra/workspace-contract"
import {createLogger} from "@mentra/cloud-shared"
import {DEFAULT_MINIAPP_PACKAGES} from "../../api/client/deployment.api"
import {MiniappRegistryEntryModel} from "../../models/miniapp-registry.model"
import {backendUrlOf} from "../registry/form-process.service"
import {installedUrls, newestInstalledUrl} from "../registry/installs.service"
import {archivedUrls, type RegistryEntryRow} from "../registry/registry.service"
import {WorkspaceAssignedPackagesModel} from "../../models/workspace-assigned-packages.model"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import {roleAtLeast, routedActionsOf, type RoutedAction} from "./declarations"
import {anyGrantedPackage, type GrantedPackages} from "./grants"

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
  /** The miniapps the person granted this client, by access; for a workspace key, none (it uses the workspace's). */
  granted: GrantedPackages
  /**
   * Set for a workspace key (`workspace-key.ts`): the key's own workspace, its creator's role there now, and which
   * tools its capabilities reach (`tools.read`: read tools, `tools.write`: write tools). Its tools are the workspace's
   * assigned miniapps' tools that role is shown, and each call's token names the workspace and the role.
   */
  workspace?: {workspaceId: string; role: WorkspaceRole; credentialId: string; read: boolean; write: boolean}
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

/** One installed miniapp as the catalog reads it. */
export interface InstalledMiniapp {
  packageName: string
  manifest: Record<string, unknown>
  /** Its icon's URL, from its registry entry. */
  iconUrl?: string | null
}

/**
 * The tools of these miniapps (pure: every lookup is done by {@link personTools}), among `onlyPackages` when it is
 * given: a caller's grant.
 */
export function catalogFrom(miniapps: InstalledMiniapp[], granted?: GrantedPackages): CatalogTool[] {
  return toolsOf(
    miniapps.filter(({packageName}) => isMentraPackage(packageName)),
    (action, packageName) =>
      action.role === null && (!granted || (action.access === "read" ? granted.read : granted.write).has(packageName)),
  )
}

/**
 * A workspace key's tools (pure): the tools of the workspace's assigned miniapps that `role`, its creator's role now,
 * is shown, the read ones with `tools.read` and the write ones with `tools.write`. Any assigned miniapp, Mentra's or
 * not: the workspace chose it (spec open question 4).
 */
export function workspaceCatalogFrom(
  miniapps: InstalledMiniapp[],
  role: WorkspaceRole,
  access: {read: boolean; write: boolean},
): CatalogTool[] {
  return toolsOf(
    miniapps,
    (action) => (action.access === "read" ? access.read : access.write) && (action.role === null || roleAtLeast(role, action.role)),
  )
}

/** The tools of these miniapps, once per package, whose actions `keep` keeps. */
function toolsOf(miniapps: InstalledMiniapp[], keep: (action: RoutedAction, packageName: string) => boolean): CatalogTool[] {
  const tools: CatalogTool[] = []
  const seenPackages = new Set<string>()
  for (const {packageName, manifest, iconUrl} of miniapps) {
    if (seenPackages.has(packageName)) continue
    seenPackages.add(packageName)
    const backendUrl = backendUrlOf(manifest, readConfigurationDeclaration(manifest)?.declaration ?? [])
    const actions = routedActionsOf(manifest).filter((action) => keep(action, packageName))
    if (actions.length === 0) continue
    if (!backendUrl) {
      logger.warn({packageName}, "a miniapp declares routed actions but no backendUrl")
      continue
    }
    const miniappName = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : packageName
    for (const action of actions) {
      const name = `${toolPrefix(packageName)}__${action.id}`
      if (name.length > MAX_TOOL_NAME_LENGTH) continue
      tools.push({name, packageName, miniappName, miniappIconUrl: iconUrl ?? null, action, backendUrl})
    }
  }
  return tools
}

/** The tools this caller is listed now. */
export async function catalogFor(caller: McpCaller): Promise<CatalogTool[]> {
  if (caller.workspace) return workspaceTools(caller.workspace)
  const packages = anyGrantedPackage(caller.granted)
  if (packages.size === 0) return []
  return personTools(caller.mentraUserId, packages, caller.granted)
}

/** The miniapps a person may grant an AI client: those whose tools the Mentra MCP would list them, once each. */
export async function grantableMiniapps(
  mentraUserId: string,
): Promise<Array<{packageName: string; name: string; iconUrl: string | null}>> {
  const byPackage = new Map<string, {packageName: string; name: string; iconUrl: string | null}>()
  for (const tool of await personTools(mentraUserId)) {
    if (!byPackage.has(tool.packageName)) {
      byPackage.set(tool.packageName, {packageName: tool.packageName, name: tool.miniappName, iconUrl: tool.miniappIconUrl})
    }
  }
  return [...byPackage.values()]
}

/**
 * The tools of the miniapps this person has, installed or assigned by their workspaces, among `onlyPackages` and as
 * `granted` allows when given. A package both installed and assigned is read from the phone's build.
 */
async function personTools(mentraUserId: string, onlyPackages?: ReadonlySet<string>, granted?: GrantedPackages): Promise<CatalogTool[]> {
  const memberships = await WorkspaceMembershipModel.find({mentraUserId, status: "active"})
    .select({_id: 0, workspaceId: 1})
    .lean<Array<{workspaceId: string}>>()
  const assigned = (await Promise.all(memberships.map(({workspaceId}) => assignedMiniapps(workspaceId)))).flat()
  const miniapps = [...(await installedMiniapps(mentraUserId)), ...assigned]
  return catalogFrom(onlyPackages ? miniapps.filter(({packageName}) => onlyPackages.has(packageName)) : miniapps, granted)
}

/** The miniapps this person's phones reported installed, at verified URLs that aren't archived. */
async function installedMiniapps(mentraUserId: string): Promise<InstalledMiniapp[]> {
  const urls = await installedUrls(mentraUserId)
  if (urls.length === 0) return []
  const rows = await MiniappRegistryEntryModel.find({url: {$in: urls}, verification: "verified"}).lean<RegistryEntryRow[]>()
  const archived = await archivedUrls(rows)
  const byUrl = new Map(rows.filter((row) => !archived.has(row.url)).map((row) => [row.url, row]))
  const miniapps: InstalledMiniapp[] = []
  for (const url of urls) {
    const row = byUrl.get(url)
    if (!row?.manifest || !isMentraPackage(row.packageName)) continue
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

/**
 * The tools of a workspace's assigned miniapps for a key whose creator holds `role` there: what `catalogFor` lists a
 * workspace key, and what Portal's Integrations shows a member as the tools a key they made would reach.
 */
export async function workspaceTools({
  workspaceId,
  role,
  read,
  write,
}: Pick<NonNullable<McpCaller["workspace"]>, "workspaceId" | "role" | "read" | "write">): Promise<CatalogTool[]> {
  return workspaceCatalogFrom(await assignedMiniapps(workspaceId), role, {read, write})
}

/**
 * The tools of the deployment's default miniapps (`DEFAULT_MINIAPP_PACKAGES`) that this workspace doesn't assign, as
 * `role` is shown them, read and write: what Portal's Integrations shows, greyed, as the tools a key would reach once
 * the workspace turns on "Install automatically". No key reaches them: `catalogFor` lists only assigned miniapps.
 */
export async function unassignedWorkspaceTools({workspaceId, role}: {workspaceId: string; role: WorkspaceRole}): Promise<CatalogTool[]> {
  const assigned = new Set(await assignedPackageNames(workspaceId))
  const candidates = DEFAULT_MINIAPP_PACKAGES.filter((packageName) => !assigned.has(packageName))
  return workspaceCatalogFrom(await workspaceBuilds(workspaceId, candidates), role, {read: true, write: true})
}

/** The packages a workspace assigns ("Install automatically"), in its order. */
async function assignedPackageNames(workspaceId: string): Promise<string[]> {
  const assigned = await WorkspaceAssignedPackagesModel.findOne({workspaceId})
    .select({_id: 0, packageNames: 1})
    .lean<{packageNames?: string[]} | null>()
  return assigned?.packageNames ?? []
}

/** A workspace's assigned miniapps, each read from the build the workspace runs (`workspaceBuilds`). */
async function assignedMiniapps(workspaceId: string): Promise<InstalledMiniapp[]> {
  return workspaceBuilds(workspaceId, await assignedPackageNames(workspaceId))
}

/**
 * These packages, each read from the build a workspace runs: the URL a member's phone reported most recently (a
 * company's variant names its own backend), else the package's most recently verified URL when no member's phone has
 * reported one. A package with no verified, unarchived build is left out.
 */
async function workspaceBuilds(workspaceId: string, packageNames: readonly string[]): Promise<InstalledMiniapp[]> {
  if (packageNames.length === 0) return []
  const verified = await MiniappRegistryEntryModel.find({packageName: {$in: packageNames}, verification: "verified"}).lean<RegistryEntryRow[]>()
  const archived = await archivedUrls(verified)
  const rows = verified.filter((row) => !archived.has(row.url) && row.manifest)
  if (rows.length === 0) return []
  const members = await WorkspaceMembershipModel.find({workspaceId, status: "active"})
    .select({_id: 0, mentraUserId: 1})
    .lean<Array<{mentraUserId?: string | null}>>()
  const memberIds = members.map((member) => member.mentraUserId).filter((id): id is string => typeof id === "string" && id.length > 0)
  const miniapps: InstalledMiniapp[] = []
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
