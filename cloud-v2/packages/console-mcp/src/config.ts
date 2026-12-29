/**
 * Environment configuration for the mentra-console MCP server (Cloud V2).
 *
 * The server talks to one Cloud V2 core deployment, selected by
 * MENTRA_CORE_URL (explicit base URL) or MENTRA_ENV (prod | staging | dev).
 * Report tools require MENTRA_ADMIN_TOKEN: an operator key with the incident
 * read scope (organization.incidents.read), either a mak_ key created in the
 * admin portal under Operator keys or an msk_ admin key whose
 * api-key@<keyId>.local address is on CLOUD_CORE_ADMIN_EMAILS. Operator keys
 * belong to one Core deployment (organization): a key created on prod will not
 * authenticate against staging or dev.
 *
 * Workspace settings tools require MENTRA_WORKSPACE_KEY and MENTRA_WORKSPACE_ID:
 * a workspace key (msk_) created by a workspace Admin or Owner in Mentra
 * Portal under Integrations → Keys (Read to read settings, Write to change
 * them), and the ID of the workspace it was created in. The key acts as the
 * member who created it, never beyond their current role.
 */

export const CORE_URLS: Record<string, string> = {
  prod: "https://core.mentraglass.com",
  staging: "https://core.staging.us-west-2.mentraglass.com",
  dev: "https://core.dev.us-west-2.mentraglass.com",
};

export type CapabilityGroup = "reports" | "workspaceSettings";

export interface ConsoleMcpConfig {
  coreUrl: string;
  adminToken?: string;
  workspaceKey?: string;
  workspaceId?: string;
  capabilities: Record<CapabilityGroup, boolean>;
}

const CAPABILITY_ENV: Record<CapabilityGroup, string> = {
  reports: "MENTRA_ADMIN_TOKEN",
  workspaceSettings: "MENTRA_WORKSPACE_KEY and MENTRA_WORKSPACE_ID",
};

export function loadConfig(env: Record<string, string | undefined> = process.env): ConsoleMcpConfig {
  const envName = env.MENTRA_ENV?.trim().toLowerCase();
  if (envName && !CORE_URLS[envName]) {
    throw new Error(
      `Unknown MENTRA_ENV "${envName}" — expected one of: ${Object.keys(CORE_URLS).join(", ")}`,
    );
  }

  const coreUrl = (env.MENTRA_CORE_URL?.trim() || CORE_URLS[envName || "prod"]).replace(/\/+$/, "");
  const adminToken = env.MENTRA_ADMIN_TOKEN?.trim() || undefined;
  const workspaceKey = env.MENTRA_WORKSPACE_KEY?.trim() || undefined;
  const workspaceId = env.MENTRA_WORKSPACE_ID?.trim() || undefined;

  return {
    coreUrl,
    adminToken,
    workspaceKey,
    workspaceId,
    capabilities: {
      reports: Boolean(adminToken),
      workspaceSettings: Boolean(workspaceKey && workspaceId),
    },
  };
}

export function requireCapability(config: ConsoleMcpConfig, group: CapabilityGroup): void {
  if (!config.capabilities[group]) {
    throw new Error(
      `Capability "${group}" is not configured. Set ${CAPABILITY_ENV[group]} in the MCP server environment.`,
    );
  }
}
