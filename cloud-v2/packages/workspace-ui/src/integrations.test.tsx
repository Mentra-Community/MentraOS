import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { CredentialView, WorkspaceToolView } from "@mentra/workspace-contract";
import { renderToStaticMarkup } from "react-dom/server";
import {
  claudeInstallLink,
  ClientSteps,
  connectorName,
  curlFor,
  INTEGRATIONS_TABS,
  IntegrationsScreen,
  MiniappIcon,
  toolsSummary,
  ToolsList,
  type IntegrationsTab,
} from "./components/integrations-panel";
import { byText, cleanup, click, find, findAll, render as mount, setupDom, teardownDom } from "./test-dom";
import { CREDENTIALS, detailFor, offlineApi, renderSeeded, TOKEN, WORKSPACE_ID } from "./test-fixtures";

const URLS = { mcpUrl: "https://mcp.mentra.test/mcp", toolsUrl: "https://mcp.mentra.test/api/tools" };

const TOOLS_KEY: CredentialView = {
  ...CREDENTIALS[0]!,
  credentialId: "cred_it",
  name: "Reports export",
  display: "msk_prod_…wxyz",
  scopes: ["read"],
};

function render(role: Parameters<typeof detailFor>[0], tab: IntegrationsTab, secret?: { status: "shown"; name: string; token: string }) {
  const { api, requests } = offlineApi();
  const markup = renderSeeded(
    api,
    { detail: detailFor(role), credentials: [...CREDENTIALS, TOOLS_KEY] },
    <IntegrationsScreen api={api} workspaceId={WORKSPACE_ID} urls={URLS} tab={tab} {...(secret ? { initialSecret: secret } : {})} />,
  );
  return { markup, requests };
}

const GET_REPORT: WorkspaceToolView = {
  miniapp: "reports",
  tool: "get_report",
  name: "reports__get_report",
  miniappName: "Reports",
  miniappIconUrl: "https://miniapps.mentra.test/com.example.reports/icon.png",
  description: "One report, by its id.",
  access: "read",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "The report's id." } }, required: ["id"] },
  outputSchema: { type: "object", properties: { title: { type: "string" } } },
  path: "/api/tools/reports/get_report",
};
const DELETE_REPORT: WorkspaceToolView = {
  miniapp: "reports",
  tool: "delete_report",
  name: "reports__delete_report",
  miniappName: "Reports",
  miniappIconUrl: "https://miniapps.mentra.test/com.example.reports/icon.png",
  description: "Delete a report.",
  access: "write",
  inputSchema: { type: "object", properties: {} },
  path: "/api/tools/reports/delete_report",
};

const WRITE_KEY: CredentialView = { ...TOOLS_KEY, credentialId: "cred_sync", name: "Sync", scopes: ["read", "write"] };

describe("integrations panel", () => {
  test("each tab shows its own part, in the header's order", () => {
    expect(INTEGRATIONS_TABS.map((tab) => tab.label)).toEqual(["Connect AI client", "Keys", "Available tools"]);
    const connect = render("admin", "connect").markup;
    expect(connect).toContain(">Connect an AI client<");
    expect(connect).not.toContain(">Keys<");
    expect(connect).not.toContain(">Tools<");
    const keys = render("admin", "keys").markup;
    expect(keys).toContain(">Keys<");
    expect(keys).not.toContain("https://mcp.mentra.test/mcp");
    const tools = render("admin", "tools").markup;
    expect(tools).toContain(">Tools<");
    expect(tools).not.toContain(">Keys<");
  });

  test("everyone sees the server URL and a tab per AI client, Claude's steps first", () => {
    const { markup, requests } = render("member", "connect");
    expect(markup).toContain("https://mcp.mentra.test/mcp");
    expect(markup).toContain('role="tablist"');
    for (const client of ["Claude", "ChatGPT", "Other MCP client"]) expect(markup).toContain(`>${client}</button>`);
    expect(markup).toContain(">Add to Claude");
    expect(markup).toContain(
      'href="https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Mentra&amp;connectorUrl=https%3A%2F%2Fmcp.mentra.test%2Fmcp"',
    );
    expect(markup).not.toContain("Add custom MCP server");
    expect(markup).not.toContain("pick the miniapps");
    expect(markup).not.toContain("Connected apps");
    expect(markup).not.toContain("notes");
    expect(requests).toEqual([]);
    expect(render("member", "keys").markup).toContain("Developers, admins and owners can create workspace keys.");
    expect(markup).not.toContain("use a workspace key for those");
  });

  test("Add to Claude names the connector for its environment and encodes the URL", () => {
    expect(connectorName("https://mcp.mentraglass.com/")).toBe("Mentra");
    expect(connectorName("https://mcp.staging.mentraglass.com/")).toBe("Mentra [Staging]");
    expect(connectorName("https://mcp.dev.mentraglass.com/")).toBe("Mentra [Dev]");
    expect(connectorName("not a url")).toBe("Mentra");
    expect(claudeInstallLink("https://mcp.dev.mentraglass.com/")).toBe(
      "https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Mentra%20%5BDev%5D&connectorUrl=https%3A%2F%2Fmcp.dev.mentraglass.com%2F",
    );
  });

  test("each client's tab has its own steps", () => {
    const chatgpt = renderToStaticMarkup(<ClientSteps mcpUrl={URLS.mcpUrl} initialClient="ChatGPT" />);
    expect(chatgpt).toContain("Add custom MCP server");
    expect(chatgpt).toContain('href="https://chatgpt.com/plugins"');
    expect(chatgpt).toContain(">Open ChatGPT Plugins");
    expect(chatgpt).not.toContain("Copy server URL");
    expect(chatgpt).not.toContain("Enterprise");
    expect(chatgpt).not.toContain("Developer mode");
    expect(renderToStaticMarkup(<ClientSteps mcpUrl={URLS.mcpUrl} initialClient="Other MCP client" />)).toContain(
      "claude mcp add --transport http mentra https://mcp.mentra.test/mcp",
    );
  });

  test("whoever may create keys sees every key, Read or Read/Write, who made it and when, and how to use one", () => {
    const { api } = offlineApi();
    const markup = renderSeeded(
      api,
      { detail: detailFor("admin"), credentials: [...CREDENTIALS, TOOLS_KEY, WRITE_KEY] },
      <IntegrationsScreen api={api} workspaceId={WORKSPACE_ID} urls={URLS} tab="keys" />,
    );
    expect(markup).toContain("Reports export");
    expect(markup).toContain("Sync");
    expect(markup).toContain("CI publisher");
    expect(markup).toContain(">Read</td>");
    expect(markup).toContain(">Read/Write</td>");
    for (const heading of ["Access", "Created by", "Created", "Last used", "Expires"]) expect(markup).toContain(`>${heading}</th>`);
    expect(markup).toContain("Create key");
    expect(markup).toContain("curl https://mcp.mentra.test/api/tools");
    expect(markup).not.toContain("instead of signing in");
  });

  test("a new key's token is shown once, in the dialog", () => {
    expect(render("admin", "keys", { status: "shown", name: "Reports export", token: TOKEN }).markup).toContain(TOKEN);
    expect(render("admin", "keys").markup).not.toContain(TOKEN);
  });

  test("the create form has Read, always on and disabled, and Write, off until chosen", () => {
    const markup = render("developer", "keys").markup;
    expect(markup).toContain(">Permissions</legend>");
    const label = (name: string) =>
      [...markup.matchAll(/<label data-slot="checkbox-label"(?:(?!<\/label>).)*<\/label>/gs)].map((m) => m[0]).find((l) => l.includes(`<span>${name}</span>`)) ?? "";
    const read = label("Read");
    expect(read).toContain('disabled=""');
    expect(read).toContain('checked=""');
    const write = label("Write");
    expect(write).toContain('type="checkbox"');
    expect(write).not.toContain('disabled=""');
    expect(write).not.toContain('checked=""');
    expect(markup).toContain('type="date"');
  });

  test("a member is told who can create keys, with no form", () => {
    const markup = render("member", "keys").markup;
    expect(markup).not.toContain("<form");
  });

  test("everyone sees the tools a key would reach, per miniapp: what each does, its inputs and answer, read or write, and a call", () => {
    const { api } = offlineApi();
    const markup = renderSeeded(
      api,
      { detail: detailFor("member"), tools: { items: [GET_REPORT, DELETE_REPORT] } },
      <IntegrationsScreen api={api} workspaceId={WORKSPACE_ID} urls={URLS} tab="tools" />,
    );
    expect(markup).toContain(">Reports</span>");
    expect(markup).toContain("One report, by its id.");
    expect(markup).toContain("The report&#x27;s id.");
    expect(markup).toContain(">Reads</span>");
    expect(markup).toContain(">Makes changes</span>");
    expect(markup).toContain("Not described");
    expect(markup).toContain("https://mcp.mentra.test/api/tools/reports/get_report");
  });

  test("a tool's call carries its required arguments, and no body when it needs none", () => {
    expect(curlFor(GET_REPORT, URLS.toolsUrl)).toBe(
      [
        "curl -X POST https://mcp.mentra.test/api/tools/reports/get_report",
        '  -H "Authorization: Bearer $MENTRA_KEY"',
        '  -H "Content-Type: application/json"',
        `  -d '{"id":"<id>"}'`,
      ].join(" \\\n"),
    );
    expect(curlFor(DELETE_REPORT, URLS.toolsUrl)).toBe(
      'curl -X POST https://mcp.mentra.test/api/tools/reports/delete_report \\\n  -H "Authorization: Bearer $MENTRA_KEY"',
    );
  });

  test("each miniapp is one section, closed at first: its icon, name and a summary, opening to its tools", () => {
    const markup = renderToStaticMarkup(
      <ToolsList tools={{ items: [GET_REPORT, DELETE_REPORT] }} toolsUrl={URLS.toolsUrl} />,
    );
    expect(markup.match(/<details class="group\/miniapp"/g)).toHaveLength(1);
    expect(markup).not.toMatch(/<details[^>]*\sopen/);
    expect(markup).toContain('<summary');
    expect(markup).toContain('src="https://miniapps.mentra.test/com.example.reports/icon.png"');
    expect(markup).toContain(">2 tools · 1 makes changes</span>");
    // Inside: each tool as before, with its own "Show call".
    expect(markup.indexOf(">Reports</span>")).toBeLessThan(markup.indexOf("One report, by its id."));
    expect(markup.match(/Show call/g)).toHaveLength(2);
    expect(markup).not.toContain("Turn on Install automatically");
  });

  test("a summary counts the tools and those that make changes", () => {
    expect(toolsSummary([{ access: "read" }, { access: "read" }])).toBe("2 tools · read only");
    expect(toolsSummary([{ access: "read" }])).toBe("1 tool · read only");
    expect(toolsSummary([{ access: "read" }, { access: "write" }, { access: "read" }])).toBe("3 tools · 1 makes changes");
    expect(toolsSummary([{ access: "write" }, { access: "write" }])).toBe("2 tools · 2 make changes");
  });

  test("a miniapp without an icon, or with one that isn't a web address, gets a letter tile", () => {
    const tile = renderToStaticMarkup(<MiniappIcon id="notes" name="Mentra Notes" iconUrl={null} />);
    expect(tile).toContain("data-letter-tile");
    expect(tile).toContain(">M</span>");
    expect(renderToStaticMarkup(<MiniappIcon id="x" name="x" iconUrl="javascript:alert(1)" />)).not.toContain("<img");
    const image = renderToStaticMarkup(<MiniappIcon id="x" name="x" iconUrl="https://cdn.test/x.png" size={40} />);
    expect(image).toContain('<img src="https://cdn.test/x.png"');
    expect(image).toContain("width:40px;height:40px;border-radius:23%");
  });

  test("the tools tab says both ways to connect reach your phone's miniapps and the workspace's automatic installs", () => {
    const { api } = offlineApi();
    const markup = renderSeeded(
      api,
      { detail: detailFor("member"), tools: { items: [GET_REPORT] } },
      <IntegrationsScreen api={api} workspaceId={WORKSPACE_ID} urls={URLS} tab="tools" />,
    );
    expect(markup).toContain(
      "What your AI client and a key you make can call: the miniapps on your phone and the ones this workspace installs automatically, as your role allows. Tools that make changes need Write.",
    );
    expect(markup).toContain(
      "A miniapp this workspace installs automatically knows the workspace and your role, so an admin can read members&#x27; data in it, for example everyone&#x27;s Docs reports.",
    );
    expect(markup).not.toContain("Not installed automatically");
    expect(markup).not.toContain("Turn on Install automatically");
    expect(markup).not.toContain("data-unassigned");
  });

  test("with no miniapp offering tools, a plain empty state", () => {
    const empty = renderToStaticMarkup(<ToolsList tools={{ items: [] }} toolsUrl={URLS.toolsUrl} />);
    expect(empty).toContain(
      "No tools yet. No miniapp on your phone or installed automatically by this workspace offers tools.",
    );
    expect(empty).not.toContain("<details");
    expect(empty).not.toContain("Turn on Install automatically");
  });
});

describe("the copy icons", () => {
  beforeAll(setupDom);
  afterAll(teardownDom);
  afterEach(cleanup);

  const copyIcons = () => findAll("button[aria-label^='Copy']").map((button) => button.getAttribute("aria-label"));
  function clipboard(writeText: (value: string) => Promise<void>) {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  }

  test("the server URL has one on every tab, and the command has its own", async () => {
    const written: string[] = [];
    clipboard(async (value) => void written.push(value));
    await mount(<ClientSteps mcpUrl={URLS.mcpUrl} />);
    for (const client of ["Claude", "ChatGPT", "Other MCP client"]) {
      await click(byText(client, "[role=tab]"));
      expect(copyIcons()).toEqual(client === "Other MCP client" ? ["Copy the server URL", "Copy the command"] : ["Copy the server URL"]);
      const button = find("button[aria-label='Copy the server URL']");
      expect(button.textContent).toBe("");
      await click(button);
      expect(written.splice(0)).toEqual([URLS.mcpUrl]);
    }
    await click(find("button[aria-label='Copy the command']"));
    expect(written).toEqual(["claude mcp add --transport http mentra https://mcp.mentra.test/mcp"]);
  });

  test("one says whether the copy worked", async () => {
    clipboard(async () => {});
    await mount(<ClientSteps mcpUrl={URLS.mcpUrl} />);
    const button = find("button[aria-label='Copy the server URL']");
    expect(find("[role=status]").textContent).toBe("");
    await click(button);
    expect(find("[role=status]").textContent).toBe("Copied");
    expect(find("svg", button).getAttribute("class")).toContain("lucide-check");
    clipboard(async () => {
      throw new Error("denied");
    });
    await click(button);
    expect(find("[role=status]").textContent).toContain("Copy failed");
    expect(button.getAttribute("title")).toContain("Copy failed");
  });
});
