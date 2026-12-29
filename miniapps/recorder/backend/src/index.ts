/**
 * Recorder backend: the person's recordings in their Mentra account, for the phone's sync and the Mentra MCP.
 *
 * Settings (Doppler `recorder/<env>` in Mentra's deployments):
 *   MENTRA_CORE_URL                   the Core whose miniapp tokens it accepts; it refuses to start without one
 *   CLOUDFLARE_R2_ENDPOINT, CLOUDFLARE_R2_BUCKET_NAME, CLOUDFLARE_R2_ACCESS_KEY_ID, CLOUDFLARE_R2_SECRET_ACCESS_KEY
 *                                     the environment's own bucket; it refuses to start without them
 *   PACKAGE_NAME                      only for a self-hosted build re-packaged under another package name
 *   PORT                              default 3171
 */

import {createMentraAuth} from "@mentra/auth"

import {createApp} from "./app"
import {Library} from "./library"
import {r2Settings, r2Store} from "./store"

/** miniapp.json's packageName: the audience every miniapp token must carry. */
export const MANIFEST_PACKAGE_NAME = "com.mentra.recorder"

const packageName = process.env.PACKAGE_NAME?.trim() || MANIFEST_PACKAGE_NAME
const settings = r2Settings()
if ("missing" in settings) throw new Error(`Missing this environment's bucket settings: ${settings.missing.join(", ")}`)

const auth = createMentraAuth({packageName, requireCoreUrl: true})
const app = createApp({
  library: new Library(r2Store(settings)),
  verify: async (authorization) => {
    const verified = await auth.verifyAuthHeader(authorization)
    return {mentraUserId: verified.mentraUserId, clientId: verified.clientId}
  },
})

const port = Number(process.env.PORT || 3171)
Bun.serve({port, fetch: app.fetch})
console.log(`Recorder backend on :${port} (bucket ${settings.bucket}, token audience ${packageName})`)
