import {afterEach, beforeEach, describe, expect, spyOn, test} from "bun:test"

import {CompanyConnectionModel} from "../../models/company-connection.model"
import {DIRECTORY_STATE_TTL_MS, forgetDirectoryState, isDirectoryConnected, tenantDirectoryConnected} from "./directory-access"

const ACME = "4a1c2b3d-0000-4000-8000-00000000a001"
const GLOBEX = "4a1c2b3d-0000-4000-8000-00000000b002"

/** Directories Mongo says are connected, and how many times Core asked it. */
const connected = new Set<string>()
let reads = 0
let pending: Array<() => void> | null = null
let spy: ReturnType<typeof spyOn>

beforeEach(() => {
  forgetDirectoryState()
  connected.clear()
  reads = 0
  pending = null
  spy = spyOn(CompanyConnectionModel, "exists").mockImplementation(((filter: {tid: string}) => {
    reads++
    // Answer with the state at the time of the read, as Mongo would, however late the answer arrives.
    const answer = connected.has(filter.tid) ? {_id: filter.tid} : null
    if (!pending) return Promise.resolve(answer)
    return new Promise(resolve => pending!.push(() => resolve(answer)))
  }) as never)
})

afterEach(() => {
  spy.mockRestore()
  forgetDirectoryState()
})

describe("a directory's connection state", () => {
  test("is read once and kept for 30 seconds, per directory", async () => {
    connected.add(ACME)
    const now = 1_000_000
    expect(await isDirectoryConnected(ACME, now)).toBe(true)
    expect(await isDirectoryConnected(ACME, now + DIRECTORY_STATE_TTL_MS - 1)).toBe(true)
    expect(await isDirectoryConnected(GLOBEX, now)).toBe(false)
    expect(reads).toBe(2)

    // Another Core server disconnected it: this one sees it once its copy runs out.
    connected.delete(ACME)
    expect(await isDirectoryConnected(ACME, now + DIRECTORY_STATE_TTL_MS - 1)).toBe(true)
    expect(await isDirectoryConnected(ACME, now + DIRECTORY_STATE_TTL_MS)).toBe(false)
    expect(reads).toBe(3)
  })

  test("is forgotten at once by a disconnect or a connect on this server", async () => {
    connected.add(ACME)
    expect(await isDirectoryConnected(ACME)).toBe(true)
    connected.delete(ACME)
    forgetDirectoryState(ACME)
    expect(await isDirectoryConnected(ACME)).toBe(false)
    connected.add(ACME)
    forgetDirectoryState(ACME)
    expect(await isDirectoryConnected(ACME)).toBe(true)
    expect(reads).toBe(3)
  })

  test("a read that started before a disconnect doesn't keep the directory connected after it", async () => {
    connected.add(ACME)
    pending = []
    // A request reads the state; Mongo answers "connected", but the answer arrives after the disconnect.
    const racing = isDirectoryConnected(ACME)
    connected.delete(ACME)
    forgetDirectoryState(ACME)
    pending.shift()!()
    expect(await racing).toBe(true)
    // The next request reads again rather than keep that answer for 30 seconds.
    pending = null
    expect(await isDirectoryConnected(ACME)).toBe(false)
    expect(reads).toBe(2)
  })
})

describe("a tenant's access by its directory", () => {
  test("a company person's tenant follows their directory; any other tenant isn't asked", async () => {
    connected.add(ACME)
    expect(await tenantDirectoryConnected(`entra:${ACME}`)).toBe(true)
    expect(await tenantDirectoryConnected(`entra:${GLOBEX}`)).toBe(false)
    expect(await tenantDirectoryConnected("entra:not-a-directory")).toBe(false)
    expect(await tenantDirectoryConnected("mentra")).toBe(true)
    expect(await tenantDirectoryConnected("test-oem")).toBe(true)
    expect(reads).toBe(2)
  })
})
