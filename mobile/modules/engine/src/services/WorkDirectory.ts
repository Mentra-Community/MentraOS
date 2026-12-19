/**
 * WorkDirectory — the person's work directory, for `session.contacts` and `session.meeting.call`.
 *
 * The one place engine reads Microsoft Graph for people: it searches with the person's own Graph token
 * (`IslandAuth.getDirectoryAccess`), so Microsoft decides what they may see, as in Teams. A miniapp gets names, job
 * titles, presence and an opaque ID per contact; never a directory object ID, an email or a token.
 *
 * Opaque IDs are minted per miniapp and per sign-in, and dropped when the account changes, the person signs out, or
 * the miniapp's session ends. An ID resolves back to the directory user only here, for a call.
 */

import type {
  Contact,
  ContactPresence,
  ContactsPresenceResult,
  ContactsSearchResult,
  ContactsUnavailableReason,
} from "@mentra/miniapp"
import {MiniappErrorCode} from "@mentra/miniapp"

import {getAuth, type DirectoryAccess} from "../runtime/bootstrap"

const GRAPH = "https://graph.microsoft.com/v1.0"
/** As the SDK says: at most 20 contacts a search. */
const MAX_RESULTS = 20
const MAX_QUERY_LENGTH = 100
export const MAX_PRESENCE_IDS = 50
/**
 * The user properties a search matches, by the start of a word, as people pickers in Microsoft's own apps do: a name,
 * or the start of an email address. `mail` is the person's email; `userPrincipalName` is their sign-in name, which is
 * usually the same address and is set for accounts without a mailbox, which have no `mail`.
 */
const SEARCH_PROPERTIES = ["displayName", "mail", "userPrincipalName"] as const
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
}

interface GraphPerson extends GraphUser {
  userPrincipalName?: unknown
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

function newOpaqueId(): string {
  const bytes = new Uint8Array(12)
  const source = (globalThis as {crypto?: {getRandomValues?: (array: Uint8Array) => Uint8Array}}).crypto
  if (typeof source?.getRandomValues === "function") source.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  return "c_" + Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export class WorkDirectory {
  /** The account the IDs below belong to: `<tenantId>:<objectId>`. */
  private account: string | null = null
  private readonly ids = new Map<string, PackageIds>()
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
    const found = users
      .filter((user): user is GraphUser & {id: string} => typeof user.id === "string" && !!user.id)
      // The person themself is no one to call.
      .filter((user) => user.id !== access.objectId)
      .slice(0, MAX_RESULTS)
    const presence = await this.presenceByObjectId(
      access,
      found.map((user) => user.id),
    ).catch(() => new Map<string, ContactPresence>())
    this.assertSameAccount(generation)
    // IDs only now, after the last await: minted for the account the search was made with.
    const ids = this.idsFor(packageName)
    const contacts: Contact[] = found.map((user) => {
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
    return {directory: {source: "work", name: organization}, contacts}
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

  /** The miniapp's session ended: its IDs go with it. */
  forget(packageName: string): void {
    this.ids.delete(packageName)
  }

  /** Sign-out, or a new account: every ID goes. */
  reset(): void {
    this.ids.clear()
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
    const id = newOpaqueId()
    ids.byObjectId.set(objectId, id)
    ids.byId.set(id, {objectId, name})
    return id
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
      $select: "id,displayName,jobTitle,department,officeLocation",
      $top: String(MAX_RESULTS + 1),
    })
    // Advanced queries ($search on users) need the eventual consistency level.
    const body = await this.graph(access, `/users?${params}`, {headers: {ConsistencyLevel: "eventual"}})
    const value = (body as {value?: unknown}).value
    return Array.isArray(value) ? (value as GraphUser[]) : []
  }

  /**
   * The people the person works with most, as directory users. The People API's `id` isn't documented as the user's
   * object ID, so each colleague is looked up in the directory (`/users/{userPrincipalName}`, in one `$batch`) and
   * keeps the ID found there; one the directory doesn't find is left out.
   */
  private async relevantPeople(access: DirectoryAccess): Promise<GraphUser[]> {
    const params = new URLSearchParams({
      $select: "id,displayName,jobTitle,department,officeLocation,userPrincipalName,personType",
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
          url: `/users/${encodeURIComponent(key)}?$select=id`,
        })),
      }),
    })
    const objectIds = new Map<string, string>()
    const responses = (batch as {responses?: unknown}).responses
    for (const response of Array.isArray(responses) ? responses : []) {
      const {id, status, body: user} = (response ?? {}) as {id?: unknown; status?: unknown; body?: {id?: unknown}}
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
