import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import type { WorkspaceToolView } from "@mentra/workspace-contract";
import { act } from "react";
import { ToolsList } from "./components/integrations-panel";
import { cleanup, click, find, findAll, render, setupDom, teardownDom } from "./test-dom";

beforeAll(setupDom);
afterAll(teardownDom);
afterEach(cleanup);

const TOOLS_URL = "https://mcp.mentra.test/api/tools";

function tool(miniapp: string, miniappName: string, id: string, access: "read" | "write"): WorkspaceToolView {
  return {
    miniapp,
    tool: id,
    name: `${miniapp}__${id}`,
    miniappName,
    miniappIconUrl: `https://cdn.test/${miniapp}.png`,
    description: `${id} of ${miniappName}.`,
    access,
    inputSchema: { type: "object", properties: {} },
    path: `/api/tools/${miniapp}/${id}`,
  };
}

describe("tools per miniapp, in a page", () => {
  test("every miniapp starts closed and opens on its own row", async () => {
    await render(
      <ToolsList
        tools={{
          items: [tool("documentation", "Docs", "get_report", "read"), tool("notes", "Mentra Notes", "get_notes", "read")],
          unassigned: [],
        }}
        toolsUrl={TOOLS_URL}
      />,
    );
    const sections = findAll<HTMLDetailsElement>("details[data-miniapp]");
    expect(sections.map((section) => section.dataset.miniapp)).toEqual(["documentation", "notes"]);
    expect(sections.map((section) => section.open)).toEqual([false, false]);
    await click(find("summary", sections[1]!));
    expect(sections.map((section) => section.open)).toEqual([false, true]);
  });

  test("an icon that fails to load becomes the miniapp's letter tile", async () => {
    const { container } = await render(
      <ToolsList tools={{ items: [tool("documentation", "Docs", "get_report", "read")], unassigned: [] }} toolsUrl={TOOLS_URL} />,
    );
    const image = find<HTMLImageElement>("summary img", container);
    await act(async () => {
      image.dispatchEvent(new Event("error"));
    });
    expect(container.querySelector("summary img")).toBeNull();
    expect(find("summary [data-letter-tile]", container).textContent).toBe("D");
  });
});
