/**
 * Mentra's dev relay. `mentra dev` (signed in with `mentra login`) keeps a WebSocket open at `/connect?package=<pkg>`,
 * and its tunnel is `https://<host>/<tunnel>/`: the developer's phone installs the development build from there, from
 * any network. Everything under that address goes to the developer's dev server, and `/__backend/…` to their
 * miniapp's backend, over the one WebSocket (`@mentra/miniapp-cli/relay-protocol`).
 *
 * Only the developer's own account gets through, or, when `mentra dev --share` opened the tunnel (`&share=1`), anyone
 * signed in to a Mentra App with the address. A request without a token gets the Mentra sign-in challenge
 * (`WWW-Authenticate: Bearer realm="mentra", package="<pkg>"`), which the Mentra App answers with its development
 * build's miniapp token; a token for another package, or for anyone but the developer at a tunnel that isn't shared,
 * gets 404, as an unknown tunnel does. Each connect sets the tunnel shared or not. Tokens reach only the backend, never
 * the dev server.
 *
 * One Durable Object per tunnel holds the developer's WebSocket and the phone's.
 */
import {DurableObject} from "cloudflare:workers"
import * as jose from "jose"
import {
  BACKEND_PREFIX,
  decodeFrame,
  encodeFrame,
  FRAME_BODY,
  FRAME_END,
  FRAME_WS_BINARY,
  FRAME_WS_TEXT,
  forwardedHeaders,
  MAX_FRAME_PAYLOAD,
  RELAY_PING,
  RELAY_PONG,
  RELAY_REPLACED,
  type DevToRelay,
  type RelayTarget,
  type RelayToDev,
} from "@mentra/miniapp-cli/relay-protocol"

import {RELAY_ENVIRONMENTS, TUNNEL_ID, type RelayEnvironment} from "./config"
import {bearerToken, isPackageName, tunnelId, verifyCliToken, verifyMiniappToken, type KeySource} from "./tokens"

export interface Env {
  /** `prod`, `staging` or `dev` (`config.ts`). */
  RELAY_ENV: string
  /** Keys the tunnel ids (`tunnelId`). */
  RELAY_TUNNEL_KEY: string
  TUNNELS: DurableObjectNamespace<Tunnel>
}

/** Headers only the Worker sets on a request to a tunnel. */
const OWNER = "x-mentra-relay-owner"
const PACKAGE = "x-mentra-relay-package"
const ADDRESS = "x-mentra-relay-address"
const SHARED = "x-mentra-relay-shared"
const INTERNAL = [OWNER, PACKAGE, ADDRESS, SHARED]
/** How long the developer's computer has to start answering a request. */
const RESPONSE_TIMEOUT_MS = 60_000

const keySets = new Map<string, KeySource>()
function coreKeys(env: RelayEnvironment): KeySource {
  let keys = keySets.get(env.coreUrl)
  if (!keys) {
    keys = jose.createRemoteJWKSet(new URL("/.well-known/jwks.json", env.coreUrl), {cacheMaxAge: 10 * 60_000})
    keySets.set(env.coreUrl, keys)
  }
  return keys
}

function environment(env: Env): RelayEnvironment {
  const found = RELAY_ENVIRONMENTS[env.RELAY_ENV]
  if (!found) throw new Error(`Unknown RELAY_ENV ${env.RELAY_ENV}`)
  return found
}

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, {status, headers: {"content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers}})
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const relay = environment(env)
    const url = new URL(request.url)
    if (url.hostname !== relay.host) return text(404, "Not found")
    const headers = new Headers(request.headers)
    for (const name of INTERNAL) headers.delete(name)

    if (url.pathname === "/connect") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return text(426, "Connect with a WebSocket")
      const owner = await verifyCliToken(bearerToken(request.headers.get("authorization")) ?? "", relay, coreKeys(relay))
      if (!owner) return text(401, "Sign in with `mentra login`, for this deployment")
      const packageName = url.searchParams.get("package")
      if (!isPackageName(packageName)) return text(400, "Name the miniapp's package")
      const id = await tunnelId(env.RELAY_TUNNEL_KEY, owner, packageName)
      headers.delete("authorization")
      headers.set(OWNER, owner)
      headers.set(PACKAGE, packageName)
      headers.set(ADDRESS, `https://${relay.host}/${id}/`)
      if (url.searchParams.get("share") === "1") headers.set(SHARED, "1")
      return env.TUNNELS.get(env.TUNNELS.idFromName(id)).fetch(new Request(request, {headers}))
    }

    const id = url.pathname.split("/")[1] ?? ""
    if (!TUNNEL_ID.test(id)) {
      return url.pathname === "/" ? text(200, "Mentra dev relay. See `mentra dev`.") : text(404, "Not found")
    }
    return env.TUNNELS.get(env.TUNNELS.idFromName(id)).fetch(new Request(request, {headers}))
  },
} satisfies ExportedHandler<Env>

interface TunnelRecord {
  owner: string
  packageName: string
  address: string
  /** Anyone signed in to a Mentra App gets through, not only the owner. */
  shared?: boolean
}

interface PendingResponse {
  resolve(response: Response): void
  controller?: ReadableStreamDefaultController<Uint8Array>
  timer: ReturnType<typeof setTimeout>
}

/** One tunnel: the developer's `mentra dev` socket, tagged `dev`, and the phone's sockets, tagged `phone:<id>`. */
export class Tunnel extends DurableObject<Env> {
  private readonly pending = new Map<number, PendingResponse>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // `mentra dev`'s heartbeat, answered without waking the tunnel.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(RELAY_PING, RELAY_PONG))
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.has(OWNER)) return this.openTunnel(request)
    const record = await this.ctx.storage.get<TunnelRecord>("tunnel")
    if (!record) return text(404, "Not found")

    const url = new URL(request.url)
    const rest = url.pathname.slice(new URL(record.address).pathname.length - 1) || "/"
    const backend = rest === BACKEND_PREFIX || rest.startsWith(`${BACKEND_PREFIX}/`)
    const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket"
    // A browser sends a CORS preflight without credentials: the backend answers it, as it would on its own address.
    const preflight = backend && request.method === "OPTIONS" && request.headers.has("access-control-request-method")
    if (!preflight) {
      // A browser WebSocket can't set headers, so a miniapp's backend socket carries its token as `?token=`, which the
      // backend reads too.
      const token = bearerToken(request.headers.get("authorization")) ??
        (backend && upgrade ? url.searchParams.get("token") : null)
      if (!token) {
        return text(401, record.shared ? "Sign in to Mentra" : "Sign in as the developer of this miniapp", {
          "www-authenticate": `Bearer realm="mentra", package="${record.packageName}"`,
        })
      }
      const relay = environment(this.env)
      if (!(await verifyMiniappToken(token, record, relay, coreKeys(relay)))) return text(404, "Not found")
    }
    const dev = this.devSocket()
    if (!dev) return text(503, "The developer's computer is not connected: start `mentra dev`", {"retry-after": "5"})

    const target: RelayTarget = backend ? "backend" : "dev"
    const path = `${(backend ? rest.slice(BACKEND_PREFIX.length) : rest) || "/"}${url.search}`
    const headers = forwardedHeaders(request.headers).filter(([name]) => {
      const lower = name.toLowerCase()
      // The phone's token is for the backend; the dev server never sees it. Cloudflare's own X-Forwarded-* describe
      // its hop to this Worker: the relay's below replace them.
      return (target === "backend" || lower !== "authorization") && !lower.startsWith("x-forwarded-")
    })
    headers.push(
      ["x-forwarded-proto", "https"],
      ["x-forwarded-host", url.host],
      ["x-forwarded-prefix", new URL(record.address).pathname + (backend ? `${BACKEND_PREFIX.slice(1)}/` : "")],
    )
    const id = this.newId()

    if (upgrade) {
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket]
      this.ctx.acceptWebSocket(server, [`phone:${id}`])
      send(dev, {type: "ws-open", id, path, target, headers})
      return new Response(null, {status: 101, webSocket: client})
    }

    const response = new Promise<Response>(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        send(dev, {type: "close", id})
        resolve(text(504, "The developer's computer did not answer"))
      }, RESPONSE_TIMEOUT_MS)
      this.pending.set(id, {resolve, timer})
    })
    send(dev, {type: "request", id, method: request.method, path, target, headers})
    if (request.body) {
      const reader = request.body.getReader()
      for (;;) {
        const {done, value} = await reader.read()
        if (done) break
        for (let offset = 0; offset < value.byteLength; offset += MAX_FRAME_PAYLOAD) {
          dev.send(encodeFrame(id, FRAME_BODY, value.subarray(offset, offset + MAX_FRAME_PAYLOAD)))
        }
      }
    }
    dev.send(encodeFrame(id, FRAME_END))
    return response
  }

  /** `mentra dev` opens the tunnel. A newer one replaces an older one: the developer restarted it, or moved. */
  private async openTunnel(request: Request): Promise<Response> {
    const record: TunnelRecord = {
      owner: request.headers.get(OWNER)!,
      packageName: request.headers.get(PACKAGE)!,
      address: request.headers.get(ADDRESS)!,
      shared: request.headers.has(SHARED),
    }
    await this.ctx.storage.put("tunnel", record)
    // Only open ones: a socket closed toward a dead computer stays listed, closing, until its TCP times out, and a
    // send or close on it throws.
    for (const old of this.openSockets("dev")) {
      send(old, {type: "error", message: "Another `mentra dev` of yours opened this miniapp's tunnel"})
      old.close(RELAY_REPLACED, "replaced")
    }
    this.closePhones(4012, "The dev server restarted")
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket]
    this.ctx.acceptWebSocket(server, ["dev"])
    send(server, {type: "ready", url: record.address, shared: record.shared})
    return new Response(null, {status: 101, webSocket: client})
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const phone = this.phoneId(ws)
    if (phone !== null) {
      const dev = this.devSocket()
      if (!dev) return ws.close(4012, "The developer's computer is not connected")
      dev.send(
        typeof message === "string"
          ? encodeFrame(phone, FRAME_WS_TEXT, new TextEncoder().encode(message))
          : encodeFrame(phone, FRAME_WS_BINARY, new Uint8Array(message)),
      )
      return
    }
    if (typeof message === "string") return this.control(JSON.parse(message) as DevToRelay)
    const frame = decodeFrame(message)
    if (!frame) return
    switch (frame.kind) {
      case FRAME_BODY:
        this.pending.get(frame.id)?.controller?.enqueue(frame.payload.slice())
        return
      case FRAME_END: {
        const pending = this.pending.get(frame.id)
        this.pending.delete(frame.id)
        pending?.controller?.close()
        return
      }
      case FRAME_WS_TEXT:
        this.phoneSocket(frame.id)?.send(new TextDecoder().decode(frame.payload))
        return
      case FRAME_WS_BINARY:
        this.phoneSocket(frame.id)?.send(frame.payload.slice())
        return
    }
  }

  private control(message: DevToRelay): void {
    switch (message.type) {
      case "response": {
        const pending = this.pending.get(message.id)
        if (!pending) return
        clearTimeout(pending.timer)
        const nullBody = message.status === 204 || message.status === 304
        if (nullBody) this.pending.delete(message.id)
        const frames = nullBody
          ? null
          : new ReadableStream<Uint8Array>({start: controller => void (pending.controller = controller)})
        // A stream that errors goes out as a complete response; one of known length fails when cut short.
        let body: ReadableStream<Uint8Array> | null = frames
        if (frames && message.length !== undefined) {
          const fixed = new FixedLengthStream(message.length)
          frames.pipeTo(fixed.writable).catch(() => {})
          body = fixed.readable
        }
        // The body is as the developer's server encoded it, which its Content-Encoding says: send it as it is.
        pending.resolve(new Response(body, {status: message.status, headers: forwardedHeaders(message.headers), encodeBody: "manual"}))
        return
      }
      case "close": {
        const pending = this.pending.get(message.id)
        if (pending) {
          this.pending.delete(message.id)
          clearTimeout(pending.timer)
          if (pending.controller) pending.controller.error(new Error("closed"))
          else pending.resolve(text(502, message.reason ?? "The developer's computer could not answer"))
        }
        this.phoneSocket(message.id)?.close(closeCode(message.code), message.reason ?? "")
        return
      }
      case "ws-opened":
        return
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const phone = this.phoneId(ws)
    if (phone !== null) {
      const dev = this.devSocket()
      if (dev) send(dev, {type: "close", id: phone, code, reason})
      return
    }
    // The developer's computer went away: nothing it was answering can finish.
    if (this.devSocket()) return
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      if (pending.controller) pending.controller.error(new Error("disconnected"))
      else pending.resolve(text(502, "The developer's computer disconnected"))
      this.pending.delete(id)
    }
    this.closePhones(4012, "The developer's computer disconnected")
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws, 1011, "error")
  }

  private devSocket(): WebSocket | undefined {
    return this.openSockets("dev")[0]
  }

  private openSockets(tag?: string): WebSocket[] {
    return this.ctx.getWebSockets(tag).filter(ws => ws.readyState === WebSocket.OPEN)
  }

  private phoneSocket(id: number): WebSocket | undefined {
    return this.openSockets(`phone:${id}`)[0]
  }

  private phoneId(ws: WebSocket): number | null {
    const tag = this.ctx.getTags(ws).find(t => t.startsWith("phone:"))
    return tag ? Number(tag.slice(6)) : null
  }

  private closePhones(code: number, reason: string): void {
    for (const ws of this.openSockets()) {
      if (this.phoneId(ws) !== null) ws.close(code, reason)
    }
  }

  /** A stream id no request or phone socket uses. Random, since a hibernated tunnel forgets any counter. */
  private newId(): number {
    for (;;) {
      const id = crypto.getRandomValues(new Uint32Array(1))[0]!
      if (!this.pending.has(id) && !this.phoneSocket(id)) return id
    }
  }
}

function send(ws: WebSocket, message: RelayToDev): void {
  ws.send(JSON.stringify(message))
}

/** A close code a WebSocket may send: 1000, or 3000–4999. */
function closeCode(code: number | undefined): number {
  return code === 1000 || (code !== undefined && code >= 3000 && code <= 4999) ? code : 1000
}
