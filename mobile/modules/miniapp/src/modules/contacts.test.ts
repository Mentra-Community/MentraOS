/// <reference types="bun-types" />
import {describe, expect, test} from "bun:test"

import {MiniappErrorCode, MiniappRequestType} from "../protocol"
import type {MiniappSession} from "../session"
import {ContactsModule, MAX_PRESENCE_IDS} from "./contacts"

function contacts(sendRequest: MiniappSession["sendRequest"], declared: string[] = ["CONTACTS"]) {
  const session = {
    sendRequest,
    _hasManifestPermission: (type: string) => declared.includes(type),
  } as unknown as MiniappSession
  return new ContactsModule(session)
}

describe("ContactsModule", () => {
  test("searches the work directory through the host, with the query trimmed", async () => {
    const answer = {
      directory: {source: "work", name: "Acme"},
      contacts: [
        {
          id: "c1",
          name: "Sarah Kim",
          detail: "Safety lead, Louisville",
          kind: "person",
          presence: "available",
          source: "work",
        },
      ],
    }
    const requests: unknown[] = []
    const module = contacts(async (payload) => {
      requests.push(payload)
      return answer
    })
    expect(await module.search("  sar ")).toEqual(answer)
    expect(await module.search("")).toEqual(answer)
    expect(requests).toEqual([
      {type: MiniappRequestType.CONTACTS_SEARCH, query: "sar"},
      {type: MiniappRequestType.CONTACTS_SEARCH, query: ""},
    ])
  })

  test("refuses a query that isn't a short string before asking the host", () => {
    const module = contacts(async () => {
      throw new Error("must not be sent")
    })
    expect(() => module.search(undefined as unknown as string)).toThrow()
    try {
      module.search("x".repeat(101))
      throw new Error("expected a refusal")
    } catch (error) {
      expect(error).toMatchObject({code: MiniappErrorCode.INVALID_ARGUMENT})
    }
  })

  test("asks presence once per contact, at most a screenful, and nothing for no contacts", async () => {
    const requests: unknown[] = []
    const module = contacts(async (payload) => {
      requests.push(payload)
      return {presence: {c1: "busy"}}
    })
    expect(await module.getPresence(["c1", "c1", "c2"])).toEqual({presence: {c1: "busy"}})
    expect(await module.getPresence([])).toEqual({presence: {}})
    expect(requests).toEqual([{type: MiniappRequestType.CONTACTS_GET_PRESENCE, ids: ["c1", "c2"]}])
    const many = Array.from({length: MAX_PRESENCE_IDS + 1}, (_, i) => `c${i}`)
    expect(() => module.getPresence(many)).toThrow()
    expect(() => module.getPresence([""])).toThrow()
  })

  test("hasPermission reads the manifest's CONTACTS", () => {
    expect(contacts(async () => null).hasPermission).toBe(true)
    expect(contacts(async () => null, ["CALENDAR"]).hasPermission).toBe(false)
  })
})
