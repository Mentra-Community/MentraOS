import {expect, test} from "bun:test"
import {readFileSync} from "node:fs"

// The host's contacts and call boundary, run without the Expo/hardware singleton.
const source = readFileSync(new URL("../LocalMiniappRuntime.ts", import.meta.url), "utf8")
const methods = [
  "requireContactsPermission",
  "sendContactsFailure",
  "handleContactsSearch",
  "handleContactsList",
  "handleContactsGetSources",
  "handleContactsPresence",
  "handleMeetingCall",
  "handleMeetingAddContact",
  "handleMeetingJoin",
]
  .map((name) => {
    const start = source.search(new RegExp(`^  private (async )?${name}\\(`, "m"))
    if (start < 0) throw new Error(`Missing ${name}`)
    const rest = source.slice(start)
    return rest.slice(0, rest.search(/^  }$/m) + 3)
  })
  .join("\n")
const compiled = new Bun.Transpiler({loader: "ts"}).transformSync(`class Host { ${methods} }`)

class WorkDirectoryError extends Error {
  readonly code = "CONTACTS_UNAVAILABLE"
  readonly reason = "not-approved"
}

function fixture(options: {
  permissions?: string[]
  credentialSource?: "runtime" | "miniapp"
  credential?: {token: string; identityMode: "guest" | "teams-user"; guestReason?: string}
  contact?: {objectId: string; name: string} | null
  directoryFails?: boolean
  /** A Mentra account: no work directory. */
  noDirectory?: boolean
  /** Holds `resolve` until the test lets it answer. */
  resolveGate?: Promise<void>
  addFails?: boolean
}) {
  const results: unknown[][] = []
  const joined: unknown[] = []
  const added: unknown[][] = []
  const searches: unknown[][] = []
  const lists: unknown[][] = []
  const scope = {
    WorkDirectoryError,
    workDirectory: {
      search: async (...args: unknown[]) => {
        searches.push(args)
        if (options.directoryFails) throw new WorkDirectoryError("The work directory refused the request (HTTP 403)")
        return {directory: {source: "work", name: "Example"}, contacts: []}
      },
      list: async (...args: unknown[]) => {
        lists.push(args)
        if (options.directoryFails) throw new WorkDirectoryError("The work directory refused the request (HTTP 403)")
        return {directory: {source: "work", name: "Example"}, contacts: [], next: "p_2"}
      },
      available: !options.noDirectory,
      presence: async () => ({presence: {}}),
      resolve: async () => {
        await options.resolveGate
        return options.contact === undefined ? {objectId: "oid-1", name: "Alex"} : options.contact
      },
    },
    logPermissionNotDeclared: () => {},
    LOG_TAG: "test",
    meetingConfiguration: () => ({
      enabled: true,
      externalBackendAllowed: true,
      credentialSource: options.credentialSource ?? "runtime",
    }),
    meetingCredential: async () => options.credential ?? {token: "teams", identityMode: "teams-user"},
    PermissionFeatures: {CAMERA: "camera", MICROPHONE: "microphone"},
    MiniappRequestType: {MEETING_JOIN: "meeting_join", MEETING_CALL: "meeting_call"},
    MiniappErrorCode: {
      INTERNAL: "INTERNAL",
      INVALID_ARGUMENT: "INVALID_ARGUMENT",
      PERMISSION_NOT_DECLARED: "PERMISSION_NOT_DECLARED",
      CALL_REFUSED: "CALL_REFUSED",
    },
    isVoiceCallPackage: () => false,
    micSessionManager: {hasGlassesSession: () => true},
    parseAcsCallOrigin: () => "unknown",
    parseAcsVideoSource: (value: unknown) => value,
    parseAcsOutgoingVideo: () => undefined,
    softapTrace: () => {},
    softapTraceFailure: () => {},
    MeetingJoinError: class extends Error {},
    acsMeetingService: {
      join: async (_pkg: string, args: unknown) => {
        joined.push(args)
        return {state: "connecting"}
      },
      addTeamsUser: async (...args: unknown[]) => {
        if (options.addFails) throw new Error("People can't be added to this call")
        added.push(args)
        return {joined: false, unanswered: "declined"}
      },
    },
  }
  const Host = new Function(...Object.keys(scope), `${compiled}; return Host`)(...Object.values(scope))
  const host = new Host()
  const permissions = (options.permissions ?? ["CONTACTS", "CAMERA", "MICROPHONE", "PHONE_CAMERA"]).map((type) => ({
    type,
  }))
  Object.assign(host, {
    connectedApps: new Map([["com.mentra.call", {installedManifest: {permissions}}]]),
    meetingCredentialRequests: new Map(),
    meetingSignIns: new Map(),
    ensureMeetingStateBridge: () => {},
    requireManifestPermission: () => true,
    requireOsPermission: async () => true,
    sendResult: (...args: unknown[]) => results.push(args),
    joinGlassesVideoMeeting: async (_pkg: string, args: unknown) => {
      joined.push(args)
      return {state: "connecting"}
    },
  })
  const call = (payload: Record<string, unknown> = {}) =>
    host.handleMeetingCall(
      "com.mentra.call",
      {
        provider: "acs-teams",
        contactId: "c_1",
        videoSource: {type: "whep", url: "https://example.com/whep"},
        ...payload,
      },
      "req",
    ) as Promise<void>
  const add = (payload: Record<string, unknown> = {contactId: "c_1"}) =>
    host.handleMeetingAddContact("com.mentra.call", payload, "req") as Promise<void>
  return {host, call, add, results, joined, added, searches, lists}
}

test("contacts need CONTACTS declared", async () => {
  const f = fixture({permissions: []})
  await f.host.handleContactsSearch("com.mentra.call", {query: "alex"}, "req")
  expect(f.searches).toEqual([])
  expect(f.results[0]).toMatchObject({2: false, 4: {code: "PERMISSION_NOT_DECLARED", permission: "CONTACTS"}})
})

test("a search answers from the directory, and a directory failure is CONTACTS_UNAVAILABLE", async () => {
  const f = fixture({})
  await f.host.handleContactsSearch("com.mentra.call", {query: "alex"}, "req")
  expect(f.searches).toEqual([["com.mentra.call", "alex"]])
  expect(f.results[0]).toMatchObject({2: true, 3: {directory: {source: "work", name: "Example"}}})

  const failing = fixture({directoryFails: true})
  const warn = console.warn
  console.warn = () => {}
  try {
    await failing.host.handleContactsSearch("com.mentra.call", {query: "alex"}, "req")
  } finally {
    console.warn = warn
  }
  // Why goes with it, so the miniapp can say the IT admin has to approve the directory.
  expect(failing.results[0]).toMatchObject({2: false, 4: {code: "CONTACTS_UNAVAILABLE", reason: "not-approved"}})
})

test("the list answers a page from the directory, and needs CONTACTS and a cursor of its own", async () => {
  const f = fixture({})
  await f.host.handleContactsList("com.mentra.call", {}, "req")
  await f.host.handleContactsList("com.mentra.call", {cursor: "p_2"}, "req")
  expect(f.lists).toEqual([
    ["com.mentra.call", undefined],
    ["com.mentra.call", "p_2"],
  ])
  expect(f.results[0]).toMatchObject({2: true, 3: {next: "p_2"}})
  await f.host.handleContactsList("com.mentra.call", {cursor: 2}, "req")
  expect(f.results[2]).toMatchObject({2: false, 4: {code: "INVALID_ARGUMENT"}})

  const undeclared = fixture({permissions: []})
  await undeclared.host.handleContactsList("com.mentra.call", {}, "req")
  expect(undeclared.lists).toEqual([])
  expect(undeclared.results[0]).toMatchObject({2: false, 4: {code: "PERMISSION_NOT_DECLARED"}})
})

test("where contacts are is answered at once, even by a directory that would fail", () => {
  const work = fixture({directoryFails: true})
  work.host.handleContactsGetSources("com.mentra.call", "req")
  expect(work.results[0]).toMatchObject({2: true, 3: {sources: ["work"]}})
  const mentra = fixture({noDirectory: true})
  mentra.host.handleContactsGetSources("com.mentra.call", "req")
  expect(mentra.results[0]).toMatchObject({2: true, 3: {sources: []}})
  expect([...work.lists, ...work.searches]).toEqual([])
})

test("a call rings the contact's directory user as the caller's Teams user", async () => {
  const f = fixture({})
  await f.call()
  expect(f.joined).toHaveLength(1)
  expect(f.joined[0]).toMatchObject({
    target: {kind: "teams-user", objectId: "oid-1"},
    identity: {identityMode: "teams-user"},
  })
  expect(f.results[0]).toMatchObject({1: "req", 2: true})
})

test("a leave while the contact is still being resolved places no call", async () => {
  let release!: () => void
  const f = fixture({resolveGate: new Promise<void>((resolve) => (release = resolve))})
  const calling = f.call()
  await Promise.resolve()
  // meeting.leave, as handleMeetingLeave starts: the attempt goes.
  ;(f.host as unknown as {meetingCredentialRequests: Map<string, object>}).meetingCredentialRequests.delete(
    "com.mentra.call",
  )
  release()
  await calling
  expect(f.joined).toEqual([])
  expect(f.results[0]).toMatchObject({2: false, 4: {message: "Meeting join was cancelled"}})
})

test("a newer call while the first resolves wins; the first is never placed", async () => {
  let release!: () => void
  const f = fixture({resolveGate: new Promise<void>((resolve) => (release = resolve))})
  const first = f.call({contactId: "c_1"})
  await Promise.resolve()
  // A second call starts its own attempt, replacing the first's.
  ;(f.host as unknown as {meetingCredentialRequests: Map<string, object>}).meetingCredentialRequests.set(
    "com.mentra.call",
    {},
  )
  release()
  await first
  expect(f.joined).toEqual([])
})

test("a Mentra account can't call: no Teams identity, and nothing is asked of Runtime", async () => {
  const f = fixture({credentialSource: "miniapp"})
  await f.call()
  expect(f.joined).toEqual([])
  expect(f.results[0]).toMatchObject({2: false, 4: {code: "CALL_REFUSED", reason: "no-teams-identity"}})
})

test("an unlicensed caller is refused, never turned into a guest call", async () => {
  const f = fixture({credential: {token: "guest", identityMode: "guest", guestReason: "teams-license-unavailable"}})
  await f.call()
  expect(f.joined).toEqual([])
  expect(f.results[0]).toMatchObject({2: false, 4: {code: "CALL_REFUSED", reason: "no-teams-license"}})
})

test("an ID this sign-in's search didn't return is refused", async () => {
  const f = fixture({contact: null})
  await f.call()
  expect(f.joined).toEqual([])
  expect(f.results[0]).toMatchObject({2: false, 4: {code: "CALL_REFUSED", reason: "unknown-contact"}})
})

test("a call without CONTACTS, or without a contact ID, places nothing", async () => {
  const undeclared = fixture({permissions: ["CAMERA", "MICROPHONE", "PHONE_CAMERA"]})
  await undeclared.call()
  expect(undeclared.results[0]).toMatchObject({2: false, 4: {code: "PERMISSION_NOT_DECLARED"}})
  const missing = fixture({})
  await missing.call({contactId: ""})
  expect(missing.results[0]).toMatchObject({2: false, 4: {code: "INVALID_ARGUMENT"}})
  expect([...undeclared.joined, ...missing.joined]).toEqual([])
})

test("adding a contact rings their directory user, and answers with what became of them", async () => {
  const f = fixture({})
  await f.add()
  expect(f.added).toEqual([["com.mentra.call", "oid-1"]])
  expect(f.results).toEqual([["com.mentra.call", "req", true, {joined: false, unanswered: "declined"}]])
})

test("adding needs CONTACTS and a contact this sign-in's search returned, and says when the call can't", async () => {
  const undeclared = fixture({permissions: []})
  await undeclared.add()
  expect(undeclared.results[0]).toMatchObject({2: false, 4: {code: "PERMISSION_NOT_DECLARED"}})
  const missing = fixture({})
  await missing.add({})
  expect(missing.results[0]).toMatchObject({2: false, 4: {code: "INVALID_ARGUMENT"}})
  const unknown = fixture({contact: null})
  await unknown.add()
  expect(unknown.results[0]).toMatchObject({2: false, 4: {code: "CALL_REFUSED", reason: "unknown-contact"}})
  expect([...undeclared.added, ...missing.added, ...unknown.added]).toEqual([])
  const refused = fixture({addFails: true})
  await refused.add()
  expect(refused.results[0]).toMatchObject({2: false, 4: {message: "People can't be added to this call"}})
})
