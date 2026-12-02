import {describe, expect, test} from "bun:test"
import {
  checkLayer,
  ConfigurationDeclarationSchema,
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
    expect(check("checklist", {...template, extra: 1})).toBe(false)
  })

  test("a source document over the setting's size is refused", () => {
    expect(check("modes", [{form: {...template, file: {...FORM, size: 101}}}])).toBe(false)
  })
})
