/**
 * @fileoverview FormPreview: the form template editor, the same wherever a `form` setting is edited. Mentra Portal
 * draws every miniapp's `form` setting with it, and a miniapp can show it on the phone (Docs, for a worker's own modes).
 *
 * It shows a template's single fields, then each table with its columns: each one's label, type and options, and
 * Required and, on a column, Once per session. Without `onChange` it is read-only. With `onChange` every label, type,
 * option and flag can be changed, and fields, tables and columns added or removed; an added one gets a fresh id from
 * its label, and a rename never changes an id, since values are kept by id. Under each field and table, its display
 * names: what a worker sees and hears it and its options called in each language (`FORM_NAME_LANGUAGES`), folded
 * under one line; the form's own words stay for the filled form. With `source`, it also shows the source
 * document, the instructions for the AI and Process, which replaces the template below, edits included.
 *
 * One editor, each host's look: `controls` draws its inputs, menus, checkboxes, text boxes and buttons with the host's
 * own components (Mentra Portal's), and without it they are plain elements with a `mentra-form-*` class to style
 * them by (a miniapp on the phone). `layout="table"` lays each field out as a row under column headings, with a
 * choice's options folded away, for a wide screen; the default stacks them, for a phone.
 *
 * It holds no state and uses no hooks: the caller keeps the template, the document's bytes and whether Process is
 * running, and a host's React may differ from the one it was built with.
 */

import type {ReactNode} from "react"

import {
  allOptionsOf,
  CONTROLLER_TYPES,
  freshFormId,
  isSessionField,
  type FormField,
  type FormFieldType,
  type FormNames,
  type FormTable,
  type FormTemplate,
  type FormCondition,
  type FormVariant,
} from "../modules/configuration"

export {freshFormId}

export interface FormSource {
  /** What the document picker offers (`<input accept>`). */
  accept?: string
  /** A document was picked in the page's file input: the caller keeps its bytes and sets `template.file`. */
  onPick?(file: File): void
  /**
   * Instead of the page's file input, a button that asks the caller to pick a document its own way (a miniapp's
   * `session.blob.importFile`), then set `template.file`.
   */
  onChoose?(): void
  /** Opens or downloads the current document. */
  onOpen?(): void
  /** Process was pressed: the caller sends the document and instructions, then replaces the template. */
  onProcess(): void
  processing: boolean
  /** Why processing failed, shown in place of the template. */
  error?: string | null
}

/** The host's controls. Each takes what it shows and reports changes as values; it draws its own markup. */
export interface FormControls {
  Input(props: {value: string; label: string; disabled?: boolean; onChange(value: string): void}): ReactNode
  Select(props: {
    value: string
    label: string
    options: {value: string; label: string}[]
    disabled?: boolean
    onChange(value: string): void
  }): ReactNode
  /** `label` names the box; under column headings the heading says it, so a host may show it to assistive technology only. */
  Checkbox(props: {checked: boolean; label: string; disabled?: boolean; onChange(checked: boolean): void}): ReactNode
  /** Grows with its text where the host can. `purpose`: the instructions for the AI, or a choice's options. */
  Textarea(props: {
    value: string
    label: string
    purpose: "instructions" | "options"
    placeholder?: string
    readOnly?: boolean
    disabled?: boolean
    onChange(value: string): void
    onBlur?(): void
  }): ReactNode
  /** `primary` is the one main action (Process); `remove` takes something away. */
  Button(props: {
    children: ReactNode
    label?: string
    kind?: "primary" | "remove"
    disabled?: boolean
    onClick(): void
  }): ReactNode
}

export interface FormPreviewProps {
  template: FormTemplate
  /** Every change, as the whole template. Without it the editor is read-only. */
  onChange?(template: FormTemplate): void
  /** The source document, instructions and Process, for a setting that declares a process route. */
  source?: FormSource
  disabled?: boolean
  className?: string
  /** Words to say instead of the editor's own (`FORM_PREVIEW_COPY`): a miniapp's names for them. */
  copy?: Partial<FormPreviewCopy>
  /** The host's controls; plain elements without them. */
  controls?: Partial<FormControls>
  /** `table`: rows under column headings, for a wide screen. The default stacks each field's controls. */
  layout?: "stacked" | "table"
}

const TYPES: {type: FormFieldType; label: string}[] = [
  {type: "text", label: "Text"},
  {type: "number", label: "Number"},
  {type: "date", label: "Date"},
  {type: "checkbox", label: "Checkbox"},
  {type: "choice", label: "Choice"},
  {type: "photo", label: "Photos"},
  {type: "location", label: "Location"},
  {type: "sessionDate", label: "Session date"},
  {type: "userEmail", label: "User email"},
  {type: "userName", label: "User name"},
  {type: "vin", label: "VIN"},
]
const TYPE_OPTIONS = TYPES.map((item) => ({value: item.type, label: item.label}))

export const FORM_PREVIEW_COPY = {
  title: "Form template",
  document: "Source document",
  instructions: "Instructions for the AI",
  process: "Process",
  processNote: "Processing replaces the form template below, including your edits.",
  processing: "Processing the document…",
  fields: "Fields",
  required: "Required",
  perSession: "Once per session",
  options: "Options, one per line",
  remove: "Remove",
  choose: "Choose a file",
  addField: "Add a field",
  addTable: "Add a table",
  addColumn: "Add a column",
  empty: "No fields yet.",
  name: "Name",
  type: "Type",
  optionsHeading: "Options",
  /** A choice's folded options: `{count}` is how many, two or more. */
  optionCount: "{count} options",
  oneOption: "1 option",
  /** A case with no list of its own: it keeps the row's. */
  sameOptions: "The row's options",
  hidden: "Hidden",
  dependsOn: "Depends on",
  nothing: "Nothing",
  /** A case's values: `{label}` is the answer it depends on. */
  when: "When {label} is (comma-separated)",
  /** The cases' heading over their values. */
  whenHeading: "When {label} is",
  /** The field's own options, required and hidden: for any value no case names. */
  anyOther: "Any other {label}: the row's own options, Required and Hidden",
  addCase: "Add a case",
  /** A further answer a case needs: "And when Area is …". */
  addCondition: "And when…",
  andWhen: "And when, for",
  /** A further condition's values: `{label}` is the answer. */
  andIs: "{label} is (comma-separated)",
  /** Read-only: `{label}` is what it depends on, `{count}` its cases. */
  byCount: "By {label}: {count} cases",
  /** Folded display names: `{names}` is what a worker sees it called, in each language. */
  shownAs: "Workers see: {names}",
  /** A place with no display names: workers see the form's own words. */
  notNamed: "Workers see the form's words",
  /** The display names' first column: the form's own words. */
  onTheForm: "On the form",
  en: "English",
  es: "Spanish",
  uk: "Ukrainian",
} as const

/** The languages a form's display names are written in: what workers may use. */
export const FORM_NAME_LANGUAGES = ["en", "es", "uk"] as const

/** The editor's words, by what each names. */
export type FormPreviewCopy = Record<keyof typeof FORM_PREVIEW_COPY, string>

/** An empty template: nothing to fill yet. */
export const emptyFormTemplate = (): FormTemplate => ({fields: [], tables: []})

/** The plain controls: elements with `mentra-form-*` classes, for a host that styles those. */
const PLAIN: FormControls = {
  Input: ({value, label, disabled, onChange}) => (
    <input
      className="mentra-form-input"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
  Select: ({value, label, options, disabled, onChange}) => (
    <select
      className="mentra-form-select"
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
  Checkbox: ({checked, label, disabled, onChange}) => (
    <label className="mentra-form-flag">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  ),
  Textarea: ({value, label, purpose, placeholder, readOnly, disabled, onChange, onBlur}) => (
    <textarea
      className={`mentra-form-${purpose}`}
      aria-label={label}
      placeholder={placeholder}
      value={value}
      readOnly={readOnly}
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      onBlur={onBlur}
    />
  ),
  Button: ({children, label, disabled, onClick}) => (
    <button type="button" className="mentra-form-button" aria-label={label} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
}

/**
 * The field with a new type: a choice starts with one option, any other type has none. A session field's column
 * (`isSessionField`) is once per session: a session has one of each. A user name is never required: some accounts
 * have none.
 */
function retyped(field: FormField, type: FormFieldType, column: boolean): FormField {
  const {options: _options, ...kept} = field
  const rest = type === "userName" ? notRequired(kept) : kept
  if (type === "choice") return {...rest, type, options: field.options?.length ? field.options : ["Option 1"]}
  return isSessionField(type) && column ? {...rest, type, perSession: true} : {...rest, type}
}

/** The field required nowhere, as a user name must be: its own flag off, and each case that said required says not. */
function notRequired(field: FormField): FormField {
  const {required: _required, variants, ...rest} = field
  if (!variants) return rest
  return {...rest, variants: variants.map((variant) => (variant.required ? {...variant, required: false} : variant))}
}

/** The field with a flag on or off: a flag is `true` or absent. */
function flagged(field: FormField, flag: "required" | "perSession" | "hidden", on: boolean): FormField {
  const {[flag]: _flag, ...rest} = field
  return on ? {...rest, [flag]: true} : rest
}

/**
 * Display names with one language's changed: empty ones dropped, none at all when every one is. English is always
 * there while any other is: the form's own words until it's typed.
 */
function renamed(names: FormNames | undefined, text: string, language: string, value: string): FormNames | undefined {
  const next: Partial<Record<string, string>> = {...names, [language]: value}
  for (const key of Object.keys(next)) if (!next[key]?.trim()) delete next[key]
  if (!Object.keys(next).length) return undefined
  return {...next, en: next.en ?? text}
}

/** The field without names for options it no longer has: a renamed option's names would never be shown. */
function withOwnOptionNames(field: FormField): FormField {
  const {optionNames, ...rest} = field
  if (!optionNames) return field
  const options = allOptionsOf(field)
  const kept = Object.fromEntries(Object.entries(optionNames).filter(([option]) => options.includes(option)))
  return Object.keys(kept).length ? {...rest, optionNames: kept} : rest
}

/** The answers a field can depend on: single values for the session, of a plain type. A loop is refused at save. */
function controllersOf(template: FormTemplate): {place: string; label: string}[] {
  const plain = (field: FormField) => CONTROLLER_TYPES.includes(field.type)
  return [
    ...template.fields.filter(plain).map((field) => ({place: field.id, label: field.label})),
    ...template.tables.flatMap((table) =>
      table.columns
        .filter((column) => column.perSession && plain(column))
        .map((column) => ({place: `${table.id}.${column.id}`, label: column.label})),
    ),
  ]
}

/** The field depending on another answer, or on nothing: a new dependency starts with one case to fill in. */
function dependent(field: FormField, place: string): FormField {
  const {variants: _variants, ...rest} = field
  if (!place) return rest
  const keep = field.variants?.map((variant) => ({
    ...variant,
    when: [{...variant.when[0]!, place}, ...variant.when.slice(1)],
  }))
  return {...rest, variants: keep?.length ? keep : [{when: [{place, is: []}]}]}
}

/** The answers a column can also depend on row by row: its table's other plain columns, not once per session. */
const rowControllersOf = (table: FormTable, column: FormField): {place: string; label: string}[] =>
  column.perSession
    ? []
    : table.columns
        .filter((other) => other !== column && !other.perSession && CONTROLLER_TYPES.includes(other.type))
        .map((other) => ({place: `${table.id}.${other.id}`, label: other.label}))

/** Comma-separated values as a condition's list, each trimmed of what typing left at its start. */
const valuesOf = (text: string) => text.split(",").map((item) => item.trimStart())

const templateIds = (template: FormTemplate) => [
  ...template.fields.map((field) => field.id),
  ...template.tables.map((table) => table.id),
]

/** What one editor draws with: its words, its controls and its layout. */
interface Kit {
  copy: FormPreviewCopy
  ui: FormControls
  table: boolean
  /** The answers a field can depend on: single values for the session. */
  controllers: {place: string; label: string}[]
}

/** The answers one field can depend on: the session's single values, and for a column its table's row values. */
type Pool = {place: string; label: string}[]

export function FormPreview({
  template,
  onChange,
  source,
  disabled = false,
  className,
  copy: words,
  controls,
  layout = "stacked",
}: FormPreviewProps): ReactNode {
  const kit: Kit = {
    copy: {...FORM_PREVIEW_COPY, ...words},
    ui: {...PLAIN, ...controls},
    table: layout === "table",
    controllers: controllersOf(template),
  }
  const {copy, ui} = kit
  const editable = onChange !== undefined && !disabled
  const set = (next: Partial<FormTemplate>) => onChange?.({...template, ...next})
  const setField = (index: number, field: FormField | null) =>
    set({
      fields:
        field === null
          ? template.fields.filter((_, at) => at !== index)
          : template.fields.map((old, at) => (at === index ? field : old)),
    })
  const setTable = (index: number, table: FormTable | null) =>
    set({
      tables:
        table === null
          ? template.tables.filter((_, at) => at !== index)
          : template.tables.map((old, at) => (at === index ? table : old)),
    })

  return (
    <div
      className={["mentra-form", kit.table ? "mentra-form-table-layout" : null, className].filter(Boolean).join(" ")}>
      {source ? (
        <div className="mentra-form-source">
          <div className="mentra-form-row">
            <span className="mentra-form-label">{copy.document}</span>
            {template.file ? (
              source.onOpen ? (
                <button type="button" className="mentra-form-link" onClick={source.onOpen}>
                  {template.file.name}
                </button>
              ) : (
                <span className="mentra-form-file">{template.file.name}</span>
              )
            ) : null}
            {editable && source.onChoose ? (
              <ui.Button disabled={source.processing} onClick={source.onChoose}>
                {copy.choose}
              </ui.Button>
            ) : editable ? (
              <input
                type="file"
                aria-label={copy.document}
                accept={source.accept}
                disabled={source.processing}
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  if (file) source.onPick?.(file)
                  event.target.value = ""
                }}
              />
            ) : null}
          </div>
          <div className="mentra-form-row">
            <span className="mentra-form-label">{copy.instructions}</span>
            <ui.Textarea
              label={copy.instructions}
              purpose="instructions"
              value={template.instructions ?? ""}
              readOnly={!editable}
              disabled={source.processing}
              onChange={(value) => {
                const {instructions: _old, ...rest} = template
                onChange?.(value ? {...rest, instructions: value} : rest)
              }}
            />
          </div>
          {editable ? (
            <div className="mentra-form-process">
              <ui.Button kind="primary" disabled={source.processing || !template.file} onClick={source.onProcess}>
                {copy.process}
              </ui.Button>
              <span className="mentra-form-note">{copy.processNote}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {source?.processing ? (
        <p className="mentra-form-status" role="status">
          {copy.processing}
        </p>
      ) : source?.error ? (
        <p className="mentra-form-error" role="alert">
          {source.error}
        </p>
      ) : (
        <>
          <section className="mentra-form-fields" aria-label={copy.fields}>
            {template.fields.length === 0 && template.tables.length === 0 ? (
              <p className="mentra-form-empty">{copy.empty}</p>
            ) : null}
            {editable && kit.table && template.fields.length > 0 ? <Headings kit={kit} column={false} /> : null}
            {template.fields.map((field, index) => (
              <FieldRow
                key={field.id}
                field={field}
                editable={editable}
                kit={kit}
                onChange={(next) => setField(index, next)}
              />
            ))}
            {editable ? (
              <ui.Button
                onClick={() =>
                  set({
                    fields: [
                      ...template.fields,
                      {id: freshFormId("New field", templateIds(template)), label: "New field", type: "text"},
                    ],
                  })
                }>
                {copy.addField}
              </ui.Button>
            ) : null}
          </section>
          {template.tables.map((table, index) => (
            <TableSection
              key={table.id}
              table={table}
              editable={editable}
              kit={kit}
              onChange={(next) => setTable(index, next)}
            />
          ))}
          {editable ? (
            <ui.Button
              onClick={() =>
                set({
                  tables: [
                    ...template.tables,
                    {
                      id: freshFormId("New table", templateIds(template)),
                      label: "New table",
                      columns: [{id: "new_column", label: "New column", type: "text"}],
                    },
                  ],
                })
              }>
              {copy.addTable}
            </ui.Button>
          ) : null}
        </>
      )}
    </div>
  )
}

/**
 * A long list folded under its count ("98 options"), open while it's edited: an outside click or Escape closes it, like
 * any dropdown. The page's listeners go once it's gone. No hooks: a host's React may differ from the one this was built
 * with, and a ref callback is all React versions alike.
 */
function Folded({count, copy, children}: {count: number; copy: FormPreviewCopy; children: ReactNode}): ReactNode {
  return (
    <details className="mentra-form-options-box" ref={closesOutside}>
      <summary>
        {count === 0
          ? copy.sameOptions
          : count === 1
            ? copy.oneOption
            : copy.optionCount.replace("{count}", String(count))}
      </summary>
      {children}
    </details>
  )
}

const watched = new WeakSet<HTMLDetailsElement>()

/** Closes a folded list on a press outside it or on Escape; inside a shadow root too, by the event's composed path. */
function closesOutside(details: HTMLDetailsElement | null): void {
  if (!details || watched.has(details)) return
  watched.add(details)
  const page = details.ownerDocument
  const stop = () => {
    page.removeEventListener("pointerdown", onPress, true)
    page.removeEventListener("keydown", onKey, true)
  }
  const onPress = (event: Event) => {
    if (!details.isConnected) return stop()
    if (details.open && !event.composedPath().includes(details)) details.open = false
  }
  const onKey = (event: KeyboardEvent) => {
    if (!details.isConnected) return stop()
    if (details.open && event.key === "Escape") {
      details.open = false
      details.querySelector("summary")?.focus()
    }
  }
  page.addEventListener("pointerdown", onPress, true)
  page.addEventListener("keydown", onKey, true)
}

/** The table layout's column headings, over a list of fields or a table's columns. */
function Headings({kit, column}: {kit: Kit; column: boolean}): ReactNode {
  const {copy} = kit
  return (
    <div className="mentra-form-head" aria-hidden="true">
      <span>{copy.name}</span>
      <span>{copy.type}</span>
      <span>{copy.dependsOn}</span>
      <span>{copy.optionsHeading}</span>
      <span>{copy.required}</span>
      <span>{copy.hidden}</span>
      {/* A single field has no Once per session: its cell stays, so the rows line up under a table's. */}
      <span>{column ? copy.perSession : null}</span>
      <span />
    </div>
  )
}

function TableSection({
  table,
  editable,
  kit,
  onChange,
}: {
  table: FormTable
  editable: boolean
  kit: Kit
  onChange(table: FormTable | null): void
}): ReactNode {
  const {copy, ui} = kit
  const setColumn = (index: number, column: FormField | null) => {
    const columns =
      column === null
        ? table.columns.filter((_, at) => at !== index)
        : table.columns.map((old, at) => (at === index ? column : old))
    // A table keeps at least one column: removing the last removes the table.
    onChange(columns.length === 0 ? null : {...table, columns})
  }
  return (
    <section className="mentra-form-table" aria-label={table.label}>
      <div className="mentra-form-row">
        {editable ? (
          <ui.Input label="Table name" value={table.label} onChange={(label) => onChange({...table, label})} />
        ) : (
          <span className="mentra-form-table-label">{table.label}</span>
        )}
        {editable ? (
          <ui.Button kind="remove" label={`${copy.remove} ${table.label}`} onClick={() => onChange(null)}>
            {copy.remove}
          </ui.Button>
        ) : null}
      </div>
      <NamesBox
        kit={kit}
        editable={editable}
        rows={[
          {
            text: table.label,
            names: table.names,
            onChange: (names) => {
              const {names: _names, ...rest} = table
              onChange(names ? {...rest, names} : rest)
            },
          },
        ]}
      />
      {editable && kit.table ? <Headings kit={kit} column /> : null}
      {table.columns.map((column, index) => (
        <FieldRow
          key={column.id}
          field={column}
          column
          rows={rowControllersOf(table, column)}
          editable={editable}
          kit={kit}
          onChange={(next) => setColumn(index, next)}
        />
      ))}
      {editable ? (
        <ui.Button
          onClick={() =>
            onChange({
              ...table,
              columns: [
                ...table.columns,
                {
                  id: freshFormId(
                    "New column",
                    table.columns.map((item) => item.id),
                  ),
                  label: "New column",
                  type: "text",
                },
              ],
            })
          }>
          {copy.addColumn}
        </ui.Button>
      ) : null}
    </section>
  )
}

function FieldRow({
  field,
  column = false,
  rows = [],
  editable,
  kit,
  onChange: change,
}: {
  field: FormField
  column?: boolean
  rows?: Pool
  editable: boolean
  kit: Kit
  onChange(field: FormField | null): void
}): ReactNode {
  const {copy, ui} = kit
  const onChange = (next: FormField | null) => change(next && withOwnOptionNames(next))
  const type = TYPES.find((item) => item.type === field.type)?.label ?? field.type
  const names = (
    <NamesBox
      kit={kit}
      editable={editable}
      rows={[
        {
          text: field.label,
          names: field.names,
          onChange: (next: FormNames | undefined) => {
            const {names: _names, ...rest} = field
            onChange(next ? {...rest, names: next} : rest)
          },
        },
        ...(field.type === "choice"
          ? allOptionsOf(field).map((option) => ({
              text: option,
              names: field.optionNames?.[option],
              onChange: (next: FormNames | undefined) => {
                const {[option]: _old, ...others} = field.optionNames ?? {}
                const optionNames = next ? {...others, [option]: next} : others
                const {optionNames: _names, ...rest} = field
                onChange(Object.keys(optionNames).length ? {...rest, optionNames} : rest)
              },
            }))
          : []),
      ]}
    />
  )
  const pool: Pool = [
    ...kit.controllers.filter((item) => item.place !== field.id && !item.place.endsWith(`.${field.id}`)),
    ...rows,
  ]
  if (!editable) {
    const by = pool.find((item) => item.place === field.variants?.[0]?.when[0]?.place)?.label
    const flags = [
      field.required ? copy.required : null,
      field.perSession ? copy.perSession : null,
      field.hidden ? copy.hidden : null,
      field.variants
        ? copy.byCount.replace("{label}", by ?? "").replace("{count}", String(field.variants.length))
        : null,
    ].filter(Boolean)
    return (
      <div className="mentra-form-field">
        <span className="mentra-form-field-label">{field.label}</span>
        <span className="mentra-form-type">{type}</span>
        {flags.length ? <span className="mentra-form-flags">{flags.join(" · ")}</span> : null}
        {field.options ? <span className="mentra-form-options">{field.options.join(", ")}</span> : null}
        {names}
      </div>
    )
  }
  const options =
    field.type === "choice" ? (
      <ui.Textarea
        label={`${field.label} ${copy.options}`}
        purpose="options"
        placeholder={copy.options}
        value={(field.options ?? []).join("\n")}
        onChange={(value) => onChange({...field, options: value.split("\n")})}
        // Blank lines are left while typing, so a new line can be started, and dropped once the box is left.
        onBlur={() =>
          onChange({...field, options: (field.options ?? []).map((option) => option.trim()).filter(Boolean)})
        }
      />
    ) : null
  const once = column ? (
    <ui.Checkbox
      label={copy.perSession}
      checked={field.perSession === true}
      disabled={isSessionField(field.type)}
      onChange={(on) => onChange(flagged(field, "perSession", on))}
    />
  ) : null
  const place = field.variants?.[0]?.when[0]?.place ?? ""
  const depends = (
    <ui.Select
      label={`${field.label} ${copy.dependsOn}`}
      value={place}
      options={[{value: "", label: copy.nothing}, ...pool.map((item) => ({value: item.place, label: item.label}))]}
      onChange={(next) => onChange(dependent(field, next))}
    />
  )
  const hidden = (
    <ui.Checkbox
      label={copy.hidden}
      checked={field.hidden === true}
      onChange={(on) => onChange(flagged(field, "hidden", on))}
    />
  )
  return (
    <>
      <div className="mentra-form-field">
        <ui.Input label="Name" value={field.label} onChange={(label) => onChange({...field, label})} />
        <ui.Select
          label={`${field.label} type`}
          value={field.type}
          options={TYPE_OPTIONS}
          onChange={(next) => onChange(retyped(field, next as FormFieldType, column))}
        />
        {kit.table ? depends : null}
        {kit.table ? (
          options ? (
            <Folded count={field.options?.length ?? 0} copy={copy}>
              {options}
            </Folded>
          ) : (
            <span className="mentra-form-options-none" />
          )
        ) : null}
        <ui.Checkbox
          label={copy.required}
          checked={field.required === true}
          disabled={field.type === "userName"}
          onChange={(on) => onChange(flagged(field, "required", on))}
        />
        {hidden}
        {once}
        {kit.table && !column ? <span /> : null}
        <ui.Button kind="remove" label={`${copy.remove} ${field.label}`} onClick={() => onChange(null)}>
          {copy.remove}
        </ui.Button>
        {kit.table ? null : options}
        {kit.table ? null : depends}
      </div>
      {names}
      {field.variants ? <Cases field={field} pool={pool} kit={kit} onChange={onChange} /> : null}
    </>
  )
}

/** One text's display names in the box: the form's own words, its names, and where a change goes. */
type NamesRow = {text: string; names: FormNames | undefined; onChange(names: FormNames | undefined): void}

/**
 * Display names under a field or table, folded under one line saying what workers see it called: open, a row for it
 * and one for each of its options, the form's own words then a box per language. Read-only, the line alone.
 */
function NamesBox({rows, kit, editable}: {rows: NamesRow[]; kit: Kit; editable: boolean}): ReactNode {
  const {copy, ui} = kit
  const own = rows[0]!.names
  const line = own
    ? copy.shownAs.replace("{names}", FORM_NAME_LANGUAGES.flatMap((language) => own[language] ?? []).join(" · "))
    : copy.notNamed
  if (!editable) return <span className="mentra-form-names-line">{line}</span>
  return (
    <details className="mentra-form-names" ref={closesOutside}>
      <summary>{line}</summary>
      <div className="mentra-form-names-grid">
        <span className="mentra-form-names-head">{copy.onTheForm}</span>
        {FORM_NAME_LANGUAGES.map((language) => (
          <span key={language} className="mentra-form-names-head">
            {copy[language]}
          </span>
        ))}
        {rows.map((row) => [
          <span key={`${row.text}:text`} className="mentra-form-names-text">
            {row.text}
          </span>,
          ...FORM_NAME_LANGUAGES.map((language) => (
            <ui.Input
              key={`${row.text}:${language}`}
              label={`${row.text} ${copy[language]}`}
              value={row.names?.[language] ?? ""}
              onChange={(value) => row.onChange(renamed(row.names, row.text, language, value))}
            />
          )),
        ])}
      </div>
    </details>
  )
}

/**
 * A field's cases, under its row: for each, the values of the answer it depends on that pick it, any further answers
 * that must hold too ("and when Area is …"), and what it changes (the options, Required, Hidden). The row's own hold
 * for any other values.
 */
function Cases({
  field,
  pool,
  kit,
  onChange,
}: {
  field: FormField
  pool: Pool
  kit: Kit
  onChange(field: FormField | null): void
}): ReactNode {
  const {copy, ui} = kit
  const variants = field.variants ?? []
  const labelOf = (place: string) => pool.find((item) => item.place === place)?.label ?? ""
  const label = labelOf(variants[0]?.when[0]?.place ?? "")
  const setCase = (index: number, variant: FormVariant | null) => {
    const next =
      variant === null
        ? variants.filter((_, at) => at !== index)
        : variants.map((old, at) => (at === index ? variant : old))
    const {variants: _variants, ...rest} = field
    onChange(next.length ? {...field, variants: next} : rest)
  }
  const setCondition = (variant: FormVariant, at: number, condition: FormCondition | null): FormVariant => ({
    ...variant,
    when:
      condition === null
        ? variant.when.filter((_, index) => index !== at)
        : variant.when.map((old, index) => (index === at ? condition : old)),
  })
  /** A case's flag, said explicitly: a case that shows a hidden field must say whether it's required. */
  const flag = (variant: FormVariant, name: "required" | "hidden", on: boolean): FormVariant => ({
    ...variant,
    [name]: on,
  })
  return (
    <div className="mentra-form-cases">
      {kit.table ? (
        <div className="mentra-form-case-head" aria-hidden="true">
          <span>{copy.whenHeading.replace("{label}", label)}</span>
          <span>{field.type === "choice" ? copy.optionsHeading : null}</span>
          <span>{copy.required}</span>
          <span>{copy.hidden}</span>
          <span />
        </div>
      ) : null}
      {variants.map((variant, index) => {
        const first = variant.when[0]!
        const unused = pool.filter((item) => !variant.when.some((condition) => condition.place === item.place))
        return (
          <div key={index} className="mentra-form-case-block">
            <div className="mentra-form-case">
              <ui.Input
                label={copy.when.replace("{label}", label)}
                value={first.is.join(", ")}
                onChange={(value) => setCase(index, setCondition(variant, 0, {...first, is: valuesOf(value)}))}
              />
              {field.type === "choice" ? (
                // Folded like the row's own list: a case's list can be as long (89 codes).
                kit.table ? (
                  <Folded count={(variant.options ?? []).filter(Boolean).length} copy={copy}>
                    <ui.Textarea
                      label={`${field.label} ${copy.options}: ${first.is.join(", ")}`}
                      purpose="options"
                      placeholder={copy.options}
                      value={(variant.options ?? []).join("\n")}
                      onChange={(value) => {
                        const {options: _options, ...rest} = variant
                        setCase(index, value ? {...rest, options: value.split("\n")} : rest)
                      }}
                      onBlur={() => {
                        const options = (variant.options ?? []).map((option) => option.trim()).filter(Boolean)
                        const {options: _options, ...rest} = variant
                        setCase(index, {
                          ...(options.length ? {...rest, options} : rest),
                          when: variant.when.map((condition) => ({
                            ...condition,
                            is: condition.is.map((item) => item.trim()).filter(Boolean),
                          })),
                        })
                      }}
                    />
                  </Folded>
                ) : (
                  <ui.Textarea
                    label={`${field.label} ${copy.options}: ${first.is.join(", ")}`}
                    purpose="options"
                    placeholder={copy.options}
                    value={(variant.options ?? []).join("\n")}
                    onChange={(value) => {
                      const {options: _options, ...rest} = variant
                      setCase(index, value ? {...rest, options: value.split("\n")} : rest)
                    }}
                    onBlur={() => {
                      const options = (variant.options ?? []).map((option) => option.trim()).filter(Boolean)
                      const {options: _options, ...rest} = variant
                      setCase(index, {
                        ...(options.length ? {...rest, options} : rest),
                        when: variant.when.map((condition) => ({
                          ...condition,
                          is: condition.is.map((item) => item.trim()).filter(Boolean),
                        })),
                      })
                    }}
                  />
                )
              ) : (
                <span />
              )}
              <ui.Checkbox
                label={copy.required}
                checked={variant.required ?? field.required === true}
                disabled={field.type === "userName"}
                onChange={(on) => setCase(index, flag(variant, "required", on))}
              />
              <ui.Checkbox
                label={copy.hidden}
                checked={variant.hidden ?? field.hidden === true}
                onChange={(on) => setCase(index, flag(variant, "hidden", on))}
              />
              <ui.Button
                kind="remove"
                label={`${copy.remove} ${first.is.join(", ")}`}
                onClick={() => setCase(index, null)}>
                {copy.remove}
              </ui.Button>
            </div>
            {variant.when.slice(1).map((condition, at) => (
              <div key={at} className="mentra-form-and">
                <ui.Select
                  label={`${copy.andWhen} ${first.is.join(", ")}`}
                  value={condition.place}
                  options={[...pool.filter((item) => item.place === condition.place), ...unused].map((item) => ({
                    value: item.place,
                    label: item.label,
                  }))}
                  onChange={(place) => setCase(index, setCondition(variant, at + 1, {...condition, place}))}
                />
                <ui.Input
                  label={copy.andIs.replace("{label}", labelOf(condition.place))}
                  value={condition.is.join(", ")}
                  onChange={(value) =>
                    setCase(index, setCondition(variant, at + 1, {...condition, is: valuesOf(value)}))
                  }
                />
                <ui.Button
                  kind="remove"
                  label={`${copy.remove} ${labelOf(condition.place)}`}
                  onClick={() => setCase(index, setCondition(variant, at + 1, null))}>
                  {copy.remove}
                </ui.Button>
              </div>
            ))}
            {unused.length && variant.when.length < 3 ? (
              <ui.Button
                onClick={() =>
                  setCase(index, {...variant, when: [...variant.when, {place: unused[0]!.place, is: []}]})
                }>
                {copy.addCondition}
              </ui.Button>
            ) : null}
          </div>
        )
      })}
      <p className="mentra-form-note">{copy.anyOther.replace("{label}", label)}</p>
      <ui.Button
        onClick={() =>
          onChange({...field, variants: [...variants, {when: [{place: variants[0]!.when[0]!.place, is: []}]}]})
        }>
        {copy.addCase}
      </ui.Button>
    </div>
  )
}
