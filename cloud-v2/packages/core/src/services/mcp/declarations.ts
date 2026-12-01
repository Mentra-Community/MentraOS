/**
 * @fileoverview The tools a miniapp declares for the Mentra MCP (design: design_docs/platform/mentra-mcp/spec.md):
 * the `actions` of its verified `miniapp.json` that name a backend `route`.
 *
 * The Mentra Miniapp CLI validates a manifest before it ships (`sdk/miniapp-cli/src/manifest.ts`), but Core reads
 * what a URL serves, so it reads leniently and checks again: an action it can't read is left out, and affects only
 * itself. An action without a route runs on the phone only and is never a tool here.
 */

import {WORKSPACE_ROLES, type WorkspaceRole} from "@mentra/workspace-contract"

/** A routed action as Core serves it. */
export interface RoutedAction {
  id: string
  description: string
  /** The action's `parameters`, the MCP `inputSchema` subset; an empty object schema when it declares none. */
  inputSchema: ActionInputSchema
  /** Its `outputSchema`, when it declares an object schema. */
  outputSchema: Record<string, unknown> | null
  /** A path on the miniapp's `backendUrl`. */
  route: string
  /** What a call needs. A missing `access` is `write`, so an undeclared action fails closed. */
  access: "read" | "write"
  /** The least workspace role shown the tool; null for everyone who has the miniapp. */
  role: WorkspaceRole | null
}

export type ActionParameterType = "string" | "number" | "boolean" | "array"

export interface ActionParameter {
  type: ActionParameterType
  description?: string
  enum?: unknown[]
  items?: {type: "string" | "number" | "boolean"}
}

export interface ActionInputSchema {
  type: "object"
  properties: Record<string, ActionParameter>
  required: string[]
  additionalProperties: false
}

const ACTION_ID = /^[a-z][a-z0-9_]*$/
/** Plain path segments, as the CLI allows: no query, fragment, `..` or `//`. */
const ROUTE = /^(\/[A-Za-z0-9._~-]+)+\/?$/
const ROUTE_MAX_LENGTH = 200
const DESCRIPTION_MAX_LENGTH = 2_000
const PARAMETER_TYPES = new Set(["string", "number", "boolean", "array"])
const ITEM_TYPES = new Set(["string", "number", "boolean"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function routeOf(value: unknown): string | null {
  if (typeof value !== "string" || value.length > ROUTE_MAX_LENGTH || !ROUTE.test(value)) return null
  return value.split("/").some((segment) => segment === "." || segment === "..") ? null : value
}

function parameterOf(value: unknown): ActionParameter | null {
  if (!isRecord(value) || typeof value.type !== "string" || !PARAMETER_TYPES.has(value.type)) return null
  const parameter: ActionParameter = {type: value.type as ActionParameterType}
  if (typeof value.description === "string") parameter.description = value.description
  if (value.enum !== undefined) {
    if (!Array.isArray(value.enum)) return null
    parameter.enum = value.enum
  }
  if (parameter.type === "array") {
    const itemType = isRecord(value.items) ? value.items.type : undefined
    if (typeof itemType !== "string" || !ITEM_TYPES.has(itemType)) return null
    parameter.items = {type: itemType as "string" | "number" | "boolean"}
  }
  return parameter
}

function inputSchemaOf(value: unknown): ActionInputSchema | null {
  const schema: ActionInputSchema = {type: "object", properties: {}, required: [], additionalProperties: false}
  if (value === undefined) return schema
  if (!isRecord(value) || value.type !== "object") return null
  if (value.properties !== undefined) {
    if (!isRecord(value.properties)) return null
    for (const [name, raw] of Object.entries(value.properties)) {
      const parameter = parameterOf(raw)
      if (!parameter) return null
      schema.properties[name] = parameter
    }
  }
  if (value.required !== undefined) {
    if (!Array.isArray(value.required) || value.required.some((name) => typeof name !== "string" || !(name in schema.properties))) return null
    schema.required = [...new Set(value.required as string[])]
  }
  return schema
}

/** One action as a routed action, or null when it has no route or can't be read. */
function routedActionOf(value: unknown): RoutedAction | null {
  if (!isRecord(value) || value.route === undefined) return null
  const route = routeOf(value.route)
  if (!route || typeof value.id !== "string" || value.id.length > 64 || !ACTION_ID.test(value.id)) return null
  if (typeof value.description !== "string" || !value.description.trim() || value.description.length > DESCRIPTION_MAX_LENGTH) return null
  const access = value.access === undefined ? "write" : value.access
  if (access !== "read" && access !== "write") return null
  if (value.role !== undefined && !(WORKSPACE_ROLES as readonly unknown[]).includes(value.role)) return null
  const inputSchema = inputSchemaOf(value.parameters)
  if (!inputSchema) return null
  const outputSchema = isRecord(value.outputSchema) && value.outputSchema.type === "object" ? value.outputSchema : null
  return {
    id: value.id,
    description: value.description.trim(),
    inputSchema,
    outputSchema,
    route,
    access,
    role: (value.role as WorkspaceRole | undefined) ?? null,
  }
}

/** The routed actions a manifest declares, each id once (the first wins). */
export function routedActionsOf(manifest: unknown): RoutedAction[] {
  const actions = isRecord(manifest) && Array.isArray(manifest.actions) ? manifest.actions : []
  const seen = new Set<string>()
  const routed: RoutedAction[] = []
  for (const value of actions) {
    const action = routedActionOf(value)
    if (!action || seen.has(action.id)) continue
    seen.add(action.id)
    routed.push(action)
  }
  return routed
}

/** Whether `role` is at least `least`. */
export function roleAtLeast(role: WorkspaceRole | null, least: WorkspaceRole): boolean {
  return role !== null && WORKSPACE_ROLES.indexOf(role) >= WORKSPACE_ROLES.indexOf(least)
}
