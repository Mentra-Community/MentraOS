import { describe, expect, test } from "bun:test";
import type { CredentialView } from "@mentra/workspace-contract";
import { renderToStaticMarkup } from "react-dom/server";
import { ClientSteps, integrationKeys, IntegrationsScreen } from "./components/integrations-panel";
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

const WRITE_KEY: CredentialView = { ...TOOLS_KEY, credentialId: "cred_sync", name: "Sync", scopes: ["tools.read", "tools.write"] };

describe("integrations panel", () => {
  test("everyone sees the server URL and a tab per AI client, Claude's steps first", () => {
    const { markup, requests } = render("member");
    expect(markup).toContain("https://mcp.mentra.test/mcp");
    expect(markup).toContain('role="tablist"');
    for (const client of ["Claude", "ChatGPT", "Other MCP client"]) expect(markup).toContain(`>${client}</button>`);
    expect(markup).toContain("Add custom connector");
    expect(markup).not.toContain("Developer mode");
    expect(markup).toContain("Connected apps");
    expect(markup).not.toContain("notes");
    expect(markup).toContain("Developers, admins and owners can create workspace keys.");
    expect(requests).toEqual([]);
  });

  test("each client's tab has its own steps", () => {
    expect(renderToStaticMarkup(<ClientSteps mcpUrl={URLS.mcpUrl} initialClient="ChatGPT" />)).toContain("Developer mode");
    expect(renderToStaticMarkup(<ClientSteps mcpUrl={URLS.mcpUrl} initialClient="Other MCP client" />)).toContain(
      "claude mcp add --transport http mentra https://mcp.mentra.test/mcp",
    );
  });

  test("whoever may create keys sees the keys that can call tools, what each may do, and how to use one", () => {
    const { api } = offlineApi();
    const markup = renderSeeded(
      api,
      { detail: detailFor("admin"), credentials: [...CREDENTIALS, TOOLS_KEY, WRITE_KEY] },
      <IntegrationsScreen api={api} workspaceId={WORKSPACE_ID} urls={URLS} />,
    );
    expect(markup).toContain("Reports export");
    expect(markup).toContain("Sync");
    expect(markup).not.toContain("CI publisher");
    expect(markup).toContain(">Read</td>");
    expect(markup).toContain(">Read and change</td>");
    expect(markup).toContain("Can make changes");
    expect(markup).toContain("Create key");
    expect(markup).toContain("curl https://mcp.mentra.test/api/tools");
    expect(markup).toContain("https://mcp.mentra.test/api/tools/&lt;miniapp&gt;/&lt;tool&gt;");
    expect(markup).not.toContain("instead of signing in");
  });

  test("a new key's token is shown once, in the dialog", () => {
    expect(render("admin", { status: "shown", name: "Reports export", token: TOKEN }).markup).toContain(TOKEN);
    expect(render("admin").markup).not.toContain(TOKEN);
  });

  test("integrationKeys keeps keys that can call tools", () => {
    expect(integrationKeys([...CREDENTIALS, TOOLS_KEY, WRITE_KEY]).map((key) => key.credentialId)).toEqual(["cred_it", "cred_sync"]);
  });
});
