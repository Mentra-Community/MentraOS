import {expect, test} from "bun:test"
import {mkdirSync, mkdtempSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"

import {ScreenServer} from "./host"

test("serves the screen folder's files and nothing outside it, however the path is spelled", async () => {
  const base = mkdtempSync(join(tmpdir(), "harness-root-"))
  mkdirSync(join(base, "ui", "assets"), {recursive: true})
  mkdirSync(join(base, "ui-private"))
  writeFileSync(join(base, "ui", "index.html"), "<p>page</p>")
  writeFileSync(join(base, "ui", "assets", "Property 1=Twitch.svg"), "<svg/>")
  writeFileSync(join(base, "ui", "..notes.txt"), "inside")
  writeFileSync(join(base, "ui-private", "secret.txt"), "secret")
  writeFileSync(join(base, "secret.txt"), "secret")
  const server = new ScreenServer(join(base, "ui"))
  const status = async (path: string) => (await fetch(`${server.origin}${path}`)).status
  try {
    expect(await status("/")).toBe(200)
    expect(await status("/assets/Property%201=Twitch.svg")).toBe(200)
    // A name that only starts with two dots is a file of the folder's.
    expect(await status("/..notes.txt")).toBe(200)
    // A folder beside it whose name starts the same, and its parent.
    expect(await status("/..%2fui-private/secret.txt")).toBe(404)
    expect(await status("/..%2Fsecret.txt")).toBe(404)
    expect(await status("/assets/..%2f..%2fsecret.txt")).toBe(404)
    expect(await status("/%2e%2e%2fui-private%2fsecret.txt")).toBe(404)
  } finally {
    server.close()
  }
})
