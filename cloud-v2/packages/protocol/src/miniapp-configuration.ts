/**
 * @fileoverview Managed miniapp settings: what a miniapp declares in its `miniapp.json` `configuration`, the values
 * each layer gives it, and how they merge (design: design_docs/platform/enterprise/managed-miniapp-settings/spec.md).
 *
 * Layers, lowest first: **shipped** (each key's `default`, in the bundle), **deployment** (the manifest's
 * `miniapps.configuration`, or Core's on Mentra's clouds), **workspace** (an admin's values on the miniapp's Fleet
 * assignment). A key takes the highest layer its `setBy` allows; a `merge: "append"` list takes every allowed layer's
 * items, lowest first, each tagged with its layer as `source`. The person's own values are the miniapp's to keep.
 *
 * MFM checks the values an admin saves, the engine checks every layer against the installed bundle's declaration,
 * and both use the functions here.
 */
import {z} from "zod"

import {
  CONFIGURATION_ICONS,
  CONTROLLER_TYPES,
  controllersOf,
  FORM_ID,
  isSessionField,
  matchKey,
  type ConfigurationFile,
  type FormField,
  type FormTemplate,
  type FormVariant,
} from "./miniapp-configuration-types"
import {isLocalCanonicalHost} from "./miniapp-url"

export * from "./miniapp-configuration-types"

export type ConfigurationLayer = "shipped" | "deployment" | "workspace"
/** The layers above `shipped` a key may name in `setBy`; `person` lets the miniapp offer the person their own. */
export type ConfigurationSetter = "deployment" | "workspace" | "person"

export const CONFIGURATION_LIMITS = {
  maxEntries: 32,
  maxFields: 16,
  maxListItems: 100,
  maxStringBytes: 2_048,
  /** A file as MFM stores it: Core forwards requests of at most 1 MiB, and a file travels as base64 in JSON. */
  maxFileBytes: 700 * 1024,
  maxFilesPerAssignment: 20,
  /** A form template's single fields, tables, a table's columns and a choice's options, each at most. */
  maxFormFields: 200,
  maxFormTables: 20,
  maxFormColumns: 50,
  maxFormOptions: 200,
  maxFormInstructionsBytes: 8_192,
} as const

export const ConfigurationFileSchema: z.ZodType<ConfigurationFile> = z
  .object({
    name: z.string().min(1).max(200),
    type: z.string().max(200),
    size: z.number().int().min(0).max(CONFIGURATION_LIMITS.maxFileBytes),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()

/** The blob key a configuration file is kept under in its miniapp's store. */
export function configurationFileKey(sha256: string): string {
  return `configuration/${sha256}`
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

// -- Form templates -------------------------------------------------------------------------------------------

/**
 * Which check a value gets.
 *
 * - `save`, for what is saved (Fleet, Core): every rule. A list item with a key its declaration doesn't name is
 *   refused, and a form template drops the keys the format doesn't have.
 * - `read`, for the Mentra App putting together what a miniapp reads: the server checked the values with its own,
 *   newer rules when they were saved, and this app's rules may be older. So a key these rules don't know, in a list
 *   item or a template, passes through to the miniapp, which reads its own keys; and a template's rules across its
 *   parts (unique ids, where a flag may go, what a case's condition may name, size limits) are the server's, not
 *   checked again. Each known key's type is checked as on save.
 */
export type ConfigurationCheck = "save" | "read"

/** An object schema that passes keys it doesn't know through when read, and drops them when saved. */
function objectOf<T extends z.ZodRawShape>(shape: T, check: ConfigurationCheck): z.ZodObject<T> {
  const object = z.object(shape)
  return check === "read" ? (object.passthrough() as unknown as z.ZodObject<T>) : object
}

function formFieldSchema(check: ConfigurationCheck) {
  const read = check === "read"
  return objectOf(
    {
      id: z.string().regex(FORM_ID),
      label: z.string().min(1).max(200),
      type: z.enum(["text", "number", "date", "checkbox", "choice", "photo", "location", "sessionDate", "userEmail", "userName", "vin"]),
      options: z.array(z.string().min(1).max(200)).min(1).max(CONFIGURATION_LIMITS.maxFormOptions).optional(),
      required: z.literal(true).optional(),
      perSession: z.literal(true).optional(),
      carryForward: z.literal(true).optional(),
      hidden: z.literal(true).optional(),
      help: z.string().min(1).max(500).optional(),
      variants: z
        .array(
          objectOf(
            {
              when: z
                .array(
                  objectOf({place: z.string().min(1).max(100), is: z.array(z.string().min(1).max(200)).min(1).max(100)}, check),
                )
                .min(1)
                .max(3),
              options: z.array(z.string().min(1).max(200)).min(1).max(CONFIGURATION_LIMITS.maxFormOptions).optional(),
              required: z.boolean().optional(),
              hidden: z.boolean().optional(),
            },
            check,
          ),
        )
        .min(1)
        .max(20)
        .optional(),
    },
    check,
  )
    .refine((field) => read || (field.type === "choice") === (field.options !== undefined), "a choice has options, and only a choice")
    // Only some accounts have a name (one signed in with Google): a form that required it couldn't be completed.
    .refine(
      (field) => read || field.type !== "userName" || (!field.required && !field.variants?.some((variant) => variant.required)),
      "a user name is never required: some accounts have none",
    )
}

const unique = (ids: string[]) => new Set(ids).size === ids.length

/**
 * Why a template's variants can't stand (design: design_docs/platform/enterprise/form-conditional-questions/spec.md),
 * or null. Each condition names a controller that exists, has a plain type, and is required when what depends on it
 * can be; controllers may depend on others in turn, never in a loop. A controller is a single value for the session, or, for a column, another column of its
 * table, read row by row. No two cases can both hold: they share a controller whose values they don't share. A choice
 * controller's values are its options, its own and its cases'. Each case changes something, options on choices only, and nothing is both
 * hidden and required.
 */
export function variantProblem(template: FormTemplate): string | null {
  const places = new Map<string, {field: FormField; table?: string}>()
  for (const field of template.fields) places.set(field.id, {field})
  for (const table of template.tables) for (const column of table.columns) places.set(`${table.id}.${column.id}`, {field: column, table: table.id})
  const dependents: {field: FormField; table?: string}[] = [
    ...template.fields.map((field) => ({field})),
    ...template.tables.flatMap((table) => table.columns.map((field) => ({field, table: table.id}))),
  ]
  for (const {field, table} of dependents) {
    const name = field.label
    if (field.hidden && field.required) return `${name} can't be both hidden and required`
    if (!field.variants) continue
    const controllers = new Map<string, FormField>()
    for (const variant of field.variants) {
      const named = variant.when.map((condition) => condition.place)
      if (new Set(named).size !== named.length) return `A case of ${name} names one field twice`
      for (const condition of variant.when) {
        const found = places.get(condition.place)
        if (!found) return `${name} depends on ${condition.place}, which isn't in the form`
        const controller = found.field
        if (controller === field) return `${name} can't depend on itself`
        if (!CONTROLLER_TYPES.includes(controller.type)) return `${name} can't depend on ${controller.label}, a ${controller.type}`
        // A row's value: only another column of the same table, row by row, can depend on it.
        if (found.table && !controller.perSession && (found.table !== table || field.perSession))
          return `${name} can't depend on ${controller.label}, which has a value per row of another place`
        // A choice's values are its options in any of its cases (Toyota's own "00 - No Exceptions").
        const values = [...(controller.options ?? []), ...(controller.variants ?? []).flatMap((one) => one.options ?? [])]
        for (const value of condition.is)
          if (controller.type === "choice" && !values.some((option) => matchKey(option) === matchKey(value)))
            return `${value} isn't one of ${controller.label}'s options`
        controllers.set(condition.place, controller)
      }
      if (variant.options === undefined && variant.required === undefined && variant.hidden === undefined)
        return `A case of ${name} changes nothing`
      if (variant.options && field.type !== "choice") return `Only a choice has options: ${name}`
      if (variant.required && variant.hidden) return `${name} can't be both hidden and required`
      if (field.hidden && variant.hidden === false && variant.required === undefined)
        return `A case that shows ${name} says whether it's required`
    }
    // Two cases never hold at once: some controller both name has no value in common.
    const apart = (a: FormVariant, b: FormVariant) =>
      a.when.some((one) =>
        b.when.some(
          (other) =>
            other.place === one.place && !one.is.some((value) => other.is.some((alike) => matchKey(alike) === matchKey(value))),
        ),
      )
    for (const [index, variant] of field.variants.entries())
      for (const other of field.variants.slice(index + 1))
        if (!apart(variant, other)) return `Two cases of ${name} can both hold`
    const requiredSomewhere = field.required === true || field.variants.some((variant) => variant.required === true)
    for (const controller of controllers.values())
      if (requiredSomewhere && !controller.required) return `${controller.label} is needed by ${name}, so it must be required`
  }
  // Chains are fine (a grid by area, an area by make), loops aren't: no field may depend on itself through others.
  const dependsOn = new Map<string, string[]>()
  const label = new Map<string, string>()
  for (const field of template.fields) label.set(field.id, field.label)
  for (const table of template.tables) for (const column of table.columns) label.set(`${table.id}.${column.id}`, column.label)
  for (const field of template.fields) dependsOn.set(field.id, controllersOf(field))
  for (const table of template.tables) for (const column of table.columns) dependsOn.set(`${table.id}.${column.id}`, controllersOf(column))
  const done = new Set<string>()
  const visit = (place: string, path: string[]): string | null => {
    if (path.includes(place)) return `${[...path.slice(path.indexOf(place)), place].map((one) => label.get(one) ?? one).join(" → ")}: a loop`
    if (done.has(place)) return null
    for (const next of dependsOn.get(place) ?? []) {
      const loop = visit(next, [...path, place])
      if (loop) return loop
    }
    done.add(place)
    return null
  }
  for (const place of dependsOn.keys()) {
    const loop = visit(place, [])
    if (loop) return `Fields can't depend on each other in a loop: ${loop}`
  }
  return null
}

/**
 * The template format, with its rules: unique ids, `perSession` and `carryForward` on table columns only (never both,
 * and no `carryForward` on photos), options on choices only.
 */
function formTemplateSchema(check: ConfigurationCheck): z.ZodType<FormTemplate> {
  const read = check === "read"
  const FormFieldSchema = formFieldSchema(check)
  return objectOf(
    {
    fields: z
      .array(FormFieldSchema)
      .max(CONFIGURATION_LIMITS.maxFormFields)
      .refine((fields) => read || fields.every((field) => !field.perSession), "perSession is for table columns only")
      .refine((fields) => read || fields.every((field) => !field.carryForward), "carryForward is for table columns only"),
    tables: z
      .array(
        objectOf(
          {
            id: z.string().regex(FORM_ID),
            label: z.string().min(1).max(200),
            columns: z
              .array(FormFieldSchema)
              .min(1)
              .max(CONFIGURATION_LIMITS.maxFormColumns)
              .refine((columns) => read || unique(columns.map((column) => column.id)), "column ids are unique in their table")
              .refine(
                (columns) => read || columns.every((column) => !isSessionField(column.type) || column.perSession),
                "a location, session date, user email or user name column is once per session (perSession)",
              )
              .refine(
                (columns) => read || columns.every((column) => !column.carryForward || (!column.perSession && column.type !== "photo")),
                "a column carried to the next row (carryForward) isn't once per session, nor a photo column",
              ),
          },
          check,
        ),
      )
      .max(CONFIGURATION_LIMITS.maxFormTables),
    file: ConfigurationFileSchema.optional(),
    instructions: z
      .string()
      .refine((text) => read || utf8Bytes(text) <= CONFIGURATION_LIMITS.maxFormInstructionsBytes, "instructions are too long")
      .optional(),
    },
    check,
  )
  .refine(
    (template) => read || unique([...template.fields.map((field) => field.id), ...template.tables.map((table) => table.id)]),
    "field and table ids are unique in the template",
  )
  .superRefine((template, context) => {
    if (read) return
    const problem = variantProblem(template as FormTemplate)
    if (problem) context.addIssue({code: z.ZodIssueCode.custom, message: problem})
  }) as z.ZodType<FormTemplate>
}

/** The template format, with every rule, as a template is saved: keys it doesn't have are dropped. */
export const FormTemplateSchema = formTemplateSchema("save")
/** The template format as the Mentra App reads a saved template (`read` in {@link ConfigurationCheck}). */
const FormTemplateReadSchema = formTemplateSchema("read")

const KEY = z.string().regex(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/)
const LABEL = z.string().min(1).max(100)

const fieldBase = {
  key: KEY,
  label: LABEL.optional(),
  description: z.string().max(500).optional(),
}

const ScalarFieldSchema = z.discriminatedUnion("type", [
  z.object({...fieldBase, type: z.literal("string"), maxLength: z.number().int().min(1).max(2_048).optional()}).strict(),
  z.object({...fieldBase, type: z.literal("url")}).strict(),
  z.object({...fieldBase, type: z.literal("number")}).strict(),
  z.object({...fieldBase, type: z.literal("boolean")}).strict(),
  /** One of `CONFIGURATION_ICONS`, by name. */
  z.object({...fieldBase, type: z.literal("icon")}).strict(),
  z
    .object({
      ...fieldBase,
      type: z.literal("choice"),
      /** The fixed options, saved as they are. */
      options: z.array(z.string().min(1).max(200)).max(100),
      /** What the editor shows for a fixed option, by option: `{"ask": "Ask each time"}`. An option without one shows as it is. */
      optionLabels: z.record(z.string(), z.string().min(1).max(100)).optional(),
      /**
       * Options taken from a list setting too: each item's `field` of the list at `key` (a report type's name). They
       * come first, then the fixed ones. A value naming an item since removed is the miniapp's to treat as not set.
       */
      optionsFrom: z.object({key: KEY, field: KEY}).strict().optional(),
    })
    .strict(),
  z
    .object({
      ...fieldBase,
      type: z.literal("file"),
      /** MIME types or extensions (`.xlsx`), as an `<input accept>` takes them. */
      accept: z.array(z.string().min(1).max(200)).max(20).optional(),
      maxBytes: z.number().int().min(1).max(CONFIGURATION_LIMITS.maxFileBytes).optional(),
    })
    .strict(),
  z
    .object({
      ...fieldBase,
      type: z.literal("form"),
      /**
       * The path on the miniapp's `backendUrl` that processes a source document into a template. Without it, the
       * setting takes a template only, with no source document.
       */
      process: z.string().regex(/^\/[A-Za-z0-9._~\/-]{0,199}$/).optional(),
      /** The source document's types, as a `file` setting's. */
      accept: z.array(z.string().min(1).max(200)).max(20).optional(),
      maxBytes: z.number().int().min(1).max(CONFIGURATION_LIMITS.maxFileBytes).optional(),
      /** What the editor calls a column's `perSession` flag in this miniapp's words: "Once per report". */
      perSessionLabel: LABEL.optional(),
    })
    .strict(),
])

export type ConfigurationField = z.infer<typeof ScalarFieldSchema>

const entryExtras = {
  setBy: z.array(z.enum(["deployment", "workspace", "person"])).max(3).optional(),
  default: z.unknown().optional(),
}

const ListEntrySchema = z
  .object({
    ...fieldBase,
    ...entryExtras,
    type: z.literal("list"),
    merge: z.enum(["replace", "append"]).optional(),
    fields: z
      .array(ScalarFieldSchema)
      .min(1)
      .max(CONFIGURATION_LIMITS.maxFields)
      .refine((fields) => fields.every((field) => field.key !== "source"), "`source` is the layer an item came from"),
    maxItems: z.number().int().min(1).max(CONFIGURATION_LIMITS.maxListItems).optional(),
  })
  .strict()

const ScalarEntrySchema = z.union(
  ScalarFieldSchema.options.map((option) => option.extend(entryExtras)) as unknown as [
    z.ZodTypeAny,
    z.ZodTypeAny,
    ...z.ZodTypeAny[],
  ],
)

export type ConfigurationEntry =
  | (ConfigurationField & {setBy?: ConfigurationSetter[]; default?: unknown})
  | z.infer<typeof ListEntrySchema>

/** A `miniapp.json` `configuration`: unique keys, each default valid for its entry. */
export const ConfigurationDeclarationSchema: z.ZodType<ConfigurationEntry[]> = z
  .array(z.union([ListEntrySchema, ScalarEntrySchema]))
  .max(CONFIGURATION_LIMITS.maxEntries)
  .superRefine((entries, ctx) => {
    const keys = new Set<string>()
    for (const [index, entry] of (entries as ConfigurationEntry[]).entries()) {
      if (keys.has(entry.key)) ctx.addIssue({code: "custom", path: [index, "key"], message: "duplicate key"})
      keys.add(entry.key)
      if (entry.default !== undefined && checkValue(entry, entry.default, "shipped") === undefined) {
        ctx.addIssue({code: "custom", path: [index, "default"], message: "default does not match its type"})
      }
      const fields = entry.type === "list" ? entry.fields : [entry]
      for (const field of fields) {
        if (field.type !== "choice") continue
        if (field.options.length === 0 && !field.optionsFrom) {
          ctx.addIssue({code: "custom", path: [index], message: "a choice has options, from its own list or from optionsFrom"})
        }
        if (Object.keys(field.optionLabels ?? {}).some((option) => !field.options.includes(option))) {
          ctx.addIssue({code: "custom", path: [index, "optionLabels"], message: "optionLabels names an option the choice doesn't have"})
        }
        if (!field.optionsFrom) continue
        const from = field.optionsFrom
        const list = (entries as ConfigurationEntry[]).find((item) => item.key === from.key)
        const named = list?.type === "list" ? list.fields.find((item) => item.key === from.field) : undefined
        if (entry.type === "list" || named?.type !== "string") {
          ctx.addIssue({code: "custom", path: [index, "optionsFrom"], message: "optionsFrom names a string field of a list setting, from a setting outside it"})
        }
      }
    }
  }) as z.ZodType<ConfigurationEntry[]>

export type ConfigurationDeclaration = ConfigurationEntry[]

/**
 * The declaration a `miniapp.json` holds, or null when it has none. An entry these rules can't read (a type or a
 * default written for newer rules) is left out and its key listed in `unsupported`: it affects only itself.
 */
export function readConfigurationDeclaration(
  manifest: unknown,
): {declaration: ConfigurationDeclaration; unsupported: string[]} | null {
  const raw = (manifest as {configuration?: unknown} | null)?.configuration
  if (raw === undefined) return null
  const keyOf = (entry: unknown) => (entry as {key?: unknown} | null)?.key
  let readable: unknown[] = Array.isArray(raw) ? raw : []
  const unsupported: string[] = []
  for (;;) {
    const parsed = ConfigurationDeclarationSchema.safeParse(readable)
    if (parsed.success) return {declaration: parsed.data, unsupported}
    const failing = new Set(parsed.error.issues.map((issue) => issue.path[0]))
    // An issue with the whole list, not one entry: none of it can be read.
    const whole = [...failing].some((index) => typeof index !== "number")
    readable = readable.filter((entry, index) => {
      if (!whole && !failing.has(index)) return true
      const key = keyOf(entry)
      if (typeof key === "string") unsupported.push(key)
      return false
    })
  }
}

/** The layers a key may come from above `shipped`. `backendUrl` comes from a deployment only, whatever it says. */
export function setByOf(entry: ConfigurationEntry): ConfigurationSetter[] {
  if (entry.key === "backendUrl") return ["deployment"]
  return entry.setBy ?? ["deployment"]
}

function checkScalar(field: ConfigurationField, value: unknown, layer: ConfigurationLayer, check: ConfigurationCheck): unknown {
  switch (field.type) {
    case "string":
      return typeof value === "string" &&
        utf8Bytes(value) <= CONFIGURATION_LIMITS.maxStringBytes &&
        (field.maxLength === undefined || value.length <= field.maxLength)
        ? value
        : undefined
    case "url": {
      if (typeof value !== "string" || utf8Bytes(value) > CONFIGURATION_LIMITS.maxStringBytes) return undefined
      try {
        const url = new URL(value)
        // http only on the local network, as a miniapp served from the computer it's developed on is.
        const secure = url.protocol === "https:" || (url.protocol === "http:" && isLocalCanonicalHost(url.hostname))
        return secure && !url.username && !url.password && !url.hash ? value : undefined
      } catch {
        return undefined
      }
    }
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? value : undefined
    case "boolean":
      return typeof value === "boolean" ? value : undefined
    case "icon":
      return (CONFIGURATION_ICONS as readonly unknown[]).includes(value) ? value : undefined
    case "choice":
      if (typeof value !== "string") return undefined
      if (field.options.includes(value)) return value
      // A list item's value: the editor offers the list's items; which ones exist depends on every layer's list.
      return field.optionsFrom && value.length > 0 && utf8Bytes(value) <= CONFIGURATION_LIMITS.maxStringBytes ? value : undefined
    case "file": {
      // A shipped file is a path inside the bundle; the engine does not deliver those yet.
      if (layer === "shipped") return undefined
      const parsed = ConfigurationFileSchema.safeParse(value)
      if (!parsed.success) return undefined
      if (field.maxBytes !== undefined && parsed.data.size > field.maxBytes) return undefined
      return parsed.data
    }
    case "form": {
      const parsed = (check === "read" ? FormTemplateReadSchema : FormTemplateSchema).safeParse(value)
      if (!parsed.success) return undefined
      const file = parsed.data.file
      if (file) {
        // A source document is processed by the declared route, and a shipped one would be a bundle path.
        if (layer === "shipped" || field.process === undefined) return undefined
        if (field.maxBytes !== undefined && file.size > field.maxBytes) return undefined
      }
      return parsed.data
    }
  }
}

/** The value as the entry accepts it from this layer, or undefined when it doesn't match: see {@link ConfigurationCheck}. */
export function checkValue(
  entry: ConfigurationEntry,
  value: unknown,
  layer: ConfigurationLayer,
  {check = "save"}: {check?: ConfigurationCheck} = {},
): unknown {
  if (entry.type !== "list") return checkScalar(entry, value, layer, check)
  if (!Array.isArray(value) || value.length > (entry.maxItems ?? CONFIGURATION_LIMITS.maxListItems)) return undefined
  const items: Record<string, unknown>[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined
    const record = item as Record<string, unknown>
    const unknown = Object.keys(record).filter((key) => !entry.fields.some((field) => field.key === key))
    if (unknown.length > 0 && check === "save") return undefined
    const checked: Record<string, unknown> = {}
    for (const key of unknown) checked[key] = record[key]
    for (const field of entry.fields) {
      if (record[field.key] === undefined) continue
      const fieldValue = checkScalar(field, record[field.key], layer, check)
      if (fieldValue === undefined) return undefined
      checked[field.key] = fieldValue
    }
    items.push(checked)
  }
  return items
}

/**
 * Check one layer's values against the declaration: only declared keys that layer may set, each of the right type.
 * `rejected` names the keys left out. Saving checks every rule (the default); `mergeConfiguration` reads.
 */
export function checkLayer(
  declaration: ConfigurationDeclaration,
  values: Readonly<Record<string, unknown>>,
  layer: Exclude<ConfigurationLayer, "shipped">,
  options: {check?: ConfigurationCheck} = {},
): {values: Record<string, unknown>; rejected: string[]} {
  const checked: Record<string, unknown> = {}
  const rejected: string[] = []
  for (const [key, value] of Object.entries(values)) {
    const entry = declaration.find((item) => item.key === key)
    const accepted = entry && setByOf(entry).includes(layer) ? checkValue(entry, value, layer, options) : undefined
    if (accepted === undefined) rejected.push(key)
    else checked[key] = accepted
  }
  return {values: checked, rejected}
}

export interface MergedConfiguration {
  values: Record<string, unknown>
  /** The layer each key's value came from; an appended list's items carry theirs as `source`. */
  sources: Record<string, ConfigurationLayer>
  /** By layer, the keys that layer set and the declaration refused. */
  rejected: Partial<Record<ConfigurationLayer, string[]>>
  /**
   * Declared keys a layer allowed to set them gave a value these rules don't accept. The server checked it with its
   * own rules before it was saved, so these rules are older: the Mentra App reading it needs updating.
   */
  unsupported: string[]
}

/**
 * The values a miniapp reads, as the Mentra App puts them together from the installed bundle's declaration. Values
 * are checked as read (see {@link ConfigurationCheck}): the server checked them with its own, newer rules when they
 * were saved, so a miniapp can add a list item key or a template key, and the server can relax a template rule,
 * without a Mentra App release. Without a declaration (a bundle from before it), the deployment's string values pass
 * as they are, which is what Mentra Apps before managed settings handed every miniapp, and nothing else does.
 */
export function mergeConfiguration(
  declaration: ConfigurationDeclaration | null,
  layers: {deployment?: Readonly<Record<string, unknown>>; workspace?: Readonly<Record<string, unknown>>},
): MergedConfiguration {
  const values: Record<string, unknown> = {}
  const sources: Record<string, ConfigurationLayer> = {}
  const rejected: MergedConfiguration["rejected"] = {}
  const unsupported = new Set<string>()
  if (!declaration) {
    for (const [key, value] of Object.entries(layers.deployment ?? {})) {
      if (typeof value !== "string") continue
      values[key] = value
      sources[key] = "deployment"
    }
    return {values, sources, rejected, unsupported: []}
  }
  const checked: Partial<Record<ConfigurationLayer, Record<string, unknown>>> = {}
  for (const layer of ["deployment", "workspace"] as const) {
    const given = layers[layer]
    if (!given) continue
    const result = checkLayer(declaration, given, layer, {check: "read"})
    checked[layer] = result.values
    if (result.rejected.length > 0) rejected[layer] = result.rejected
  }
  for (const entry of declaration) {
    const shipped = entry.default === undefined ? undefined : checkValue(entry, entry.default, "shipped")
    const byLayer: [ConfigurationLayer, unknown][] = [
      ["shipped", shipped],
      ["deployment", checked.deployment?.[entry.key]],
      ["workspace", checked.workspace?.[entry.key]],
    ]
    // A permitted layer's value these rules refused, unless a higher layer's own value replaces it: what the
    // miniapp would read is a value it can't be given.
    const appends = entry.type === "list" && entry.merge === "append"
    for (const layer of ["workspace", "deployment"] as const) {
      const given = layers[layer]?.[entry.key]
      if (given === undefined || !setByOf(entry).includes(layer)) continue
      if (checked[layer]?.[entry.key] === undefined) unsupported.add(entry.key)
      if (!appends) break
    }
    const present = byLayer.filter(([, value]) => value !== undefined)
    if (present.length === 0) continue
    if (entry.type === "list" && entry.merge === "append") {
      values[entry.key] = present.flatMap(([layer, items]) =>
        (items as Record<string, unknown>[]).map((item) => ({...item, source: layer})),
      )
      sources[entry.key] = present[present.length - 1][0]
      continue
    }
    const [layer, value] = present[present.length - 1]
    values[entry.key] = value
    sources[entry.key] = layer
  }
  return {values, sources, rejected, unsupported: [...unsupported]}
}

/** The file a checked value of this field names: a `file` value, or a `form` template's source document. */
function fileOf(field: ConfigurationField, value: unknown): ConfigurationFile | undefined {
  if (!value) return undefined
  if (field.type === "file") return value as ConfigurationFile
  if (field.type === "form") return (value as FormTemplate).file
  return undefined
}

/** Every file a set of checked values names, by SHA-256: `file` values and `form` templates' source documents. */
export function configurationFiles(
  declaration: ConfigurationDeclaration,
  values: Readonly<Record<string, unknown>>,
): ConfigurationFile[] {
  const files = new Map<string, ConfigurationFile>()
  const add = (file: ConfigurationFile | undefined) => file && files.set(file.sha256, file)
  for (const entry of declaration) {
    const value = values[entry.key]
    if (value === undefined) continue
    if (entry.type !== "list") {
      add(fileOf(entry, value))
      continue
    }
    for (const item of value as Record<string, unknown>[]) {
      for (const field of entry.fields) add(fileOf(field, item[field.key]))
    }
  }
  return [...files.values()]
}
