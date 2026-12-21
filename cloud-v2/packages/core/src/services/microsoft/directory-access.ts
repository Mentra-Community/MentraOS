/**
 * @fileoverview Whether a company person's directory is still connected, asked on every request they make.
 *
 * Core refuses a company person (`entra:<tid>`) as soon as their directory isn't connected: the phone's access
 * tokens (`verifyAccessToken`) and everything that loads the person behind a website session or token
 * (`loadAccount`). So a disconnect ends the sessions already running, not only new sign-ins.
 *
 * Each directory's state is kept in memory for `DIRECTORY_STATE_TTL_MS`, so a person's requests cost no extra read.
 * A disconnect or a connect clears it (`forgetDirectoryState`) on the Core server that made it, at once; another
 * Core server sees the change when its copy runs out. A read that started before a clear never puts its answer back
 * after it: every clear bumps a generation, and a read stores its answer only if the generation it started under is
 * still current. So a request racing a disconnect, such as a sign-in under way, can't keep the directory "connected"
 * here for another 30 seconds.
 */

import {isCompanyTenant} from "@mentra/cloud-shared"

import {CompanyConnectionModel} from "../../models/company-connection.model"
import {isConfiguredOidcTenant} from "../oem.service"
import {directoryOfTenant} from "./tokens"

/** How long a directory's state is kept before Core reads it again. */
export const DIRECTORY_STATE_TTL_MS = 30_000

const states = new Map<string, {connected: boolean; readAt: number}>()
let generation = 0

/** Whether directory `tid` is connected to a workspace, from memory when the last read is recent enough. */
export async function isDirectoryConnected(tid: string, now: number = Date.now()): Promise<boolean> {
  const known = states.get(tid)
  if (known && now - known.readAt < DIRECTORY_STATE_TTL_MS) return known.connected
  const startedUnder = generation
  const connected = (await CompanyConnectionModel.exists({tid, status: "connected"})) !== null
  if (startedUnder === generation) states.set(tid, {connected, readAt: now})
  return connected
}

/**
 * Whether Core still accepts someone of tenant `tenantId` by their directory: always for a Mentra account, an OEM's
 * person or a sign-in source the deployment configures, and for a company person only while their directory is
 * connected. A tenant `entra:` with no valid directory in it is refused.
 */
export async function tenantDirectoryConnected(tenantId: string): Promise<boolean> {
  if (!isCompanyTenant(tenantId) || isConfiguredOidcTenant(tenantId)) return true
  const tid = directoryOfTenant(tenantId)
  return tid !== null && (await isDirectoryConnected(tid))
}

/** Forget what Core knows of directory `tid`'s state (all directories without one): a connect or disconnect changed it. */
export function forgetDirectoryState(tid?: string): void {
  generation++
  if (tid === undefined) states.clear()
  else states.delete(tid)
}
