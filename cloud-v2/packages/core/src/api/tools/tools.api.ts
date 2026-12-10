/**
 * @fileoverview The Mentra MCP's REST face (design: design_docs/platform/mentra-mcp/spec.md, open question 1): the
 * same tools, for a company's IT system or a script that speaks HTTP rather than MCP. A workspace key is the bearer:
 * Read lists and calls read tools, Write write tools too, as far as its creator's role allows
 * (`services/mcp/workspace-key.ts`). The tools, the checks, the token the backend gets and
 * the limits are the MCP's: a call goes through the same `runTool`.
 *
 *   GET  /api/tools                     {tools: [{miniapp, tool, name, miniappName, miniappIconUrl, description, access, inputSchema, outputSchema, path}]}
 *   POST /api/tools/:miniapp/:tool      the tool's arguments as a JSON object (or no body) →
 *                                       200 {result} | {error: {code, message}}
 *
 * `:miniapp` is the tool name's prefix (`documentation` for `com.mentra.documentation`) and `:tool` the action's id.
 * Failures answer the MCP's codes with a status: 400 `invalid_arguments`, 403 `not_permitted`, 429 `rate_limited`,
 * 502 `backend_unavailable` and `result_too_large`, 422 for the miniapp's own error code, 404 `not_found` for a tool
 * the key isn't listed. Without a key that can call tools, 401. Every response is `no-store`.
 */

import type {UnassignedToolsMiniappView, WorkspaceToolView} from "@mentra/workspace-contract"
import {Hono, type Context} from "hono"
import {bodyLimit} from "hono/body-limit"

import {runTool, type ToolOutcome} from "../../services/mcp/call"
import {catalogFor, type CatalogTool, type McpCaller} from "../../services/mcp/catalog"
import {workspaceKeyCaller} from "../../services/mcp/workspace-key"
import {isCredentialToken} from "../../services/workspaces/credential.service"
import {bearerToken} from "../../services/signin/principal.service"
import type {AppEnv} from "../../types/hono.types"

/** Arguments are small: files never come inline. The MCP's limit. */
const TOOLS_BODY_LIMIT_BYTES = 256 * 1024

const STATUS_BY_CODE: Record<string, 400 | 403 | 429 | 502> = {
  invalid_arguments: 400,
  not_permitted: 403,
  rate_limited: 429,
  backend_unavailable: 502,
  result_too_large: 502,
}

type Handler = (c: Context<AppEnv>, caller: McpCaller) => Promise<Response>

/** Answers 401 unless the bearer is a workspace key that can call tools. */
function withKey(handler: Handler) {
  return async (c: Context<AppEnv>) => {
    c.header("cache-control", "no-store")
    const token = bearerToken(c.req.header("authorization"))
    const caller = token && isCredentialToken(token) ? await workspaceKeyCaller(token) : null
    if (!caller) {
      c.header("www-authenticate", 'Bearer error="invalid_token"')
      return c.json({error: {code: "unauthorized", message: "Send a workspace key as the bearer token."}}, 401)
    }
    return handler(c, caller)
  }
}

/** A tool as the REST face lists it, and as Portal's Integrations shows it (`GET /api/workspaces/:id/tools`). */
export function listed(tool: CatalogTool): WorkspaceToolView {
  const [miniapp = tool.name] = tool.name.split("__")
  return {
    miniapp,
    tool: tool.action.id,
    name: tool.name,
    miniappName: tool.miniappName,
    miniappIconUrl: tool.miniappIconUrl,
    description: tool.action.description,
    access: tool.action.access,
    inputSchema: tool.action.inputSchema as unknown as Record<string, unknown>,
    ...(tool.action.outputSchema ? {outputSchema: tool.action.outputSchema} : {}),
    path: `/api/tools/${miniapp}/${tool.action.id}`,
  }
}

/**
 * Tools no key reaches, per miniapp, as Portal's Integrations shows them greyed (`GET /api/workspaces/:id/tools`'s
 * `unassigned`): each miniapp once, in order, with its tools' names, what each does and whether it makes changes.
 */
export function unassignedListed(tools: CatalogTool[]): UnassignedToolsMiniappView[] {
  const byPackage = new Map<string, UnassignedToolsMiniappView>()
  for (const tool of tools) {
    const {miniapp, tool: id, name, description, access} = listed(tool)
    let entry = byPackage.get(tool.packageName)
    if (!entry) {
      entry = {miniapp, packageName: tool.packageName, miniappName: tool.miniappName, miniappIconUrl: tool.miniappIconUrl, tools: []}
      byPackage.set(tool.packageName, entry)
    }
    entry.tools.push({tool: id, name, description, access})
  }
  return [...byPackage.values()]
}

function answer(c: Context<AppEnv>, outcome: ToolOutcome) {
  if (outcome.ok) return c.json({result: outcome.value})
  return c.json({error: {code: outcome.code, message: outcome.message}}, STATUS_BY_CODE[outcome.code] ?? 422)
}

export function createToolsApi(): Hono<AppEnv> {
  const app = new Hono<AppEnv>()
  app.get(
    "/",
    withKey(async (c, caller) => c.json({tools: (await catalogFor(caller)).map(listed)})),
  )
  app.post(
    "/:miniapp/:tool",
    bodyLimit({
      maxSize: TOOLS_BODY_LIMIT_BYTES,
      onError: (c) => c.json({error: {code: "invalid_arguments", message: "The arguments are larger than 256 KB."}}, 413),
    }),
    withKey(async (c, caller) => {
      const name = `${c.req.param("miniapp")}__${c.req.param("tool")}`
      const tool = (await catalogFor(caller)).find((entry) => entry.name === name)
      if (!tool) return c.json({error: {code: "not_found", message: "No such tool for this key. GET /api/tools lists its tools."}}, 404)
      const text = await c.req.text()
      let args: unknown = {}
      if (text.trim()) {
        try {
          args = JSON.parse(text)
        } catch {
          return c.json({error: {code: "invalid_arguments", message: "The body must be a JSON object of the tool's arguments."}}, 400)
        }
      }
      return answer(c, await runTool(caller, tool, args))
    }),
  )
  return app
}
