/**
 * @fileoverview FormPreview: the form template editor, the same wherever a `form` setting is edited. Mentra Portal
 * draws every miniapp's `form` setting with it, and a miniapp can show it on the phone (Docs, for a worker's own modes).
 *
 * It shows a template's single fields, then each table with its columns: each one's label, type and options, and
 * Required and, on a column, Once per session. Without `onChange` it is read-only. With `onChange` every label, type,
 * option and flag can be changed, and fields, tables and columns added or removed; an added one gets a fresh id from
 * its label, and a rename never changes an id, since values are kept by id. With `source`, it also shows the source
 * document, the instructions for the AI and Process, which replaces the template below, edits included.
 *
 * It holds no state of its own: the caller keeps the template, the document's bytes and whether Process is running.
 * It is unstyled beyond its markup; every element has a `mentra-form-*` class to style it by.
 */

import type {ReactNode} from "react"

import {freshFormId, type FormField, type FormFieldType, type FormTable, type FormTemplate} from "../modules/configuration"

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
}

const TYPES: {type: FormFieldType; label: string}[] = [
  {type: "text", label: "Text"},
  {type: "number", label: "Number"},
  {type: "date", label: "Date"},
  {type: "checkbox", label: "Checkbox"},
  {type: "choice", label: "Choice"},
  {type: "photo", label: "Photos"},
]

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
} as const

/** The editor's words, by what each names. */
export type FormPreviewCopy = Record<keyof typeof FORM_PREVIEW_COPY, string>

/** An empty template: nothing to fill yet. */
export const emptyFormTemplate = (): FormTemplate => ({fields: [], tables: []})

/** The field with a new type: a choice starts with one option, any other type has none. */
function retyped(field: FormField, type: FormFieldType): FormField {
  const {options: _options, ...rest} = field
  return type === "choice" ? {...rest, type, options: field.options?.length ? field.options : ["Option 1"]} : {...rest, type}
}

/** The field with a flag on or off: a flag is `true` or absent. */
function flagged(field: FormField, flag: "required" | "perSession", on: boolean): FormField {
  const {[flag]: _flag, ...rest} = field
  return on ? {...rest, [flag]: true} : rest
}

const templateIds = (template: FormTemplate) => [...template.fields.map((field) => field.id), ...template.tables.map((table) => table.id)]

export function FormPreview({template, onChange, source, disabled = false, className, copy: words}: FormPreviewProps): ReactNode {
  const copy = {...FORM_PREVIEW_COPY, ...words}
  const editable = onChange !== undefined && !disabled
  const set = (next: Partial<FormTemplate>) => onChange?.({...template, ...next})
  const setField = (index: number, field: FormField | null) =>
    set({fields: field === null ? template.fields.filter((_, at) => at !== index) : template.fields.map((old, at) => (at === index ? field : old))})
  const setTable = (index: number, table: FormTable | null) =>
    set({tables: table === null ? template.tables.filter((_, at) => at !== index) : template.tables.map((old, at) => (at === index ? table : old))})

  return (
    <div className={["mentra-form", className].filter(Boolean).join(" ")}>
      {source ? (
        <div className="mentra-form-source">
          <label className="mentra-form-row">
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
              <button type="button" className="mentra-form-button" disabled={source.processing} onClick={source.onChoose}>
                {copy.choose}
              </button>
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
          </label>
          <label className="mentra-form-row">
            <span className="mentra-form-label">{copy.instructions}</span>
            <textarea
              className="mentra-form-instructions"
              aria-label={copy.instructions}
              value={template.instructions ?? ""}
              readOnly={!editable}
              disabled={source.processing}
              onChange={(event) => {
                const {instructions: _old, ...rest} = template
                onChange?.(event.target.value ? {...rest, instructions: event.target.value} : rest)
              }}
            />
          </label>
          {editable ? (
            <div className="mentra-form-process">
              <button type="button" className="mentra-form-button" disabled={source.processing || !template.file} onClick={source.onProcess}>
                {copy.process}
              </button>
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
            {template.fields.length === 0 && template.tables.length === 0 ? <p className="mentra-form-empty">{copy.empty}</p> : null}
            {template.fields.map((field, index) => (
              <FieldRow key={field.id} field={field} editable={editable} copy={copy} onChange={(next) => setField(index, next)} />
            ))}
            {editable ? (
              <button
                type="button"
                className="mentra-form-button"
                onClick={() => set({fields: [...template.fields, {id: freshFormId("New field", templateIds(template)), label: "New field", type: "text"}]})}
              >
                {copy.addField}
              </button>
            ) : null}
          </section>
          {template.tables.map((table, index) => (
            <TableSection key={table.id} table={table} editable={editable} copy={copy} onChange={(next) => setTable(index, next)} />
          ))}
          {editable ? (
            <button
              type="button"
              className="mentra-form-button"
              onClick={() =>
                set({
                  tables: [
                    ...template.tables,
                    {id: freshFormId("New table", templateIds(template)), label: "New table", columns: [{id: "new_column", label: "New column", type: "text"}]},
                  ],
                })
              }
            >
              {copy.addTable}
            </button>
          ) : null}
        </>
      )}
    </div>
  )
}

function TableSection({
  table,
  editable,
  copy,
  onChange,
}: {
  table: FormTable
  editable: boolean
  copy: FormPreviewCopy
  onChange(table: FormTable | null): void
}): ReactNode {
  const setColumn = (index: number, column: FormField | null) => {
    const columns = column === null ? table.columns.filter((_, at) => at !== index) : table.columns.map((old, at) => (at === index ? column : old))
    // A table keeps at least one column: removing the last removes the table.
    onChange(columns.length === 0 ? null : {...table, columns})
  }
  return (
    <section className="mentra-form-table" aria-label={table.label}>
      <div className="mentra-form-row">
        {editable ? (
          <input className="mentra-form-input mentra-form-table-label" aria-label="Table name" value={table.label} onChange={(event) => onChange({...table, label: event.target.value})} />
        ) : (
          <span className="mentra-form-table-label">{table.label}</span>
        )}
        {editable ? (
          <button type="button" className="mentra-form-button" aria-label={`${copy.remove} ${table.label}`} onClick={() => onChange(null)}>
            {copy.remove}
          </button>
        ) : null}
      </div>
      {table.columns.map((column, index) => (
        <FieldRow key={column.id} field={column} column editable={editable} copy={copy} onChange={(next) => setColumn(index, next)} />
      ))}
      {editable ? (
        <button
          type="button"
          className="mentra-form-button"
          onClick={() =>
            onChange({...table, columns: [...table.columns, {id: freshFormId("New column", table.columns.map((item) => item.id)), label: "New column", type: "text"}]})
          }
        >
          {copy.addColumn}
        </button>
      ) : null}
    </section>
  )
}

function FieldRow({
  field,
  column = false,
  editable,
  copy,
  onChange,
}: {
  field: FormField
  column?: boolean
  editable: boolean
  copy: FormPreviewCopy
  onChange(field: FormField | null): void
}): ReactNode {
  const type = TYPES.find((item) => item.type === field.type)?.label ?? field.type
  if (!editable) {
    const flags = [field.required ? copy.required : null, field.perSession ? copy.perSession : null].filter(Boolean)
    return (
      <div className="mentra-form-field">
        <span className="mentra-form-field-label">{field.label}</span>
        <span className="mentra-form-type">{type}</span>
        {flags.length ? <span className="mentra-form-flags">{flags.join(" · ")}</span> : null}
        {field.options ? <span className="mentra-form-options">{field.options.join(", ")}</span> : null}
      </div>
    )
  }
  return (
    <div className="mentra-form-field">
      <input className="mentra-form-input mentra-form-field-label" aria-label="Name" value={field.label} onChange={(event) => onChange({...field, label: event.target.value})} />
      <select className="mentra-form-select" aria-label={`${field.label} type`} value={field.type} onChange={(event) => onChange(retyped(field, event.target.value as FormFieldType))}>
        {TYPES.map((item) => (
          <option key={item.type} value={item.type}>
            {item.label}
          </option>
        ))}
      </select>
      <label className="mentra-form-flag">
        <input type="checkbox" checked={field.required === true} onChange={(event) => onChange(flagged(field, "required", event.target.checked))} />
        {copy.required}
      </label>
      {column ? (
        <label className="mentra-form-flag">
          <input type="checkbox" checked={field.perSession === true} onChange={(event) => onChange(flagged(field, "perSession", event.target.checked))} />
          {copy.perSession}
        </label>
      ) : null}
      <button type="button" className="mentra-form-button" aria-label={`${copy.remove} ${field.label}`} onClick={() => onChange(null)}>
        {copy.remove}
      </button>
      {field.type === "choice" ? (
        <textarea
          className="mentra-form-options"
          aria-label={`${field.label} ${copy.options}`}
          placeholder={copy.options}
          value={(field.options ?? []).join("\n")}
          onChange={(event) => onChange({...field, options: event.target.value.split("\n")})}
          // Blank lines are left while typing, so a new line can be started, and dropped once the box is left.
          onBlur={() => onChange({...field, options: (field.options ?? []).map((option) => option.trim()).filter(Boolean)})}
        />
      ) : null}
    </div>
  )
}
