/// <reference types="bun-types" />

import {describe, expect, test} from "bun:test"

import {checkManifestVersions} from "../manifestVersionGate"

/**
 * The rule every install, update and launch refuses by: the Mentra App release the miniapp was built for
 * (`minHostVersion`), no newer than this app's and no older than the oldest release it still runs.
 */
describe("checkManifestVersions", () => {
  const hostVersion = "3.5.0-dev.1580"

  test("a manifest without minHostVersion passes", () => {
    expect(checkManifestVersions({}, {hostVersion}).ok).toBe(true)
    expect(checkManifestVersions(null, {hostVersion}).ok).toBe(true)
  })

  test("every dev build of a release runs a miniapp built for that release; a newer release needs a newer app", () => {
    expect(checkManifestVersions({minHostVersion: "3.5.0"}, {hostVersion}).ok).toBe(true)
    expect(checkManifestVersions({minHostVersion: "3.5.0"}, {hostVersion: "3.5.0-dev.1"}).ok).toBe(true)
    expect(checkManifestVersions({minHostVersion: "3.6.0"}, {hostVersion})).toEqual({
      ok: false,
      blocker: "host",
      reason: "Requires Mentra App 3.6.0+; this host is 3.5.0-dev.1580.",
    })
  })

  test("a miniapp built for a release older than the oldest one this app runs needs an update", () => {
    const oldestRelease = "3.4.0"
    expect(checkManifestVersions({minHostVersion: "3.3.0"}, {hostVersion, oldestRelease})).toMatchObject({
      ok: false,
      blocker: "sdk",
    })
    expect(checkManifestVersions({minHostVersion: "3.4.0"}, {hostVersion, oldestRelease}).ok).toBe(true)
  })

  test("rejects a malformed minHostVersion from untrusted Store metadata", () => {
    expect(checkManifestVersions({minHostVersion: "latest"}, {hostVersion})).toEqual({
      ok: false,
      blocker: "host",
      reason: "Invalid minimum Mentra App version: latest.",
    })
  })
})
