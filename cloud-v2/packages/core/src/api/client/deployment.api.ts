/**
 * @fileoverview `GET /api/client/deployment`: what Mentra's deployment gives every phone.
 *
 * The Mentra App installs each miniapp of `miniapps.defaults` that is missing, in the background, from its
 * deployment's miniapp host (`https://miniapps.mentraglass.com/<packageName>/` and its staging and dev hosts), and
 * keeps it updated from there. A workspace's manifest carries its own list. Unauthenticated: the list is the same
 * for every phone of this Core, and the app reads it before or without a session.
 *
 * The app builds decide which of these are system miniapps (their own code), never this list.
 *
 * Core also answers Fleet where each default installs from (`deploymentDefaultMiniapps`, through
 * `GET /api/internal/registry/defaults`), so Fleet's Miniapps switch turns a default on from the address phones use,
 * whether or not a directory lists it. The host is `CLOUD_CORE_MINIAPPS_URL`: the value the deployment's phones are
 * given as their miniapp host (the app build's `EXPO_PUBLIC_MINIAPPS_URL`, a manifest's
 * `artifacts.firstPartyMiniappsUrl`), and the address is `@mentra/cloud-protocol`'s `firstPartyMiniappUrl`, the
 * Mentra App's own.
 */

import {firstPartyMiniappUrl} from "@mentra/cloud-protocol/miniapp-url"
import type {RegistryDeploymentDefault} from "@mentra/workspace-contract"
import {Hono} from "hono"
import type {AppEnv} from "../../types/hono.types"

/** Mentra's default miniapps, on dev, staging and production alike. */
export const DEFAULT_MINIAPP_PACKAGES = [
  "com.mentra.ai",
  "com.mentra.call",
  "com.mentra.enterprise",
  "com.mentra.link",
  "com.mentra.livestreamer",
  "com.mentra.merge",
  "com.mentra.notes",
  "com.mentra.captions",
  "com.mentra.navigation",
  "com.mentra.recorder",
  "com.mentra.teleprompter",
  "com.mentra.translation",
] as const

/** `CLOUD_CORE_MINIAPPS_URL`, read at use time: the deployment's miniapp host, or null when it isn't set. */
export function deploymentMiniappsUrl(): string | null {
  return process.env.CLOUD_CORE_MINIAPPS_URL?.trim() || null
}

/** Each default miniapp, with the address phones install it from; `url` is null without a usable miniapp host. */
export function deploymentDefaultMiniapps(): RegistryDeploymentDefault[] {
  const host = deploymentMiniappsUrl()
  return DEFAULT_MINIAPP_PACKAGES.map(packageName => ({packageName, url: firstPartyMiniappUrl(host, packageName) ?? null}))
}

const app = new Hono<AppEnv>()

app.get("/", c => c.json({miniapps: {defaults: DEFAULT_MINIAPP_PACKAGES}}, 200, {"cache-control": "public, max-age=300"}))

export default app
