import {describe, expect, test} from "bun:test"

import {grantedAccessOf, mcpGrantScopes} from "./grants"

describe("an AI client's grant", () => {
  test("is Read, and Read/Write when the person ticked Write", () => {
    expect(mcpGrantScopes(false)).toBe("mcp read")
    expect(mcpGrantScopes(true)).toBe("mcp read write")
    expect(grantedAccessOf(mcpGrantScopes(false).split(" "))).toEqual({read: true, write: false})
    expect(grantedAccessOf(mcpGrantScopes(true).split(" "))).toEqual({read: true, write: true})
  })

  test("a per-miniapp grant reads as Read/Write with any write: scope, else Read, over every miniapp", () => {
    expect(grantedAccessOf(["mcp", "read:com.mentra.notes", "write:com.mentra.notes"])).toEqual({read: true, write: true})
    expect(grantedAccessOf(["mcp", "read:com.mentra.notes", "read:com.mentra.docs"])).toEqual({read: true, write: false})
    expect(grantedAccessOf(["mcp"])).toEqual({read: true, write: false})
  })

  test("no scope for the Mentra MCP grants nothing; an empty package name is no scope", () => {
    expect(grantedAccessOf([])).toEqual({read: false, write: false})
    expect(grantedAccessOf(["write:", "read:"])).toEqual({read: false, write: false})
  })
})
