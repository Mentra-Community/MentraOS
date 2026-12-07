/** FormPreview: the form template editor the Portal and miniapps share. */

import {GlobalRegistrator} from "@happy-dom/global-registrator"
import {afterAll, afterEach, beforeEach, expect, test} from "bun:test"
import {act, type ReactElement} from "react"
import {createRoot, type Root} from "react-dom/client"

import type {FormTemplate} from "../modules/configuration"
import {FormPreview, freshFormId} from "./FormPreview"

GlobalRegistrator.register({url: "https://portal.test/"})
Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true})

let root: Root

const DVI: FormTemplate = {
  fields: [{id: "vin", label: "VIN", type: "text", required: true}],
  tables: [
    {
      id: "damages",
      label: "Damages",
      columns: [
        {id: "vin", label: "VIN", type: "text", perSession: true},
        {id: "area", label: "Damage Area", type: "choice", options: ["01 - Hood"]},
      ],
    },
  ],
  file: {name: "DVI.xlsx", type: "", size: 10, sha256: "a".repeat(64)},
}

beforeEach(() => {
  root = createRoot(document.body)
})

afterEach(async () => {
  await act(async () => root.unmount())
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function render(element: ReactElement) {
  await act(async () => root.render(element))
}

const body = () => document.body
const input = (label: string) => body().querySelector(`[aria-label="${label}"]`) as HTMLInputElement
const textarea = (label: string) => body().querySelector(`[aria-label="${label}"]`) as HTMLTextAreaElement

/**
 * Types into an input: its `onChange` prop runs with the new value. React reads `input` events only when the DOM
 * existed at its first import, which another test file's import of react-dom may have preceded.
 */
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"))!
  const props = (element as unknown as Record<string, {onChange(event: unknown): void}>)[key]!
  await act(async () => props.onChange({target: {value}}))
}

async function click(element: Element) {
  await act(async () => void (element as HTMLElement).click())
}

const button = (text: string) =>
  Array.from(body().querySelectorAll("button")).find((item) => item.textContent === text)!

test("read-only shows each field and column with its type, options and flags, and no inputs", async () => {
  await render(<FormPreview template={DVI} />)
  const text = body().textContent ?? ""
  expect(text).toContain("VIN")
  expect(text).toContain("Required")
  expect(text).toContain("Once per session")
  expect(text).toContain("01 - Hood")
  expect(body().querySelectorAll("input, textarea, select")).toHaveLength(0)
})

test("a rename keeps the id; an added field gets a fresh one", async () => {
  let template = DVI
  const onChange = (next: FormTemplate) => (template = next)
  await render(<FormPreview template={template} onChange={onChange} />)
  await type(body().querySelector(".mentra-form-fields input") as HTMLInputElement, "Vehicle VIN")
  expect(template.fields[0]).toEqual({id: "vin", label: "Vehicle VIN", type: "text", required: true})

  await render(<FormPreview template={template} onChange={onChange} />)
  await click(button("Add a field"))
  expect(template.fields[1]).toEqual({id: "new_field", label: "New field", type: "text"})
})

test("each Remove is named after what it removes", async () => {
  await render(<FormPreview template={DVI} onChange={() => {}} />)
  const names = Array.from(body().querySelectorAll("button"), (node) => node.getAttribute("aria-label")).filter(
    (name) => name?.startsWith("Remove"),
  )
  expect(names).toEqual(["Remove VIN", "Remove Damages", "Remove VIN", "Remove Damage Area"])
})

test("the flags toggle on and off, and a choice keeps its options one per line", async () => {
  let template = DVI
  const onChange = (next: FormTemplate) => (template = next)
  await render(<FormPreview template={template} onChange={onChange} />)
  const flags = body().querySelectorAll(".mentra-form-table .mentra-form-flag input")
  await click(flags[0]!) // VIN column: Required on
  expect(template.tables[0]!.columns[0]).toEqual({
    id: "vin",
    label: "VIN",
    type: "text",
    perSession: true,
    required: true,
  })

  await render(<FormPreview template={template} onChange={onChange} />)
  await click(body().querySelectorAll(".mentra-form-table .mentra-form-flag input")[2]!) // VIN column: Once per session off
  expect(template.tables[0]!.columns[0]).toEqual({id: "vin", label: "VIN", type: "text", required: true})

  await render(<FormPreview template={template} onChange={onChange} />)
  await type(textarea("Damage Area Options, one per line"), "01 - Hood\n02 - Roof")
  expect(template.tables[0]!.columns[1]!.options).toEqual(["01 - Hood", "02 - Roof"])

  await render(<FormPreview template={template} onChange={onChange} />)
  await type(textarea("Damage Area Options, one per line"), "01 - Hood\n\n02 - Roof\n")
  expect(template.tables[0]!.columns[1]!.options).toEqual(["01 - Hood", "", "02 - Roof", ""])
  await render(<FormPreview template={template} onChange={onChange} />)
  const options = textarea("Damage Area Options, one per line")
  const key = Object.keys(options).find((name) => name.startsWith("__reactProps$"))!
  await act(async () => (options as unknown as Record<string, {onBlur(): void}>)[key]!.onBlur())
  expect(template.tables[0]!.columns[1]!.options).toEqual(["01 - Hood", "02 - Roof"])
})

test("with a source, Process says it replaces edits; while processing and on error the template gives way", async () => {
  let processed = 0
  const source = {onPick() {}, onProcess: () => processed++, processing: false}
  await render(<FormPreview template={DVI} onChange={() => {}} source={source} />)
  expect(body().textContent).toContain("Processing replaces the form template below, including your edits.")
  await click(button("Process"))
  expect(processed).toBe(1)

  await render(<FormPreview template={DVI} onChange={() => {}} source={{...source, processing: true}} />)
  expect(body().textContent).toContain("Processing the document…")
  expect(body().querySelector(".mentra-form-fields")).toBeNull()

  await render(
    <FormPreview template={DVI} onChange={() => {}} source={{...source, error: "No form in this workbook."}} />,
  )
  expect(body().querySelector('[role="alert"]')?.textContent).toBe("No form in this workbook.")
})

test("a host's controls draw every control, and the table layout heads the columns and folds a choice's options", async () => {
  const drawn: string[] = []
  const mark = (kind: string) => (props: {label?: string}) => {
    drawn.push(kind)
    return <i data-control={kind} aria-label={props.label} />
  }
  const controls = {
    Input: mark("input"),
    Select: mark("select"),
    Checkbox: mark("checkbox"),
    Textarea: mark("textarea"),
    Button: mark("button"),
  }
  const source = {onChoose() {}, onProcess() {}, processing: false}
  await render(
    <FormPreview
      template={DVI}
      onChange={() => {}}
      source={source}
      controls={controls}
      layout="table"
      copy={{perSession: "Once per report"}}
    />,
  )
  expect(body().querySelectorAll("input, select, textarea, button")).toHaveLength(0)
  expect(new Set(drawn)).toEqual(new Set(["input", "select", "checkbox", "textarea", "button"]))
  expect(body().querySelector(".mentra-form-table .mentra-form-head")?.textContent).toContain("Once per report")
  expect(body().querySelector(".mentra-form-table .mentra-form-options-box summary")?.textContent).toBe("1 option")
})

test("fresh ids come from the label, numbered past those taken", () => {
  expect(freshFormId("Damage Area", [])).toBe("damage_area")
  expect(freshFormId("Damage Area", ["damage_area"])).toBe("damage_area_2")
  expect(freshFormId("!!!", [])).toBe("field")
})

test("a column can depend on a once-per-session answer: its cases name the values, each with its own options", async () => {
  let template: FormTemplate = {
    fields: [],
    tables: [
      {
        id: "damages",
        label: "Damages",
        columns: [
          {id: "make", label: "Make", type: "text", perSession: true, required: true},
          {id: "area", label: "Area", type: "choice", options: ["01 - Hood"]},
        ],
      },
    ],
  }
  const onChange = (next: FormTemplate) => (template = next)
  // The host's menus, to pick from them as a person would.
  const menus = new Map<string, {options: {value: string}[]; onChange(value: string): void}>()
  const controls = {
    Select: (props: {label: string; options: {value: string}[]; onChange(value: string): void}) => (
      menus.set(props.label, props),
      null
    ),
  }
  await render(<FormPreview template={template} onChange={onChange} layout="table" controls={controls} />)
  // Make can't depend on itself, nor Area on itself: only the once-per-session Make is offered.
  expect(menus.get("Area Depends on")!.options.map((option) => option.value)).toEqual(["", "damages.make"])
  await act(async () => menus.get("Area Depends on")!.onChange("damages.make"))
  expect(template.tables[0]!.columns[1]!.variants).toEqual([{when: [{place: "damages.make", is: []}]}])

  await render(<FormPreview template={template} onChange={onChange} layout="table" />)
  expect(body().textContent).toContain("Any other Make")
  await type(input("When Make is (comma-separated)"), "Hyundai, Kia")
  await render(<FormPreview template={template} onChange={onChange} layout="table" />)
  await type(textarea("Area Options, one per line: Hyundai, Kia"), "01 - HOOD")
  expect(template.tables[0]!.columns[1]!.variants).toEqual([
    {when: [{place: "damages.make", is: ["Hyundai", "Kia"]}], options: ["01 - HOOD"]},
  ])

  // Read-only, it says what it depends on and how many cases.
  await render(<FormPreview template={template} />)
  expect(body().textContent).toContain("By Make: 1 cases")
})

test("a case's Required, turned off, stays said: a case that shows a hidden field says whether it's required", async () => {
  let template: FormTemplate = {
    fields: [],
    tables: [
      {
        id: "damages",
        label: "Damages",
        columns: [
          {id: "make", label: "Make", type: "text", perSession: true, required: true},
          {
            id: "grid",
            label: "Grid",
            type: "choice",
            options: ["1"],
            hidden: true,
            variants: [{when: [{place: "damages.make", is: ["Kia"]}], hidden: false, required: true}],
          },
        ],
      },
    ],
  }
  await render(<FormPreview template={template} onChange={(next) => (template = next)} layout="table" />)
  const flags = body().querySelectorAll(".mentra-form-case .mentra-form-flag input")
  await click(flags[0]!) // the case's Required off
  expect(template.tables[0]!.columns[1]!.variants).toEqual([
    {when: [{place: "damages.make", is: ["Kia"]}], hidden: false, required: false},
  ])
})

test("a case can need a second answer, the row's own: And when… adds one from the table's columns", async () => {
  let template: FormTemplate = {
    fields: [],
    tables: [
      {
        id: "damages",
        label: "Damages",
        columns: [
          {id: "make", label: "Make", type: "text", perSession: true, required: true},
          {id: "area", label: "Area", type: "choice", options: ["27 - Hood", "20 - Windshield"], required: true},
          {
            id: "grid",
            label: "Grid",
            type: "choice",
            options: ["1"],
            hidden: true,
            variants: [{when: [{place: "damages.make", is: ["Jeep"]}], hidden: false, required: true}],
          },
        ],
      },
    ],
  }
  await render(<FormPreview template={template} onChange={(next) => (template = next)} layout="table" />)
  await click(button("And when…"))
  expect(template.tables[0]!.columns[2]!.variants![0]!.when).toEqual([
    {place: "damages.make", is: ["Jeep"]},
    {place: "damages.area", is: []},
  ])
  await render(<FormPreview template={template} onChange={(next) => (template = next)} layout="table" />)
  await type(input("Area is (comma-separated)"), "27 - Hood")
  expect(template.tables[0]!.columns[2]!.variants![0]!.when[1]).toEqual({place: "damages.area", is: ["27 - Hood"]})
})

test("a folded list closes on a press outside it and on Escape, and a case's list folds like the row's", async () => {
  const template: FormTemplate = {
    fields: [],
    tables: [
      {
        id: "damages",
        label: "Damages",
        columns: [
          {id: "make", label: "Make", type: "text", perSession: true, required: true},
          {
            id: "area",
            label: "Area",
            type: "choice",
            required: true,
            options: ["01 - Hood", "02 - Roof"],
            variants: [
              {when: [{place: "damages.make", is: ["Kia"]}], options: ["01 - HOOD", "02 - ROOF", "03 - TRUNK"]},
            ],
          },
        ],
      },
    ],
  }
  await render(<FormPreview template={template} onChange={() => {}} layout="table" />)
  const boxes = Array.from(body().querySelectorAll("details.mentra-form-options-box")) as HTMLDetailsElement[]
  expect(boxes.map((box) => box.querySelector("summary")!.textContent)).toEqual(["2 options", "3 options"])
  boxes[0]!.open = true
  await act(async () => void body().dispatchEvent(new Event("pointerdown", {bubbles: true, composed: true})))
  expect(boxes[0]!.open).toBe(false)
  boxes[1]!.open = true
  // A press inside keeps it open; Escape closes it.
  await act(
    async () =>
      void boxes[1]!
        .querySelector("textarea")!
        .dispatchEvent(new Event("pointerdown", {bubbles: true, composed: true})),
  )
  expect(boxes[1]!.open).toBe(true)
  await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape"})))
  expect(boxes[1]!.open).toBe(false)
})

test("a user name is never required: retyped to one, its Required and its cases' are off, and a case's can't be ticked", async () => {
  let template: FormTemplate = {
    fields: [],
    tables: [
      {
        id: "damages",
        label: "Damages",
        columns: [
          {id: "make", label: "Make", type: "text", perSession: true, required: true},
          {
            id: "tech",
            label: "Tech",
            type: "text",
            perSession: true,
            required: true,
            variants: [{when: [{place: "damages.make", is: ["Kia"]}], required: true}],
          },
        ],
      },
    ],
  }
  const menus = new Map<string, {onChange(value: string): void}>()
  const controls = {Select: (props: {label: string; onChange(value: string): void}) => (menus.set(props.label, props), null)}
  await render(<FormPreview template={template} onChange={(next) => (template = next)} layout="table" controls={controls} />)
  await act(async () => menus.get("Tech type")!.onChange("userName"))
  expect(template.tables[0]!.columns[1]).toEqual({
    id: "tech",
    label: "Tech",
    type: "userName",
    perSession: true,
    variants: [{when: [{place: "damages.make", is: ["Kia"]}], required: false}],
  })
  await render(<FormPreview template={template} onChange={(next) => (template = next)} layout="table" />)
  const required = body().querySelectorAll<HTMLInputElement>(".mentra-form-case .mentra-form-flag input")[0]!
  expect(required.disabled).toBe(true)
})

test("display names: typed per language under a field and each option, folded under what workers see; a gone option's go", async () => {
  let template = DVI
  const onChange = (next: FormTemplate) => (template = next)
  await render(<FormPreview template={template} onChange={onChange} />)
  expect(body().querySelector(".mentra-form-table .mentra-form-names summary")?.textContent).toBe("Workers see the form's words")
  await type(input("Damage Area Spanish"), "Zona del daño")
  // English is always there: the form's own words until it's typed.
  expect(template.tables[0]!.columns[1]!.names).toEqual({en: "Damage Area", es: "Zona del daño"})

  await render(<FormPreview template={template} onChange={onChange} />)
  await type(input("01 - Hood Spanish"), "Capó")
  expect(template.tables[0]!.columns[1]!.optionNames).toEqual({"01 - Hood": {en: "01 - Hood", es: "Capó"}})
  await render(<FormPreview template={template} onChange={onChange} />)
  expect(Array.from(body().querySelectorAll(".mentra-form-names summary"), (node) => node.textContent)).toContain(
    "Workers see: Damage Area · Zona del daño",
  )

  await render(<FormPreview template={template} onChange={onChange} />)
  await type(textarea("Damage Area Options, one per line"), "02 - Roof")
  expect(template.tables[0]!.columns[1]!.optionNames).toBeUndefined()
})
