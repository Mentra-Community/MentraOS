/**
 * @fileoverview Which tools the Mentra MCP lists to a caller (design: design_docs/platform/mentra-mcp/spec.md,
 * "Discovery"), and where each one's calls go.
 *
 * For a person signed in through an AI client, Phase 1 lists the routed `read` actions of each miniapp that is:
 *  - installed on one of their phones (`registry/installs.service.ts`), at a URL the registry verified and hasn't
 *    archived; when several URLs serve one package, the most recently reported one;
 *  - Mentra's own (`com.mentra.*`, which the registry's domain rule only accepts from Mentra's hosts). Third-party
 *    miniapps aren't listed yet (spec open question 4);
 *  - not assigned by a workspace of theirs: a company's miniapps stay out of personal AI clients until a workspace
 *    admin can turn them on (open question 3), which Phase 1 doesn't have;
 *  - in the person's grant to that client;
 *  - served by a backend: the verified manifest names a `backendUrl`, read as form Process reads it.
 * An action with a `role` is for a workspace's roles, and none of these miniapps is a workspace's, so it isn't listed.
 *
 * The list is read again at every call, so an uninstall, an archive or a narrowed grant takes effect at once.
 */

import {readConfigurationDeclaration} from "@mentra/cloud-protocol/miniapp-configuration"
import {createLogger} from "@mentra/cloud-shared"
import {MiniappRegistryEntryModel} from "../../models/miniapp-registry.model"
import {backendUrlOf} from "../registry/form-process.service"
import {installedUrls} from "../registry/installs.service"
import {archivedUrls, type RegistryEntryRow} from "../registry/registry.service"
import {assigningWorkspace} from "../workspaces/assigned-packages.service"
import {routedActionsOf, type RoutedAction} from "./declarations"

const logger = createLogger("core").child({service: "mcp-catalog"})

/** Who is calling the Mentra MCP. */
export interface McpCaller {
  mentraUserId: string
  tenantId: string
  /** The AI client's registered client ID. */
  clientId: string
  /** The grant the call is made under: limits count per grant. */
  grantId: string
  /** The packages the person granted this client, read only in Phase 1. */
  grantedPackages: ReadonlySet<string>
}

/** A tool as the MCP lists it, with where its calls go. */
export interface CatalogTool {
  /** `<short>__<id>`, as MCP clients show it. */
  name: string
  packageName: string
  /** The miniapp's name, from its manifest. */
  miniappName: string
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
}

/**
 * The tools of these miniapps (pure: every lookup is done by {@link installedTools}), among `onlyPackages` when it is
 * given: a caller's grant.
 */
export function catalogFrom(miniapps: InstalledMiniapp[], assigned: ReadonlySet<string>, onlyPackages?: ReadonlySet<string>): CatalogTool[] {
  const tools: CatalogTool[] = []
  const seenPackages = new Set<string>()
  for (const {packageName, manifest} of miniapps) {
    if (seenPackages.has(packageName)) continue
    seenPackages.add(packageName)
    if (!isMentraPackage(packageName) || assigned.has(packageName) || (onlyPackages && !onlyPackages.has(packageName))) continue
    const backendUrl = backendUrlOf(manifest, readConfigurationDeclaration(manifest)?.declaration ?? [])
    const actions = routedActionsOf(manifest).filter((action) => action.access === "read" && action.role === null)
    if (actions.length === 0) continue
    if (!backendUrl) {
      logger.warn({packageName}, "a miniapp declares routed actions but no backendUrl")
      continue
    }
    const miniappName = typeof manifest.name === "string" && manifest.name.trim() ? manifest.name.trim() : packageName
    for (const action of actions) {
      const name = `${toolPrefix(packageName)}__${action.id}`
      if (name.length > MAX_TOOL_NAME_LENGTH) continue
      tools.push({name, packageName, miniappName, action, backendUrl})
    }
  }
  return tools
}

/** The tools this caller is listed now. */
export async function catalogFor(caller: McpCaller): Promise<CatalogTool[]> {
  if (caller.grantedPackages.size === 0) return []
  return installedTools(caller.mentraUserId, caller.grantedPackages)
}

/** The miniapps a person may grant an AI client: those whose tools the Mentra MCP would list them, once each. */
export async function grantableMiniapps(mentraUserId: string): Promise<Array<{packageName: string; name: string}>> {
  const byPackage = new Map<string, string>()
  for (const tool of await installedTools(mentraUserId)) if (!byPackage.has(tool.packageName)) byPackage.set(tool.packageName, tool.miniappName)
  return [...byPackage].map(([packageName, name]) => ({packageName, name}))
}

/** The tools of the miniapps this person has installed, among `onlyPackages` when it is given. */
async function installedTools(mentraUserId: string, onlyPackages?: ReadonlySet<string>): Promise<CatalogTool[]> {
  const urls = await installedUrls(mentraUserId)
  if (urls.length === 0) return []
  const rows = await MiniappRegistryEntryModel.find({url: {$in: urls}, verification: "verified"}).lean<RegistryEntryRow[]>()
  const archived = await archivedUrls(rows)
  const byUrl = new Map(rows.filter((row) => !archived.has(row.url)).map((row) => [row.url, row]))
  const miniapps: InstalledMiniapp[] = []
  for (const url of urls) {
    const row = byUrl.get(url)
    if (!row?.manifest || (onlyPackages && !onlyPackages.has(row.packageName)) || !isMentraPackage(row.packageName)) continue
    try {
      const manifest = JSON.parse(row.manifest) as unknown
      if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) {
        miniapps.push({packageName: row.packageName, manifest: manifest as Record<string, unknown>})
      }
    } catch {
      logger.warn({url}, "a verified registry entry holds a manifest that isn't JSON")
    }
  }
  const packages = [...new Set(miniapps.map((miniapp) => miniapp.packageName))]
  const assignedList = await Promise.all(
    packages.map(async (packageName) => ((await assigningWorkspace(mentraUserId, packageName)) ? packageName : null)),
  )
  return catalogFrom(miniapps, new Set(assignedList.filter((name): name is string => name !== null)), onlyPackages)
}
