/**
 * @fileoverview ContactsModule — people and roles to call or pick, from the
 * person's work directory.
 *
 *   session.contacts.getSources()        where this account has contacts, at once
 *   session.contacts.search(query)       up to 20 matches
 *   session.contacts.list({cursor})      everyone, by name, a page at a time
 *   session.contacts.getPresence(ids)    presence of the ones on screen
 *
 * The Mentra App answers from the directory of the work account the person
 * signed in with (Microsoft Entra: their company's Microsoft 365 people, and
 * roles such as a Teams call queue). A Mentra account has no work directory:
 * `search` answers `directory: null` and no contacts.
 *
 * A contact's `id` is opaque, valid for this miniapp and this sign-in only:
 * pass it back to the Mentra App (`getPresence`, `session.meeting.call`), and
 * don't keep it past the session. The miniapp never sees the directory's own
 * IDs or any Microsoft credential.
 *
 * Declare `{"type": "CONTACTS"}` in miniapp.json. It asks the person nothing:
 * the company's admin approves the directory for Mentra. Until they do, a
 * search rejects with `CONTACTS_UNAVAILABLE`, reason `not-approved`.
 */

import {MiniappErrorCode, MiniappRequestType} from "../protocol"
import {MiniappSession} from "../session"

/** A person, or a role that whoever is on duty answers (a Teams call queue). */
export type ContactKind = "person" | "role"

export type ContactPresence = "available" | "away" | "busy" | "offline"

/** Where a contact comes from: the person's work directory. More sources, such as the phone's contacts, later. */
export type ContactSource = "work"

export interface Contact {
  /** Opaque, for this miniapp and this sign-in. */
  id: string
  name: string
  /** Job title and place, or "Call queue". */
  detail?: string
  kind: ContactKind
  /** When the source has it. */
  presence?: ContactPresence
  source: ContactSource
}

export interface ContactsSearchResult {
  /** The work directory searched, or null when the person has none (a Mentra account). */
  directory: {source: ContactSource; name: string} | null
  /**
   * People and roles. With an empty query, the people the person works with most. At most 20.
   */
  contacts: Contact[]
}

export interface ContactsListResult {
  /** The work directory listed, or null when the person has none (a Mentra account). */
  directory: {source: ContactSource; name: string} | null
  /**
   * The next people by name. A page holds up to 50, and can hold fewer, even none, while `next` isn't null.
   */
  contacts: Contact[]
  /** Pass to `list` for the next page; null after the last one. Opaque, for this miniapp and this sign-in. */
  next: string | null
}

export interface ContactsSourcesResult {
  /** `["work"]` for an account with a work directory; empty for one without (a Mentra account). */
  sources: ContactSource[]
}

/**
 * Why the work directory can't answer (`CONTACTS_UNAVAILABLE`): `not-approved`, the company's IT admin has to
 * approve Mentra's access to the directory (say so, and that signing in still works); `unavailable`, try again later.
 */
export type ContactsUnavailableReason = "not-approved" | "unavailable"

/** How `search`, `list` and `getPresence` reject when the directory can't answer. */
export interface ContactsUnavailableError {
  code: "CONTACTS_UNAVAILABLE"
  message: string
  reason?: ContactsUnavailableReason
}

export interface ContactsPresenceResult {
  /** By contact ID. A contact whose presence the source can't say is left out. */
  presence: Record<string, ContactPresence>
}

const MAX_QUERY_LENGTH = 100
/** How many contacts one presence request may ask about. */
export const MAX_PRESENCE_IDS = 50

export class ContactsModule {
  constructor(private readonly session: MiniappSession) {}

  /**
   * Search the work directory by name or the start of an email address: people, with their job title and presence, and roles. An empty query gives
   * the people the person works with most. CONTACTS must be declared in miniapp.json.
   */
  search(query: string): Promise<ContactsSearchResult> {
    if (typeof query !== "string") {
      throw {code: MiniappErrorCode.INVALID_ARGUMENT, message: "query must be a string"}
    }
    const trimmed = query.trim()
    if (trimmed.length > MAX_QUERY_LENGTH) {
      throw {code: MiniappErrorCode.INVALID_ARGUMENT, message: `query must be at most ${MAX_QUERY_LENGTH} characters`}
    }
    return this.session.sendRequest<ContactsSearchResult>({type: MiniappRequestType.CONTACTS_SEARCH, query: trimmed})
  }

  /**
   * Where the account signed in has contacts. The phone knows: nothing is asked of the network, so it answers at once
   * and offline, for a screen to decide whether to offer calling someone at all. A directory the company has yet to
   * approve is still a source; `search` and `list` say so.
   */
  getSources(): Promise<ContactsSourcesResult> {
    return this.session.sendRequest<ContactsSourcesResult>({type: MiniappRequestType.CONTACTS_GET_SOURCES})
  }

  /**
   * Everyone in the work directory who can be called, by name, a page at a time: load the next page as the person
   * scrolls, never the whole directory. Leaves out the person themself, disabled accounts, guests, and accounts
   * without a Teams license.
   */
  list(options: {cursor?: string} = {}): Promise<ContactsListResult> {
    const {cursor} = options
    if (cursor !== undefined && (typeof cursor !== "string" || !cursor)) {
      throw {code: MiniappErrorCode.INVALID_ARGUMENT, message: "cursor must be a list result's next"}
    }
    return this.session.sendRequest<ContactsListResult>({
      type: MiniappRequestType.CONTACTS_LIST,
      ...(cursor ? {cursor} : {}),
    })
  }

  /**
   * Presence now, for contacts a search or list returned: for the ones on screen, when results arrive and every 30 seconds
   * while they stay. At most {@link MAX_PRESENCE_IDS} a request.
   */
  getPresence(ids: string[]): Promise<ContactsPresenceResult> {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)) {
      throw {code: MiniappErrorCode.INVALID_ARGUMENT, message: "ids must be contact IDs"}
    }
    const unique = [...new Set(ids)]
    if (unique.length > MAX_PRESENCE_IDS) {
      throw {code: MiniappErrorCode.INVALID_ARGUMENT, message: `at most ${MAX_PRESENCE_IDS} contacts a request`}
    }
    if (unique.length === 0) return Promise.resolve({presence: {}})
    return this.session.sendRequest<ContactsPresenceResult>({
      type: MiniappRequestType.CONTACTS_GET_PRESENCE,
      ids: unique,
    })
  }

  /** True iff `CONTACTS` is declared in the miniapp's manifest. */
  get hasPermission(): boolean {
    return this.session._hasManifestPermission("CONTACTS")
  }
}
