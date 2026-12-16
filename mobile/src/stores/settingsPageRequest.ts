import {create} from "zustand"

/**
 * A page of a hosted built-in screen (a Settings sub-page) that a system miniapp asked to show
 * (`miniapp_host_screen_open` with a `route`). <OfflineAppHost /> takes it: on mount it opens with the page already on
 * its stack, over the screen's first page, and while it is open it replaces its stack with that pair. Back from the
 * page then lands on the screen's first page, as if the person had tapped their way there.
 */
export interface SettingsPageRequest {
  packageName: string
  path: string
  /** Bumped on every request, so asking for the same page twice shows it twice. */
  seq: number
  /** When it was asked for: one Settings never came up for (its start failed) expires instead of waiting for a tap. */
  at: number
}

/** How long a request waits for its screen to come up. */
export const SETTINGS_PAGE_REQUEST_TTL_MS = 10_000

interface SettingsPageRequestState {
  request: SettingsPageRequest | null
  ask: (packageName: string, path: string) => void
  /** Clear the request, if it is still this one. */
  take: (seq: number) => void
}

let seq = 0

export const useSettingsPageRequest = create<SettingsPageRequestState>((set, get) => ({
  request: null,
  ask: (packageName, path) => set({request: {packageName, path, seq: ++seq, at: Date.now()}}),
  take: (taken) => {
    if (get().request?.seq === taken) set({request: null})
  },
}))
