import type {DeclaredAction} from "../types/applet"

/**
 * Normalize manifest actions defensively for installed and dev-sideloaded
 * bundles. Input and output schemas are passed through as opaque JSON Schema.
 */
export function normalizeManifestActions(raw: unknown): DeclaredAction[] {
  if (!Array.isArray(raw)) return []
  const out: DeclaredAction[] = []
  for (const a of raw as Array<{
    id?: unknown
    description?: unknown
    parameters?: unknown
    outputSchema?: unknown
    lifecycle?: unknown
    audience?: unknown
    route?: unknown
  }>) {
    if (a && typeof a.id === "string" && typeof a.description === "string") {
      out.push({
        id: a.id,
        description: a.description,
        ...(a.parameters && typeof a.parameters === "object" && !Array.isArray(a.parameters)
          ? {parameters: a.parameters as Record<string, unknown>}
          : {}),
        ...(a.outputSchema && typeof a.outputSchema === "object" && !Array.isArray(a.outputSchema)
          ? {outputSchema: a.outputSchema as Record<string, unknown>}
          : {}),
        lifecycle: a.lifecycle === "transient" ? "transient" : "persistent",
        audience: a.audience === "host" ? "host" : "system",
        ...(isActionRoute(a.route) ? {route: a.route} : {}),
      })
    }
  }
  return out
}

/** An action's backend route as the Mentra Miniapp CLI allows it: plain path segments, no query, `..` or `//`. */
function isActionRoute(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 200 &&
    /^(\/[A-Za-z0-9._~-]+)+\/?$/.test(value) &&
    !value.split("/").some((segment) => segment === "." || segment === "..")
  )
}

/** Project the actions other miniapps may call; host-audience actions stay undiscoverable. */
export function projectSystemActions(
  actions: readonly DeclaredAction[],
  available = true,
): Array<Omit<DeclaredAction, "audience">> {
  if (!available) return []
  return actions.filter((action) => action.audience === "system").map(({audience: _audience, ...action}) => action)
}
