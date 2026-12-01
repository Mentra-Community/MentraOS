import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { applyCopy, clientFor, planCopy, type Side } from "../src/settings-copy";

/** Two fake Cores, one workspace each: the saved values, the stored files, and the last PUT. */
const workbook = Buffer.from("dvi workbook");
const sha = createHash("sha256").update(workbook).digest("hex");
const file = { name: "dvi.xlsx", type: "application/vnd.ms-excel", size: workbook.length, sha256: sha };
const workspaces: Record<string, { values: Record<string, unknown>; files: Record<string, string>; put?: any }> = {
  ws_src: { values: { modes: [{ name: "DVI", photos: "auto", form: { file, fields: [], tables: [] } }], defaultMode: "DVI" }, files: { [sha]: workbook.toString("base64") } },
  ws_dst: { values: { defaultMode: "manual" }, files: {} },
};
const core = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const [, workspaceId, ...rest] = new URL(request.url).pathname.replace("/api/portal/fleet/workspaces", "").split("/");
    const ws = workspaces[workspaceId];
    const path = rest.join("/");
    if (path === "assignments")
      return Response.json({ assignments: [{ assignmentId: `asg_${workspaceId}`, url: "https://miniapps.example.com/docs/", packageName: "com.mentra.documentation", status: "active" }] });
    if (path.startsWith("configuration-files/")) return Response.json({ data: ws.files[rest[1]] });
    if (request.method === "PUT") {
      ws.put = await request.json();
      ws.values = ws.put.values;
      return Response.json({ assignmentId: rest[1], values: ws.values, revision: 2, changed: true });
    }
    return Response.json({ assignmentId: rest[1], declaration: [], values: ws.values, updatedAt: null });
  },
});
afterAll(() => core.stop(true));

const env = {
  MENTRA_DEV_WORKSPACE_KEY: "msk_dev",
  MENTRA_STAGING_WORKSPACE_KEY: "msk_stg",
  MENTRA_DEV_CORE_URL: `http://127.0.0.1:${core.port}`,
  MENTRA_STAGING_CORE_URL: `http://127.0.0.1:${core.port}`,
};
const from: Side = { env: "dev", workspaceId: "ws_src" };
const to: Side = { env: "staging", workspaceId: "ws_dst" };

test("copies the source's values with the files the target lacks, after showing the diff", async () => {
  const plan = await planCopy({
    packageName: "com.mentra.documentation",
    from: { side: from, client: clientFor(from, env) },
    to: { side: to, client: clientFor(to, env) },
  });
  expect(plan.diff).toContain('-  "defaultMode": "manual"');
  expect(plan.diff).toContain('+  "defaultMode": "DVI"');
  expect(Object.keys(plan.files)).toEqual([sha]);
  await applyCopy(clientFor(to, env), plan);
  expect(workspaces.ws_dst.put).toEqual({ values: workspaces.ws_src.values, files: { [sha]: workbook.toString("base64") } });
  // Copied again, nothing differs.
  const again = await planCopy({
    packageName: "com.mentra.documentation",
    from: { side: from, client: clientFor(from, env) },
    to: { side: to, client: clientFor(to, env) },
  });
  expect(again.diff).toBe("");
});

test("names the missing key variable", () => {
  expect(() => clientFor(to, {})).toThrow("MENTRA_STAGING_WORKSPACE_KEY");
});
