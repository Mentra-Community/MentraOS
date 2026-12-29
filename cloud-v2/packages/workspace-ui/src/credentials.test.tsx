import { describe, expect, spyOn, test } from "bun:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import type { CredentialView } from "@mentra/workspace-contract";
import { createWorkspaceApi } from "./api";
import {
  createCredentialAndReveal,
  expiryFromDateInput,
  keyAccessLabel,
  secretReducer,
  WorkspaceCredentialsPanel,
} from "./components/credentials-panel";
import { workspaceMutationOptions } from "./queries";
import { CREDENTIALS, detailFor, offlineApi, organizationAdminDetail, renderSeeded, TOKEN, WORKSPACE_ID } from "./test-fixtures";

const WRITE_KEY: CredentialView = {
  ...CREDENTIALS[0]!,
  credentialId: "cred_sync",
  name: "Settings sync",
  display: "msk_prod_…wxyz",
  scopes: ["read", "write"],
  createdByEmail: "olivia@acme.test",
  expiresAt: "2099-06-15T12:00:00.000Z",
  lastUsedAt: "2026-09-03T12:00:00.000Z",
};

const render = (detail: ReturnType<typeof detailFor>, credentials: CredentialView[] = [...CREDENTIALS, WRITE_KEY]) => {
  const { api, requests } = offlineApi();
  const markup = renderSeeded(api, { detail, credentials }, <WorkspaceCredentialsPanel api={api} workspaceId={WORKSPACE_ID} />);
  return { markup, requests };
};

describe("Admin tools' keys: a list to see and revoke", () => {
  test("lists every key with its access, creator, dates and Revoke, and offers no way to create one", () => {
    for (const detail of [organizationAdminDetail(), detailFor("owner"), detailFor("developer")]) {
      const { markup, requests } = render(detail);
      expect(markup).toContain('aria-label="Keys"');
      expect(markup).toContain("CI publisher");
      expect(markup).toContain("Settings sync");
      expect(markup).toContain(">Read</td>");
      expect(markup).toContain(">Read/Write</td>");
      expect(markup).toContain("dana@acme.test");
      expect(markup).toContain("olivia@acme.test");
      for (const heading of ["Key", "Access", "Created by", "Created", "Last used", "Expires"]) expect(markup).toContain(`>${heading}</th>`);
      expect(markup).toContain('aria-label="Revoke CI publisher"');
      expect(markup).not.toContain("<form");
      expect(markup).not.toContain("Create key");
      expect(markup).not.toContain("Packages");
      expect(markup).toContain("Integrations");
      expect(requests).toEqual([]);
    }
  });

  test("an empty list says so; Revoke asks in a dialog that is not there until then", () => {
    expect(render(detailFor("admin"), []).markup).toContain("No keys yet.");
    expect(render(detailFor("admin")).markup).not.toContain("<dialog");
  });

  test("a member sees no keys", () => {
    const { markup } = render(detailFor("member"));
    expect(markup).toContain("Keys are available to developers, admins and owners.");
    expect(markup).not.toContain("CI publisher");
  });

  test("a listing never contains a token", () => {
    const { markup } = render(detailFor("owner"));
    expect(markup).not.toMatch(/msk_[a-z0-9]+_[0-9A-Z]{26}\./);
    expect(markup).toContain("msk_prod_…abcd");
  });
});

describe("shared key helpers", () => {
  test("a key reads as Read, or Read/Write when it was given Write", () => {
    expect(keyAccessLabel({ scopes: ["read"] })).toBe("Read");
    expect(keyAccessLabel({ scopes: ["read", "write"] })).toBe("Read/Write");
  });

  test("the secret state forgets the token entirely when dismissed", () => {
    const shown = secretReducer({ status: "hidden" }, { type: "created", name: "CI publisher", token: TOKEN });
    expect(shown).toEqual({ status: "shown", name: "CI publisher", token: TOKEN });
    const hidden = secretReducer(shown, { type: "dismissed" });
    expect(hidden).toEqual({ status: "hidden" });
    expect(JSON.stringify(hidden)).not.toContain(TOKEN);
  });

  test("creating a key hands the token to the dialog and keeps it out of the query and mutation caches", async () => {
    const client = new QueryClient();
    const api = createWorkspaceApi({ basePath: "/api/workspaces" });
    const created = { ...CREDENTIALS[0]!, credentialId: "cred_new", name: "Fresh key" };
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ name: "Fresh key", access: ["read", "write"] });
      return Response.json({ credential: created, token: TOKEN }, { status: 201 });
    }) as unknown as typeof fetch);
    const revealed: Array<{ name: string; token: string }> = [];
    try {
      const observer = new MutationObserver(
        client,
        workspaceMutationOptions(client, api, WORKSPACE_ID, (input: { name: string; access: Array<"read" | "write"> }) =>
          createCredentialAndReveal(api, WORKSPACE_ID, input, (secret) => revealed.push(secret)),
        ),
      );
      const result = await observer.mutate({ name: "Fresh key", access: ["read", "write"] });
      expect(result).toEqual(created);
      expect(revealed).toEqual([{ name: "Fresh key", token: TOKEN }]);
      const retained = JSON.stringify([
        client.getMutationCache().getAll().map((mutation) => mutation.state),
        client.getQueryCache().getAll().map((query) => query.state),
      ]);
      expect(retained).not.toContain(TOKEN);
    } finally {
      fetched.mockRestore();
      client.clear();
    }
  });

  test("an expiry date becomes the end of that local day as an ISO string, and blank means never", () => {
    expect(expiryFromDateInput("")).toBeNull();
    const iso = expiryFromDateInput("2027-03-04")!;
    expect(iso).toBe(new Date(2027, 2, 4, 23, 59, 59).toISOString());
    expect(iso).toMatch(/Z$/);
    expect(expiryFromDateInput("not a date")).toBeNull();
  });
});
