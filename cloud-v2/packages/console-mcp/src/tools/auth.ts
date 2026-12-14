import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ConsoleMcpConfig } from "../config";
import { createAdminReportsClient } from "../http/admin-reports-client";
import { textContent } from "./helpers";

export function registerAuthTools(server: McpServer, config: ConsoleMcpConfig): void {
  server.registerTool(
    "console_auth_status",
    {
      description:
        "Report the configured Cloud V2 core URL and capability groups (no secrets). " +
        "Pass verify: true to also call /api/admin/me and list the organization capabilities the token holds.",
      inputSchema: {
        verify: z.boolean().optional().describe("Also verify the token against /api/admin/me"),
      },
    },
    async ({ verify }) => {
      const status: Record<string, unknown> = {
        coreUrl: config.coreUrl,
        capabilities: config.capabilities,
        hints: {
          reports:
            "Set MENTRA_ADMIN_TOKEN: an operator key with the organization.incidents.read scope (mak_..., or an " +
            "allowlisted msk_... admin key). Operator keys belong to one Core deployment — match MENTRA_CORE_URL/MENTRA_ENV.",
          workspaceSettings:
            "Set MENTRA_WORKSPACE_KEY (a workspace key created in Mentra Portal > Keys with \"Can read and change miniapp " +
            "settings\") and MENTRA_WORKSPACE_ID (the workspace it belongs to), on the same deployment as MENTRA_ENV.",
        },
      };

      if (verify && config.capabilities.reports) {
        try {
          const me = await createAdminReportsClient(config).me();
          status.verified = { user: me.user, credential: me.credential, capabilities: me.organization.capabilities };
        } catch (error) {
          status.verified = { error: error instanceof Error ? error.message : String(error) };
        }
      } else if (verify) {
        status.verified = { error: "MENTRA_ADMIN_TOKEN not set — nothing to verify" };
      }

      return textContent(status);
    },
  );
}
