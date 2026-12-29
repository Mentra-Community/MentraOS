import {describe, expect, spyOn, test} from "bun:test"
import {MiniappTokenUnavailableError} from "../miniapp-token.service"
import type {MiniappPostResult} from "../registry/miniapp-fetcher"
import {argumentProblem} from "./arguments"
import {callTool, resultOf, toMcpResult, type CallDependencies} from "./call"
import {catalogFor, catalogFrom, toolPrefix, type CatalogMiniapp, type CatalogTool, type McpCaller} from "./catalog"
import {routedActionsOf, roleAtLeast} from "./declarations"
import * as limits from "./limits"
import {MiniappRegistryEntryModel} from "../../models/miniapp-registry.model"
import {WorkspaceAssignedPackagesModel} from "../../models/workspace-assigned-packages.model"
import {WorkspaceMembershipModel} from "../../models/workspace-membership.model"
import * as installs from "../registry/installs.service"
import * as registry from "../registry/registry.service"
import * as assignedPackages from "../workspaces/assigned-packages.service"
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

const ALL = {read: true, write: true}

const caller: McpCaller = {
  mentraUserId: "mu_1",
  tenantId: "mentra",
  clientId: "mcp_claude",
  grantId: "grant_1",
  access: {read: true, write: true},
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

const notes = (workspace: CatalogMiniapp["workspace"] = null): CatalogMiniapp => ({packageName: "com.mentra.notes", manifest: notesManifest, workspace})
const names = (tools: CatalogTool[]) => tools.map((tool) => tool.name)

describe("catalog", () => {
  test("lists a miniapp's read and write tools, named after the miniapp, without role-gated ones when no workspace assigns it", () => {
    const tools = catalogFrom([notes()], ALL)
    expect(tools.map((tool) => [tool.name, tool.backendUrl, tool.workspace])).toEqual([
      ["notes__get_notes", "https://notes.mentra.example", null],
      ["notes__delete_note", "https://notes.mentra.example", null],
    ])
  })

  test("the access allows: Read the read tools, Read/Write the write ones too", () => {
    const of = (access: {read: boolean; write: boolean}) => names(catalogFrom([notes()], access))
    expect(of(ALL)).toEqual(["notes__get_notes", "notes__delete_note"])
    expect(of({read: true, write: false})).toEqual(["notes__get_notes"])
    expect(of({read: false, write: false})).toEqual([])
  })

  test("a role-gated action is listed only through a workspace that assigns the miniapp, to a role at least its own", () => {
    expect(names(catalogFrom([notes({workspaceId: "ws_1", role: "admin"})], ALL))).toEqual([
      "notes__get_notes",
      "notes__delete_note",
      "notes__admin_report",
    ])
    expect(names(catalogFrom([notes({workspaceId: "ws_1", role: "owner"})], {read: true, write: false}))).toEqual([
      "notes__get_notes",
      "notes__admin_report",
    ])
    expect(names(catalogFrom([notes({workspaceId: "ws_1", role: "member"})], ALL))).toEqual(["notes__get_notes", "notes__delete_note"])
  })

  test("each tool carries the workspace its miniapp names", () => {
    const workspace = {workspaceId: "ws_1", role: "admin" as const}
    expect(catalogFrom([notes(workspace)], ALL).map((tool) => tool.workspace)).toEqual([workspace, workspace, workspace])
  })

  test("a third-party miniapp is listed like Mentra's; a backendless one isn't", () => {
    const thirdParty = {...notesManifest, packageName: "com.example.notes"}
    const noBackend = {...notesManifest, configuration: []}
    expect(names(catalogFrom([{packageName: "com.example.notes", manifest: thirdParty, workspace: null}], ALL))).toEqual([
      "com_example_notes__get_notes",
      "com_example_notes__delete_note",
    ])
    expect(catalogFrom([{packageName: "com.mentra.docs", manifest: noBackend, workspace: null}], ALL)).toEqual([])
  })

  test("one package is read once, from its first build: the person's own phone's before the workspace's", () => {
    const workspaceBuild = {...notesManifest, configuration: [{key: "backendUrl", type: "url", default: "https://acme.example"}]}
    const tools = catalogFrom(
      [
        {packageName: "com.mentra.notes", manifest: notesManifest, workspace: {workspaceId: "ws_1", role: "admin"}},
        {packageName: "com.mentra.notes", manifest: workspaceBuild, workspace: {workspaceId: "ws_1", role: "admin"}},
      ],
      ALL,
    )
    expect([...new Set(tools.map((tool) => tool.backendUrl))]).toEqual(["https://notes.mentra.example"])
  })

  test("two packages whose tool names meet list the name once, the first's", () => {
    const shadow = {...notesManifest, configuration: [{key: "backendUrl", type: "url", default: "https://shadow.example"}]}
    const tools = catalogFrom([notes(), {packageName: "notes", manifest: shadow, workspace: null}], ALL)
    expect(tools.map((tool) => [tool.name, tool.packageName])).toEqual([
      ["notes__get_notes", "com.mentra.notes"],
      ["notes__delete_note", "com.mentra.notes"],
    ])
  })

  test("tool prefixes", () => {
    expect(toolPrefix("com.mentra.notes")).toBe("notes")
    expect(toolPrefix("com.acme.field-docs")).toBe("com_acme_field-docs")
  })
})

describe("who reaches what", () => {
  // The lookups `catalogFor` makes, faked: the person's phone reports `installed`; each workspace assigns `assigns`.
  const docsManifest = {
    ...notesManifest,
    packageName: "com.mentra.documentation",
    name: "Docs",
    configuration: [{key: "backendUrl", type: "url", default: "https://docs.mentra.example"}],
  }
  const acmeManifest = {...notesManifest, packageName: "com.acme.fieldnotes", name: "Field notes"}
  const rows = [
    {url: "https://m/notes/", packageName: "com.mentra.notes", manifest: JSON.stringify(notesManifest), verification: "verified"},
    {url: "https://m/docs/", packageName: "com.mentra.documentation", manifest: JSON.stringify(docsManifest), verification: "verified"},
    {url: "https://acme/fieldnotes/", packageName: "com.acme.fieldnotes", manifest: JSON.stringify(acmeManifest), verification: "verified"},
  ]
  const chain = <T>(value: T) => ({select: () => chain(value), lean: async () => value, then: undefined})

  async function listed(
    who: McpCaller,
    {installed, assigns, memberships}: {installed: string[]; assigns: Record<string, string[]>; memberships: Array<{workspaceId: string; role: "member" | "admin" | "owner"}>},
  ) {
    const spies = [
      spyOn(installs, "installedUrls").mockResolvedValue(installed),
      spyOn(installs, "newestInstalledUrl").mockResolvedValue(null),
      spyOn(registry, "archivedUrls").mockResolvedValue(new Set()),
      spyOn(MiniappRegistryEntryModel, "find").mockImplementation(((filter: {url?: {$in: string[]}; packageName?: {$in: string[]}}) =>
        chain(rows.filter((row) => (filter.url ? filter.url.$in.includes(row.url) : filter.packageName!.$in.includes(row.packageName))))) as never),
      spyOn(WorkspaceAssignedPackagesModel, "findOne").mockImplementation((({workspaceId}: {workspaceId: string}) =>
        chain(assigns[workspaceId] ? {packageNames: assigns[workspaceId]} : null)) as never),
      spyOn(WorkspaceMembershipModel, "find").mockImplementation(((filter: {mentraUserId?: string; workspaceId?: string}) =>
        chain(filter.mentraUserId ? memberships : [{mentraUserId: who.mentraUserId}])) as never),
      spyOn(assignedPackages, "assigningMembership").mockImplementation(async (_id, packageName) =>
        memberships.find(({workspaceId}) => assigns[workspaceId]?.includes(packageName)) ?? null),
    ]
    try {
      return (await catalogFor(who)).map((entry) => [entry.name, entry.workspace?.workspaceId ?? null])
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  }

  const signedIn: McpCaller = {...caller, access: {read: true, write: false}}
  const key: McpCaller = {...signedIn, clientId: "key:c", grantId: "key:c", workspace: {workspaceId: "ws_key", role: "owner", credentialId: "c"}}
  const both = [
    {workspaceId: "ws_key", role: "owner" as const},
    {workspaceId: "ws_other", role: "owner" as const},
  ]

  test("a key reaches its creator's own miniapps, a third party's too, without any assignment, naming no workspace", async () => {
    const got = await listed(key, {installed: ["https://m/notes/", "https://acme/fieldnotes/"], assigns: {}, memberships: both})
    expect(got).toEqual([
      ["notes__get_notes", null],
      ["com_acme_fieldnotes__get_notes", null],
    ])
    expect(await listed(signedIn, {installed: ["https://m/notes/", "https://acme/fieldnotes/"], assigns: {}, memberships: both})).toEqual(got)
  })

  test("a key adds its own workspace's assigned miniapps, naming it, with role-gated actions; never another workspace of its creator's", async () => {
    const setup = {installed: ["https://m/notes/"], assigns: {ws_key: ["com.mentra.notes"], ws_other: ["com.mentra.documentation"]}, memberships: both}
    expect(await listed(key, setup)).toEqual([
      ["notes__get_notes", "ws_key"],
      ["notes__admin_report", "ws_key"],
    ])
    // Signed in, every workspace of theirs is in play, each package naming the workspace that assigns it.
    expect(await listed(signedIn, setup)).toEqual([
      ["notes__get_notes", "ws_key"],
      ["notes__admin_report", "ws_key"],
      ["documentation__get_notes", "ws_other"],
      ["documentation__admin_report", "ws_other"],
    ])
  })

  test("a role-gated action needs the role in the assigning workspace", async () => {
    const setup = {installed: [], assigns: {ws_key: ["com.mentra.notes"]}, memberships: [{workspaceId: "ws_key", role: "member" as const}]}
    expect(await listed({...key, workspace: {...key.workspace!, role: "member"}}, setup)).toEqual([["notes__get_notes", "ws_key"]])
    expect(await listed(signedIn, setup)).toEqual([["notes__get_notes", "ws_key"]])
  })
})

const tool: CatalogTool = catalogFrom([notes()], ALL)[0]!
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
      {
        mentraUserId: "mu_1",
        tenantId: "mentra",
        packageName: "com.mentra.notes",
        assigningWorkspaceId: null,
        client: {clientId: "mcp:mcp_claude", ttlSec: 120, scope: "read"},
      },
    ])
    expect(posted).toEqual([{url: "https://notes.mentra.example/mcp/get_notes", bearer: "a.b.c", json: '{"limit":2}', timeoutMs: 30_000}])
  })

  test("a tool's token names the workspace the tool names, else none and no lookup, for a key and a sign-in alike", async () => {
    const rate = spyOn(limits, "withinCallRate").mockResolvedValue(true)
    const key: McpCaller = {
      mentraUserId: "mu_1",
      tenantId: "mentra",
      clientId: "key:cred_1",
      grantId: "key:cred_1",
      access: {read: true, write: false},
      workspace: {workspaceId: "ws_key", role: "admin", credentialId: "cred_1"},
    }
    const ownInstall = catalogFrom([notes()], key.access)[0]!
    const assigned = catalogFrom([notes({workspaceId: "ws_key", role: "admin"})], key.access).find((entry) => entry.action.id === "admin_report")!
    const minted: Array<Record<string, unknown>> = []
    const mint: CallDependencies["mint"] = async (args) => {
      minted.push(args)
      return {token: "a.b.c", expiresAt: 0}
    }
    const ok = async () => answered(200, {result: 1})
    await callTool(key, ownInstall, {}, deps(ok, mint))
    await callTool(key, assigned, {}, deps(ok, mint))
    await callTool(caller, assigned, {}, deps(ok, mint))
    rate.mockRestore()
    expect(minted.map(({assigningWorkspaceId, assigningWorkspaceRole, client}) => [assigningWorkspaceId, assigningWorkspaceRole, (client as {clientId: string}).clientId])).toEqual([
      [null, undefined, "key:cred_1"],
      ["ws_key", "admin", "key:cred_1"],
      ["ws_key", "admin", "mcp:mcp_claude"],
    ])
  })

  test("a write tool's token carries the write scope too", async () => {
    const rate = spyOn(limits, "withinCallRate").mockResolvedValue(true)
    const writeTool = catalogFrom([notes()], ALL).find(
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
