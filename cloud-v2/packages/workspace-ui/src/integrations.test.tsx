import { describe, expect, test } from "bun:test";
import type { CredentialView } from "@mentra/workspace-contract";
import { integrationKeys, IntegrationsScreen } from "./components/integrations-panel";
import { CREDENTIALS, detailFor, offlineApi, renderSeeded, TOKEN, WORKSPACE_ID } from "./test-fixtures";

const URLS = { mcpUrl: "https://mcp.mentra.test/mcp", toolsUrl: "https://mcp.mentra.test/api/tools" };

const TOOLS_KEY: CredentialView = {
  ...CREDENTIALS[0]!,
  credentialId: "cred_it",
  name: "Reports export",
  display: "msk_prod_…wxyz",
  scopes: ["tools.read"],
  packageNames: [],
};

function render(role: Parameters<typeof detailFor>[0], secret?: { status: "shown"; name: string; token: string }) {
  const { api, requests } = offlineApi();
  const markup = renderSeeded(
    api,
    { detail: detailFor(role), credentials: [...CREDENTIALS, TOOLS_KEY] },
    <IntegrationsScreen api={api} workspaceId={WORKSPACE_ID} urls={URLS} {...(secret ? { initialSecret: secret } : {})} />,
  );
  return { markup, requests };
}

describe("integrations panel", () => {
  test("everyone sees how to add the MCP to their own AI client", () => {
    const { markup, requests } = render("member");
    expect(markup).toContain("https://mcp.mentra.test/mcp");
    expect(markup).toContain("Claude");
    expect(markup).toContain("ChatGPT");
    expect(markup).toContain("Connected apps");
    expect(markup).toContain("Workspace keys are available to developers, admins and owners.");
    expect(requests).toEqual([]);
  });

  test("whoever may create keys sees only the keys that can call tools, and the REST and MCP usage", () => {
    const { markup } = render("admin");
    expect(markup).toContain("Reports export");
    expect(markup).not.toContain("CI publisher");
    expect(markup).toContain("Create key");
    expect(markup).toContain("https://mcp.mentra.test/api/tools/documentation/export_reports");
    expect(markup).toContain("Authorization: Bearer");
  });

  test("a new key's token is shown once, in the dialog", () => {
    expect(render("admin", { status: "shown", name: "Reports export", token: TOKEN }).markup).toContain(TOKEN);
    expect(render("admin").markup).not.toContain(TOKEN);
  });

  test("integrationKeys keeps keys holding tools.read", () => {
    expect(integrationKeys([...CREDENTIALS, TOOLS_KEY]).map((key) => key.credentialId)).toEqual(["cred_it"]);
  });
});
