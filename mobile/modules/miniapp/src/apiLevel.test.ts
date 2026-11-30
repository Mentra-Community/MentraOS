import {createHash} from "node:crypto"
import {readFileSync} from "node:fs"

import {expect, test} from "bun:test"

import pkg from "../package.json"

/**
 * protocol.ts as it was when `apiLevel` last changed. A change to the contract with the Mentra App raises the level
 * (sdk/README.md, "API level"); a change that doesn't touch the contract records the file's new hash here.
 */
const PROTOCOL_AT_LEVEL = {level: 6, sha256: "99fd6af496f4d7c142146ce2320c7d7b3f8209b61cea7ac0fcf55b85051f2562"}

test("protocol.ts changes with the API level", () => {
  const sha256 = createHash("sha256")
    .update(readFileSync(new URL("./protocol.ts", import.meta.url)))
    .digest("hex")
  expect({level: pkg.apiLevel, sha256}).toEqual(PROTOCOL_AT_LEVEL)
})
