/**
 * @fileoverview A Mentra MCP tool call (design: design_docs/platform/mentra-mcp/spec.md, "Auth end to end" and
 * "Rate limits and failure"): Core checks the arguments and the limits, mints the person's miniapp token for the
 * package with the AI client as its `client_id` (`mcp:<client ID>`, or `key:<credentialId>` for a workspace key) and
 * the `scope` the tool needs, posts the arguments to the action's route on the miniapp's backend through the
 * registry's guarded fetcher, and answers the backend's `{result}` or `{error: {code, message}}` as an MCP tool result.
 *
 * The token names the workspace the tool names (`catalog.ts`), with the person's role there: the workspace that
 * assigns the package, for a key only the key's own. A tool that names none mints a token that names no workspace,
 * and nothing is looked up: the catalog has already decided, by the same rule as the phone's token.
 *
 * Failures are tool errors (`isError: true`) whose text starts with a code the model can act on:
 * `invalid_arguments`, `rate_limited`, `backend_unavailable` (no answer, a 5xx, a timeout, an answer that isn't
 * one), `not_permitted` (the backend refused the person), `result_too_large`, or the backend's own error code.
 * Core never retries: a call that timed out may have happened.
 *
 * Every call is logged with the person, client, package, tool, outcome and duration.
 */

import {createLogger} from "@mentra/cloud-shared"
import {mintMiniappTokenFor, MiniappTokenUnavailableError} from "../miniapp-token.service"
import {postToMiniappBackend, type MiniappFetcherConfig, type MiniappPostResult} from "../registry/miniapp-fetcher"
import {argumentProblem} from "./arguments"
import type {CatalogTool, McpCaller} from "./catalog"
import {takeCallSlot, withinCallRate} from "./limits"

const logger = createLogger("core").child({service: "mcp-call"})

/** How long Core waits for a backend. */
export const MCP_CALL_TIMEOUT_MS = 30_000
/** The largest answer a backend may give, in bytes. */
export const MCP_RESULT_MAX_BYTES = 1024 * 1024
/** The `scope` a call's token carries: what its tool needs, so a backend serving it to the phone too can check it. */
const scopeFor = (tool: CatalogTool) => (tool.action.access === "write" ? "read write" : "read")
/** The miniapp token a call carries lives just past the call. */
const CALL_TOKEN_TTL_SEC = 120

export interface McpToolResult {
  content: Array<{type: "text"; text: string}>
  structuredContent?: Record<string, unknown>
  isError?: true
}

/**
 * A call's result, whoever asked: the backend's `result`, or a failure with a code a caller can act on. The MCP
 * answers it as a tool result ({@link toMcpResult}); the REST face as JSON (`api/tools/tools.api.ts`).
 */
export type ToolOutcome = {ok: true; value: unknown} | {ok: false; code: string; message: string}

export interface CallDependencies {
  mint: typeof mintMiniappTokenFor
  post: (url: string, options: {bearer: string; json: string; timeoutMs: number}, config?: MiniappFetcherConfig) => Promise<MiniappPostResult>
  now: () => number
}

const defaults: CallDependencies = {
  mint: (args) => mintMiniappTokenFor(args),
  post: (url, options, config) => postToMiniappBackend(url, options, config),
  now: () => Date.now(),
}

const TOO_LARGE = (tool: CatalogTool) => `${tool.miniappName}'s answer is larger than 1 MB. Ask for less, for example a smaller limit.`

function failure(code: string, message: string): ToolOutcome {
  return {ok: false, code, message}
}

/** A call's result as an MCP tool result: failures are tool errors whose text starts with their code. */
export function toMcpResult(outcome: ToolOutcome): McpToolResult {
  if (!outcome.ok) return {content: [{type: "text", text: `${outcome.code}: ${outcome.message}`}], isError: true}
  const value = outcome.value
  return {
    content: [{type: "text", text: JSON.stringify(value) ?? "null"}],
    // Structured content is an object; an action whose result is one also offers it in that form.
    ...(isRecord(value) ? {structuredContent: value} : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The backend's error, when its body is `{error: {code?, message}}` or `{error: "message"}`. */
function backendError(body: unknown): {code: string; message: string} | null {
  const error = isRecord(body) ? body.error : undefined
  if (typeof error === "string" && error.trim()) return {code: "miniapp_error", message: error.trim().slice(0, 500)}
  if (!isRecord(error)) return null
  const message = typeof error.message === "string" && error.message.trim() ? error.message.trim().slice(0, 500) : "The miniapp refused the call."
  const code = typeof error.code === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(error.code) ? error.code : "miniapp_error"
  return {code, message}
}

/** The call's result for a backend's answer, and the outcome logged. */
export function resultOf(tool: CatalogTool, answer: MiniappPostResult): {result: ToolOutcome; outcome: string} {
  if (answer.kind === "unreachable" && answer.reason === "too_large") {
    return {result: failure("result_too_large", TOO_LARGE(tool)), outcome: "too_large"}
  }
  if (answer.kind === "unreachable") {
    return {result: failure("backend_unavailable", `${tool.miniappName} didn't answer. Try again later.`), outcome: `unreachable:${answer.reason}`}
  }
  if (answer.status === 429) {
    const wait = answer.retryAfter ? ` Try again after ${answer.retryAfter} seconds.` : " Try again later."
    return {result: failure("rate_limited", `${tool.miniappName} is receiving too many calls.${wait}`), outcome: "backend_429"}
  }
  if (answer.status >= 500) {
    return {result: failure("backend_unavailable", `${tool.miniappName} failed to answer. Try again later.`), outcome: `backend_${answer.status}`}
  }
  if (Buffer.byteLength(answer.body) > MCP_RESULT_MAX_BYTES) {
    return {result: failure("result_too_large", TOO_LARGE(tool)), outcome: "too_large"}
  }
  let body: unknown
  try {
    body = JSON.parse(answer.body)
  } catch {
    body = undefined
  }
  const error = backendError(body)
  if (answer.status === 401 || answer.status === 403) {
    return {result: failure("not_permitted", error?.message ?? `${tool.miniappName} refused this person's call.`), outcome: `backend_${answer.status}`}
  }
  if (error) return {result: failure(error.code, error.message), outcome: `backend_error:${error.code}`}
  if (answer.status !== 200 || !isRecord(body) || !("result" in body)) {
    return {result: failure("backend_unavailable", `${tool.miniappName} answered something Mentra couldn't read.`), outcome: `bad_answer_${answer.status}`}
  }
  return {result: {ok: true, value: body.result}, outcome: "ok"}
}

/** Call a tool for an MCP caller: {@link runTool}, answered as an MCP tool result. */
export async function callTool(caller: McpCaller, tool: CatalogTool, args: unknown, deps: CallDependencies = defaults): Promise<McpToolResult> {
  return toMcpResult(await runTool(caller, tool, args, deps))
}

/** Call a tool for a caller. Never throws for anything the backend does. */
export async function runTool(
  caller: McpCaller,
  tool: CatalogTool,
  args: unknown,
  deps: CallDependencies = defaults,
): Promise<ToolOutcome> {
  const started = deps.now()
  const log = (outcome: string) =>
    logger.info(
      {
        mentraUserId: caller.mentraUserId,
        clientId: caller.clientId,
        packageName: tool.packageName,
        tool: tool.action.id,
        outcome,
        durationMs: deps.now() - started,
      },
      "mcp tool call",
    )

  const problem = argumentProblem(tool.action.inputSchema, args)
  if (problem) {
    log("invalid_arguments")
    return failure("invalid_arguments", problem)
  }
  if (!(await withinCallRate(caller.grantId, tool.packageName, started))) {
    log("rate_limited")
    return failure("rate_limited", `Too many calls to ${tool.miniappName} this minute. Wait a minute and try again.`)
  }
  const release = takeCallSlot(caller.grantId, tool.packageName)
  if (!release) {
    log("rate_limited")
    return failure("rate_limited", `Too many calls to ${tool.miniappName} at once. Wait for one to finish.`)
  }
  try {
    let token: string
    try {
      ;({token} = await deps.mint({
        mentraUserId: caller.mentraUserId,
        tenantId: caller.tenantId,
        packageName: tool.packageName,
        // The workspace the catalog chose for this tool (for a key, only ever the key's own), or explicitly none.
        ...(tool.workspace
          ? {assigningWorkspaceId: tool.workspace.workspaceId, assigningWorkspaceRole: tool.workspace.role}
          : {assigningWorkspaceId: null}),
        client: {clientId: caller.workspace ? caller.clientId : `mcp:${caller.clientId}`, ttlSec: CALL_TOKEN_TTL_SEC, scope: scopeFor(tool)},
      }))
    } catch (error) {
      if (!(error instanceof MiniappTokenUnavailableError)) throw error
      log("token_unavailable")
      return failure("backend_unavailable", "Mentra couldn't authorize the call just now. Try again.")
    }
    const answer = await deps.post(`${tool.backendUrl}${tool.action.route}`, {
      bearer: token,
      json: JSON.stringify(args ?? {}),
      timeoutMs: MCP_CALL_TIMEOUT_MS,
    })
    const {result, outcome} = resultOf(tool, answer)
    log(outcome)
    return result
  } finally {
    release()
  }
}
