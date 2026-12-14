/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"

import {DeviceTypes, evenRealitiesG1, getModelCapabilities, mentraLive} from "../../types"
import {
  checkMiniappInstallCompatibility,
  checkMiniappRunsOnPhone,
  missingRequiredHardware,
} from "../miniappInstallCompatibility"

const policy = {
  hostVersion: "2.13.0",
  hardwareCapabilities: evenRealitiesG1,
}

describe("miniapp install compatibility", () => {
  test("rejects a camera-required release for Even Realities G1", () => {
    const result = checkMiniappInstallCompatibility(
      {hardwareRequirements: [{type: "CAMERA", level: "REQUIRED"}]},
      policy,
    )
    expect(result.compatible).toBe(false)
    if (!result.compatible) {
      expect(result.blocker).toBe("hardware")
      expect(result.reason).toContain("camera")
    }
  })

  test("accepts that camera-required release for Mentra Live", () => {
    expect(
      checkMiniappInstallCompatibility(
        {hardwareRequirements: [{type: "CAMERA", level: "REQUIRED"}]},
        {...policy, hardwareCapabilities: mentraLive},
      ),
    ).toEqual({compatible: true})
  })

  test("allows missing optional hardware", () => {
    expect(
      checkMiniappInstallCompatibility({hardwareRequirements: [{type: "CAMERA", level: "OPTIONAL"}]}, policy)
        .compatible,
    ).toBe(true)
  })

  test("reports a Mentra App that is too old", () => {
    expect(checkMiniappInstallCompatibility({minHostVersion: "3.0.0"}, policy)).toMatchObject({
      compatible: false,
      blocker: "host",
    })
  })
})

describe("what the phone can run", () => {
  const phone = {hostVersion: "2.13.0"}

  test("hardware never refuses a release: it describes the glasses, not the phone", () => {
    expect(
      checkMiniappRunsOnPhone({hardwareRequirements: [{type: "CAMERA", level: "REQUIRED"}]} as never, phone),
    ).toEqual({compatible: true})
  })

  test("a Mentra App that is too old still refuses", () => {
    expect(checkMiniappRunsOnPhone({minHostVersion: "3.0.0"}, phone)).toMatchObject({
      compatible: false,
      blocker: "host",
    })
  })
})

describe("required hardware the glasses lack", () => {
  const noGlasses = getModelCapabilities(DeviceTypes.NONE)
  const camera = {type: "CAMERA", level: "REQUIRED"}
  const display = {type: "DISPLAY", level: "REQUIRED"}

  test("lists what these glasses lack", () => {
    expect(missingRequiredHardware({hardwareRequirements: [camera, display]}, evenRealitiesG1)).toEqual(["CAMERA"])
    expect(missingRequiredHardware({hardwareRequirements: [camera]}, mentraLive)).toEqual([])
  })

  test("with no glasses paired, all required hardware is missing", () => {
    expect(missingRequiredHardware({hardwareRequirements: [camera, display]}, noGlasses)).toEqual(["CAMERA", "DISPLAY"])
  })

  test("a camera isn't missing for a miniapp that declares PHONE_CAMERA: the phone's camera stands in", () => {
    const permissions = [{type: "CAMERA"}, {type: "PHONE_CAMERA"}]
    expect(missingRequiredHardware({hardwareRequirements: [camera, display], permissions}, noGlasses)).toEqual([
      "DISPLAY",
    ])
    expect(
      missingRequiredHardware({hardwareRequirements: [camera], permissions: ["PHONE_CAMERA"]}, evenRealitiesG1),
    ).toEqual([])
  })

  test("leaves out optional hardware, and requirements it can't read", () => {
    expect(missingRequiredHardware({hardwareRequirements: [{type: "CAMERA", level: "OPTIONAL"}]}, noGlasses)).toEqual(
      [],
    )
    expect(missingRequiredHardware({hardwareRequirements: "camera"}, noGlasses)).toEqual([])
    expect(missingRequiredHardware({hardwareRequirements: undefined}, noGlasses)).toEqual([])
  })
})
