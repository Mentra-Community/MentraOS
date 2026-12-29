import type {ClientApp, MiniappListing} from "@mentra/engine"

import {installedAppForLink} from "./linkedApp"

const release = {packageName: "com.mentra.ai", name: "Mentra AI"} as ClientApp
const devCopy = {packageName: "com.mentra.ai@dev", name: "Mentra AI"} as ClientApp

function listing(appId?: string): MiniappListing {
  return {packageName: "com.mentra.ai", ...(appId ? {appId} : {}), name: "Mentra AI", iconUrl: null, version: "1.5.43"}
}

test("a link that installs as the dev app never opens the release of its package", () => {
  expect(installedAppForLink([release], listing("com.mentra.ai@dev"))).toBeUndefined()
})

test("a link that installs as the dev app goes through the install even when the dev copy is installed", () => {
  // The install compares the hash: it opens the dev copy, or replaces it with the build the link serves.
  expect(installedAppForLink([release, devCopy], listing("com.mentra.ai@dev"))).toBeUndefined()
})

test("a release link opens the installed release", () => {
  expect(installedAppForLink([release, devCopy], listing("com.mentra.ai"))).toBe(release)
  expect(installedAppForLink([release], listing())).toBe(release)
  expect(installedAppForLink([devCopy], listing("com.mentra.ai"))).toBeUndefined()
})
