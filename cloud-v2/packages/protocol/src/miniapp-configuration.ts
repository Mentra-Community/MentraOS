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
  CONTROLLER_TYPES,
  FORM_ID,
  isSessionField,
  matchKey,
  parsePlace,
  type ConfigurationFile,
  type FormField,
  type FormTemplate,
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


const FormFieldSchema = z
  .object({
    id: z.string().regex(FORM_ID),
    label: z.string().min(1).max(200),
    type: z.enum(["text", "number", "date", "checkbox", "choice", "photo", "location", "sessionDate", "sessionPerson", "vin"]),
    options: z.array(z.string().min(1).max(200)).min(1).max(CONFIGURATION_LIMITS.maxFormOptions).optional(),
    required: z.literal(true).optional(),
    perSession: z.literal(true).optional(),
    hidden: z.literal(true).optional(),
    variants: z
      .array(
        z
          .object({
            when: z.object({place: z.string().min(1).max(100), is: z.array(z.string().min(1).max(200)).min(1).max(50)}).strict(),
            options: z.array(z.string().min(1).max(200)).min(1).max(CONFIGURATION_LIMITS.maxFormOptions).optional(),
            required: z.boolean().optional(),
            hidden: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20)
      .optional(),
  })
  .strict()
  .refine((field) => (field.type === "choice") === (field.options !== undefined), "a choice has options, and only a choice")

const unique = (ids: string[]) => new Set(ids).size === ids.length

/**
 * Why a template's variants can't stand (design: design_docs/platform/enterprise/form-conditional-questions/spec.md),
 * or null: each names a controller that exists, holds one value for the session and has a plain type and no variants
 * of its own, and is required when what depends on it can be; no value picks two
 * variants; a choice controller's values are its options; each variant changes something, options on choices only;
 * and nothing is both hidden and required.
 */
export function variantProblem(template: FormTemplate): string | null {
  const places = new Map<string, {field: FormField}>()
  for (const field of template.fields) places.set(field.id, {field})
  for (const table of template.tables) for (const column of table.columns) places.set(`${table.id}.${column.id}`, {field: column})
  const dependents: FormField[] = [...template.fields, ...template.tables.flatMap((table) => table.columns)]
  for (const field of dependents) {
    const name = field.label
    if (field.hidden && field.required) return `${name} can't be both hidden and required`
    if (!field.variants) continue
    const place = field.variants[0]!.when.place
    if (field.variants.some((variant) => variant.when.place !== place)) return `${name}'s variants depend on one field`
    const found = places.get(place)
    if (!found) return `${name} depends on ${place}, which isn't in the form`
    const controller = found.field
    if (found.field === field) return `${name} can't depend on itself`
    if (!CONTROLLER_TYPES.includes(controller.type)) return `${name} can't depend on ${controller.label}, a ${controller.type}`
    if (controller.variants) return `${controller.label} has variants, so ${name} can't depend on it`
    // One value for the session: a single field or a once-per-session column, never a value of each row.
    if ("table" in parsePlace(place) && !controller.perSession)
      return `${name} can't depend on ${controller.label}, which has a value per row`
    const seen = new Set<string>()
    for (const variant of field.variants) {
      if (variant.options === undefined && variant.required === undefined && variant.hidden === undefined)
        return `A variant of ${name} changes nothing`
      if (variant.options && field.type !== "choice") return `Only a choice has options: ${name}`
      if (variant.required && variant.hidden) return `${name} can't be both hidden and required`
      if (field.hidden && variant.hidden === false && variant.required === undefined)
        return `A variant that shows ${name} says whether it's required`
      for (const value of variant.when.is) {
        const key = matchKey(value)
        if (seen.has(key)) return `${value} picks two variants of ${name}`
        seen.add(key)
        if (controller.type === "choice" && !controller.options?.some((option) => matchKey(option) === key))
          return `${value} isn't one of ${controller.label}'s options`
      }
    }
    const requiredSomewhere = field.required === true || field.variants.some((variant) => variant.required === true)
    if (requiredSomewhere && !controller.required) return `${controller.label} is needed by ${name}, so it must be required`
  }
  return null
}

/** The template format, with its rules: unique ids, `perSession` on table columns only, options on choices only. */
export const FormTemplateSchema: z.ZodType<FormTemplate> = z
  .object({
    fields: z
      .array(FormFieldSchema)
      .max(CONFIGURATION_LIMITS.maxFormFields)
      .refine((fields) => fields.every((field) => !field.perSession), "perSession is for table columns only"),
    tables: z
      .array(
        z
          .object({
            id: z.string().regex(FORM_ID),
            label: z.string().min(1).max(200),
            columns: z
              .array(FormFieldSchema)
              .min(1)
              .max(CONFIGURATION_LIMITS.maxFormColumns)
              .refine((columns) => unique(columns.map((column) => column.id)), "column ids are unique in their table")
              .refine(
                (columns) => columns.every((column) => !isSessionField(column.type) || column.perSession),
                "a location, session date or session person column is once per session (perSession)",
              ),
          })
          .strict(),
      )
      .max(CONFIGURATION_LIMITS.maxFormTables),
    file: ConfigurationFileSchema.optional(),
    instructions: z
      .string()
      .refine((text) => utf8Bytes(text) <= CONFIGURATION_LIMITS.maxFormInstructionsBytes, "instructions are too long")
      .optional(),
  })
  .strict()
  .refine(
    (template) => unique([...template.fields.map((field) => field.id), ...template.tables.map((table) => table.id)]),
    "field and table ids are unique in the template",
  )
  .superRefine((template, context) => {
    const problem = variantProblem(template as FormTemplate)
    if (problem) context.addIssue({code: z.ZodIssueCode.custom, message: problem})
  }) as z.ZodType<FormTemplate>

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

function checkScalar(field: ConfigurationField, value: unknown, layer: ConfigurationLayer): unknown {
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
      const parsed = FormTemplateSchema.safeParse(value)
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

/** The value as the entry accepts it from this layer, or undefined when it doesn't match. */
export function checkValue(entry: ConfigurationEntry, value: unknown, layer: ConfigurationLayer): unknown {
  if (entry.type !== "list") return checkScalar(entry, value, layer)
  if (!Array.isArray(value) || value.length > (entry.maxItems ?? CONFIGURATION_LIMITS.maxListItems)) return undefined
  const items: Record<string, unknown>[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined
    const record = item as Record<string, unknown>
    if (Object.keys(record).some((key) => !entry.fields.some((field) => field.key === key))) return undefined
    const checked: Record<string, unknown> = {}
    for (const field of entry.fields) {
      if (record[field.key] === undefined) continue
      const fieldValue = checkScalar(field, record[field.key], layer)
      if (fieldValue === undefined) return undefined
      checked[field.key] = fieldValue
    }
    items.push(checked)
  }
  return items
}

/**
 * Check one layer's values against the declaration: only declared keys that layer may set, each of the right type.
 * `rejected` names the keys left out.
 */
export function checkLayer(
  declaration: ConfigurationDeclaration,
  values: Readonly<Record<string, unknown>>,
  layer: Exclude<ConfigurationLayer, "shipped">,
): {values: Record<string, unknown>; rejected: string[]} {
  const checked: Record<string, unknown> = {}
  const rejected: string[] = []
  for (const [key, value] of Object.entries(values)) {
    const entry = declaration.find((item) => item.key === key)
    const accepted = entry && setByOf(entry).includes(layer) ? checkValue(entry, value, layer) : undefined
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
 * The values a miniapp reads. Without a declaration (a bundle from before it), the deployment's string values pass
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
    const result = checkLayer(declaration, given, layer)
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
