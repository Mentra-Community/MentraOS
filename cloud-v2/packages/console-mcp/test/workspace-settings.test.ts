import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config";
import { createMcpServer } from "../src/server";

/** A fake Core: the saved values of one assignment, and every request it received. */
const seen: { method: string; path: string; authorization: string | null; body: any }[] = [];
let saved: Record<string, unknown> = { mode: "auto", note: "keep" };
const core = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const text = await request.text();
    seen.push({ method: request.method, path: url.pathname, authorization: request.headers.get("authorization"), body: text ? JSON.parse(text) : null });
    if (url.pathname === "/api/portal/fleet/workspaces/ws_1/assignments") return Response.json({ items: [{ assignmentId: "asg_1" }] });
    if (url.pathname === "/api/portal/fleet/workspaces/ws_1/assignments/asg_1/configuration") {
      if (request.method === "PUT") {
        saved = JSON.parse(text).values;
        return Response.json({ assignmentId: "asg_1", values: saved, revision: 2, changed: true });
      }
      return Response.json({ assignmentId: "asg_1", declaration: [], values: saved, updatedAt: null });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
});
afterAll(() => core.stop(true));

async function connect(env: Record<string, string>) {
  const server = createMcpServer(loadConfig({ MENTRA_CORE_URL: `http://127.0.0.1:${core.port}`, ...env }));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

const KEY = { MENTRA_WORKSPACE_KEY: "msk_local_test.key", MENTRA_WORKSPACE_ID: "ws_1" };

describe("workspace settings tools", () => {
  test("are registered only with a workspace key and workspace", async () => {
    const without = await connect({});
    expect((await without.listTools()).tools.map((tool) => tool.name)).toEqual(["console_auth_status"]);
    const withKey = await connect(KEY);
    expect((await withKey.listTools()).tools.map((tool) => tool.name).sort()).toEqual(
      ["console_auth_status", "workspace_miniapp_settings_get", "workspace_miniapp_settings_set", "workspace_miniapps_list"].sort(),
    );
  });

  test("set merges into the saved values and attaches a local file as the Portal does, with the key as bearer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "console-mcp-"));
    const path = join(dir, "form.pdf");
    writeFileSync(path, "%PDF-1.4 test");
    const client = await connect(KEY);
    seen.length = 0;

    const result = await client.callTool({
      name: "workspace_miniapp_settings_set",
      arguments: { assignmentId: "asg_1", values: { mode: "dvi", note: null }, files: { form: path } },
    });

    expect(result.isError).toBeFalsy();
    const sha256 = createHash("sha256").update("%PDF-1.4 test").digest("hex");
    expect(seen.map((r) => r.method)).toEqual(["GET", "PUT"]);
    expect(seen.every((r) => r.authorization === "Bearer msk_local_test.key")).toBe(true);
    expect(seen[1]!.body).toEqual({
      values: { mode: "dvi", form: { name: "form.pdf", type: "application/pdf", size: 13, sha256 } },
      files: { [sha256]: Buffer.from("%PDF-1.4 test").toString("base64") },
    });
  });
});
