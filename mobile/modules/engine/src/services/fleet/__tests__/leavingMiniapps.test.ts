/// <reference types="bun-types" />

import {describe, expect, it} from "bun:test"

import {miniappsLeavingWith, type LeavingMiniappsPort} from "../leavingMiniapps"

interface Installed {
  workspace: string | null
  otherReason?: boolean
  name?: string | null
}

function port(installed: Record<string, Installed>): LeavingMiniappsPort {
  return {
    assignedPackages: () => Object.keys(installed),
    assignmentWorkspace: (packageName) => installed[packageName]!.workspace,
    hasOtherReason: (packageName) => installed[packageName]!.otherReason === true,
    displayName: (packageName) => installed[packageName]!.name ?? null,
  }
}

describe("miniappsLeavingWith", () => {
  it("lists the packages only the workspace's assignment keeps installed, by name", () => {
    const leaving = miniappsLeavingWith(
      "ws-r",
      port({
        "com.acme.inspect": {workspace: "ws-r", name: "Site Inspect"},
        "com.acme.checklist": {workspace: "ws-r", name: "Checklist"},
      }),
    )
    expect(leaving).toEqual([
      {packageName: "com.acme.checklist", name: "Checklist"},
      {packageName: "com.acme.inspect", name: "Site Inspect"},
    ])
  })

  it("leaves out a package the person also installed themselves, or that the build ships", () => {
    expect(
      miniappsLeavingWith(
        "ws-r",
        port({
          "com.acme.inspect": {workspace: "ws-r", name: "Site Inspect", otherReason: true},
          "com.acme.checklist": {workspace: "ws-r", name: "Checklist"},
        }),
      ).map((miniapp) => miniapp.packageName),
    ).toEqual(["com.acme.checklist"])
  })

  it("leaves out another workspace's assignment, and counts one that recorded no workspace", () => {
    expect(
      miniappsLeavingWith(
        "ws-r",
        port({
          "com.other.app": {workspace: "ws-n", name: "Other"},
          "com.old.app": {workspace: null, name: "Old"},
        }),
      ).map((miniapp) => miniapp.packageName),
    ).toEqual(["com.old.app"])
  })

  it("names a miniapp by its package when its manifest gives no name", () => {
    expect(
      miniappsLeavingWith(
        "ws-r",
        port({"com.acme.a": {workspace: "ws-r"}, "com.acme.b": {workspace: "ws-r", name: "  "}}),
      ),
    ).toEqual([
      {packageName: "com.acme.a", name: "com.acme.a"},
      {packageName: "com.acme.b", name: "com.acme.b"},
    ])
  })

  it("is empty when the workspace assigned nothing", () => {
    expect(miniappsLeavingWith("ws-r", port({}))).toEqual([])
  })
})
