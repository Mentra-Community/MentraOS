/**
 * Workspace settings tools: list a workspace's managed miniapps, and read and set each one's settings, without the
 * Portal. Registered only when MENTRA_WORKSPACE_KEY and MENTRA_WORKSPACE_ID are set.
 */

import { createHash } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConsoleMcpConfig } from "../config";
import { createWorkspaceSettingsClient } from "../http/workspace-settings-client";
import { textContent } from "./helpers";

/** A file setting as the Portal sends it: the value names the file by hash, and its bytes travel in `files`. */
export async function fileValue(path: string): Promise<{ value: { name: string; type: string; size: number; sha256: string }; base64: string }> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`No file at ${path}`);
  const bytes = Buffer.from(await file.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const type = file.type.split(";")[0] || "application/octet-stream";
  return { value: { name: basename(path), type, size: bytes.length, sha256 }, base64: bytes.toString("base64") };
}

export function registerWorkspaceSettingsTools(server: McpServer, config: ConsoleMcpConfig, fetchImpl: typeof fetch = fetch): void {
  const client = () => createWorkspaceSettingsClient(config, fetchImpl);

  server.registerTool(
    "workspace_miniapps_list",
    {
      description:
        "List the miniapps managed in the workspace (MENTRA_WORKSPACE_ID) with their assignment ids, as Mentra Portal's " +
        "Miniapps page shows them. Use an assignmentId with workspace_miniapp_settings_get/set.",
      inputSchema: {},
    },
    async () => textContent(await client().listAssignments()),
  );

  server.registerTool(
    "workspace_miniapp_settings_get",
    {
      description:
        "Read one managed miniapp's workspace settings: the settings it declares for the workspace (declaration) and the " +
        "values saved now.",
      inputSchema: { assignmentId: z.string().min(1).describe("From workspace_miniapps_list") },
    },
    async ({ assignmentId }) => textContent(await client().getConfiguration(assignmentId)),
  );

  server.registerTool(
    "workspace_miniapp_settings_set",
    {
      description:
        "Change one managed miniapp's workspace settings. `values` are merged into the saved values (a null clears a key) " +
        "unless replace: true. `files` maps a setting key to a local file path to attach, sent as the Portal sends it.",
      inputSchema: {
        assignmentId: z.string().min(1).describe("From workspace_miniapps_list"),
        values: z.record(z.string(), z.unknown()).optional().describe("Setting values by key"),
        files: z.record(z.string(), z.string()).optional().describe("Setting key -> absolute local file path"),
        replace: z.boolean().optional().describe("Replace every saved value instead of merging (keys left out are cleared)"),
      },
    },
    async ({ assignmentId, values = {}, files = {}, replace = false }) => {
      const api = client();
      const next: Record<string, unknown> = replace ? {} : { ...(await api.getConfiguration(assignmentId)).values };
      for (const [key, value] of Object.entries(values)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      const bytes: Record<string, string> = {};
      for (const [key, path] of Object.entries(files)) {
        const { value, base64 } = await fileValue(path);
        next[key] = value;
        bytes[value.sha256] = base64;
      }
      const body = Object.keys(bytes).length > 0 ? { values: next, files: bytes } : { values: next };
      return textContent(await api.setConfiguration(assignmentId, body));
    },
  );
}
