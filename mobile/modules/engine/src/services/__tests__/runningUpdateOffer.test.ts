import {afterEach, expect, test} from "bun:test"

import {miniappRunningRegistry} from "../MiniappRunningRegistry"
import {
  acceptRunningUpdate,
  clearRunningUpdateOffer,
  offerRunningUpdate,
  onRunningUpdateAccepted,
  refuseRunningUpdate,
  resetRunningUpdateOffersForTests,
  runningUpdateOffer,
} from "../runningUpdateOffer"

const notes = {packageName: "com.acme.notes", version: "1.1.0"}

afterEach(() => {
  miniappRunningRegistry.remove(notes.packageName)
  resetRunningUpdateOffersForTests()
})

test("a running miniapp's update is offered, never installed, until the person chooses Update", () => {
  miniappRunningRegistry.add(notes.packageName)
  const accepted: string[] = []
  onRunningUpdateAccepted((packageName) => accepted.push(packageName))

  expect(offerRunningUpdate(notes)).toBe(false)
  expect(runningUpdateOffer(notes.packageName)).toEqual(notes)
  // Ignored, every later check keeps waiting.
  expect(offerRunningUpdate(notes)).toBe(false)

  acceptRunningUpdate(notes.packageName)
  expect(accepted).toEqual([notes.packageName])
  expect(runningUpdateOffer(notes.packageName)).toBeNull()
  expect(offerRunningUpdate(notes)).toBe(true)
  // Update was for this version: another one is offered afresh.
  expect(offerRunningUpdate({...notes, version: "1.2.0"})).toBe(false)
})

test("an offer goes when the miniapp stops or its update installs", () => {
  miniappRunningRegistry.add(notes.packageName)
  offerRunningUpdate(notes)
  miniappRunningRegistry.remove(notes.packageName)
  expect(runningUpdateOffer(notes.packageName)).toBeNull()

  miniappRunningRegistry.add(notes.packageName)
  offerRunningUpdate(notes)
  clearRunningUpdateOffer(notes.packageName)
  expect(runningUpdateOffer(notes.packageName)).toBeNull()
})

test("a miniapp that isn't running is offered nothing", () => {
  expect(offerRunningUpdate(notes)).toBe(false)
  expect(runningUpdateOffer(notes.packageName)).toBeNull()
})

test("an accepted update its glasses can't start isn't offered or retried until the miniapp stops", () => {
  miniappRunningRegistry.add(notes.packageName)
  offerRunningUpdate(notes)
  acceptRunningUpdate(notes.packageName)
  refuseRunningUpdate(notes.packageName)
  expect(offerRunningUpdate(notes)).toBe(false)
  expect(runningUpdateOffer(notes.packageName)).toBeNull()
})
