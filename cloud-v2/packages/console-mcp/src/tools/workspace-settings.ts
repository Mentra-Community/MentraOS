/**
 * Workspace settings tools: list a workspace's managed miniapps, read and set each one's settings, and press Process
 * for a form setting, without the Portal. Registered only when MENTRA_WORKSPACE_KEY and MENTRA_WORKSPACE_ID are set.
 *
 * A form template is a setting's value like any other: get it, change it, set it. `settings_get` adds the template
 * format's JSON Schema when the miniapp declares a form setting.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FORM_TEMPLATE_JSON_SCHEMA } from "@mentra/cloud-protocol/miniapp-configuration-types";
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

type Declared = { key: string; type: string; fields?: { key: string; type: string }[] };

/** Whether a declaration has a form setting, at the top level or as a list's field. */
function declaresForm(declaration: unknown[] | null): boolean {
  return (declaration ?? []).some((entry) => {
    const declared = entry as Declared;
    return declared.type === "form" || (declared.fields ?? []).some((field) => field.type === "form");
  });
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
        "values saved now. A form setting's value is a form template; formTemplateSchema describes it when one is declared.",
      inputSchema: { assignmentId: z.string().min(1).describe("From workspace_miniapps_list") },
    },
    async ({ assignmentId }) => {
      const configuration = await client().getConfiguration(assignmentId);
      return textContent(declaresForm(configuration.declaration) ? { ...configuration, formTemplateSchema: FORM_TEMPLATE_JSON_SCHEMA } : configuration);
    },
  );

  server.registerTool(
    "workspace_miniapp_settings_set",
    {
      description:
        "Change one managed miniapp's workspace settings. `values` are merged into the saved values (a null clears a key) " +
        "unless replace: true. `files` maps a setting key to a local file path to attach, sent as the Portal sends it. " +
        "`attach` sends the bytes of local files that values name by SHA-256 elsewhere, such as a form template's `file` " +
        "from workspace_miniapp_form_process: a value naming a file the workspace hasn't stored is refused.",
      inputSchema: {
        assignmentId: z.string().min(1).describe("From workspace_miniapps_list"),
        values: z.record(z.string(), z.unknown()).optional().describe("Setting values by key"),
        files: z.record(z.string(), z.string()).optional().describe("Setting key -> absolute local file path"),
        attach: z.array(z.string()).optional().describe("Absolute local file paths whose bytes the values name"),
        replace: z.boolean().optional().describe("Replace every saved value instead of merging (keys left out are cleared)"),
      },
    },
    async ({ assignmentId, values = {}, files = {}, attach = [], replace = false }) => {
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
      for (const path of attach) {
        const { value, base64 } = await fileValue(path);
        bytes[value.sha256] = base64;
      }
      const body = Object.keys(bytes).length > 0 ? { values: next, files: bytes } : { values: next };
      return textContent(await api.setConfiguration(assignmentId, body));
    },
  );

  server.registerTool(
    "workspace_miniapp_form_process",
    {
      description:
        "Press Process for a form setting: the miniapp's backend reads the source document (with the instructions for " +
        "its AI) into a form template's fields and tables. It saves nothing: it answers the whole template (fields, " +
        "tables, the document as `file`, instructions) to show, change and save with workspace_miniapp_settings_set, " +
        "passing the document's path in `attach` when it is a new one. When the backend prepared a document to fill " +
        "instead (a flat PDF made fillable), `file` names that one and `documentPath` is a local copy to attach. " +
        "Without `document`, the saved template's document " +
        "is used; without `instructions`, its instructions.",
      inputSchema: {
        assignmentId: z.string().min(1).describe("From workspace_miniapps_list"),
        key: z.string().min(1).describe("The form setting's key, or the key of the list it is a field of"),
        field: z.string().min(1).optional().describe("For a list: the form field's key"),
        item: z.number().int().min(0).optional().describe("For a list: the item whose saved template to start from"),
        document: z.string().optional().describe("Absolute local path of a new source document (PDF or Excel)"),
        instructions: z.string().optional().describe("Instructions for the AI; replaces the saved ones"),
      },
    },
    async ({ assignmentId, key, field, item, document, instructions }) => {
      const api = client();
      const [assignments, configuration] = await Promise.all([
        api.listAssignments() as Promise<{ assignments?: { assignmentId: string; url: string }[] }>,
        api.getConfiguration(assignmentId),
      ]);
      const url = assignments.assignments?.find((entry) => entry.assignmentId === assignmentId)?.url;
      if (!url) throw new Error(`No managed miniapp ${assignmentId} in this workspace.`);
      const value = configuration.values[key];
      const saved = (field === undefined ? value : Array.isArray(value) && item !== undefined ? (value[item] as Record<string, unknown> | undefined)?.[field] : undefined) as
        | { file?: { name: string; type: string; size: number; sha256: string }; instructions?: string }
        | undefined;
      const picked = document ? await fileValue(document) : null;
      const file = picked?.value ?? saved?.file;
      if (!file) throw new Error("Give a document: this setting has no saved one to process.");
      const data = picked?.base64 ?? (await api.readFile(file.sha256));
      const said = instructions ?? saved?.instructions;
      const processed = await api.processForm({
        url,
        key,
        ...(field !== undefined ? { field } : {}),
        document: { name: file.name, type: file.type, data },
        ...(said ? { instructions: said } : {}),
      });
      const { document: prepared, ...template } = processed;
      if (!prepared) return textContent({ ...template, file, ...(said ? { instructions: said } : {}) });
      // The document the backend prepared replaces the one sent: kept locally for settings_set's attach.
      const documentPath = join(mkdtempSync(join(tmpdir(), "mentra-form-")), basename(prepared.name));
      writeFileSync(documentPath, Buffer.from(prepared.data, "base64"));
      const kept = (await fileValue(documentPath)).value;
      return textContent({ ...template, file: { ...kept, type: prepared.type || kept.type }, ...(said ? { instructions: said } : {}), documentPath });
    },
  );
}
