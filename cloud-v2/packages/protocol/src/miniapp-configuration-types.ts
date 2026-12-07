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
 * `photo`: the photos that show it, none or several, attached by the miniapp that fills it. `location`, `sessionDate`,
 * `userEmail` and `userName`: where and when the session took place and who did it, which the miniapp fills itself
 * (`isSessionField`): `userEmail` with the signed-in account's verified email, `userName` with its full name, which
 * only some accounts have (one signed in with Google), so a `userName` is never required. A plain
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
  | "userEmail"
  | "userName"
  | "vin"

/**
 * A place a session has one value of, its own place, date, or who did it, which the miniapp fills rather than the worker: a
 * table column of it is always `perSession`.
 */
export const isSessionField = (type: FormFieldType): boolean =>
  type === "location" || type === "sessionDate" || type === "userEmail" || type === "userName"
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
  /** Not asked, not shown and not written, unless a variant shows it: the grid digit only for the makes that use it. */
  hidden?: true
  /**
   * What changes while other fields, its controllers, hold some values: a variant's `options`, `required` and
   * `hidden` replace the field's own, which hold for any other values (design:
   * design_docs/platform/enterprise/form-conditional-questions/spec.md). Damage codes by make; a grid by make and area.
   */
  variants?: FormVariant[]
  /** How to answer it, for the worker and the AI: "1–9, standing in front of the panel; #1 at the near left corner". */
  help?: string
  /** What a worker sees and hears it called, in their language: `label` stays the form's own, for the filled form. */
  names?: FormNames
  /**
   * What a worker sees and hears each option called, by the option as listed (its own or a variant's): "Less than 1
   * inch" for "1 - Less Than & Including 1 in.". The filled form still gets the option as listed.
   */
  optionNames?: Record<string, FormNames>
}
/**
 * A form's text as a worker sees and hears it, by language code (`en`, `es`, `uk`): short plain words, no codes or
 * abbreviations, "Damage severity" for the column "Damage Severity Desc". English is always there. The form itself, its
 * export and its report keep the form's own words.
 */
export type FormNames = {en: string} & Partial<Record<string, string>>

/** The words for `language` (its primary subtag), else English, else the form's own `text`. */
function inNames(names: FormNames | undefined, language: string | null | undefined, text: string): string {
  if (!names) return text
  return names[language?.split("-")[0].toLowerCase() ?? "en"] ?? names.en ?? text
}

/** A field, column or table as a worker sees and hears it in `language`: its display name, else its label. */
export const displayName = (place: {label: string; names?: FormNames}, language: string | null | undefined): string =>
  inNames(place.names, language, place.label)

/** An option as a worker sees and hears it in `language`: its display name, else the option as listed. */
export const optionName = (field: FormField, option: string, language: string | null | undefined): string =>
  inNames(field.optionNames?.[option], language, option)

/** Every option a field may take: its own and its variants', once each. */
export const allOptionsOf = (field: FormField): string[] => [
  ...new Set([...(field.options ?? []), ...(field.variants ?? []).flatMap((variant) => variant.options ?? [])]),
]
/**
 * One answer a case depends on: a controller and the values that pick the case. `place` is a single field's id, or
 * `table.column` for a column: a once-per-session column's one value, or, for a column of the same table, the row's.
 */
export interface FormCondition {
  place: string
  is: string[]
}
/** One case of a field's variants: while every condition of `when` holds, the field takes these. */
export interface FormVariant {
  when: FormCondition[]
  options?: string[]
  required?: boolean
  hidden?: boolean
}
/** Rows of the same columns, one per item: one damage per row. */
export interface FormTable {
  id: string
  label: string
  /** What a worker sees it called, in their language (`FormNames`). */
  names?: FormNames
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

/** A controller's types: ones with one plain value to match. */
export const CONTROLLER_TYPES: readonly FormFieldType[] = ["text", "number", "choice", "checkbox", "date"]

/** A value as variants match it: case and the spaces at its ends don't count ("KIA" is "Kia"). */
export const matchKey = (value: string): string => value.trim().toLowerCase()

/** Where a controller is: a single field's id, or a table's column as `table.column`. */
export function parsePlace(place: string): {field: string} | {table: string; column: string} {
  const dot = place.indexOf(".")
  return dot < 0 ? {field: place} : {table: place.slice(0, dot), column: place.slice(dot + 1)}
}

/** Every controller a field's variants name, once each. */
export const controllersOf = (field: FormField): string[] => [
  ...new Set((field.variants ?? []).flatMap((variant) => variant.when.map((condition) => condition.place))),
]

/**
 * The field as it stands for its controllers' values (`valueOf`): its own options, required and hidden with the
 * variant those values pick applied. `null` while a case no given answer rules out changes the list and needs an
 * answer still empty: no list is right before it, so it takes no value. A case that only hides or requires leaves the
 * field as its own until that answer. `valueOf` answers `undefined` for a controller it can't know yet, a row's value when the whole
 * form is read: the field then keeps the cases still possible, with only those conditions left, to stand per row. A
 * field with no variants stands as it is.
 */
export function fieldAsItStands(
  field: FormField,
  valueOf: (place: string) => string | undefined,
): FormField | null {
  const {variants, ...own} = field
  if (!variants?.length) return own
  const values = new Map(controllersOf(field).map((place) => [place, valueOf(place)]))
  const given = (place: string) => !!values.get(place)?.trim()
  const holds = (condition: FormCondition) =>
    condition.is.some((value) => matchKey(value) === matchKey(values.get(condition.place)!))
  // The cases no given answer rules out: a Kia's case stands whatever the area, a Jeep's is gone.
  const possible = variants.filter((variant) => variant.when.every((condition) => !given(condition.place) || holds(condition)))
  const variant = possible.find((one) => one.when.every((condition) => given(condition.place)))
  if (!variant) {
    // A case still possible that needs an answer not given yet: when it changes the list, no list is right before it;
    // when it only hides or requires (no severity for a panel that can't be inspected), the field's own stands till then.
    const pending = possible.filter((one) =>
      one.when.some((condition) => values.get(condition.place) !== undefined && !given(condition.place)),
    )
    if (pending.some((one) => one.options)) return null
    // Those that need a row's value stand per row, with only those conditions left.
    const left = possible
      .filter((one) => !pending.includes(one))
      .map((one) => ({...one, when: one.when.filter((condition) => values.get(condition.place) === undefined)}))
    return left.length ? {...own, variants: left} : own
  }
  const {required: _required, hidden: _hidden, ...rest} = own
  const required = variant.required ?? own.required === true
  const hidden = variant.hidden ?? own.hidden === true
  return {
    ...rest,
    ...(variant.options ? {options: variant.options} : {}),
    ...(required ? {required: true} : {}),
    ...(hidden ? {hidden: true} : {}),
  }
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
  const names = {
    type: "object",
    required: ["en"],
    propertyNames: {pattern: "^[a-z]{2}$"},
    additionalProperties: {type: "string", minLength: 1, maxLength: 200},
    description:
      "What a worker sees and hears it called, by language code (en, es, uk): short plain words, no codes or abbreviations. label stays the form's own",
  }
  const field = (perSession: boolean) => ({
    type: "object",
    additionalProperties: false,
    required: ["id", "label", "type"],
    properties: {
      id: {type: "string", pattern: "^[a-z0-9_]{1,40}$", description: "Stable: values are kept by it; a rename keeps it."},
      label: {type: "string", minLength: 1, maxLength: 200, description: "As printed"},
      type: {
        enum: ["text", "number", "date", "checkbox", "choice", "photo", "location", "sessionDate", "userEmail", "userName", "vin"],
        description:
          "photo: the photos that show it; location, sessionDate, userEmail and userName: where and when the session took place and who did it (their verified email; their full name, which some accounts lack, so never required), filled by the miniapp (a column of any is perSession); date: any other date; vin: a vehicle identification number, checked and decoded",
      },
      options: {type: "array", minItems: 1, maxItems: 200, items: {type: "string", minLength: 1, maxLength: 200}, description: "A choice's options, and only a choice's"},
      required: {const: true, description: "A report without it is incomplete"},
      ...(perSession ? {perSession: {const: true, description: "One value for the session, written on every row"}} : {}),
      hidden: {const: true, description: "Not asked, shown or written unless a variant shows it"},
      help: {type: "string", maxLength: 500, description: "How to answer it, for the worker and the AI"},
      names,
      optionNames: {
        type: "object",
        additionalProperties: names,
        description: "Each option's display names, by the option as listed (its own or a variant's); the filled form gets the option as listed",
      },
      variants: {
        type: "array",
        maxItems: 20,
        description:
          "Cases by other fields' values (its controllers, which have no variants themselves): the case whose conditions all hold (case aside) replaces options, required and hidden; no two cases may both hold. While a controller is empty the field takes no value; any other values keep the field's own. A controller of a required field is required.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["when"],
          properties: {
            when: {
              type: "array",
              minItems: 1,
              maxItems: 3,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["place", "is"],
                properties: {
                  place: {type: "string", description: "A controller: a single field's id, or table.column: a once-per-session column, or a column of the same table, read row by row"},
                  is: {type: "array", minItems: 1, maxItems: 100, items: {type: "string", minLength: 1, maxLength: 200}},
                },
              },
            },
            options: {type: "array", minItems: 1, maxItems: 200, items: {type: "string", minLength: 1, maxLength: 200}},
            required: {type: "boolean"},
            hidden: {type: "boolean"},
          },
        },
      },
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
            names,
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

/**
 * The icons an `icon` setting can name, for a list item such as a report type. Mentra Portal shows these as its
 * picker, and the configuration check accepts no other: one list for both. A miniapp draws each its own way, and
 * draws its own default where none is set.
 */
export const CONFIGURATION_ICONS = [
  "document",
  "clipboard",
  "car",
  "truck",
  "wrench",
  "hammer",
  "fan",
  "flame",
  "droplet",
  "bolt",
  "thermometer",
  "home",
  "building",
  "factory",
  "shield",
  "leaf",
] as const
export type ConfigurationIcon = (typeof CONFIGURATION_ICONS)[number]
