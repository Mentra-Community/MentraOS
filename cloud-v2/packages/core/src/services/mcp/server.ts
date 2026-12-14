/**
 * @fileoverview The Mentra MCP's messages (design: design_docs/platform/mentra-mcp/spec.md): one JSON-RPC message in,
 * its answer out, for a caller Core has already authenticated. The HTTP endpoint (`api/mcp/mcp.api.ts`) carries them.
 *
 * Core keeps no MCP session: each request is answered from the caller and Core's state at that moment, and every
 * answer is a single JSON response. So `initialize` advertises tools without `listChanged`: a client sees a change
 * in the person's miniapps or grant at its next `tools/list`.
 *
 *   initialize                  the protocol version the client asked for when Core speaks it, else Core's latest
 *   ping                        {}
 *   tools/list                  the caller's tools (`catalog.ts`)
 *   tools/call {name, arguments} the tool's result (`call.ts`); an unknown tool is a JSON-RPC error
 *   notifications/*             no answer
 */

import {callTool, type McpToolResult} from "./call"
import {catalogFor, type CatalogTool, type McpCaller} from "./catalog"

/** The protocol versions Core speaks, latest first. */
export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const

const SERVER_INFO = {name: "mentra", title: "Mentra", version: "1.0.0"}
const INSTRUCTIONS =
  "Tools of the Mentra miniapps this person uses with their Mentra glasses and the Mentra App, such as their notes and transcripts. Each tool's name starts with its miniapp."

type JsonRpcId = string | number

export interface JsonRpcResponse {
  jsonrpc: "2.0"
  id: JsonRpcId | null
  result?: unknown
  error?: {code: number; message: string}
}

export interface McpServerDependencies {
  catalog: (caller: McpCaller) => Promise<CatalogTool[]>
  call: (caller: McpCaller, tool: CatalogTool, args: unknown) => Promise<McpToolResult>
}

const defaults: McpServerDependencies = {catalog: catalogFor, call: (caller, tool, args) => callTool(caller, tool, args)}

const errorResponse = (id: JsonRpcId | null, code: number, message: string): JsonRpcResponse => ({jsonrpc: "2.0", id, error: {code, message}})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A tool as `tools/list` lists it. */
export function listedTool(tool: CatalogTool) {
  return {
    name: tool.name,
    title: `${tool.miniappName}: ${tool.action.id.replace(/_/g, " ")}`,
    description: tool.action.description,
    inputSchema: tool.action.inputSchema,
    ...(tool.action.outputSchema ? {outputSchema: tool.action.outputSchema} : {}),
    annotations: {readOnlyHint: tool.action.access === "read", openWorldHint: false},
  }
}

/**
 * Answer one message. Null for a notification or a response, which get no answer. A batch (an array) is refused:
 * the protocol versions Core speaks have none.
 */
export async function handleMcpMessage(
  caller: McpCaller,
  message: unknown,
  deps: McpServerDependencies = defaults,
): Promise<JsonRpcResponse | null> {
  if (!isRecord(message) || message.jsonrpc !== "2.0") return errorResponse(null, -32600, "Invalid Request")
  const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null
  if (typeof message.method !== "string") {
    // A client's answer to a request of Core's: Core sends none, so there is nothing to do.
    return id !== null && ("result" in message || "error" in message) ? null : errorResponse(id, -32600, "Invalid Request")
  }
  if (id === null) return null
  const params = isRecord(message.params) ? message.params : {}
  switch (message.method) {
    case "initialize": {
      const asked = params.protocolVersion
      const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? (asked as string) : MCP_PROTOCOL_VERSIONS[0]
      return {
        jsonrpc: "2.0",
        id,
        result: {protocolVersion, capabilities: {tools: {listChanged: false}}, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS},
      }
    }
    case "ping":
      return {jsonrpc: "2.0", id, result: {}}
    case "tools/list": {
      const tools = await deps.catalog(caller)
      return {jsonrpc: "2.0", id, result: {tools: tools.map(listedTool)}}
    }
    case "tools/call": {
      if (typeof params.name !== "string") return errorResponse(id, -32602, "tools/call needs a tool name")
      const tool = (await deps.catalog(caller)).find((entry) => entry.name === params.name)
      if (!tool) return errorResponse(id, -32602, `Unknown tool: ${params.name.slice(0, 100)}. Call tools/list for this person's tools.`)
      return {jsonrpc: "2.0", id, result: await deps.call(caller, tool, params.arguments)}
    }
    default:
      return errorResponse(id, -32601, `Method not found: ${message.method.slice(0, 100)}`)
  }
}
