/**
 * The sheet and the account sheet against a session history that behaves like a WebView's: pushState is synchronous,
 * while back/forward/go land in a later task and fire popstate (happy-dom's own history never fires it).
 */
import {afterAll, beforeAll, describe, expect, mock, spyOn, test} from "bun:test"
import {GlobalRegistrator} from "@happy-dom/global-registrator"
import {act} from "react"
import {createRoot, type Root} from "react-dom/client"

import {AccountSheet, planLines, type PlanStatus} from "./Account"
import {settleSheetHistory, Sheet, SHEET_EXIT_MS, SheetLogProvider} from "./Sheet"

function installSessionHistory(): void {
  const target = window
  const entries: unknown[] = [null]
  let index = 0
  const go = (delta: number) => {
    setTimeout(() => {
      const next = index + delta
      if (next < 0 || next >= entries.length || next === index) return
      index = next
      target.dispatchEvent(new PopStateEvent("popstate", {state: entries[index]}))
    }, 0)
  }
  Object.defineProperties(target.history, {
    state: {configurable: true, get: () => entries[index]},
    length: {configurable: true, get: () => entries.length},
    pushState: {
      configurable: true,
      value: (state: unknown) => {
        entries.splice(index + 1, Infinity, structuredClone(state))
        index++
      },
    },
    replaceState: {
      configurable: true,
      value: (state: unknown) => {
        entries[index] = structuredClone(state)
      },
    },
    go: {configurable: true, value: go},
    back: {configurable: true, value: () => go(-1)},
    forward: {configurable: true, value: () => go(1)},
  })
}

let container: HTMLElement
let root: Root

beforeAll(() => {
  GlobalRegistrator.register()
  installSessionHistory()
  ;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

async function draw(node: React.ReactNode): Promise<void> {
  document.body.innerHTML = ""
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  await act(() => root.render(node))
}

const slidOut = () => act(() => new Promise((resolve) => setTimeout(resolve, SHEET_EXIT_MS + 50)))
const ALLOWANCE: PlanStatus = {kind: "allowance", limit: 3, remaining: 2, resetsAt: "2026-11-14T00:00:00Z"}

describe("sheet", () => {
  test("unmounting after history was replaced does not wait for a nonexistent back event", async () => {
    await draw(
      <Sheet title="Direct link" onClose={() => {}}>
        <p>Body</p>
      </Sheet>,
    )
    window.history.replaceState(null, "")
    const length = window.history.length
    await act(() => root.unmount())
    await settleSheetHistory()
    expect(window.history.length).toBe(length)
  })

  test("every way out slides it away first and is logged by its log label, never its title", async () => {
    const log = mock(() => {})
    const ways: Array<() => void> = [
      () => container.querySelector<HTMLButtonElement>(".mentra-sheet-close")!.click(),
      () => document.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape"})),
      () =>
        container.querySelector(".mentra-sheet-backdrop")!.dispatchEvent(new MouseEvent("mousedown", {bubbles: true})),
    ]
    for (const way of ways) {
      const onClose = mock(() => {})
      await draw(
        <SheetLogProvider log={log}>
          <Sheet title="Ada Lovelace" logLabel="Account" onClose={onClose}>
            <p>Body</p>
          </Sheet>
        </SheetLogProvider>,
      )
      await act(way)
      expect(container.querySelector(".mentra-sheet")?.className).toContain("leaving")
      expect(onClose).not.toHaveBeenCalled()
      await slidOut()
      expect(onClose).toHaveBeenCalledTimes(1)
      await act(() => root.unmount())
    }
    expect(log.mock.calls.map((call) => call as unknown[])).toEqual([
      ["close", {title: "Account"}],
      ["closed by escape", {title: "Account"}],
      ["closed by backdrop", {title: "Account"}],
    ])
  })

  test("a second tap while the sheet slides away closes it once", async () => {
    const onClose = mock(() => {})
    await draw(
      <Sheet title="Direct link" onClose={onClose}>
        <p>Body</p>
      </Sheet>,
    )
    const close = container.querySelector<HTMLButtonElement>(".mentra-sheet-close")!
    await act(() => {
      close.click()
      close.click()
    })
    await slidOut()
    expect(onClose).toHaveBeenCalledTimes(1)
    await act(() => root.unmount())
  })

  test("nothing inside a dismissed sheet acts while it slides away", async () => {
    const onAction = mock(() => {})
    await draw(
      <Sheet title="Participants" onClose={() => {}}>
        <button type="button" className="action" onClick={onAction}>
          Admit
        </button>
      </Sheet>,
    )
    await act(() => container.querySelector<HTMLButtonElement>(".mentra-sheet-close")!.click())
    expect(container.querySelector(".mentra-sheet")?.hasAttribute("inert")).toBe(true)
    await act(() => container.querySelector<HTMLButtonElement>(".action")!.click())
    expect(onAction).not.toHaveBeenCalled()
    await slidOut()
    await act(() => root.unmount())
  })

  test("opening a sheet focuses it without scrolling the screen", async () => {
    const focus = spyOn(HTMLElement.prototype, "focus")
    try {
      await draw(
        <Sheet title="Direct link" onClose={() => {}}>
          <p>Body</p>
        </Sheet>,
      )
      expect(focus).toHaveBeenCalled()
      for (const [options] of focus.mock.calls) expect(options).toEqual({preventScroll: true})
    } finally {
      focus.mockRestore()
      await act(() => root.unmount())
    }
  })
})

describe("account sheet", () => {
  test("shows the account's name, its plan and Settings", async () => {
    await draw(
      <AccountSheet name="Ada Lovelace" status={ALLOWANCE} noun="calls" onSettings={() => {}} onClose={() => {}} />,
    )
    const sheet = container.querySelector(".mentra-account-sheet")!
    expect(sheet.textContent).toContain("Ada Lovelace")
    expect(sheet.textContent).toContain("2 of 3 free calls left this week")
    expect(sheet.textContent).toContain("Back to 3 on ")
    expect(sheet.querySelectorAll(".mentra-plan-dots i.left").length).toBe(2)
    expect(sheet.textContent).toContain("Settings")
    await act(() => root.unmount())
  })

  test("without a known plan, it shows no plan", async () => {
    await draw(<AccountSheet name="" status={null} noun="calls" onSettings={() => {}} onClose={() => {}} />)
    expect(container.querySelector(".mentra-plan-card")).toBeNull()
    expect(container.textContent).toContain("Your account")
    await act(() => root.unmount())
  })

  test("Settings slides the sheet away before it opens, so going back finds Home without it", async () => {
    const onSettings = mock(() => {})
    const onClose = mock(() => {})
    await draw(<AccountSheet name="Ada" status={ALLOWANCE} noun="calls" onSettings={onSettings} onClose={onClose} />)
    await act(() => container.querySelector<HTMLButtonElement>(".mentra-account-settings")!.click())
    expect(container.querySelector(".mentra-sheet")?.classList.contains("leaving")).toBe(true)
    expect(onSettings).not.toHaveBeenCalled()
    await slidOut()
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    expect(onSettings).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    await act(() => root.unmount())
  })
})

describe("plan lines", () => {
  test("say the plan the same way for every miniapp, only the noun and the paid plan's name differ", () => {
    expect(planLines({kind: "unlimited", product: "Docs Pro"}, "documentations")).toEqual({
      title: "Docs Pro",
      detail: "Unlimited documentations",
    })
    expect(planLines({kind: "trial", endsAt: new Date(2026, 10, 26, 12).toISOString()}, "calls")).toEqual({
      title: "Free trial",
      detail: "Unlimited calls until Nov 26",
    })
    expect(planLines({kind: "trial"}, "calls").detail).toBe("Unlimited calls")
    expect(planLines(ALLOWANCE, "documentations").title).toBe("2 of 3 free documentations left this week")
    expect(planLines({...ALLOWANCE, period: "day"}, "calls").title).toBe("2 of 3 free calls left today")
    expect(planLines({...ALLOWANCE, remaining: 0}, "calls").title).toBe("You're out of free calls.")
    expect(planLines({...ALLOWANCE, remaining: 0}, "calls").detail).toStartWith("3 more on ")
  })
})
