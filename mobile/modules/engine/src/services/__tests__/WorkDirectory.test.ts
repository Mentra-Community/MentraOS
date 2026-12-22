import {beforeEach, describe, expect, test} from "bun:test"

import {configure, DirectoryNotApprovedError, resetForTests, type DirectoryAccess} from "../../runtime/bootstrap"
import {WorkDirectory, WorkDirectoryError, presenceOf} from "../WorkDirectory"

const ME = {token: "graph-token", tenantId: "tenant-a", objectId: "me"}

interface Call {
  url: URL
  init: RequestInit
}

/** A fake Graph: the person's directory, their colleagues' presence, and every request it got. */
function fakeGraph() {
  const calls: Call[] = []
  const users = [
    {id: "me", displayName: "Sam Rivera", jobTitle: "Technician"},
    {id: "u1", displayName: "Alex Kim", jobTitle: "Field engineer", department: "Service", officeLocation: "Denver"},
    {id: "u2", displayName: "Alex Park", userPrincipalName: "alex.park@example.com"},
    // No mailbox, so no mail: only a sign-in name.
    {id: "u3", displayName: "Field Tablet", userPrincipalName: "tablet-7@example.com"},
    {id: "u4", displayName: "Jordan Lee", mail: "jlee@example.com", userPrincipalName: "jordan.lee@example.com"},
  ]
  const availability: Record<string, string> = {u1: "Available", u2: "DoNotDisturb"}
  let status = 200
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url)
    calls.push({url: parsed, init})
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {status, headers: {"Content-Type": "application/json"}})
    if (status !== 200) return json({error: {code: "Authorization_RequestDenied", message: "sam@example.com"}})
    if (parsed.pathname === "/v1.0/organization") return json({value: [{displayName: "Example Field Services"}]})
    if (parsed.pathname === "/v1.0/users") {
      // As Graph: `"property:phrase"` clauses joined by OR, each matching the start of a word of that property.
      const search = parsed.searchParams.get("$search") ?? ""
      const clauses = [...search.matchAll(/"(\w+):([^"]*)"/g)].map(([, property, phrase]) => ({
        property,
        phrase: phrase.toLowerCase(),
      }))
      const matches = (value: unknown, phrase: string) =>
        typeof value === "string" &&
        [value, ...value.split(/\s+/)].some((word) => word.toLowerCase().startsWith(phrase))
      return json({
        value: users.filter((user) =>
          clauses.some(({property, phrase}) => matches((user as Record<string, unknown>)[property], phrase)),
        ),
      })
    }
    if (parsed.pathname === "/v1.0/me/people") {
      return json({
        value: [
          // The People API's own ID, which isn't the directory's: the directory is asked by userPrincipalName.
          {...users[2], id: "people-1", personType: {class: "Person", subclass: "OrganizationUser"}},
          {
            id: "people-2",
            displayName: "Left the company",
            userPrincipalName: "gone@example.com",
            personType: {class: "Person", subclass: "OrganizationUser"},
          },
          {id: "g1", displayName: "Service team", personType: {class: "Group", subclass: "UnifiedGroup"}},
          {id: "x1", displayName: "Vendor", personType: {class: "Person", subclass: "PersonalContact"}},
        ],
      })
    }
    if (parsed.pathname === "/v1.0/$batch") {
      const {requests} = JSON.parse(String(init.body)) as {requests: Array<{id: string; url: string}>}
      return json({
        responses: requests.map(({id, url: path}) => {
          const key = decodeURIComponent(/^\/users\/([^?]+)/.exec(path)?.[1] ?? "")
          const user = users.find((candidate) => candidate.userPrincipalName === key || candidate.id === key)
          return user ? {id, status: 200, body: {id: user.id}} : {id, status: 404, body: {error: {code: "NotFound"}}}
        }),
      })
    }
    if (parsed.pathname === "/v1.0/communications/getPresencesByUserId") {
      const {ids} = JSON.parse(String(init.body)) as {ids: string[]}
      return json({value: ids.map((id) => ({id, availability: availability[id] ?? "PresenceUnknown"}))})
    }
    return new Response("not found", {status: 404})
  }
  return {
    calls,
    availability,
    fetchImpl,
    fail(next: number) {
      status = next
    },
  }
}

let access: DirectoryAccess | null
function signIn(next: DirectoryAccess | null, withHook = true): void {
  access = next
  configure({auth: withHook ? {getDirectoryAccess: async () => access} : {}, config: {}})
}

beforeEach(() => {
  resetForTests()
  signIn(ME)
})

describe("searching the work directory", () => {
  test("finds colleagues by name with their job and presence, under opaque IDs", async () => {
    const graph = fakeGraph()
    const directory = new WorkDirectory(graph.fetchImpl)
    const result = await directory.search("com.example.call", "alex")

    expect(result.directory).toEqual({source: "work", name: "Example Field Services"})
    expect(result.contacts).toEqual([
      {
        id: expect.stringMatching(/^c_[0-9a-f]{24}$/),
        name: "Alex Kim",
        detail: "Field engineer · Service · Denver",
        kind: "person",
        presence: "available",
        source: "work",
      },
      {id: expect.stringMatching(/^c_/), name: "Alex Park", kind: "person", presence: "busy", source: "work"},
    ])
    // Neither the directory's object IDs nor the token reach the miniapp.
    expect(JSON.stringify(result)).not.toContain("u1")
    expect(JSON.stringify(result)).not.toContain("graph-token")

    const search = graph.calls.find((call) => call.url.pathname === "/v1.0/users")!
    expect(search.url.searchParams.get("$search")).toBe('"displayName:alex" OR "mail:alex" OR "userPrincipalName:alex"')
    expect((search.init.headers as Record<string, string>).ConsistencyLevel).toBe("eventual")
    expect((search.init.headers as Record<string, string>).Authorization).toBe("Bearer graph-token")
  })

  test("leaves the person themself out", async () => {
    const directory = new WorkDirectory(fakeGraph().fetchImpl)
    const result = await directory.search("com.example.call", "sam")
    expect(result.contacts).toEqual([])
  })

  test("an empty query gives the colleagues they work with, not groups or outside contacts", async () => {
    const graph = fakeGraph()
    const directory = new WorkDirectory(graph.fetchImpl)
    const result = await directory.search("com.example.call", "")
    expect(result.contacts.map((contact) => contact.name)).toEqual(["Alex Park"])
    expect(graph.calls.some((call) => call.url.pathname === "/v1.0/me/people")).toBe(true)
  })

  test("an account without a mailbox has no one it works with most, and still finds colleagues by name", async () => {
    const graph = fakeGraph()
    // The People API reads the mailbox: without one (no Exchange license), Graph answers 404.
    const noMailbox = async (url: string, init: RequestInit) =>
      new URL(url).pathname === "/v1.0/me/people"
        ? new Response(JSON.stringify({error: {code: "MailboxNotEnabledForRESTAPI"}}), {status: 404})
        : graph.fetchImpl(url, init)
    const directory = new WorkDirectory(noMailbox)
    expect(await directory.search("com.example.call", "")).toEqual({
      directory: {source: "work", name: "Example Field Services"},
      contacts: [],
    })
    expect((await directory.search("com.example.call", "alex")).contacts.map((contact) => contact.name)).toEqual([
      "Alex Kim",
      "Alex Park",
    ])
  })

  test("a colleague from the People API is called and read by their directory object ID, never the People API's", async () => {
    const graph = fakeGraph()
    const directory = new WorkDirectory(graph.fetchImpl)
    const [alex] = (await directory.search("com.example.call", "")).contacts
    // Presence was read for the directory's ID: u2 is Do not disturb.
    expect(alex.presence).toBe("busy")
    expect(await directory.resolve("com.example.call", alex.id)).toEqual({objectId: "u2", name: "Alex Park"})
    const batch = graph.calls.find((call) => call.url.pathname === "/v1.0/$batch")!
    expect(JSON.parse(String(batch.init.body)).requests).toEqual([
      {id: "0", method: "GET", url: "/users/alex.park%40example.com?$select=id,accountEnabled,userType"},
      {id: "1", method: "GET", url: "/users/gone%40example.com?$select=id,accountEnabled,userType"},
    ])
  })

  test("a quote in the query can't end Graph's search phrase", async () => {
    const graph = fakeGraph()
    await new WorkDirectory(graph.fetchImpl).search("com.example.call", 'al"ex\\')
    const search = graph.calls.find((call) => call.url.pathname === "/v1.0/users")!
    expect(search.url.searchParams.get("$search")).toBe(
      '"displayName:al ex" OR "mail:al ex" OR "userPrincipalName:al ex"',
    )
  })

  test("finds a colleague by the start of their email address", async () => {
    const directory = new WorkDirectory(fakeGraph().fetchImpl)
    const names = async (query: string) =>
      (await directory.search("com.example.call", query)).contacts.map((contact) => contact.name)
    expect(await names("jlee")).toEqual(["Jordan Lee"])
    expect(await names("jlee@example.com")).toEqual(["Jordan Lee"])
    // Their sign-in name too: an account without a mailbox has no email, only that.
    expect(await names("jordan.l")).toEqual(["Jordan Lee"])
    expect(await names("tablet-7")).toEqual(["Field Tablet"])
  })

  test("a Mentra account has no directory, and nothing is asked of Graph", async () => {
    const graph = fakeGraph()
    signIn(null)
    expect(await new WorkDirectory(graph.fetchImpl).search("com.example.call", "alex")).toEqual({
      directory: null,
      contacts: [],
    })
    signIn(null, false)
    expect(await new WorkDirectory(graph.fetchImpl).search("com.example.call", "alex")).toEqual({
      directory: null,
      contacts: [],
    })
    expect(graph.calls).toEqual([])
  })

  test("a refusal is CONTACTS_UNAVAILABLE, without Graph's body", async () => {
    const graph = fakeGraph()
    graph.fail(403)
    const failure = await new WorkDirectory(graph.fetchImpl).search("com.example.call", "alex").catch((e) => e)
    expect(failure).toBeInstanceOf(WorkDirectoryError)
    expect(failure.code).toBe("CONTACTS_UNAVAILABLE")
    expect(failure.message).not.toContain("sam@example.com")
  })

  test("a company that hasn't approved the directory is CONTACTS_UNAVAILABLE, not-approved, and Graph isn't asked", async () => {
    const graph = fakeGraph()
    configure({
      auth: {
        getDirectoryAccess: async () => {
          throw new DirectoryNotApprovedError()
        },
      },
      config: {},
    })
    const error = await new WorkDirectory(graph.fetchImpl).search("com.example.call", "alex").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(WorkDirectoryError)
    expect(error).toMatchObject({code: "CONTACTS_UNAVAILABLE", reason: "not-approved"})
    expect((error as Error).message).toContain("IT admin")
    expect(graph.calls).toEqual([])
  })

  test("any other failure to get the token is unavailable", async () => {
    configure({
      auth: {
        getDirectoryAccess: async () => {
          throw new Error("offline")
        },
      },
      config: {},
    })
    const error = await new WorkDirectory(fakeGraph().fetchImpl).search("com.example.call", "").catch((e: unknown) => e)
    expect(error).toMatchObject({code: "CONTACTS_UNAVAILABLE", reason: "unavailable"})
  })

  test("a search still answers when presence can't be read", async () => {
    const graph = fakeGraph()
    const fetchImpl = async (url: string, init: RequestInit) =>
      url.includes("getPresencesByUserId") ? new Response("{}", {status: 500}) : graph.fetchImpl(url, init)
    const result = await new WorkDirectory(fetchImpl).search("com.example.call", "alex")
    expect(result.contacts.map((contact) => contact.presence)).toEqual([undefined, undefined])
  })
})

/**
 * A fake Graph of `size` people for the list: it filters, sorts and pages `/users` as Graph does, and refuses what
 * Graph refuses.
 */
function fakeCompany(people: Array<Record<string, unknown>>, options: {refusesPlans?: number} = {}) {
  const calls: Call[] = []
  const fetchImpl = async (url: string, init: RequestInit): Promise<Response> => {
    const parsed = new URL(url)
    calls.push({url: parsed, init})
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status})
    if (parsed.pathname === "/v1.0/organization") return json({value: [{displayName: "Example Field Services"}]})
    if (parsed.pathname === "/v1.0/communications/getPresencesByUserId") {
      const {ids} = JSON.parse(String(init.body)) as {ids: string[]}
      return json({value: ids.map((id) => ({id, availability: "Available"}))})
    }
    if (parsed.pathname !== "/v1.0/users") return json({}, 404)
    if ((init.headers as Record<string, string>).ConsistencyLevel !== "eventual") return json({}, 400)
    const filter = parsed.searchParams.get("$filter") ?? ""
    const byPlan = filter.includes("assignedPlans/any(")
    if (byPlan && options.refusesPlans) return json({}, options.refusesPlans)
    const found = people
      .filter((user) => !filter.includes("accountEnabled eq true") || user.accountEnabled !== false)
      .filter((user) => !filter.includes("userType ne 'Guest'") || user.userType !== "Guest")
      .filter((user) => !byPlan || user.teams !== false)
      .sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)))
    const top = Number(parsed.searchParams.get("$top"))
    const from = Number(parsed.searchParams.get("$skiptoken") ?? 0)
    const next = new URL(parsed)
    next.searchParams.set("$skiptoken", String(from + top))
    return json({
      value: found.slice(from, from + top).map(({teams: _teams, ...user}) => user),
      ...(from + top < found.length ? {"@odata.nextLink": next.toString()} : {}),
    })
  }
  return {calls, fetchImpl, pagesAsked: () => calls.filter((call) => call.url.pathname === "/v1.0/users").length}
}

const colleagues = (count: number) =>
  Array.from({length: count}, (_, index) => ({
    id: `u${index}`,
    displayName: `Person ${String(index).padStart(3, "0")}`,
    userPrincipalName: `person${index}@example.com`,
  }))

describe("listing the work directory", () => {
  test("gives everyone by name, a page at a time, and reads a page only when asked", async () => {
    const company = fakeCompany(colleagues(120).reverse())
    const directory = new WorkDirectory(company.fetchImpl)
    const first = await directory.list("com.example.call")
    expect(first.directory).toEqual({source: "work", name: "Example Field Services"})
    expect(first.contacts).toHaveLength(50)
    expect(first.contacts[0]).toMatchObject({name: "Person 000", kind: "person", presence: "available"})
    expect(first.next).toMatch(/^p_[0-9a-f]{24}$/)
    expect(company.pagesAsked()).toBe(1)

    const second = await directory.list("com.example.call", first.next!)
    const third = await directory.list("com.example.call", second.next!)
    expect(third.next).toBeNull()
    const names = [first, second, third].flatMap((page) => page.contacts.map((contact) => contact.name))
    expect(names).toEqual(colleagues(120).map((person) => person.displayName))
    // Someone on the list is called as someone found by a search is.
    expect(await directory.resolve("com.example.call", third.contacts[0].id)).toEqual({
      objectId: "u100",
      name: "Person 100",
    })
    expect(JSON.stringify([first, second, third])).not.toMatch(/skiptoken|example\.com|graph/)
  })

  test("leaves out the person, disabled accounts, guests, other directories' accounts and those without Teams", async () => {
    const company = fakeCompany([
      {id: "me", displayName: "Sam Rivera", userPrincipalName: "sam@example.com"},
      {id: "u1", displayName: "Alex Kim", userPrincipalName: "alex@example.com", userType: "Member"},
      // An old account, from before Microsoft set a type.
      {id: "u2", displayName: "Jordan Lee", userPrincipalName: "jordan@example.com", userType: null},
      {id: "u3", displayName: "Left Last Year", userPrincipalName: "left@example.com", accountEnabled: false},
      {id: "u4", displayName: "A Guest", userPrincipalName: "g_x.com#EXT#@example.com", userType: "Guest"},
      // Invited from another directory, yet a member of this one: the type alone doesn't tell.
      {id: "u5", displayName: "Billing Owner", userPrincipalName: "o_y.com#EXT#@example.com", userType: "Member"},
      {id: "u6", displayName: "Service: database login", userPrincipalName: "db@example.com", teams: false},
    ])
    const {contacts, next} = await new WorkDirectory(company.fetchImpl).list("com.example.call")
    expect(contacts.map((contact) => contact.name)).toEqual(["Alex Kim", "Jordan Lee"])
    expect(next).toBeNull()
  })

  test("a directory that won't be filtered by license lists everyone else rather than no one", async () => {
    for (const status of [400, 403]) {
      const company = fakeCompany(
        [...colleagues(2), {id: "u6", displayName: "Service: login", userPrincipalName: "db@example.com", teams: false}],
        {refusesPlans: status},
      )
      const {contacts} = await new WorkDirectory(company.fetchImpl).list("com.example.call")
      expect(contacts.map((contact) => contact.name)).toEqual(["Person 000", "Person 001", "Service: login"])
    }
  })

  test("a directory that is down is asked once, and is CONTACTS_UNAVAILABLE", async () => {
    const company = fakeCompany(colleagues(2), {refusesPlans: 503})
    const error = await new WorkDirectory(company.fetchImpl).list("com.example.call").catch((e: unknown) => e)
    expect(error).toMatchObject({code: "CONTACTS_UNAVAILABLE", reason: "unavailable"})
    expect(company.pagesAsked()).toBe(1)
  })

  test("a page can be asked again after it failed", async () => {
    const company = fakeCompany(colleagues(60))
    let offline = false
    const directory = new WorkDirectory(async (url, init) => {
      if (offline) throw new Error("offline")
      return company.fetchImpl(url, init)
    })
    const {next} = await directory.list("com.example.call")
    offline = true
    await expect(directory.list("com.example.call", next!)).rejects.toMatchObject({reason: "unavailable"})
    offline = false
    expect((await directory.list("com.example.call", next!)).contacts).toHaveLength(10)
  })

  test("a cursor is good only for the miniapp and the sign-in it was given to", async () => {
    const company = fakeCompany(colleagues(60))
    const directory = new WorkDirectory(company.fetchImpl)
    const {next} = await directory.list("com.example.call")
    const asked = company.calls.length
    await expect(directory.list("com.example.other", next!)).rejects.toBeInstanceOf(WorkDirectoryError)
    signIn({...ME, tenantId: "tenant-b"})
    await expect(directory.list("com.example.call", next!)).rejects.toBeInstanceOf(WorkDirectoryError)
    expect(company.calls).toHaveLength(asked)
  })

  test("the person's token follows a next link only to Graph's users", async () => {
    const company = fakeCompany(colleagues(1))
    const directory = new WorkDirectory(async (url, init) =>
      new URL(url).pathname === "/v1.0/users"
        ? new Response(JSON.stringify({value: colleagues(1), "@odata.nextLink": "https://evil.example.com/users?x=1"}))
        : company.fetchImpl(url, init),
    )
    expect((await directory.list("com.example.call")).next).toBeNull()
  })

  test("a Mentra account has no one, and nothing is asked of Graph", async () => {
    const company = fakeCompany(colleagues(2))
    signIn(null, false)
    const directory = new WorkDirectory(company.fetchImpl)
    expect(await directory.list("com.example.call")).toEqual({directory: null, contacts: [], next: null})
    expect(company.calls).toEqual([])
  })

  test("a search leaves guests and other directories' accounts out, and still finds a call queue's disabled account", async () => {
    const company = fakeCompany([
      {id: "q1", displayName: "Safety desk", userPrincipalName: "safety@example.com", accountEnabled: false},
      {id: "u4", displayName: "Safety guest", userPrincipalName: "g_x.com#EXT#@example.com", userType: "Guest"},
      {id: "u5", displayName: "Safety owner", userPrincipalName: "o_y.com#EXT#@example.com", userType: "Member"},
    ])
    const {contacts} = await new WorkDirectory(company.fetchImpl).search("com.example.call", "safety")
    expect(contacts.map((contact) => contact.name)).toEqual(["Safety desk"])
  })
})

describe("whether there is a work directory", () => {
  test("is known from the sign-in, before anything is asked of Microsoft or its token is", () => {
    const company = fakeCompany([])
    let tokens = 0
    const directory = new WorkDirectory(company.fetchImpl)
    configure({auth: {getDirectoryAccess: async () => (tokens++, ME)}, config: {}})
    expect(directory.available).toBe(true)
    signIn(null, false)
    expect(directory.available).toBe(false)
    expect(tokens).toBe(0)
    expect(company.calls).toEqual([])
  })
})

describe("opaque contact IDs", () => {
  test("stay the same across searches, and differ between miniapps", async () => {
    const directory = new WorkDirectory(fakeGraph().fetchImpl)
    const first = await directory.search("com.example.call", "alex kim")
    const again = await directory.search("com.example.call", "alex")
    const other = await directory.search("com.example.other", "alex kim")
    expect(again.contacts[0].id).toBe(first.contacts[0].id)
    expect(other.contacts[0].id).not.toBe(first.contacts[0].id)
  })

  test("resolve to the directory user only for the miniapp and sign-in that got them", async () => {
    const directory = new WorkDirectory(fakeGraph().fetchImpl)
    const {contacts} = await directory.search("com.example.call", "alex kim")
    const id = contacts[0].id
    expect(await directory.resolve("com.example.call", id)).toEqual({objectId: "u1", name: "Alex Kim"})
    expect(await directory.resolve("com.example.other", id)).toBeNull()

    signIn({...ME, tenantId: "tenant-b"})
    expect(await directory.resolve("com.example.call", id)).toBeNull()
  })

  test("a search that was still waiting on Graph when the account changed gives the new account nothing", async () => {
    const graph = fakeGraph()
    let release!: () => void
    const paused = new Promise<void>((resolve) => (release = resolve))
    let usersAsked!: () => void
    const asked = new Promise<void>((resolve) => (usersAsked = resolve))
    const directory = new WorkDirectory(async (url, init) => {
      if (new URL(url).pathname === "/v1.0/users") {
        usersAsked()
        await paused
      }
      return graph.fetchImpl(url, init)
    })
    // Account A's search waits on Graph's /users.
    const searchA = directory.search("com.example.call", "alex kim")
    await asked
    // Account B signs in on the same phone, and a call asks for a contact.
    signIn({...ME, tenantId: "tenant-b", objectId: "someone-else"})
    expect(await directory.resolve("com.example.call", "c_anything")).toBeNull()
    // A's answer arrives: it is thrown away, and none of A's colleagues becomes one of B's contacts.
    release()
    await expect(searchA).rejects.toBeInstanceOf(WorkDirectoryError)
    expect((directory as unknown as {ids: Map<string, unknown>}).ids.size).toBe(0)
  })

  test("a presence read that crossed a sign-in answers nothing", async () => {
    const graph = fakeGraph()
    let pause = false
    let release!: () => void
    const paused = new Promise<void>((resolve) => (release = resolve))
    const directory = new WorkDirectory(async (url, init) => {
      if (pause && new URL(url).pathname === "/v1.0/communications/getPresencesByUserId") await paused
      return graph.fetchImpl(url, init)
    })
    const id = (await directory.search("com.example.call", "alex kim")).contacts[0].id
    pause = true
    const presenceA = directory.presence("com.example.call", [id])
    await new Promise((resolve) => setTimeout(resolve, 0))
    signIn({...ME, tenantId: "tenant-b"})
    expect(await directory.resolve("com.example.call", id)).toBeNull()
    release()
    await expect(presenceA).rejects.toBeInstanceOf(WorkDirectoryError)
  })

  test("are the same for someone in the miniapp's call as in a search, before or after it", async () => {
    const directory = new WorkDirectory(fakeGraph().fetchImpl)
    // Nobody signed in has asked anything yet: there are no IDs to give.
    expect(directory.contactFor("com.example.call", "u1", "Alex Kim")).toBeNull()
    const id = (await directory.search("com.example.call", "alex kim")).contacts[0].id
    // While they ring, Teams doesn't say their name; the directory did.
    expect(directory.contactFor("com.example.call", "u1", null)).toEqual({id, name: "Alex Kim"})
    // Someone a colleague added, whom no search has returned yet.
    expect(directory.contactFor("com.example.call", "u4", null)).toBeNull()
    const added = directory.contactFor("com.example.call", "u4", "Jordan Lee")
    expect(added?.name).toBe("Jordan Lee")
    expect((await directory.search("com.example.call", "jordan")).contacts[0].id).toBe(added!.id)
  })

  test("are dropped when the person signs out or the miniapp's session ends", async () => {
    const directory = new WorkDirectory(fakeGraph().fetchImpl)
    const id = (await directory.search("com.example.call", "alex kim")).contacts[0].id
    directory.forget("com.example.call")
    expect(await directory.resolve("com.example.call", id)).toBeNull()

    const next = (await directory.search("com.example.call", "alex kim")).contacts[0].id
    signIn(null)
    expect(await directory.resolve("com.example.call", next)).toBeNull()
  })
})

describe("presence", () => {
  test("is read for IDs this miniapp knows, and the rest are left out", async () => {
    const graph = fakeGraph()
    const directory = new WorkDirectory(graph.fetchImpl)
    const {contacts} = await directory.search("com.example.call", "alex")
    graph.availability.u1 = "Away"
    const result = await directory.presence("com.example.call", [contacts[0].id, contacts[1].id, "c_unknown"])
    expect(result).toEqual({presence: {[contacts[0].id]: "away", [contacts[1].id]: "busy"}})
    const asked = graph.calls.filter((call) => call.url.pathname.endsWith("getPresencesByUserId")).at(-1)!
    expect(JSON.parse(String(asked.init.body))).toEqual({ids: ["u1", "u2"]})
  })

  test("asks Graph nothing for IDs it doesn't know", async () => {
    const graph = fakeGraph()
    expect(await new WorkDirectory(graph.fetchImpl).presence("com.example.call", ["c_unknown"])).toEqual({
      presence: {},
    })
    expect(graph.calls).toEqual([])
  })

  test("maps Teams' availability to four states", () => {
    expect(
      ["Available", "AvailableIdle", "Away", "BeRightBack", "Busy", "BusyIdle", "DoNotDisturb", "Offline"].map(
        presenceOf,
      ),
    ).toEqual(["available", "available", "away", "away", "busy", "busy", "busy", "offline"])
    expect(presenceOf("PresenceUnknown")).toBeUndefined()
  })
})
