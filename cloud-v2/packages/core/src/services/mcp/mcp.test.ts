import {describe, expect, spyOn, test} from "bun:test"
import {MiniappTokenUnavailableError} from "../miniapp-token.service"
import type {MiniappPostResult} from "../registry/miniapp-fetcher"
import {argumentProblem} from "./arguments"
import {callTool, resultOf, toMcpResult, type CallDependencies} from "./call"
import {catalogFrom, toolPrefix, type CatalogTool, type McpCaller} from "./catalog"
import {routedActionsOf, roleAtLeast} from "./declarations"
import * as limits from "./limits"
import {handleMcpMessage, MCP_PROTOCOL_VERSIONS} from "./server"

const notesManifest = {
  packageName: "com.mentra.notes",
  name: "Notes",
  configuration: [{key: "backendUrl", type: "url", default: "https://notes.mentra.example/"}],
  actions: [
    {
      id: "get_notes",
      description: "Retrieve the user's notes.",
      parameters: {type: "object", properties: {limit: {type: "number"}}},
      outputSchema: {type: "object", properties: {notes: {type: "array"}}},
      route: "/mcp/get_notes",
      access: "read",
    },
    {id: "set_transcription_enabled", description: "Switch transcription.", parameters: {type: "object", properties: {enabled: {type: "boolean"}}, required: ["enabled"]}},
    {id: "delete_note", description: "Delete a note.", route: "/mcp/delete_note"},
    {id: "admin_report", description: "Admins only.", route: "/mcp/admin_report", access: "read", role: "admin"},
  ],
}

const caller: McpCaller = {
  mentraUserId: "mu_1",
  tenantId: "mentra",
  clientId: "mcp_claude",
  grantId: "grant_1",
  granted: {read: new Set(["com.mentra.notes"]), write: new Set(["com.mentra.notes"])},
}

describe("declarations", () => {
  test("only actions with a route are tools; access defaults to write; role is kept", () => {
    const actions = routedActionsOf(notesManifest)
    expect(actions.map((action) => [action.id, action.access, action.role])).toEqual([
      ["get_notes", "read", null],
      ["delete_note", "write", null],
      ["admin_report", "read", "admin"],
    ])
    expect(actions[0]!.inputSchema).toEqual({
      type: "object",
      properties: {limit: {type: "number"}},
      required: [],
      additionalProperties: false,
    })
  })

  test("an action Core can't read is left out alone", () => {
    const actions = routedActionsOf({
      actions: [
        {id: "ok", description: "Fine.", route: "/ok", access: "read"},
        {id: "dots", description: "x", route: "/a/../b", access: "read"},
        {id: "query", description: "x", route: "/a?b=1", access: "read"},
        {id: "bad_access", description: "x", route: "/a", access: "admin"},
        {id: "bad_param", description: "x", route: "/a", parameters: {type: "object", properties: {n: {type: "integer"}}}},
        {id: "ok", description: "Duplicate.", route: "/again", access: "read"},
        "not an action",
      ],
    })
    expect(actions.map((action) => action.route)).toEqual(["/ok"])
  })

  test("roles compare least first", () => {
    expect(roleAtLeast("admin", "admin")).toBe(true)
    expect(roleAtLeast("owner", "admin")).toBe(true)
    expect(roleAtLeast("member", "admin")).toBe(false)
    expect(roleAtLeast(null, "member")).toBe(false)
  })
})

describe("arguments", () => {
  const schema = routedActionsOf({
    actions: [
      {
        id: "search",
        description: "Search.",
        route: "/s",
        parameters: {
          type: "object",
          properties: {
            query: {type: "string"},
            limit: {type: "number"},
            mode: {type: "string", enum: ["fast", "full"]},
            tags: {type: "array", items: {type: "string"}},
          },
          required: ["query"],
        },
      },
    ],
  })[0]!.inputSchema

  test("fitting arguments pass", () => {
    expect(argumentProblem(schema, {query: "milk", limit: 3, mode: "fast", tags: ["a"]})).toBeNull()
  })

  test.each([
    [{}, '"query" is required'],
    [{query: 1}, '"query" must be a string'],
    [{query: "x", limit: "3"}, '"limit" must be a number'],
    [{query: "x", mode: "slow"}, '"mode" must be one of "fast", "full"'],
    [{query: "x", tags: [1]}, '"tags" must be an array of strings'],
    [{query: "x", extra: true}, '"extra" is not a parameter of this tool'],
    [[], "arguments must be an object"],
  ])("%p is refused: %s", (args, message) => {
    expect(argumentProblem(schema, args)).toBe(message)
  })

  test("no arguments for a tool without parameters", () => {
    expect(argumentProblem(routedActionsOf({actions: [{id: "a", description: "x", route: "/a"}]})[0]!.inputSchema, undefined)).toBeNull()
  })
})

describe("catalog", () => {
  test("lists a granted Mentra miniapp's read and write tools without a role, named after the miniapp", () => {
    const tools = catalogFrom([{packageName: "com.mentra.notes", manifest: notesManifest}], new Set())
    expect(tools.map((tool) => [tool.name, tool.backendUrl])).toEqual([
      ["notes__get_notes", "https://notes.mentra.example"],
      ["notes__delete_note", "https://notes.mentra.example"],
    ])
  })

  test("a grant lists the tools its access allows: a grant made before write tools lists only the read ones", () => {
    const of = (read: string[], write: string[]) =>
      catalogFrom([{packageName: "com.mentra.notes", manifest: notesManifest}], new Set(), {read: new Set(read), write: new Set(write)}).map(
        (tool) => tool.name,
      )
    expect(of(["com.mentra.notes"], ["com.mentra.notes"])).toEqual(["notes__get_notes", "notes__delete_note"])
    expect(of(["com.mentra.notes"], [])).toEqual(["notes__get_notes"])
  })

  test("leaves out ungranted, third-party, workspace-assigned and backendless miniapps", () => {
    const thirdParty = {...notesManifest, packageName: "com.example.notes"}
    const noBackend = {...notesManifest, configuration: []}
    expect(catalogFrom([{packageName: "com.mentra.notes", manifest: notesManifest}], new Set(), {read: new Set(), write: new Set()})).toEqual([])
    expect(catalogFrom([{packageName: "com.example.notes", manifest: thirdParty}], new Set())).toEqual([])
    expect(catalogFrom([{packageName: "com.mentra.notes", manifest: notesManifest}], new Set(["com.mentra.notes"]))).toEqual([])
    expect(catalogFrom([{packageName: "com.mentra.docs", manifest: noBackend}], new Set())).toEqual([])
  })

  test("one package is read once, from its most recently reported URL", () => {
    const older = {...notesManifest, configuration: [{key: "backendUrl", type: "url", default: "https://old.mentra.example"}]}
    const tools = catalogFrom([
        {packageName: "com.mentra.notes", manifest: notesManifest},
        {packageName: "com.mentra.notes", manifest: older},
      ],
      new Set(),
    )
    expect([...new Set(tools.map((tool) => tool.backendUrl))]).toEqual(["https://notes.mentra.example"])
  })

  test("tool prefixes", () => {
    expect(toolPrefix("com.mentra.notes")).toBe("notes")
    expect(toolPrefix("com.acme.field-docs")).toBe("com_acme_field-docs")
  })
})

const tool: CatalogTool = catalogFrom([{packageName: "com.mentra.notes", manifest: notesManifest}], new Set())[0]!
const answered = (status: number, body: unknown, retryAfter: number | null = null): MiniappPostResult => ({
  kind: "answered",
  status,
  body: typeof body === "string" ? body : JSON.stringify(body),
  retryAfter,
})

describe("results", () => {
  test("a result object is text and structured content", () => {
    expect(toMcpResult(resultOf(tool, answered(200, {result: {notes: []}})).result)).toEqual({
      content: [{type: "text", text: '{"notes":[]}'}],
      structuredContent: {notes: []},
    })
  })

  test.each([
    [{kind: "unreachable", reason: "timeout"} as MiniappPostResult, "backend_unavailable: Notes didn't answer. Try again later."],
    [answered(503, "down"), "backend_unavailable: Notes failed to answer. Try again later."],
    [answered(429, "", 12), "rate_limited: Notes is receiving too many calls. Try again after 12 seconds."],
    [answered(403, {error: {code: "forbidden", message: "Not yours."}}), "not_permitted: Not yours."],
    [answered(400, {error: {code: "note_not_found", message: "No such note."}}), "note_not_found: No such note."],
    [answered(200, {error: "Search is off."}), "miniapp_error: Search is off."],
    [answered(200, "<html>"), "backend_unavailable: Notes answered something Mentra couldn't read."],
    [{kind: "unreachable", reason: "too_large"} as MiniappPostResult, "result_too_large: Notes's answer is larger than 1 MB. Ask for less, for example a smaller limit."],
    [answered(200, {result: "x".repeat(1024 * 1024)}), "result_too_large: Notes's answer is larger than 1 MB. Ask for less, for example a smaller limit."],
  ])("%#: %s", (answer, text) => {
    expect(toMcpResult(resultOf(tool, answer).result)).toEqual({content: [{type: "text", text}], isError: true})
  })
})

describe("calls", () => {
  const deps = (post: CallDependencies["post"], mint?: CallDependencies["mint"]): CallDependencies => ({
    mint: mint ?? (async () => ({token: "a.b.c", expiresAt: 0})),
    post,
    now: () => 1_000,
  })

  test("posts the arguments to the route with a token naming the AI client and the tool's scope", async () => {
    const rate = spyOn(limits, "withinCallRate").mockResolvedValue(true)
    const minted: unknown[] = []
    const posted: unknown[] = []
    const result = await callTool(
      caller,
      tool,
      {limit: 2},
      deps(
        async (url, options) => {
          posted.push({url, ...options})
          return answered(200, {result: {notes: [{id: "n1"}]}})
        },
        async (args) => {
          minted.push(args)
          return {token: "a.b.c", expiresAt: 0}
        },
      ),
    )
    rate.mockRestore()
    expect(result.isError).toBeUndefined()
    expect(minted).toEqual([
      {mentraUserId: "mu_1", tenantId: "mentra", packageName: "com.mentra.notes", client: {clientId: "mcp:mcp_claude", ttlSec: 120, scope: "read"}},
    ])
    expect(posted).toEqual([{url: "https://notes.mentra.example/mcp/get_notes", bearer: "a.b.c", json: '{"limit":2}', timeoutMs: 30_000}])
  })

  test("a write tool's token carries the write scope too", async () => {
    const rate = spyOn(limits, "withinCallRate").mockResolvedValue(true)
    const writeTool = catalogFrom([{packageName: "com.mentra.notes", manifest: notesManifest}], new Set()).find(
      (entry) => entry.action.id === "delete_note",
    )!
    const minted: Array<{client?: {scope?: string}}> = []
    await callTool(
      caller,
      writeTool,
      {},
      deps(
        async () => answered(200, {result: {deleted: true}}),
        async (args) => {
          minted.push(args)
          return {token: "a.b.c", expiresAt: 0}
        },
      ),
    )
    rate.mockRestore()
    expect(minted[0]!.client!.scope).toBe("read write")
  })

  test("bad arguments never reach the backend", async () => {
    let posted = false
    const result = await callTool(caller, tool, {limit: "2"}, deps(async () => ((posted = true), answered(200, {result: 1}))))
    expect(posted).toBe(false)
    expect(result.content[0]!.text).toBe('invalid_arguments: "limit" must be a number')
  })

  test("past the minute's allowance, or five at once, the call is refused", async () => {
    const rate = spyOn(limits, "withinCallRate").mockResolvedValue(false)
    expect((await callTool(caller, tool, {}, deps(async () => answered(200, {result: 1})))).content[0]!.text).toStartWith("rate_limited:")
    rate.mockResolvedValue(true)
    const releases = Array.from({length: 5}, () => limits.takeCallSlot(caller.grantId, tool.packageName))
    expect((await callTool(caller, tool, {}, deps(async () => answered(200, {result: 1})))).content[0]!.text).toStartWith("rate_limited:")
    for (const release of releases) release?.()
    expect((await callTool(caller, tool, {}, deps(async () => answered(200, {result: 1})))).isError).toBeUndefined()
    rate.mockRestore()
  })

  test("a token Core can't mint is backend_unavailable, and the slot is released", async () => {
    const rate = spyOn(limits, "withinCallRate").mockResolvedValue(true)
    const result = await callTool(
      caller,
      tool,
      {},
      deps(
        async () => answered(200, {result: 1}),
        async () => {
          throw new MiniappTokenUnavailableError("features_unavailable")
        },
      ),
    )
    rate.mockRestore()
    expect(result.content[0]!.text).toStartWith("backend_unavailable:")
    const release = limits.takeCallSlot(caller.grantId, tool.packageName)
    expect(release).not.toBeNull()
    release?.()
  })
})

describe("messages", () => {
  const serverDeps = {
    catalog: async () => [tool],
    call: async () => ({content: [{type: "text" as const, text: "ok"}]}),
  }

  test("initialize answers the client's version when Core speaks it, else the latest", async () => {
    const asked = await handleMcpMessage(caller, {jsonrpc: "2.0", id: 1, method: "initialize", params: {protocolVersion: "2025-06-18"}}, serverDeps)
    expect((asked?.result as {protocolVersion: string}).protocolVersion).toBe("2025-06-18")
    const unknown = await handleMcpMessage(caller, {jsonrpc: "2.0", id: 2, method: "initialize", params: {protocolVersion: "2099-01-01"}}, serverDeps)
    expect((unknown?.result as {protocolVersion: string}).protocolVersion).toBe(MCP_PROTOCOL_VERSIONS[0])
  })

  test("tools/list lists read-only tools with their schemas", async () => {
    const answer = await handleMcpMessage(caller, {jsonrpc: "2.0", id: 3, method: "tools/list"}, serverDeps)
    expect(answer?.result).toEqual({
      tools: [
        {
          name: "notes__get_notes",
          title: "Notes: get notes",
          description: "Retrieve the user's notes.",
          inputSchema: {type: "object", properties: {limit: {type: "number"}}, required: [], additionalProperties: false},
          outputSchema: {type: "object", properties: {notes: {type: "array"}}},
          annotations: {readOnlyHint: true, openWorldHint: false},
        },
      ],
    })
  })

  test("tools/call runs a listed tool and refuses any other", async () => {
    const ok = await handleMcpMessage(caller, {jsonrpc: "2.0", id: 4, method: "tools/call", params: {name: "notes__get_notes", arguments: {}}}, serverDeps)
    expect(ok?.result).toEqual({content: [{type: "text", text: "ok"}]})
    const unknown = await handleMcpMessage(caller, {jsonrpc: "2.0", id: 5, method: "tools/call", params: {name: "docs__list_reports"}}, serverDeps)
    expect(unknown?.error?.code).toBe(-32602)
  })

  test("notifications get no answer; unknown methods and malformed messages are errors", async () => {
    expect(await handleMcpMessage(caller, {jsonrpc: "2.0", method: "notifications/initialized"}, serverDeps)).toBeNull()
    expect((await handleMcpMessage(caller, {jsonrpc: "2.0", id: 6, method: "resources/list"}, serverDeps))?.error?.code).toBe(-32601)
    expect((await handleMcpMessage(caller, [{jsonrpc: "2.0", id: 7, method: "ping"}], serverDeps))?.error?.code).toBe(-32600)
    expect((await handleMcpMessage(caller, {jsonrpc: "2.0", id: 8, method: "ping"}, serverDeps))?.result).toEqual({})
  })
})
