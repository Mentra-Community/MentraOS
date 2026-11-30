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
export type FormFieldType = "text" | "number" | "date" | "checkbox" | "choice"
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
  /** Table columns only: one value for the whole session, written on every row (the VIN on each damage row). */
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
