import {describe, expect, test} from "bun:test"
import {ConfigurationDeclarationSchema, type ConfigurationDeclaration} from "@mentra/cloud-protocol/miniapp-configuration"
import {backendUrlOf, formSetting} from "./form-process.service"

const declaration = ConfigurationDeclarationSchema.parse([
  {key: "backendUrl", type: "url", default: "https://docs.mentra.example/"},
  {
    key: "modes",
    type: "list",
    setBy: ["workspace"],
    fields: [
      {key: "name", type: "string"},
      {key: "form", type: "form", process: "/api/forms/process", accept: [".xlsx"]},
    ],
  },
  {key: "checklist", type: "form", setBy: ["workspace"]},
  {key: "hidden", type: "form", process: "/api/forms/process"},
  {key: "inspection.form", type: "form", process: "/api/forms/process", setBy: ["workspace"]},
  {key: "damage", type: "list", setBy: ["workspace"], fields: [{key: "form.v2", type: "form", process: "/api/forms/process"}]},
]) as ConfigurationDeclaration

describe("form process", () => {
  test("a key names a form setting a workspace may set, at the top level or as a list's field, dots and all", () => {
    expect(formSetting(declaration, "modes", "form")?.process).toBe("/api/forms/process")
    expect(formSetting(declaration, "checklist")?.type).toBe("form")
    expect(formSetting(declaration, "inspection.form")?.process).toBe("/api/forms/process")
    expect(formSetting(declaration, "damage", "form.v2")?.process).toBe("/api/forms/process")
    expect(formSetting(declaration, "modes", "name")).toBeNull()
    expect(formSetting(declaration, "modes")).toBeNull()
    expect(formSetting(declaration, "hidden")).toBeNull()
  })

  test("the backend is a stamped variant's, else the shipped default", () => {
    expect(backendUrlOf({}, declaration)).toBe("https://docs.mentra.example")
    expect(backendUrlOf({variant: {of: "com.mentra.documentation", backendUrl: "https://docs.acme.example"}}, declaration)).toBe(
      "https://docs.acme.example",
    )
  })

  test("no backend, plain HTTP or a local host is none", () => {
    expect(backendUrlOf({}, [])).toBeNull()
    expect(backendUrlOf({variant: {backendUrl: "http://docs.acme.example"}}, [])).toBeNull()
    expect(backendUrlOf({variant: {backendUrl: "https://localhost"}}, [])).toBeNull()
  })
})
