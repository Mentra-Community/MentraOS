/**
 * What a page declares for the host to draw (Back, its actions, tabs): what it posts, where each is drawn on a phone,
 * in a side column and on a Mentra App that draws none of them, and that a press from the host reaches the page.
 */
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, test} from "bun:test"
import {GlobalRegistrator} from "@happy-dom/global-registrator"
import {act, StrictMode, useState} from "react"
import {createRoot, type Root} from "react-dom/client"

import {MENTRAOS_CHROME_EVENT, resetChromeForTests} from "../chrome"
import {MENTRAOS_LAYOUT_EVENT, type MentraOSGlobals} from "../globals"
import {MiniappColumn} from "./MiniappColumn"
import {MiniappHeader} from "./MiniappHeader"
import {MiniappTabs} from "./MiniappTabs"
import {useCapsuleAction} from "./useCapsuleAction"
import {useHostBack} from "./useHostBack"

let container: HTMLElement
let root: Root
let posted: Array<Record<string, unknown>>

const PHONE: MentraOSGlobals = {
  capabilities: ["share", "chrome"],
  safeAreaInsets: {top: 59, bottom: 0, left: 0, right: 0},
  capsuleMenu: {top: 67, right: 16, bottom: 99, left: 294, width: 80, height: 32},
  sideColumn: null,
}
const COLUMN: MentraOSGlobals = {
  capabilities: ["share", "chrome"],
  safeAreaInsets: {top: 0, bottom: 0, left: 0, right: 84},
  sideColumn: "right",
}

const Dot = () => (
  <svg viewBox="0 0 24 24">
    <circle cx="12" cy="12" r="4" />
  </svg>
)

function host(globals: MentraOSGlobals): void {
  window.MentraOS = globals
}

/** Lets the microtask that posts the page's declaration run. */
const settle = () => act(async () => void (await Promise.resolve()))

const last = () => posted[posted.length - 1]
const press = (detail: unknown) =>
  act(() => void window.dispatchEvent(new CustomEvent(MENTRAOS_CHROME_EVENT, {detail})))

beforeAll(() => {
  GlobalRegistrator.register()
  ;(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(() => GlobalRegistrator.unregister())

beforeEach(() => {
  posted = []
  // The host's bridge, as its shim installs it in each document.
  ;(window as unknown as {__mentra: unknown}).__mentra = {
    post: (message: Record<string, unknown>) => posted.push(JSON.parse(JSON.stringify(message))),
  }
  Object.defineProperty(window, "innerWidth", {configurable: true, value: 390})
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  resetChromeForTests()
  delete window.MentraOS
})

function Screen({tabs = false}: {tabs?: boolean}) {
  const [page, setPage] = useState<"home" | "settings">("home")
  const [tab, setTab] = useState("notes")
  useCapsuleAction(page === "home" ? {icon: "settings", label: "Settings", onPress: () => setPage("settings")} : null)
  return (
    <>
      {page === "home" ? (
        <MiniappHeader title="Notes" icon={<Dot />} color="rgb(220, 38, 38)" />
      ) : (
        <MiniappHeader title="Settings" onBack={() => setPage("home")} />
      )}
      <MiniappColumn data-testid="page">{page === "home" ? `tab ${tab}` : "settings page"}</MiniappColumn>
      {tabs && page === "home" ? (
        <MiniappTabs
          value={tab}
          onChange={setTab}
          tint="rgb(220, 38, 38)"
          tabs={[
            {id: "notes", label: "Notes", icon: <Dot />},
            {id: "search", label: "Search", icon: <Dot />},
          ]}
        />
      ) : null}
    </>
  )
}

/** A page with a header of its own: its Back is the app's where the app draws one. */
function OwnHeader() {
  const [page, setPage] = useState<"home" | "detail">("detail")
  const hostDrawsBack = useHostBack(page === "detail" ? () => setPage("home") : null)
  useCapsuleAction(page === "home" ? {icon: "account", label: "Account", avatar: "SR", onPress: () => {}} : null)
  return (
    <>
      <MiniappHeader title={page} left={hostDrawsBack || page === "home" ? null : <button aria-label="Zurück" />} />
    </>
  )
}

describe("on a phone, in a Mentra App that draws the action", () => {
  beforeEach(() => host(PHONE))

  test("a header of the page's own keeps its Back in the page: the app draws Back only in a side column", async () => {
    act(() => root.render(<OwnHeader />))
    await settle()
    expect(last()).toMatchObject({back: true})
    expect(container.querySelector('button[aria-label="Zurück"]')).not.toBeNull()
  })

  test("the action goes to the app and the page draws none; the band has the title at its left", async () => {
    act(() => root.render(<Screen />))
    await settle()
    // The list, and its first for a Mentra App from before lists.
    expect(last()).toEqual({
      type: "mentra_chrome",
      back: false,
      actions: [{id: "0", icon: "settings", label: "Settings"}],
      action: {id: "0", icon: "settings", label: "Settings"},
      tabs: null,
    })
    expect(container.querySelector("button")).toBeNull()
    const header = container.querySelector("header")!
    expect(header.style.color).toBe("#ffffff")
    // The band's colour runs up over the status bar: the row's 8 px top margin and the 59 px inset.
    const bandLayer = header.querySelector("div[aria-hidden]") as HTMLElement
    expect(bandLayer.style.top).toBe("-67px")
    expect(bandLayer.style.background).toContain("rgb(220, 38, 38)")
    expect(header.querySelector("h1")!.textContent).toBe("Notes")
  })

  test("a press of the app's button runs the action; the next screen declares Back and no action", async () => {
    act(() => root.render(<Screen />))
    await settle()
    press({type: "action", id: "0"})
    await settle()
    expect(container.textContent).toContain("settings page")
    expect(last()).toEqual({type: "mentra_chrome", back: true, actions: [], action: null, tabs: null})
    // On a phone Back is the header's chevron.
    const chevron = container.querySelector('button[aria-label="Back"]') as HTMLButtonElement
    act(() => chevron.click())
    await settle()
    expect(container.textContent).toContain("tab notes")
    expect(last()).toMatchObject({back: false, action: {icon: "settings"}})
  })

  test("a page's actions go to the app in order, and a press runs the one it names", async () => {
    const pressed: string[] = []
    function Two() {
      useCapsuleAction([
        {id: "search", icon: "search", label: "Search", onPress: () => pressed.push("search")},
        {id: "settings", icon: "settings", label: "Settings", onPress: () => pressed.push("settings")},
      ])
      return null
    }
    act(() => root.render(<Two />))
    await settle()
    expect(last()).toMatchObject({
      actions: [
        {id: "search", icon: "search"},
        {id: "settings", icon: "settings"},
      ],
      action: {id: "search"},
    })
    press({type: "action", id: "settings"})
    // A Mentra App from before lists names none: it drew the first.
    press({type: "action"})
    expect(pressed).toEqual(["settings", "search"])
  })

  test("the tabs are a bar in the page, and nothing is declared for them", async () => {
    act(() => root.render(<Screen tabs />))
    await settle()
    expect(last()!.tabs).toBeNull()
    const tabs = [...container.querySelectorAll('[role="tab"]')] as HTMLButtonElement[]
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false"])
    act(() => tabs[1]!.click())
    expect(container.textContent).toContain("tab search")
  })

  test("the header leaves room for the capsule once it has a third button", async () => {
    act(() => root.render(<Screen />))
    const header = container.querySelector("header")!
    expect(header.style.paddingRight).toBe("112px")
    act(() => {
      window.MentraOS = {...PHONE, capsuleMenu: {...PHONE.capsuleMenu!, left: 254, width: 120}}
      window.dispatchEvent(new Event(MENTRAOS_LAYOUT_EVENT))
    })
    expect(header.style.paddingRight).toBe("152px")
  })
})

describe("on a screen with a side column", () => {
  beforeEach(() => host(COLUMN))

  test("the title is on the page with the icon on a tile, and there is no band", () => {
    act(() => root.render(<Screen />))
    const header = container.querySelector("header")!
    expect(header.querySelector("div[aria-hidden]")).toBeNull()
    const tile = header.querySelector(".mentra-header-icon.tile") as HTMLElement
    expect(tile.style.background).toContain("rgb(220, 38, 38)")
    expect(header.querySelector("h1")!.style.fontWeight).toBe("700")
  })

  test("Back is the app's: the page draws no chevron, and the app's press goes back", async () => {
    act(() => root.render(<Screen />))
    await settle()
    press({type: "action"})
    await settle()
    expect(last()).toMatchObject({back: true, action: null})
    expect(container.querySelector('button[aria-label="Back"]')).toBeNull()
    press({type: "back"})
    await settle()
    expect(container.textContent).toContain("tab notes")
  })

  test("a header of the page's own hands its Back to the app too", async () => {
    act(() => root.render(<OwnHeader />))
    await settle()
    expect(last()).toMatchObject({back: true})
    expect(container.querySelector('button[aria-label="Zurück"]')).toBeNull()
    press({type: "back"})
    await settle()
    expect(container.textContent).toContain("home")
    expect(last()).toMatchObject({back: false, action: {icon: "account", avatar: "SR"}})
  })

  test("the tabs are the app's rail: the page draws no bar and gives each icon as markup", async () => {
    act(() => root.render(<Screen tabs />))
    await settle()
    expect(container.querySelector('[role="tab"]')).toBeNull()
    const tabs = last()!.tabs as {items: Array<{id: string; label: string; icon: string}>; value: string; tint: string}
    expect(tabs.value).toBe("notes")
    expect(tabs.items.map((item) => [item.id, item.label])).toEqual([
      ["notes", "Notes"],
      ["search", "Search"],
    ])
    expect(tabs.items[0]!.icon).toMatch(/^<svg[\s\S]*<circle[\s\S]*<\/svg>$/)
    press({type: "tab", id: "search"})
    await settle()
    expect(container.textContent).toContain("tab search")
    expect((last()!.tabs as {value: string}).value).toBe("search")
  })

  test("under StrictMode, which runs each effect twice, the tabs are still declared", async () => {
    act(() =>
      root.render(
        <StrictMode>
          <Screen tabs />
        </StrictMode>,
      ),
    )
    await settle()
    expect((last()!.tabs as {value: string}).value).toBe("notes")
    expect(last()).toMatchObject({action: {icon: "settings"}})
  })

  test("on a wide window the header starts where the page's column does", () => {
    // iPhone Duo opened in landscape: 951 wide, 84 of it the column, so the 672 column has 97.5 each side.
    Object.defineProperty(window, "innerWidth", {configurable: true, value: 951})
    act(() => root.render(<Screen />))
    const header = container.querySelector("header")!
    expect(header.style.paddingLeft).toBe("117.5px")
    expect(header.style.paddingRight).toBe("117.5px")
    const page = container.querySelector('[data-testid="page"]') as HTMLElement
    expect(page.style.maxWidth).toBe("672px")
  })
})

describe("in a document the app gave no bridge, such as a frame inside a page", () => {
  beforeEach(() => {
    host(PHONE)
    delete (window as unknown as {__mentra?: unknown}).__mentra
  })

  test("the page draws its own controls, whatever the app says it draws", async () => {
    act(() => root.render(<Screen tabs />))
    await settle()
    expect(posted).toEqual([])
    expect(container.querySelector('button[aria-label="Settings"]')).not.toBeNull()
    expect(container.querySelectorAll('[role="tab"]').length).toBe(2)
  })
})

describe("in a Mentra App that draws none of them", () => {
  beforeEach(() => host({...PHONE, capabilities: ["share"], sideColumn: undefined}))

  test("nothing is posted, and the header draws the action at its right", async () => {
    act(() => root.render(<Screen tabs />))
    await settle()
    expect(posted).toEqual([])
    const action = container.querySelector('button[aria-label="Settings"]') as HTMLButtonElement
    expect(action).not.toBeNull()
    expect(container.querySelectorAll('[role="tab"]').length).toBe(2)
    act(() => action.click())
    expect(container.textContent).toContain("settings page")
    expect(container.querySelector('button[aria-label="Back"]')).not.toBeNull()
    expect(container.querySelector('button[aria-label="Settings"]')).toBeNull()
  })

  test("a header of the page's own keeps its Back, and the account's initials are drawn as given", async () => {
    act(() => root.render(<OwnHeader />))
    await settle()
    const back = container.querySelector('button[aria-label="Zurück"]') as HTMLButtonElement
    expect(back).not.toBeNull()
    // Nothing reaches the app, so the page's own button is the way back.
    expect(posted).toEqual([])
  })

  test("the action drawn in the page shows the account's initials as given", async () => {
    function Home() {
      useCapsuleAction({icon: "account", label: "Account", avatar: "SR", onPress: () => {}})
      return <MiniappHeader title="Docs" />
    }
    act(() => root.render(<Home />))
    await settle()
    expect(container.querySelector('button[aria-label="Account"]')!.textContent).toBe("SR")
  })
})

test("the ui entry exports what a page declares its controls with", async () => {
  const ui = await import("../ui")
  for (const name of [
    "MiniappHeader",
    "MiniappTabs",
    "MiniappColumn",
    "CapsuleActionButton",
    "useCapsuleAction",
    "useHostBack",
  ])
    expect(typeof (ui as Record<string, unknown>)[name]).toBe("function")
})
