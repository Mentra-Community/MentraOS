/**
 * HTTP client for a workspace's managed miniapps and their settings, the JSON API Mentra Portal's Fleet screens call:
 *
 *   GET /api/portal/fleet/workspaces/:workspaceId/assignments                                — the managed miniapps
 *   GET /api/portal/fleet/workspaces/:workspaceId/assignments/:assignmentId/configuration    — declaration and values
 *   PUT /api/portal/fleet/workspaces/:workspaceId/assignments/:assignmentId/configuration    — {values, files}
 *   GET /api/portal/fleet/workspaces/:workspaceId/configuration-files/:sha256               — a saved file's bytes
 *   POST /api/portal/fleet/workspaces/:workspaceId/miniapp-forms/process                    — Process for a form setting
 *
 * Requests authenticate with "Authorization: Bearer <MENTRA_WORKSPACE_KEY>": a workspace key made under Integrations →
 * Keys, Read for reads and Read/Write for writes, by an Admin or Owner (a key never holds more than its creator's role,
 * and Fleet needs `fleet.read` and `miniapps.assign`). Core forwards them to Fleet as the member who created the key.
 * A PUT replaces every value (a key left out is cleared); a file value is `{name, type, size, sha256}` and its bytes
 * go in `files`, base64 by SHA-256, as the Portal sends them.
 */

import type { ConsoleMcpConfig } from "../config";
import { ApiRequestError } from "./errors";

export interface AssignmentConfiguration {
  assignmentId: string;
  declaration: unknown[] | null;
  reason?: "not_declared" | "unreadable";
  values: Record<string, unknown>;
  updatedAt: string | null;
}

export interface ProcessFormRequest {
  url: string;
  key: string;
  field?: string;
  document: { name: string; type: string; data: string };
  instructions?: string;
}

export interface SetConfigurationResult {
  assignmentId: string;
  values: Record<string, unknown>;
  revision: number;
  changed: boolean;
}

function describeStatus(status: number, what: string): string {
  switch (status) {
    case 401:
      return `unauthorized (401) ${what} — MENTRA_WORKSPACE_KEY was rejected (revoked, expired, another deployment, or its creator lost the role it needs)`;
    case 403:
      return `forbidden (403) ${what} — the key is Read only (writes need Read/Write), its creator is no longer an Admin or Owner, or it belongs to another workspace than MENTRA_WORKSPACE_ID`;
    case 404:
      return `not found (404) ${what} — wrong workspace or assignment id, or Fleet is not installed on this deployment`;
    default:
      return `HTTP ${status} ${what}`;
  }
}

export function createWorkspaceSettingsClient(config: ConsoleMcpConfig, fetchImpl: typeof fetch = fetch) {
  if (!config.workspaceKey || !config.workspaceId) {
    throw new Error("Workspace settings need MENTRA_WORKSPACE_KEY and MENTRA_WORKSPACE_ID.");
  }
  const base = `${config.coreUrl}/api/portal/fleet/workspaces/${encodeURIComponent(config.workspaceId)}`;
  const headers = { authorization: `Bearer ${config.workspaceKey}` };

  async function call<T>(method: string, path: string, what: string, body?: unknown): Promise<T> {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new ApiRequestError(`${describeStatus(res.status, what)}${text ? `: ${text.slice(0, 500)}` : ""}`, res.status, text);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiRequestError(`Invalid JSON response ${what}: ${text.slice(0, 200)}`, res.status, text);
    }
  }

  const assignment = (assignmentId: string) => `/assignments/${encodeURIComponent(assignmentId)}/configuration`;

  return {
    listAssignments: () => call<unknown>("GET", "/assignments", "listing the workspace's miniapps"),
    getConfiguration: (assignmentId: string) =>
      call<AssignmentConfiguration>("GET", assignment(assignmentId), `reading ${assignmentId}'s settings`),
    setConfiguration: (assignmentId: string, body: { values: Record<string, unknown>; files?: Record<string, string> }) =>
      call<SetConfigurationResult>("PUT", assignment(assignmentId), `saving ${assignmentId}'s settings`, body),
    /** A saved file's bytes, base64. */
    readFile: async (sha256: string) =>
      (await call<{ data: string }>("GET", `/configuration-files/${encodeURIComponent(sha256)}`, `reading file ${sha256}`)).data,
    /** Process: the miniapp's backend reads the document into a template; nothing is saved. */
    processForm: (body: ProcessFormRequest) => call<{ fields: unknown[]; tables: unknown[]; document?: { name: string; type: string; data: string } }>("POST", "/miniapp-forms/process", "processing the form", body),
  };
}
