/**
 * @fileoverview The plain types of managed miniapp settings' values, with no dependency, for the Miniapp SDK and
 * browsers: a file value and a form template. `miniapp-configuration.ts` holds the schemas that check them and
 * re-exports these.
 */

/** A file value: the engine stores its bytes in the miniapp's blob store as `configurationFileKey(sha256)`. */
export interface ConfigurationFile {
  name: string
  type: string
  size: number
  sha256: string
}

/**
 * A form template: the blank definition of a form, its single fields and its tables of rows, with each one's type,
 * options and flags (design: design_docs/platform/enterprise/miniapp-form-settings/spec.md). It never holds a
 * session's answers, which stay the miniapp's. Values are kept by `id`, which a rename never changes.
 */
/**
 * `photo`: the photos that show it, none or several, attached by the miniapp that fills it. `location`, `sessionDate`
 * and `sessionPerson`: where and when the session took place and who did it, which the miniapp fills itself
 * (`isSessionField`): the person by their account's full name, else their verified email. A plain
 * `date` is any other date, said like any value. `vin`: a vehicle identification number, kept only when it checks
 * out (17 characters, no I, O or Q, the check digit), and the vehicle it names confirmed by the worker.
 */
export type FormFieldType =
  | "text"
  | "number"
  | "date"
  | "checkbox"
  | "choice"
  | "photo"
  | "location"
  | "sessionDate"
  | "sessionPerson"
  | "vin"

/**
 * A place a session has one value of, its own place, date or person, which the miniapp fills rather than the worker: a
 * table column of it is always `perSession`.
 */
export const isSessionField = (type: FormFieldType): boolean =>
  type === "location" || type === "sessionDate" || type === "sessionPerson"
export interface FormField {
  /** Stable: given when processed or added, never changed by a rename. Unique among its table's columns. */
  id: string
  /** As printed: "VIN". */
  label: string
  type: FormFieldType
  /** A choice's options (at least one), and only a choice's: "12 - Scratched (except glass)". */
  options?: string[]
  /** A report without it is incomplete. */
  required?: true
  /** Table columns only: one value for the whole session, written on every row (the VIN on each damage row). Always on a session field's column (`isSessionField`). */
  perSession?: true
}
/** Rows of the same columns, one per item: one damage per row. */
export interface FormTable {
  id: string
  label: string
  columns: FormField[]
}
export interface FormTemplate {
  fields: FormField[]
  tables: FormTable[]
  /** The source document the template was processed from, by SHA-256 like a `file` value. */
  file?: ConfigurationFile
  /** For the AI that processes the document: "codes are 'NN - Description'", "VIN is required". */
  instructions?: string
}

/** A field, table or column id: what values are kept under. */
export const FORM_ID = /^[a-z0-9_]{1,40}$/

/** An id for a new field, table or column: its label in `[a-z0-9_]`, numbered past the ids already `taken`. */
export function freshFormId(label: string, taken: Iterable<string>): string {
  const used = new Set(taken)
  const base =
    label
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 34) || "field"
  if (!used.has(base)) return base
  for (let n = 2; ; n++) if (!used.has(`${base}_${n}`)) return `${base}_${n}`
}

/**
 * The form template format as JSON Schema, for agents writing templates by hand (`workspace_miniapp_settings_get`).
 * `FormTemplateSchema` in `miniapp-configuration.ts` is what checks a template; it also requires unique ids (fields and
 * tables in the template, columns in their table), `options` on a choice only, and `perSession` on columns only.
 */
export const FORM_TEMPLATE_JSON_SCHEMA = (() => {
  const field = (perSession: boolean) => ({
    type: "object",
    additionalProperties: false,
    required: ["id", "label", "type"],
    properties: {
      id: {type: "string", pattern: "^[a-z0-9_]{1,40}$", description: "Stable: values are kept by it; a rename keeps it."},
      label: {type: "string", minLength: 1, maxLength: 200, description: "As printed"},
      type: {
        enum: ["text", "number", "date", "checkbox", "choice", "photo", "location", "sessionDate", "sessionPerson", "vin"],
        description:
          "photo: the photos that show it; location, sessionDate and sessionPerson: where and when the session took place and who did it, filled by the miniapp (a column of any is perSession); date: any other date; vin: a vehicle identification number, checked and decoded",
      },
      options: {type: "array", minItems: 1, maxItems: 200, items: {type: "string", minLength: 1, maxLength: 200}, description: "A choice's options, and only a choice's"},
      required: {const: true, description: "A report without it is incomplete"},
      ...(perSession ? {perSession: {const: true, description: "One value for the session, written on every row"}} : {}),
    },
  })
  return {
    type: "object",
    additionalProperties: false,
    required: ["fields", "tables"],
    properties: {
      fields: {type: "array", maxItems: 200, items: field(false)},
      tables: {
        type: "array",
        maxItems: 20,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "label", "columns"],
          properties: {
            id: {type: "string", pattern: "^[a-z0-9_]{1,40}$"},
            label: {type: "string", minLength: 1, maxLength: 200},
            columns: {type: "array", minItems: 1, maxItems: 50, items: field(true)},
          },
        },
      },
      file: {
        type: "object",
        description: "The source document, by SHA-256; its bytes must be stored (attach it when saving)",
        additionalProperties: false,
        required: ["name", "type", "size", "sha256"],
        properties: {name: {type: "string"}, type: {type: "string"}, size: {type: "integer"}, sha256: {type: "string", pattern: "^[0-9a-f]{64}$"}},
      },
      instructions: {type: "string", description: "For the AI that processes the document"},
    },
  } as const
})()
