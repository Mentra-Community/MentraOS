/**
 * Calls to Core's sign-in server on this origin for Connected apps: the
 * miniapp websites the person has allowed to sign them in with Mentra. The
 * sign-in site relays `/oidc/*` to Core, so these are same-origin requests
 * that carry the provider's session cookie; the page holds no token.
 */
export interface Connection {
  clientId: string;
  name: string;
  /** `mcp` for an AI client of the Mentra MCP, `website` for a miniapp website. */
  kind: "website" | "mcp";
  scopes: string[];
  /** For an AI client: Read, or Read/Write, over every miniapp the Mentra MCP lists the person; null for a website. */
  access: "read" | "read_write" | null;
  /** When the person allowed the website (ISO 8601); null when Core does not know. */
  grantedAt: string | null;
}

/**
 * `mcpUrl`: the Mentra MCP's URL, which a person adds to an AI client; null where Core has none. `stepsUrl`: the
 * Mentra Portal's page with each AI client's steps, when Core names one.
 */
export type ConnectionsResult =
  | { kind: "ok"; connections: Connection[]; mcpUrl: string | null; stepsUrl?: string }
  | { kind: "signed-out" }
  | { kind: "error" };

export type RevokeResult = { kind: "ok" } | { kind: "signed-out" } | { kind: "rate-limited" } | { kind: "error" };

export interface ConnectionsApi {
  list(): Promise<ConnectionsResult>;
  revoke(clientId: string): Promise<RevokeResult>;
}

/** Where a browser with no session at the sign-in server starts one, coming back to the page. */
export const CONNECTIONS_SIGN_IN_PATH = "/oidc/connections/sign-in";

const CONNECTIONS_PATH = "/oidc/connections";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

function connectionOf(value: unknown): Connection | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Record<string, unknown>;
  const valid =
    typeof entry.clientId === "string" &&
    typeof entry.name === "string" &&
    Array.isArray(entry.scopes) &&
    entry.scopes.every((scope) => typeof scope === "string") &&
    (entry.grantedAt === null || typeof entry.grantedAt === "string");
  if (!valid) return null;
  const kind = entry.kind === "mcp" ? "mcp" : "website";
  const access = kind === "mcp" ? (entry.access === "read_write" ? "read_write" : "read") : null;
  return { ...(entry as unknown as Connection), kind, access };
}

export function createConnectionsApi(fetchImpl: Fetch = (input, init) => fetch(input, init)): ConnectionsApi {
  return {
    async list() {
      let response: Response;
      try {
        response = await fetchImpl(CONNECTIONS_PATH, { credentials: "same-origin", cache: "no-store" });
      } catch {
        return { kind: "error" };
      }
      if (response.status === 401) return { kind: "signed-out" };
      if (!response.ok) return { kind: "error" };
      const body = (await response.json().catch(() => null)) as { connections?: unknown; mcpUrl?: unknown; stepsUrl?: unknown } | null;
      if (!body || !Array.isArray(body.connections)) return { kind: "error" };
      return {
        kind: "ok",
        connections: body.connections.map(connectionOf).filter((entry): entry is Connection => entry !== null),
        mcpUrl: typeof body.mcpUrl === "string" && body.mcpUrl.startsWith("https://") ? body.mcpUrl : null,
        ...(typeof body.stepsUrl === "string" && body.stepsUrl.startsWith("https://") ? { stepsUrl: body.stepsUrl } : {}),
      };
    },
    async revoke(clientId) {
      let response: Response;
      try {
        response = await fetchImpl(`${CONNECTIONS_PATH}/revoke`, {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ clientId }),
        });
      } catch {
        return { kind: "error" };
      }
      if (response.status === 401) return { kind: "signed-out" };
      if (response.status === 429) return { kind: "rate-limited" };
      return response.ok ? { kind: "ok" } : { kind: "error" };
    },
  };
}
