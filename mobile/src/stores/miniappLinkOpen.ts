import {create} from "zustand"

/**
 * A miniapp a person is opening from a link (services/miniapps/miniappInstallFlow.ts). Its splash shows at once
 * (effects/MiniappLinkOpen.tsx), before the app knows which miniapp the link names, takes the miniapp's name and icon
 * once its `miniapp.json` is read, and stays up while it installs. The miniapp then opens in place of it.
 */
export interface MiniappLinkOpenView {
  /** Each splash has its own, so a new one zooms in afresh. */
  id: number
  /** The miniapp, once the link's `miniapp.json` is read. */
  name?: string
  iconUrl?: string
  /** The miniapp's package, when the link was read before it opened (search's link row). */
  packageName?: string
  /** It is being installed; before that the link is still being read. */
  installing: boolean
  /** Why the link can't open, said in one line on the screen (a dev link), which stays until the person closes it. */
  error?: string
}

/** One link being opened: the flow that reads it holds this until it ends. */
export interface MiniappLinkOpen {
  /** The person closed the splash: nothing more installs or opens for this link. */
  readonly cancelled: boolean
  /** The link names this miniapp, which installs now. */
  show(miniapp: {name: string; iconUrl: string | null; packageName?: string}): void
  /** The miniapp opened, or nothing will: the splash closes once no other link is being opened. */
  end(): void
  /**
   * The link can't open: the screen says why in one line, in place of the page, and stays until the person closes it
   * (`end` no longer closes it).
   */
  fail(message: string): void
}

/** `zooming`: the link's screen is still zooming in; the miniapp's WebView waits, so its creation can't stall that. */
export const useMiniappLinkOpenStore = create<{view: MiniappLinkOpenView | null; zooming: boolean}>(() => ({
  view: null,
  zooming: false,
}))

interface Handle extends MiniappLinkOpen {
  cancelled: boolean
  /** The miniapp its link names, once known. */
  miniapp?: {name: string; iconUrl: string | null; packageName?: string}
  /** Why it can't open, once it failed: it stays until the person closes it. */
  error?: string
}

/** The links being opened now, oldest first. A second tap of a link joins the splash that is up. */
const active = new Set<Handle>()
let nextId = 1

/**
 * The splash shows the miniapp of the oldest link that has named one, so a second link never changes what a splash
 * already says is opening; it takes over once the first has ended.
 */
function render(): void {
  const {view} = useMiniappLinkOpenStore.getState()
  if (active.size === 0) {
    if (view) useMiniappLinkOpenStore.setState({view: null})
    return
  }
  const id = view?.id ?? nextId++
  const shown = [...active].find((handle) => handle.miniapp)?.miniapp
  const error = [...active].find((handle) => handle.error)?.error
  useMiniappLinkOpenStore.setState({
    view: {
      ...(shown
        ? {
            id,
            name: shown.name,
            ...(shown.iconUrl ? {iconUrl: shown.iconUrl} : {}),
            ...(shown.packageName ? {packageName: shown.packageName} : {}),
            installing: true,
          }
        : {id, installing: false}),
      ...(error ? {error} : {}),
    },
  })
}

/** Show the splash for a link the person opened. */
export function beginMiniappLinkOpen(): MiniappLinkOpen {
  const handle: Handle = {
    cancelled: false,
    show: (miniapp) => {
      if (!active.has(handle)) return
      // A package named earlier (search read the link first) stays when the install names the miniapp again.
      const packageName = miniapp.packageName ?? handle.miniapp?.packageName
      handle.miniapp = {...miniapp, ...(packageName ? {packageName} : {})}
      render()
    },
    end: () => {
      if (handle.error) return
      if (active.delete(handle)) render()
    },
    fail: (message) => {
      if (!active.has(handle)) return
      handle.error = message
      render()
    },
  }
  active.add(handle)
  render()
  return handle
}

/** The person closed the splash: every link being opened stops, and the splash closes. */
export function cancelMiniappLinkOpens(): void {
  for (const handle of active) handle.cancelled = true
  active.clear()
  render()
}
