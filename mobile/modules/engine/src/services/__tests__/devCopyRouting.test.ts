import {describe, expect, test} from "bun:test"

import {listDevCopiesAsPackages, preferDevCopy} from "../devCopyRouting"

const installed = (ids: string[]) => (appId: string) => ids.includes(appId)

describe("preferDevCopy", () => {
  test("a package with a dev copy installed resolves to the dev copy", () => {
    expect(preferDevCopy("com.mentra.call", installed(["com.mentra.call", "com.mentra.call@dev"]))).toBe(
      "com.mentra.call@dev",
    )
  })

  test("a package without one resolves to itself", () => {
    expect(preferDevCopy("com.mentra.notes", installed(["com.mentra.notes", "com.mentra.call@dev"]))).toBe(
      "com.mentra.notes",
    )
  })

  test("an id that already names a copy is left as it is", () => {
    const all = installed(["com.mentra.call", "com.mentra.call@dev", "com.mentra.call@local"])
    expect(preferDevCopy("com.mentra.call@dev", all)).toBe("com.mentra.call@dev")
    expect(preferDevCopy("com.mentra.call@local", all)).toBe("com.mentra.call@local")
  })

  test("a local-network copy does not stand in for the release", () => {
    expect(preferDevCopy("com.mentra.call", installed(["com.mentra.call", "com.mentra.call@local"]))).toBe(
      "com.mentra.call",
    )
  })
})

describe("listDevCopiesAsPackages", () => {
  test("the dev copy replaces the release, under the package's name", () => {
    const apps = [
      {packageName: "com.mentra.call", version: "2.1.81", actions: []},
      {packageName: "com.mentra.notes", version: "1.0.0", actions: []},
      {packageName: "com.mentra.call@dev", version: "2.1.83", actions: ["start_call"]},
    ]
    expect(listDevCopiesAsPackages(apps)).toEqual([
      {packageName: "com.mentra.call", version: "2.1.83", actions: ["start_call"]},
      {packageName: "com.mentra.notes", version: "1.0.0", actions: []},
    ])
  })

  test("a dev copy alone is listed under its package's name", () => {
    expect(listDevCopiesAsPackages([{packageName: "com.example.app@dev", version: "0.1.0"}])).toEqual([
      {packageName: "com.example.app", version: "0.1.0"},
    ])
  })

  test("with no dev copies the list is unchanged", () => {
    const apps = [
      {packageName: "com.mentra.notes"},
      {packageName: "com.mentra.call"},
      {packageName: "com.mentra.call@local"},
    ]
    expect(listDevCopiesAsPackages(apps)).toEqual(apps)
  })
})
