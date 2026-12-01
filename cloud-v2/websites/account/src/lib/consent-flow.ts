import type { InteractionApi, Miniapp } from "./interaction-api";
import { readInteractionId } from "./links";

/**
 * The consent route (`/consent?interaction=…`). First-party clients never
 * reach it: Core grants them without a screen. A third-party client, a
 * miniapp website, shows what it asks for, and the person allows or denies.
 * An AI client of the Mentra MCP also lists the person's miniapps: the person
 * ticks the ones it may read, all of them to start with.
 */
export interface ConsentDetails {
  clientName: string;
  scopes: string[];
  /** Set for an AI client: where it sends the person back to, the host only. */
  aiClient?: { host: string; miniapps: Miniapp[] };
}

export type ConsentState =
  | { kind: "loading" }
  | { kind: "invalid" }
  | { kind: "expired" }
  | { kind: "consent"; interactionId: string; consent: ConsentDetails }
  | { kind: "redirecting" }
  | { kind: "error" };

export type ConsentDecision = "allow" | "deny";

export interface ConsentDeps {
  api: InteractionApi;
  /** Navigates the page away. Only ever called with the provider's continuation. */
  navigate: (url: string) => void;
}

export function initialConsentState(search: string): ConsentState {
  return readInteractionId(search) ? { kind: "loading" } : { kind: "invalid" };
}

export async function startConsent(deps: ConsentDeps, search: string): Promise<ConsentState> {
  const interactionId = readInteractionId(search);
  if (!interactionId) return { kind: "invalid" };
  const details = await deps.api.details(interactionId);
  if (details.kind === "expired") return { kind: "expired" };
  if (details.kind === "error" || details.prompt !== "consent") return { kind: "error" };
  return {
    kind: "consent",
    interactionId,
    consent: {
      clientName: details.clientName || "This app",
      scopes: details.scopes,
      ...(details.clientKind === "mcp" ? { aiClient: { host: hostOf(details.redirectUri), miniapps: details.miniapps } } : {}),
    },
  };
}

/** The host a redirect URI names, which the consent screen shows beside an AI client's own name; empty when none. */
function hostOf(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return "";
  }
}

export async function decideConsent(
  deps: ConsentDeps,
  interactionId: string,
  decision: ConsentDecision,
  packages?: string[],
): Promise<ConsentState> {
  const result = await deps.api.decide(interactionId, decision, decision === "allow" ? packages : undefined);
  if (result.kind === "continue") {
    deps.navigate(result.url);
    return { kind: "redirecting" };
  }
  return result.kind === "expired" ? { kind: "expired" } : { kind: "error" };
}
