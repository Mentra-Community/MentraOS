/**
 * @fileoverview Core checks a tool call's arguments against the action's `parameters` before it calls the backend
 * (spec: "invalid_arguments"), so a backend only ever receives what it declared.
 */

import type {ActionInputSchema, ActionParameter} from "./declarations"

function matches(parameter: ActionParameter | {type: "string" | "number" | "boolean"}, value: unknown): boolean {
  switch (parameter.type) {
    case "string":
      return typeof value === "string"
    case "number":
      return typeof value === "number" && Number.isFinite(value)
    case "boolean":
      return typeof value === "boolean"
    case "array":
      return Array.isArray(value) && value.every((item) => matches((parameter as ActionParameter).items!, item))
  }
}

/** Why these arguments don't fit the schema, for the model to correct them; null when they do. */
export function argumentProblem(schema: ActionInputSchema, args: unknown): string | null {
  if (args === undefined || args === null) args = {}
  if (typeof args !== "object" || Array.isArray(args)) return "arguments must be an object"
  const record = args as Record<string, unknown>
  for (const name of schema.required) {
    if (record[name] === undefined) return `"${name}" is required`
  }
  for (const [name, value] of Object.entries(record)) {
    const parameter = schema.properties[name]
    if (!parameter) return `"${name}" is not a parameter of this tool`
    if (value === undefined) continue
    if (!matches(parameter, value)) {
      const expected = parameter.type === "array" ? `an array of ${parameter.items!.type}s` : `a ${parameter.type}`
      return `"${name}" must be ${expected}`
    }
    if (parameter.enum && !parameter.enum.some((allowed) => allowed === value)) {
      return `"${name}" must be one of ${parameter.enum.map((allowed) => JSON.stringify(allowed)).join(", ")}`
    }
  }
  return null
}
