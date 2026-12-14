import {expect, test} from "bun:test"

import {isDevelopmentApp, miniappAppId, miniappAppOrigin, packageNameOfApp} from "../miniappAppId"

test("a package's release, dev and local apps have their own ids, each naming the package", () => {
  for (const [origin, appId] of [
    ["release", "com.acme.notes"],
    ["dev", "com.acme.notes@dev"],
    ["local", "com.acme.notes@local"],
  ] as const) {
    expect(miniappAppId("com.acme.notes", origin)).toBe(appId)
    expect(miniappAppOrigin(appId)).toBe(origin)
    expect(packageNameOfApp(appId)).toBe("com.acme.notes")
    expect(isDevelopmentApp(appId)).toBe(origin !== "release")
  }
})
