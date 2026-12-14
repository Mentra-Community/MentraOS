import {describe, expect, test} from "bun:test"
import {
  checkLayer,
  CONFIGURATION_ICONS,
  ConfigurationDeclarationSchema,
  fieldAsItStands,
  FormTemplateSchema,
  type FormField,
  type FormTemplate,
  FORM_TEMPLATE_JSON_SCHEMA,
  configurationFiles,
  mergeConfiguration,
  readConfigurationDeclaration,
  type ConfigurationDeclaration,
} from "./miniapp-configuration"

const FORM = {name: "DVI.xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 10, sha256: "a".repeat(64)}

const declaration = ConfigurationDeclarationSchema.parse([
  {key: "backendUrl", type: "url", default: "https://shipped.example", setBy: ["workspace"]},
  {key: "photos", type: "choice", options: ["manual", "auto"], default: "manual", setBy: ["deployment", "workspace"]},
  {
    key: "modes",
    type: "list",
    merge: "append",
    setBy: ["deployment", "workspace", "person"],
    fields: [
      {key: "name", type: "string"},
      {key: "form", type: "file"},
    ],
    default: [{name: "Built in"}],
  },
]) as ConfigurationDeclaration

describe("managed miniapp settings", () => {
  test("a key takes the highest layer its setBy allows", () => {
    const merged = mergeConfiguration(declaration, {deployment: {photos: "auto"}, workspace: {photos: "manual"}})
    expect(merged.values.photos).toBe("manual")
    expect(merged.sources.photos).toBe("workspace")
  })

  test("backendUrl comes from a deployment only, whatever the declaration says", () => {
    const merged = mergeConfiguration(declaration, {workspace: {backendUrl: "https://elsewhere.example"}})
    expect(merged.values.backendUrl).toBe("https://shipped.example")
    expect(merged.rejected.workspace).toEqual(["backendUrl"])
    expect(merged.unsupported).toEqual([])
  })

  test("an appended list keeps every layer's items, each tagged with its layer", () => {
    const merged = mergeConfiguration(declaration, {workspace: {modes: [{name: "DVI", form: FORM}]}})
    expect(merged.values.modes).toEqual([
      {name: "Built in", source: "shipped"},
      {name: "DVI", form: FORM, source: "workspace"},
    ])
    expect(configurationFiles(declaration, merged.values)).toEqual([FORM])
  })

  test("a value of the wrong type or an undeclared key is left out", () => {
    const merged = mergeConfiguration(declaration, {workspace: {photos: "sometimes", other: "x"}})
    expect(merged.values.photos).toBe("manual")
    expect(merged.rejected.workspace).toEqual(["photos", "other"])
    // The server accepted "sometimes" by its rules, so these are older: the Mentra App needs updating.
    expect(merged.unsupported).toEqual(["photos"])
  })

  test("a refused value a higher layer replaces is not reported", () => {
    const merged = mergeConfiguration(declaration, {deployment: {photos: "sometimes"}, workspace: {photos: "auto"}})
    expect(merged.values.photos).toBe("auto")
    expect(merged.unsupported).toEqual([])
    expect(mergeConfiguration(declaration, {deployment: {photos: "auto"}, workspace: {photos: "sometimes"}}).unsupported).toEqual(["photos"])
  })

  test("a form value with a field type these rules don't know is reported, not silently dropped", () => {
    const forms = ConfigurationDeclarationSchema.parse([
      {key: "form", type: "form", setBy: ["workspace"]},
    ]) as ConfigurationDeclaration
    const template = {fields: [{id: "signed", label: "Signed", type: "signature"}], tables: []}
    const merged = mergeConfiguration(forms, {workspace: {form: template}})
    expect(merged.values.form).toBeUndefined()
    expect(merged.unsupported).toEqual(["form"])
  })

  test("a choice may take its options from a list's items, besides its fixed ones", () => {
    const modes = {key: "modes", type: "list", setBy: ["workspace"], fields: [{key: "name", type: "string"}]}
    const choice = {key: "defaultMode", type: "choice", setBy: ["workspace"], options: ["ask"], optionLabels: {ask: "Ask each time"}, optionsFrom: {key: "modes", field: "name"}}
    const parsed = ConfigurationDeclarationSchema.parse([modes, choice]) as ConfigurationDeclaration
    expect(checkLayer(parsed, {defaultMode: "DVI"}, "workspace").values).toEqual({defaultMode: "DVI"})
    expect(checkLayer(parsed, {defaultMode: "ask"}, "workspace").values).toEqual({defaultMode: "ask"})
    expect(checkLayer(parsed, {defaultMode: ""}, "workspace").rejected).toEqual(["defaultMode"])
    // The reference names a string field of a list; labels name the choice's own options.
    expect(ConfigurationDeclarationSchema.safeParse([modes, {...choice, optionsFrom: {key: "modes", field: "form"}}]).success).toBe(false)
    expect(ConfigurationDeclarationSchema.safeParse([choice]).success).toBe(false)
    expect(ConfigurationDeclarationSchema.safeParse([modes, {...choice, optionLabels: {never: "Never"}}]).success).toBe(false)
    expect(ConfigurationDeclarationSchema.safeParse([{key: "c", type: "choice", options: []}]).success).toBe(false)
  })

  test("an icon is one of the listed names, and a list item may have one", () => {
    const icons = ConfigurationDeclarationSchema.parse([
      {key: "modes", type: "list", setBy: ["workspace"], fields: [{key: "name", type: "string"}, {key: "icon", type: "icon"}]},
    ]) as ConfigurationDeclaration
    const merged = mergeConfiguration(icons, {workspace: {modes: [{name: "DVI", icon: "car"}, {name: "Other"}]}})
    expect(merged.values.modes).toEqual([{name: "DVI", icon: "car"}, {name: "Other"}])
    // A name off the list is refused, as any value of the wrong type.
    expect(mergeConfiguration(icons, {workspace: {modes: [{name: "DVI", icon: "rocket"}]}}).rejected.workspace).toEqual(["modes"])
    expect(CONFIGURATION_ICONS).toContain("document")
  })

  test("a list item's key the installed declaration doesn't know is kept on the phone and refused on save", () => {
    const modes = ConfigurationDeclarationSchema.parse([
      {key: "modes", type: "list", setBy: ["workspace"], fields: [{key: "name", type: "string"}, {key: "icon", type: "icon"}]},
    ]) as ConfigurationDeclaration
    // A newer miniapp added `opening` to its modes; the phone's bundle is older.
    const saved = [{name: "DVI", icon: "car", opening: {on: "start"}}, {name: "Other"}]
    const merged = mergeConfiguration(modes, {workspace: {modes: saved}})
    expect(merged.values.modes).toEqual(saved)
    expect(merged.rejected).toEqual({})
    expect(merged.unsupported).toEqual([])
    // A known key is checked as strictly beside an unknown one: a bad icon still refuses the list.
    const bad = mergeConfiguration(modes, {workspace: {modes: [{name: "DVI", icon: "rocket", opening: {on: "start"}}]}})
    expect(bad.values.modes).toBeUndefined()
    expect(bad.unsupported).toEqual(["modes"])
    // Saving checks against the declaration the server has, and refuses a key it doesn't name.
    expect(checkLayer(modes, {modes: saved}, "workspace").rejected).toEqual(["modes"])
    expect(checkLayer(modes, {modes: [{name: "DVI", icon: "car"}]}, "workspace").rejected).toEqual([])
  })

  test("without a declaration, only the deployment's strings pass, as before", () => {
    const merged = mergeConfiguration(null, {deployment: {backendUrl: "https://acme.example", flag: true}, workspace: {x: "y"}})
    expect(merged.values).toEqual({backendUrl: "https://acme.example"})
  })

  test("a URL is https, or http on the local network only", () => {
    const urls = ConfigurationDeclarationSchema.parse([{key: "backendUrl", type: "url"}]) as ConfigurationDeclaration
    const takes = (value: string) => checkLayer(urls, {backendUrl: value}, "deployment").rejected.length === 0
    expect(["https://docs.example.com", "http://192.168.1.20:3150", "http://localhost:3150", "http://mac.local"].every(takes)).toBe(true)
    expect(["http://docs.example.com", "ftp://192.168.1.20", "https://user:pw@docs.example.com"].some(takes)).toBe(false)
  })

  test("an entry whose default doesn't match its type is left out and named, alone", () => {
    expect(
      readConfigurationDeclaration({configuration: [{key: "n", type: "number", default: "1"}, {key: "s", type: "string"}]}),
    ).toEqual({declaration: [{key: "s", type: "string"}], unsupported: ["n"]})
  })
})

describe("form templates", () => {
  const forms = ConfigurationDeclarationSchema.parse([
    {
      key: "modes",
      type: "list",
      setBy: ["workspace"],
      fields: [
        {key: "name", type: "string"},
        {key: "form", type: "form", process: "/forms/process", accept: [".xlsx"], maxBytes: 100},
      ],
    },
    {key: "checklist", type: "form", setBy: ["workspace"]},
  ]) as ConfigurationDeclaration
  const template = {
    fields: [{id: "vin", label: "VIN", type: "text", required: true}],
    tables: [
      {
        id: "damages",
        label: "Damages",
        columns: [
          {id: "vin", label: "VIN", type: "text", perSession: true},
          {id: "type", label: "Type", type: "choice", options: ["12 - Scratched"]},
          {id: "photos", label: "Photos", type: "photo"},
        ],
      },
    ],
  }
  const check = (key: string, value: unknown) => checkLayer(forms, {[key]: value}, "workspace").rejected.length === 0

  test("a template with its source document is a form value, and the document is a file it names", () => {
    const value = {...template, file: FORM, instructions: "VIN is required"}
    expect(check("modes", [{name: "DVI", form: value}])).toBe(true)
    expect(configurationFiles(forms, {modes: [{name: "DVI", form: value}]})).toEqual([FORM])
  })

  test("a setting without a process route takes a template only", () => {
    expect(check("checklist", template)).toBe(true)
    expect(check("checklist", {...template, file: FORM})).toBe(false)
  })

  test("the format's rules are checked wherever a template is saved or received", () => {
    const column = template.tables[0].columns[1]
    expect(check("checklist", {...template, fields: [{id: "vin", label: "VIN", type: "text", perSession: true}]})).toBe(false)
    expect(check("checklist", {...template, fields: [{id: "a", label: "A", type: "choice"}]})).toBe(false)
    expect(check("checklist", {...template, fields: [{id: "a", label: "A", type: "text", options: ["x"]}]})).toBe(false)
    expect(check("checklist", {...template, fields: [{id: "a", label: "A", type: "photo", options: ["x"]}]})).toBe(false)
    expect(check("checklist", {...template, fields: [{id: "a", label: "A", type: "video"}]})).toBe(false)
    expect(check("checklist", {...template, fields: [{id: "Damage Area", label: "A", type: "text"}]})).toBe(false)
    expect(check("checklist", {...template, fields: [{id: "damages", label: "A", type: "text"}]})).toBe(false)
    expect(check("checklist", {...template, tables: [{...template.tables[0], columns: [column, column]}]})).toBe(false)
  })

  test("a key a newer template adds reaches the miniapp through an older Mentra App, and a save drops it", () => {
    const [vin, type] = template.tables[0].columns
    const newer = {
      ...template,
      added: 1,
      fields: [{...template.fields[0], names: {en: "VIN"}}],
      tables: [
        {
          ...template.tables[0],
          names: {en: "Damages"},
          columns: [
            vin,
            {
              ...type,
              optionNames: {"12 - Scratched": {en: "Scratched"}},
              variants: [{when: [{place: "damages.vin", is: ["x"], added: 1}], options: ["12 - Scratched"], added: 1}],
            },
          ],
        },
      ],
    }
    const merged = mergeConfiguration(forms, {workspace: {modes: [{name: "DVI", form: newer}]}})
    expect(merged.unsupported).toEqual([])
    const [mode] = merged.values.modes as {form: Record<string, any>}[]
    expect(mode.form.added).toBe(1)
    expect(mode.form.fields[0].names).toEqual({en: "VIN"})
    expect(mode.form.tables[0].names).toEqual({en: "Damages"})
    expect(mode.form.tables[0].columns[1].optionNames).toEqual({"12 - Scratched": {en: "Scratched"}})
    expect(mode.form.tables[0].columns[1].variants[0]).toEqual({when: [{place: "damages.vin", is: ["x"], added: 1}], options: ["12 - Scratched"], added: 1})
    // Saving checks with the server's own rules, which drop what the format doesn't have, as before.
    const saved = JSON.stringify(checkLayer(forms, {modes: [{name: "DVI", form: newer}]}, "workspace").values)
    expect(saved).not.toContain("names")
    expect(saved).not.toContain("added")
    expect(saved).toContain("12 - Scratched")
  })

  test("a template the server's newer rules accepted keeps its mode on the phone; known types are still checked", () => {
    const merged = (form: object) => mergeConfiguration(forms, {workspace: {modes: [{name: "DVI", form}, {name: "Other"}]}})
    const saved = (form: object) => checkLayer(forms, {modes: [{name: "DVI", form}]}, "workspace").rejected
    // A case naming a value these rules can't find among Severity's options (as "00 - No Exceptions", once only in a
    // make's own options, was to an older app): the server's rules, not checked again on the phone.
    const severity = {id: "severity", label: "Severity", type: "choice", options: ["01 - Minor"], required: true}
    const note = {id: "note", label: "Note", type: "text", variants: [{when: [{place: "severity", is: ["00 - No Exceptions"]}], hidden: true}]}
    const relaxed = {...template, fields: [...template.fields, severity, note]}
    expect(saved(relaxed)).toEqual(["modes"])
    const kept = merged(relaxed)
    expect(kept.unsupported).toEqual([])
    expect((kept.values.modes as {form?: FormTemplate}[]).map((mode) => mode.form?.fields.length)).toEqual([3, undefined])
    // So are the other rules across a template's parts.
    expect(merged({...template, fields: [{...template.fields[0], carryForward: true}]}).unsupported).toEqual([])
    expect(merged({...template, fields: [...template.fields, template.fields[0]]}).unsupported).toEqual([])
    // A known key's type is still checked: a field type or flag these rules don't read refuses the list, as before.
    expect(merged({...template, fields: [{id: "a", label: "A", type: "signature"}]}).unsupported).toEqual(["modes"])
    expect(merged({...template, fields: [{...template.fields[0], required: "yes"}]}).unsupported).toEqual(["modes"])
    expect(merged({...template, fields: [{...template.fields[0], label: ""}]}).unsupported).toEqual(["modes"])
  })

  test("a column may be carried to the next row; not a single field, a once-per-session column or a photo column", () => {
    const [vin, type, photos] = template.tables[0].columns
    const columns = (...columns: object[]) => ({...template, tables: [{...template.tables[0], columns}]})
    const carried = {...type, carryForward: true}
    expect(check("checklist", columns(vin, carried, photos))).toBe(true)
    const kept = mergeConfiguration(forms, {workspace: {checklist: columns(vin, carried, photos)}}).values.checklist
    expect((kept as FormTemplate).tables[0].columns[1].carryForward).toBe(true)
    expect(check("checklist", {...template, fields: [{...template.fields[0], carryForward: true}]})).toBe(false)
    expect(check("checklist", columns({...vin, carryForward: true}, type))).toBe(false)
    expect(check("checklist", columns(type, {...photos, carryForward: true}))).toBe(false)
    expect(check("checklist", columns(type, {id: "at", label: "At", type: "location", perSession: true, carryForward: true}))).toBe(false)
    const column = (FORM_TEMPLATE_JSON_SCHEMA.properties.tables.items.properties.columns.items as {properties: object}).properties
    expect(column).toHaveProperty("carryForward")
    expect((FORM_TEMPLATE_JSON_SCHEMA.properties.fields.items as {properties: object}).properties).not.toHaveProperty("carryForward")
  })

  test("who did the session is their email, required or not, and their name, never required; the old person type is gone", () => {
    const by = (field: object) => check("checklist", {...template, fields: [{id: "by", label: "Inspected By", ...field}]})
    expect(by({type: "userEmail", required: true})).toBe(true)
    expect(by({type: "userName"})).toBe(true)
    expect(by({type: "userName", required: true})).toBe(false)
    expect(by({type: "sessionPerson"})).toBe(false)
    const columns = (column: object) => ({...template, tables: [{...template.tables[0], columns: [column]}]})
    expect(check("checklist", columns({id: "by", label: "By", type: "userName", perSession: true}))).toBe(true)
    expect(check("checklist", columns({id: "by", label: "By", type: "userEmail"}))).toBe(false)
  })

  test("a source document over the setting's size is refused", () => {
    expect(check("modes", [{form: {...template, file: {...FORM, size: 101}}}])).toBe(false)
  })
})

describe("form template variants", () => {
  const codes = (prefix: string) => [`01 - ${prefix} Antenna`, `02 - ${prefix} Battery`]
  const dvi = (changes: {make?: object; area?: object; grid?: object} = {}) => ({
    fields: [],
    tables: [
      {
        id: "damages",
        label: "Damages",
        columns: [
          {id: "make", label: "Make", type: "text", perSession: true, required: true, ...changes.make},
          {
            id: "area",
            label: "Area",
            type: "choice",
            required: true,
            options: codes("M22"),
            variants: [{when: [{place: "damages.make", is: ["Hyundai", "Kia"]}], options: codes("GLOVIS")}],
            ...changes.area,
          },
          {
            id: "grid",
            label: "Grid",
            type: "choice",
            hidden: true,
            options: ["1", "2"],
            variants: [{when: [{place: "damages.make", is: ["Hyundai", "Kia"]}], hidden: false, required: true}],
            ...changes.grid,
          },
        ],
      },
    ],
  })
  const problem = (template: object) => {
    const parsed = FormTemplateSchema.safeParse(template)
    return parsed.success ? null : parsed.error.issues[0]!.message
  }

  test("options and visibility by make stand", () => {
    expect(problem(dvi())).toBeNull()
  })

  test("the field as it stands: the make's list, the default for any other make, nothing while it's empty", () => {
    const area = (dvi().tables[0]!.columns[1] as FormField)
    const make = (value: string) => () => value
    expect(fieldAsItStands(area, make(" KIA "))?.options).toEqual(codes("GLOVIS"))
    expect(fieldAsItStands(area, make("Ford"))?.options).toEqual(codes("M22"))
    expect(fieldAsItStands(area, make(""))).toBeNull()
    const grid = dvi().tables[0]!.columns[2] as FormField
    expect(fieldAsItStands(grid, make("Kia"))).toMatchObject({required: true})
    expect(fieldAsItStands(grid, make("Kia"))?.hidden).toBeUndefined()
    expect(fieldAsItStands(grid, make("Ford"))).toMatchObject({hidden: true})
    expect(fieldAsItStands(grid, make("Ford"))?.variants).toBeUndefined()
  })

  test("a template that breaks a rule is refused, with why", () => {
    expect(problem(dvi({area: {variants: [{when: [{place: "damages.model", is: ["Kia"]}], options: ["x"]}]}}))).toContain("isn't in the form")
    expect(problem(dvi({make: {required: undefined}}))).toContain("must be required")
    expect(problem(dvi({make: {type: "photo"}}))).toContain("can't depend on Make")
    expect(problem(dvi({area: {variants: [{when: [{place: "damages.make", is: ["Kia"]}]}]}}))).toContain("changes nothing")
    expect(
      problem(dvi({area: {variants: [{when: [{place: "damages.make", is: ["Kia"]}], options: ["a"]}, {when: [{place: "damages.make", is: ["kia"]}], options: ["b"]}]}})),
    ).toContain("can both hold")
    // A chain (the grid by area, the area by make) stands; a loop doesn't.
    expect(problem(dvi({grid: {variants: [{when: [{place: "damages.area", is: ["01 - M22 Antenna"]}], hidden: false, required: false}]}}))).toBeNull()
    expect(
      problem(
        dvi({
          area: {variants: [{when: [{place: "damages.grid", is: ["1"]}], options: ["01 - M22 Antenna"]}]},
          grid: {hidden: undefined, required: true, variants: [{when: [{place: "damages.area", is: ["01 - M22 Antenna"]}], options: ["2"]}]},
        }),
      ),
    ).toContain("loop")
    expect(problem(dvi({grid: {required: true}}))).toContain("both hidden and required")
    expect(problem(dvi({grid: {variants: [{when: [{place: "damages.make", is: ["Kia"]}], hidden: false}]}}))).toContain("says whether it's required")
    expect(problem(dvi({make: {type: "choice", options: ["Ford", "Hyundai"]}}))).toContain("isn't one of Make's options")
    // A choice's values include those of its cases: the grid for an area only Hyundai and Kia have.
    const glovisOnly = (area: string) => dvi({grid: {variants: [{when: [{place: "damages.area", is: [area]}], hidden: false, required: false}]}})
    expect(problem(glovisOnly("01 - GLOVIS Antenna"))).toBeNull()
    expect(problem(glovisOnly("01 - Other Antenna"))).toContain("isn't one of Area's options")
  })

  test("a case can also depend on the row's own value: a grid by make and area, standing per row", () => {
    const jeep = {
      when: [
        {place: "damages.make", is: ["Jeep", "Ram"]},
        {place: "damages.area", is: ["01 - M22 Antenna"]},
      ],
      hidden: false,
      required: true,
    }
    // An area with one list for every make, so it can be a controller.
    const template = dvi({area: {variants: undefined}, grid: {variants: [...(dvi().tables[0]!.columns[2] as FormField).variants!, jeep]}})
    expect(problem(template)).toBeNull()
    const grid = template.tables[0]!.columns[2] as FormField
    // The whole form: the make is known, the row's area isn't yet: the Jeep case is left to stand per row.
    const forJeep = fieldAsItStands(grid, (place) => (place === "damages.make" ? "Jeep" : undefined))!
    expect(forJeep.variants).toEqual([{...jeep, when: [jeep.when[1]]}])
    expect(fieldAsItStands(forJeep, () => "01 - M22 Antenna")).toMatchObject({required: true})
    expect(fieldAsItStands(forJeep, () => "02 - M22 Battery")).toMatchObject({hidden: true})
    // An area not said yet: the grid stays as it is, hidden, until it is.
    expect(fieldAsItStands(forJeep, () => "")).toMatchObject({hidden: true})
    // A Kia's grid holds whatever the area, even an empty one: the Jeep case is ruled out by the make.
    expect(fieldAsItStands(grid, (place) => (place === "damages.make" ? "Kia" : ""))).toMatchObject({required: true})
    // A Kia's grid holds whatever the area.
    expect(fieldAsItStands(grid, (place) => (place === "damages.make" ? "Kia" : undefined))).toMatchObject({required: true})
  })

  test("a case that only hides waits for nothing: a size is kept before the type that may hide it", () => {
    const severity = {
      id: "severity",
      label: "Severity",
      type: "choice" as const,
      options: ["1", "2"],
      required: true as const,
      variants: [{when: [{place: "damages.type", is: ["Cannot inspect"]}], hidden: true, required: false}],
    }
    expect(fieldAsItStands(severity, () => "")).toEqual({id: "severity", label: "Severity", type: "choice", options: ["1", "2"], required: true})
    expect(fieldAsItStands(severity, () => "Cannot inspect")).toMatchObject({hidden: true})
    expect(fieldAsItStands(severity, () => "Cannot inspect")?.required).toBeUndefined()
    // Read for the whole form, the case stands per row.
    expect(fieldAsItStands(severity, () => undefined)?.variants).toEqual(severity.variants)
    // A case that changes the list still waits for its answer.
    expect(fieldAsItStands({...severity, variants: [{when: [{place: "damages.type", is: ["Cannot inspect"]}], options: ["0"]}]}, () => "")).toBeNull()
  })

  test("two cases that can both hold, or a row's value read from elsewhere, are refused", () => {
    const both = {variants: [{when: [{place: "damages.make", is: ["Kia"]}], hidden: false, required: true}, {when: [{place: "damages.area", is: ["01 - M22 Antenna"]}], hidden: false, required: true}]}
    expect(problem(dvi({area: {variants: undefined}, grid: both}))).toContain("can both hold")
    const other = {id: "parts", label: "Parts", columns: [{id: "part", label: "Part", type: "choice", options: ["a"], variants: [{when: [{place: "damages.area", is: ["01 - M22 Antenna"]}], options: ["b"]}]}]}
    const template = dvi({area: {variants: undefined}})
    expect(problem({...template, tables: [...template.tables, other]})).toContain("value per row of another place")
  })
})
