import {create} from "zustand"

/**
 * How far the page of the miniapp being opened has loaded, 0 to 1, as its WebView reports it
 * (components/miniapp/LocalMiniappView.tsx). The screen of a link being opened (effects/MiniappLinkOpen.tsx) sits over
 * that WebView while it loads, and its progress line follows this.
 */
export const useMiniappLoadProgressStore = create<{progress: number}>(() => ({progress: 0}))

/** The page's WebView reported how far it has loaded. */
export function reportMiniappLoadProgress(progress: number): void {
  if (!Number.isFinite(progress)) return
  useMiniappLoadProgressStore.setState({progress: Math.min(1, Math.max(0, progress))})
}

/** A new page starts loading: its line starts from nothing. */
export function resetMiniappLoadProgress(): void {
  useMiniappLoadProgressStore.setState({progress: 0})
}
