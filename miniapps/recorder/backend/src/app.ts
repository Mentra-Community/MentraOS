/**
 * The Recorder backend's routes.
 *
 *   GET    /healthz
 *   GET    /api/recordings                the person's recordings, newest first, without transcripts
 *   GET    /api/recordings/:id            one record, with its transcript
 *   POST   /api/recordings/:id/upload     {bytes} → a presigned PUT for the audio          (phone only)
 *   PUT    /api/recordings/:id            the record, once the audio is uploaded            (phone only)
 *   GET    /api/recordings/:id/audio      a presigned GET for the audio
 *   DELETE /api/recordings/:id            the record, then the audio                        (phone only)
 *   POST   /mcp/list_recordings           routed actions (miniapp.json), for the Mentra MCP and Mentra AI:
 *   POST   /mcp/get_recording               each answers {result} or {error: {code, message}}
 *   POST   /mcp/search_recordings
 *
 * Every route but /healthz takes the person's miniapp token. A token Core minted for a website or an AI client
 * (`clientId` set) reads, but only the Mentra App's own token for the miniapp on the phone changes anything.
 */

import {Hono, type Context} from "hono"
import {cors} from "hono/cors"

import {getRecording, listRecordings, searchRecordings} from "./actions"
import {Library, LibraryError, summaryOf} from "./library"

/** Who a token says is calling. */
export interface Caller {
  mentraUserId: string
  /** null for the Mentra App's own token, the website's or AI client's id otherwise. */
  clientId: string | null
}

/** Verifies an Authorization header; throws when it isn't a valid miniapp token. */
export type Verify = (authorization: string | undefined) => Promise<Caller>

export interface Logger {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
  error(message: string, fields?: Record<string, unknown>): void
}

type Env = {Variables: {caller: Caller}}

export function createApp({library, verify, logger = console}: {library: Library; verify: Verify; logger?: Logger}) {
  const app = new Hono<Env>()
  app.use("*", cors())
  app.get("/healthz", (c) => c.json({status: "ok", service: "recorder-backend"}))

  const signedIn = async (c: Context<Env>, next: () => Promise<void>) => {
    try {
      c.set("caller", await verify(c.req.header("Authorization")))
    } catch (error) {
      logger.warn("Miniapp token refused", {path: c.req.path, error: (error as Error)?.message})
      return c.req.path.startsWith("/mcp/")
        ? c.json({error: {code: "unauthorized", message: "Sign in to Mentra again."}}, 401)
        : c.json({error: "unauthorized"}, 401)
    }
    const start = Date.now()
    await next()
    const fields = {method: c.req.method, path: c.req.path, status: c.res.status, durationMs: Date.now() - start}
    if (c.res.status >= 500) logger.error("Request failed", fields)
    else logger.info("Request", fields)
  }

  const phoneOnly = async (c: Context<Env>, next: () => Promise<void>) => {
    if (c.get("caller").clientId !== null) return c.json({error: "Only the Recorder on the phone changes recordings."}, 403)
    await next()
  }

  const failed = (c: Context<Env>, error: unknown) => {
    if (error instanceof LibraryError) return c.json({error: error.message, code: error.code}, error.status)
    logger.error("Request failed", {path: c.req.path, error: (error as Error)?.message})
    return c.json({error: "The Recorder backend failed."}, 500)
  }

  const userId = (c: Context<Env>) => c.get("caller").mentraUserId

  const api = new Hono<Env>()
  api.use("*", signedIn)

  api.get("/recordings", async (c) => {
    try {
      return c.json({recordings: (await library.all(userId(c))).map(summaryOf)})
    } catch (error) {
      return failed(c, error)
    }
  })

  api.get("/recordings/:id", async (c) => {
    try {
      return c.json({recording: await library.get(userId(c), c.req.param("id") ?? "")})
    } catch (error) {
      return failed(c, error)
    }
  })

  api.get("/recordings/:id/audio", async (c) => {
    try {
      return c.json(await library.audioLink(userId(c), c.req.param("id") ?? ""))
    } catch (error) {
      return failed(c, error)
    }
  })

  api.post("/recordings/:id/upload", phoneOnly, async (c) => {
    try {
      return c.json(library.uploadLink(userId(c), c.req.param("id") ?? ""))
    } catch (error) {
      return failed(c, error)
    }
  })

  api.put("/recordings/:id", phoneOnly, async (c) => {
    try {
      const body = await c.req.json().catch(() => null)
      return c.json({recording: await library.save(userId(c), c.req.param("id") ?? "", body)})
    } catch (error) {
      return failed(c, error)
    }
  })

  api.delete("/recordings/:id", phoneOnly, async (c) => {
    try {
      await library.delete(userId(c), c.req.param("id") ?? "")
      return c.json({deleted: true})
    } catch (error) {
      return failed(c, error)
    }
  })

  const mcp = new Hono<Env>()
  mcp.use("*", signedIn)
  const action = (id: string, run: (library: Library, userId: string, params: Record<string, unknown>) => Promise<unknown>) =>
    mcp.post(`/${id}`, async (c) => {
      const body = await c.req.json().catch(() => ({}))
      const params = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
      try {
        return c.json({result: await run(library, userId(c), params)})
      } catch (error) {
        if (error instanceof LibraryError) return c.json({error: {code: error.code, message: error.message}}, error.status)
        logger.error("Action failed", {action: id, error: (error as Error)?.message})
        return c.json({error: {code: "recorder_error", message: "The Recorder backend failed; try again."}}, 502)
      }
    })
  action("list_recordings", listRecordings)
  action("get_recording", getRecording)
  action("search_recordings", searchRecordings)

  app.route("/api", api)
  app.route("/mcp", mcp)
  return app
}
