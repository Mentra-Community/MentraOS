/**
 * WorkDirectory — the person's work directory, for `session.contacts` and `session.meeting.call`.
 *
 * The one place engine reads Microsoft Graph for people: it searches with the person's own Graph token
 * (`IslandAuth.getDirectoryAccess`), so Microsoft decides what they may see, as in Teams. A miniapp gets names, job
 * titles, presence and an opaque ID per contact; never a directory object ID, an email or a token.
 *
 * Opaque IDs, and the cursors of a list, are minted per miniapp and per sign-in, and dropped when the account
 * changes, the person signs out, or the miniapp's session ends. An ID resolves back to the directory user only here,
 * for a call.
 */

import type {
  Contact,
  ContactPresence,
  ContactsListResult,
  ContactsPresenceResult,
  ContactsSearchResult,
  ContactsUnavailableReason,
} from "@mentra/miniapp"
import {MiniappErrorCode} from "@mentra/miniapp"

import {getAuth, type DirectoryAccess} from "../runtime/bootstrap"

const GRAPH = "https://graph.microsoft.com/v1.0"
/** As the SDK says: at most 20 contacts a search. */
const MAX_RESULTS = 20
/** A page of the list: as many as one presence request of the SDK's takes. */
const LIST_PAGE_SIZE = 50
const MAX_QUERY_LENGTH = 100
export const MAX_PRESENCE_IDS = 50
/**
 * The user properties a search matches, by the start of a word, as people pickers in Microsoft's own apps do: a name,
 * or the start of an email address. `mail` is the person's email; `userPrincipalName` is their sign-in name, which is
 * usually the same address and is set for accounts without a mailbox, which have no `mail`.
 */
const SEARCH_PROPERTIES = ["displayName", "mail", "userPrincipalName"] as const
/** Not everyone's `userType` is set (old accounts), so guests are refused rather than members asked for. */
const NOT_A_GUEST = "userType ne 'Guest'"
/**
 * Accounts Teams can ring: with a Teams plan on, or in its grace period, whichever license it came with. Graph takes
 * neither an `or` nor a `ne` inside `any`, so it's one clause a status.
 */
const HAS_TEAMS = `(${["Enabled", "Warning"]
  .map((status) => `assignedPlans/any(p:p/service eq 'TeamspaceAPI' and p/capabilityStatus eq '${status}')`)
  .join(" or ")})`
/** What a contact shows. `userPrincipalName` never leaves engine: it tells an account of another directory apart. */
const CONTACT_PROPERTIES = "id,displayName,jobTitle,department,officeLocation,userPrincipalName"
const REQUEST_TIMEOUT_MS = 10_000

/**
 * A directory failure a miniapp can act on: `CONTACTS_UNAVAILABLE`, with `not-approved` when the company's admin has
 * to approve the directory for Mentra, else `unavailable`: try again later.
 */
export class WorkDirectoryError extends Error {
  readonly code = MiniappErrorCode.CONTACTS_UNAVAILABLE
  constructor(
    message: string,
    /** Graph's HTTP status: for logs, and to tell a missing mailbox (404 from the People API) from a failure. */
    readonly status?: number,
    readonly reason: ContactsUnavailableReason = "unavailable",
  ) {
    super(message)
    this.name = "WorkDirectoryError"
  }
}

/** A contact as engine knows it: the directory user behind an opaque ID. */
export interface WorkContact {
  objectId: string
  name: string
}

interface GraphUser {
  id?: unknown
  displayName?: unknown
  jobTitle?: unknown
  department?: unknown
  officeLocation?: unknown
  userPrincipalName?: unknown
}

interface GraphPerson extends GraphUser {
  personType?: {class?: unknown; subclass?: unknown}
}

interface PackageIds {
  byId: Map<string, WorkContact>
  byObjectId: Map<string, string>
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>

/** Teams' availability, as the SDK's four. Unknown leaves the contact out. */
export function presenceOf(availability: unknown): ContactPresence | undefined {
  switch (availability) {
    case "Available":
    case "AvailableIdle":
      return "available"
    case "Away":
    case "BeRightBack":
      return "away"
    case "Busy":
    case "BusyIdle":
    case "DoNotDisturb":
      return "busy"
    case "Offline":
      return "offline"
    default:
      return undefined
  }
}

/** Graph's `$search` phrase: quotes and backslashes would end it early, so they become spaces. */
function searchPhrase(query: string): string {
  return query.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim()
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

/** Job title and place, as Teams shows under a name. */
function detailOf(user: GraphUser): string | undefined {
  const parts = [text(user.jobTitle), text(user.department), text(user.officeLocation)].filter(Boolean)
  return parts.length ? parts.join(" · ") : undefined
}

/**
 * An account that belongs to another directory and was invited into this one. It isn't always a guest: `userType` says
 * `Member` for some (an Azure subscription's owner, a company with several directories). Teams rings such a person at
 * home, not here, so nobody is offered it.
 */
function fromAnotherDirectory(user: GraphUser): boolean {
  return typeof user.userPrincipalName === "string" && user.userPrincipalName.toUpperCase().includes("#EXT#")
}

function newOpaqueId(prefix: "c" | "p"): string {
  const bytes = new Uint8Array(12)
  const source = (globalThis as {crypto?: {getRandomValues?: (array: Uint8Array) => Uint8Array}}).crypto
  if (typeof source?.getRandomValues === "function") source.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  return `${prefix}_` + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export class WorkDirectory {
  /** The account the IDs below belong to: `<tenantId>:<objectId>`. */
  private account: string | null = null
  private readonly ids = new Map<string, PackageIds>()
  /** Each miniapp's list cursors, and the Graph path each one reads next. */
  private readonly pages = new Map<string, Map<string, string>>()
  private organization: {account: string; name: string} | null = null
  /**
   * Counts resets (sign-out, another account). A request that awaited Graph across one answers nothing: its results
   * are the previous account's, and mustn't reach the new account's IDs or its miniapps.
   */
  private generation = 0

  constructor(private readonly fetchImpl: Fetch = (url, init) => fetch(url, init)) {}

  /**
   * Search by name or the start of an email address. An empty query gives the people the person works with most (Graph's `/me/people`). A person with
   * no work directory gets `directory: null`.
   */
  async search(packageName: string, query: string): Promise<ContactsSearchResult> {
    const access = await this.access()
    if (!access) return {directory: null, contacts: []}
    const generation = this.generation
    const phrase = searchPhrase(query.slice(0, MAX_QUERY_LENGTH))
    const [organization, users] = await Promise.all([
      this.organizationName(access),
      phrase ? this.searchUsers(access, phrase) : this.relevantPeople(access),
    ])
    this.assertSameAccount(generation)
    const contacts = await this.contactsOf(packageName, access, generation, users, MAX_RESULTS)
    return {directory: {source: "work", name: organization}, contacts}
  }

  /** Whether the account signed in has a work directory. The host knows from the sign-in, so Microsoft isn't asked. */
  get available(): boolean {
    return typeof getAuth()?.getDirectoryAccess === "function"
  }

  /**
   * Everyone in the directory who can be called, by name, a page at a time; `cursor` is the last page's `next`. Leaves
   * out disabled accounts, guests, and accounts without Teams, which Graph filters, so the pages stay full however
   * many of those a company has.
   */
  async list(packageName: string, cursor?: string): Promise<ContactsListResult> {
    const access = await this.access()
    if (!access) return {directory: null, contacts: [], next: null}
    const generation = this.generation
    const path = cursor === undefined ? undefined : this.pages.get(packageName)?.get(cursor)
    if (cursor !== undefined && !path) {
      throw new WorkDirectoryError("That page isn't one this sign-in's list returned")
    }
    const [organization, page] = await Promise.all([
      this.organizationName(access),
      path ? this.usersPage(access, path) : this.firstPage(access),
    ])
    this.assertSameAccount(generation)
    const contacts = await this.contactsOf(packageName, access, generation, page.users, LIST_PAGE_SIZE)
    return {
      directory: {source: "work", name: organization},
      contacts,
      next: page.next ? this.mintCursor(packageName, page.next) : null,
    }
  }

  /** Directory users as this miniapp's contacts, with their presence. */
  private async contactsOf(
    packageName: string,
    access: DirectoryAccess,
    generation: number,
    users: GraphUser[],
    limit: number,
  ): Promise<Contact[]> {
    const found = users
      .filter((user): user is GraphUser & {id: string} => typeof user.id === "string" && !!user.id)
      // The person themself is no one to call.
      .filter((user) => user.id !== access.objectId && !fromAnotherDirectory(user))
      .slice(0, limit)
    const presence = await this.presenceByObjectId(
      access,
      found.map((user) => user.id),
    ).catch(() => new Map<string, ContactPresence>())
    this.assertSameAccount(generation)
    // IDs only now, after the last await: minted for the account the search was made with.
    const ids = this.idsFor(packageName)
    return found.map((user) => {
      const name = text(user.displayName) ?? "Unknown"
      const id = this.mint(ids, user.id, name)
      const detail = detailOf(user)
      const state = presence.get(user.id)
      return {
        id,
        name,
        kind: "person",
        source: "work",
        ...(detail ? {detail} : {}),
        ...(state ? {presence: state} : {}),
      }
    })
  }

  /** Presence now, for IDs a search gave this miniapp. IDs it doesn't know are left out. */
  async presence(packageName: string, contactIds: string[]): Promise<ContactsPresenceResult> {
    const access = await this.access()
    if (!access) return {presence: {}}
    const generation = this.generation
    const ids = this.idsFor(packageName)
    const wanted = [...new Set(contactIds)].slice(0, MAX_PRESENCE_IDS)
    const objectIds = new Map<string, string>()
    for (const id of wanted) {
      const contact = ids.byId.get(id)
      if (contact) objectIds.set(contact.objectId, id)
    }
    if (objectIds.size === 0) return {presence: {}}
    const byObject = await this.presenceByObjectId(access, [...objectIds.keys()])
    this.assertSameAccount(generation)
    const presence: Record<string, ContactPresence> = {}
    for (const [objectId, state] of byObject) {
      const id = objectIds.get(objectId)
      if (id) presence[id] = state
    }
    return {presence}
  }

  /**
   * The directory user behind an ID this miniapp got from a search with the account signed in now, for a call. Null
   * when it isn't one (another miniapp's, or from before the person signed in again).
   */
  async resolve(packageName: string, contactId: string): Promise<WorkContact | null> {
    const access = await this.access()
    if (!access) return null
    return this.ids.get(packageName)?.byId.get(contactId) ?? null
  }

  /**
   * The contact a directory user is to this miniapp, for someone in a call it placed. One it hasn't met yet, whom a
   * colleague added to the call, gets the ID a later search or list will give them; null while their name isn't known.
   */
  contactFor(packageName: string, objectId: string, name: string | null): {id: string; name: string} | null {
    // Without an account there are no IDs to give; and the next one would drop them.
    if (!this.account) return null
    const ids = this.idsFor(packageName)
    const known = ids.byObjectId.get(objectId)
    if (known) return {id: known, name: ids.byId.get(known)?.name ?? name ?? "Unknown"}
    return name ? {id: this.mint(ids, objectId, name), name} : null
  }

  /** The miniapp's session ended: its IDs and cursors go with it. */
  forget(packageName: string): void {
    this.ids.delete(packageName)
    this.pages.delete(packageName)
  }

  /** Sign-out, or a new account: every ID and cursor goes. */
  reset(): void {
    this.ids.clear()
    this.pages.clear()
    this.account = null
    this.organization = null
    this.generation++
  }

  /** A sign-out or another account since `generation` was read: this request's answer is no longer the person's. */
  private assertSameAccount(generation: number): void {
    if (generation !== this.generation) {
      throw new WorkDirectoryError("The account changed while the work directory was searched. Try again.")
    }
  }

  private async access(): Promise<DirectoryAccess | null> {
    const getAccess = getAuth()?.getDirectoryAccess
    if (!getAccess) {
      if (this.account) this.reset()
      return null
    }
    let access: DirectoryAccess | null
    try {
      access = await getAccess()
    } catch (error) {
      // The class or its name: the host may bundle its own copy of engine's errors.
      if (error instanceof Error && error.name === "DirectoryNotApprovedError") {
        throw new WorkDirectoryError(
          "Your company's IT admin needs to approve Mentra's access to the company directory",
          undefined,
          "not-approved",
        )
      }
      throw new WorkDirectoryError(
        `The work directory isn't available: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const account = access ? `${access.tenantId}:${access.objectId}` : null
    if (account !== this.account) {
      this.reset()
      this.account = account
    }
    return access
  }

  private idsFor(packageName: string): PackageIds {
    let ids = this.ids.get(packageName)
    if (!ids) {
      ids = {byId: new Map(), byObjectId: new Map()}
      this.ids.set(packageName, ids)
    }
    return ids
  }

  /** The same person keeps one ID for this miniapp and sign-in, so a screen's list stays stable across searches. */
  private mint(ids: PackageIds, objectId: string, name: string): string {
    const existing = ids.byObjectId.get(objectId)
    if (existing) {
      ids.byId.set(existing, {objectId, name})
      return existing
    }
    const id = newOpaqueId("c")
    ids.byObjectId.set(objectId, id)
    ids.byId.set(id, {objectId, name})
    return id
  }

  /** Graph's next link holds a paging token of the directory's: the miniapp gets an opaque cursor for it. */
  private mintCursor(packageName: string, path: string): string {
    let pages = this.pages.get(packageName)
    if (!pages) this.pages.set(packageName, (pages = new Map()))
    const cursor = newOpaqueId("p")
    pages.set(cursor, path)
    return cursor
  }

  private async organizationName(access: DirectoryAccess): Promise<string> {
    const account = `${access.tenantId}:${access.objectId}`
    if (this.organization?.account === account) return this.organization.name
    let name = "Work"
    try {
      const body = await this.graph(access, "/organization?$select=displayName")
      const value = (body as {value?: Array<{displayName?: unknown}>}).value
      name = text(value?.[0]?.displayName) ?? name
      // Kept only for the account signed in now; a search that crossed a sign-in throws away its answer anyway.
      if (this.account === account) this.organization = {account, name}
    } catch {
      // The directory's name is a label; a search still answers without it, and the next one asks again.
    }
    return name
  }

  private async searchUsers(access: DirectoryAccess, phrase: string): Promise<GraphUser[]> {
    const params = new URLSearchParams({
      $search: SEARCH_PROPERTIES.map((property) => `"${property}:${phrase}"`).join(" OR "),
      // Not disabled accounts too: a call queue's resource account is one, and a search finds it.
      $filter: NOT_A_GUEST,
      $count: "true",
      $select: CONTACT_PROPERTIES,
      $top: String(MAX_RESULTS + 1),
    })
    return (await this.usersPage(access, `/users?${params}`)).users
  }

  private async firstPage(access: DirectoryAccess): Promise<{users: GraphUser[]; next: string | null}> {
    const path = (filters: string[]) =>
      `/users?${new URLSearchParams({
        $filter: filters.join(" and "),
        $orderby: "displayName",
        $count: "true",
        $select: CONTACT_PROPERTIES,
        $top: String(LIST_PAGE_SIZE),
      })}`
    const everyone = ["accountEnabled eq true", NOT_A_GUEST]
    try {
      return await this.usersPage(access, path([...everyone, HAS_TEAMS]))
    } catch (error) {
      // A directory that won't be filtered by license still has people to call: list them all rather than no one.
      if (!(error instanceof WorkDirectoryError) || (error.status !== 400 && error.status !== 403)) throw error
      return this.usersPage(access, path(everyone))
    }
  }

  /** One page of `/users`, and the path of the next. */
  private async usersPage(
    access: DirectoryAccess,
    path: string,
  ): Promise<{users: GraphUser[]; next: string | null}> {
    // Advanced queries ($search, and $filter with $orderby) need the eventual consistency level, on every page.
    const body = (await this.graph(access, path, {headers: {ConsistencyLevel: "eventual"}})) as {
      "value"?: unknown
      "@odata.nextLink"?: unknown
    }
    const link = body["@odata.nextLink"]
    return {
      users: Array.isArray(body.value) ? (body.value as GraphUser[]) : [],
      // The person's token goes with the next request, so only ever to Graph's own users.
      next: typeof link === "string" && link.startsWith(`${GRAPH}/users?`) ? link.slice(GRAPH.length) : null,
    }
  }

  /**
   * The people the person works with most, as directory users. The People API's `id` isn't documented as the user's
   * object ID, so each colleague is looked up in the directory (`/users/{userPrincipalName}`, in one `$batch`) and
   * keeps the ID found there; one the directory doesn't find, has disabled or has as a guest is left out.
   */
  private async relevantPeople(access: DirectoryAccess): Promise<GraphUser[]> {
    const params = new URLSearchParams({
      $select: `${CONTACT_PROPERTIES},personType`,
      $top: String(MAX_RESULTS + 1),
    })
    // The People API reads the person's mailbox: an account without one (no Exchange license) gets 404. Their
    // directory still answers a search by name, so they just have no one they work with most.
    const body = await this.graph(access, `/me/people?${params}`).catch((error: unknown) => {
      if (error instanceof WorkDirectoryError && error.status === 404) return {value: []}
      throw error
    })
    const value = (body as {value?: unknown}).value
    if (!Array.isArray(value)) return []
    // Colleagues only: not groups, rooms, or people from outside the directory.
    const colleagues = (value as GraphPerson[])
      .filter((person) => person.personType?.class === "Person" && person.personType?.subclass === "OrganizationUser")
      .map((person) => ({person, key: text(person.userPrincipalName) ?? text(person.id)}))
      .filter((entry): entry is {person: GraphPerson; key: string} => Boolean(entry.key))
      // The batch takes at most 20 requests, as many as a search returns.
      .slice(0, MAX_RESULTS)
    if (colleagues.length === 0) return []
    const batch = await this.graph(access, "/$batch", {
      method: "POST",
      body: JSON.stringify({
        requests: colleagues.map(({key}, index) => ({
          id: String(index),
          method: "GET",
          url: `/users/${encodeURIComponent(key)}?$select=id,accountEnabled,userType`,
        })),
      }),
    })
    const objectIds = new Map<string, string>()
    const responses = (batch as {responses?: unknown}).responses
    for (const response of Array.isArray(responses) ? responses : []) {
      const {
        id,
        status,
        body: user,
      } = (response ?? {}) as {
        id?: unknown
        status?: unknown
        body?: {id?: unknown; accountEnabled?: unknown; userType?: unknown}
      }
      if (user?.accountEnabled === false || user?.userType === "Guest") continue
      if (typeof id === "string" && status === 200 && typeof user?.id === "string" && user.id) {
        objectIds.set(id, user.id)
      }
    }
    return colleagues.flatMap(({person}, index) => {
      const objectId = objectIds.get(String(index))
      return objectId ? [{...person, id: objectId}] : []
    })
  }

  private async presenceByObjectId(
    access: DirectoryAccess,
    objectIds: string[],
  ): Promise<Map<string, ContactPresence>> {
    const presence = new Map<string, ContactPresence>()
    if (objectIds.length === 0) return presence
    const body = await this.graph(access, "/communications/getPresencesByUserId", {
      method: "POST",
      body: JSON.stringify({ids: objectIds}),
    })
    const value = (body as {value?: unknown}).value
    for (const entry of Array.isArray(value) ? value : []) {
      const {id, availability} = (entry ?? {}) as {id?: unknown; availability?: unknown}
      const state = presenceOf(availability)
      if (typeof id === "string" && state) presence.set(id, state)
    }
    return presence
  }

  private async graph(
    access: DirectoryAccess,
    path: string,
    init: {method?: string; body?: string; headers?: Record<string, string>} = {},
  ): Promise<unknown> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    let response: Response
    try {
      response = await this.fetchImpl(`${GRAPH}${path}`, {
        method: init.method ?? "GET",
        headers: {
          Authorization: `Bearer ${access.token}`,
          Accept: "application/json",
          ...(init.body ? {"Content-Type": "application/json"} : {}),
          ...init.headers,
        },
        ...(init.body ? {body: init.body} : {}),
        signal: controller.signal,
      })
    } catch (error) {
      throw new WorkDirectoryError(
        `The work directory couldn't be reached: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      // 401/403: the company withdrew Mentra's approval, or the token lacks a scope. Never echo Graph's body: it can
      // carry the person's identifiers.
      throw new WorkDirectoryError(`The work directory refused the request (HTTP ${response.status})`, response.status)
    }
    return response.json()
  }
}

const workDirectory = new WorkDirectory()
export default workDirectory
