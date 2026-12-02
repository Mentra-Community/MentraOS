import { isProviderContinuation } from "./links";

/**
 * Calls to Core's sign-in server on this origin: the interaction's details,
 * the Supabase hand-off and the consent decision. The sign-in site relays
 * these paths to Core, so they are same-origin requests carrying the
 * provider's interaction cookie.
 */
export type DetailsResult =
  | {
      kind: "ok";
      prompt: string;
      clientName: string;
      scopes: string[];
      /** Where the client sends the person back to; empty when Core named none. */
      redirectUri: string;
      /** The miniapp whose data a miniapp website reaches; null for any other client. */
      packageName: string | null;
      /** `mcp` for an AI client of the Mentra MCP, which asks for miniapps to use. */
      clientKind: "mcp" | "website" | "first_party";
      /** For an AI client: the person's miniapps it may be allowed to use. */
      miniapps: Miniapp[];
    }
  | { kind: "expired" }
  | { kind: "error" };

export interface Miniapp {
  packageName: string;
  name: string;
  /** Its icon, an HTTPS URL; null when it has none. */
  iconUrl: string | null;
}

export type ContinueResult =
  | { kind: "continue"; url: string }
  | { kind: "refused" }
  | { kind: "expired" }
  | { kind: "rate-limited" }
  | { kind: "error" };

export interface InteractionApi {
  details(interactionId: string): Promise<DetailsResult>;
  /** Hand the person's Supabase access token to the provider's sign-in step. */
  handOff(interactionId: string, accessToken: string): Promise<ContinueResult>;
  /** The person's decision; for an AI client, `packages` are the miniapps they ticked. */
  decide(interactionId: string, decision: "allow" | "deny", packages?: string[]): Promise<ContinueResult>;
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

function miniappOf(value: unknown): Miniapp | null {
  const entry = value as { packageName?: unknown; name?: unknown; iconUrl?: unknown } | null;
  if (typeof entry?.packageName !== "string" || typeof entry.name !== "string") return null;
  const iconUrl = typeof entry.iconUrl === "string" && entry.iconUrl.startsWith("https://") ? entry.iconUrl : null;
  return { packageName: entry.packageName, name: entry.name, iconUrl };
}

export function createInteractionApi(origin: string, fetchImpl: Fetch = (input, init) => fetch(input, init)): InteractionApi {
  const path = (interactionId: string, suffix: string) => `/interaction/${encodeURIComponent(interactionId)}/${suffix}`;

  async function post(url: string, body: unknown): Promise<ContinueResult> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      return { kind: "error" };
    }
    if (response.status === 401) return { kind: "refused" };
    if (response.status === 400) return { kind: "expired" };
    if (response.status === 429) return { kind: "rate-limited" };
    if (!response.ok) return { kind: "error" };
    const payload = (await response.json().catch(() => null)) as { redirectTo?: unknown } | null;
    // Follow only the provider's own continuation on this origin.
    return isProviderContinuation(origin, payload?.redirectTo)
      ? { kind: "continue", url: new URL(payload!.redirectTo as string, origin).href }
      : { kind: "error" };
  }

  return {
    async details(interactionId) {
      let response: Response;
      try {
        response = await fetchImpl(path(interactionId, "details"), { credentials: "same-origin", cache: "no-store" });
      } catch {
        return { kind: "error" };
      }
      if (response.status === 400) return { kind: "expired" };
      if (!response.ok) return { kind: "error" };
      const body = (await response.json().catch(() => null)) as {
        prompt?: unknown;
        client?: { name?: unknown; packageName?: unknown; kind?: unknown };
        redirectUri?: unknown;
        scopes?: unknown;
        miniapps?: unknown;
      } | null;
      if (!body || typeof body.prompt !== "string") return { kind: "error" };
      return {
        kind: "ok",
        prompt: body.prompt,
        clientName: typeof body.client?.name === "string" ? body.client.name : "",
        scopes: Array.isArray(body.scopes) ? body.scopes.filter((scope): scope is string => typeof scope === "string") : [],
        redirectUri: typeof body.redirectUri === "string" ? body.redirectUri : "",
        packageName: typeof body.client?.packageName === "string" && body.client.packageName ? body.client.packageName : null,
        clientKind: body.client?.kind === "mcp" || body.client?.kind === "website" ? body.client.kind : "first_party",
        miniapps: Array.isArray(body.miniapps) ? body.miniapps.map(miniappOf).filter((miniapp): miniapp is Miniapp => miniapp !== null) : [],
      };
    },
    handOff(interactionId, accessToken) {
      return post(path(interactionId, "supabase"), { access_token: accessToken });
    },
    decide(interactionId, decision, packages) {
      return post(path(interactionId, "consent"), packages ? { decision, packages } : { decision });
    },
  };
}
