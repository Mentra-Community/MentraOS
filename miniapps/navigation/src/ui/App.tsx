import {useEffect, useState} from "react"
import {useColorScheme} from "@mentra/miniapp/ui"

import "@/shared/channels"
import {RouterProvider, routeFor, useRouter} from "@/ui/router"
import {NavigationPage} from "@/ui/pages/NavigationPage/NavigationPage"
import {AddPlacePage} from "@/ui/pages/AddPlacePage"
import {SettingsPage} from "@/ui/pages/SettingsPage"
import {FOCUS_SEARCH_EVENT} from "@/ui/pages/NavigationPage/components/LocationSearch/LocationSearch"
import {getMapbox} from "@/ui/lib/mapbox"
import {ToastProvider} from "@/ui/components/Toast/Toast"

function Pages() {
  const {route, pop, goTo} = useRouter()
  const [savedPlacesVersion, setSavedPlacesVersion] = useState(0)

  // The `ui_navigate` action (e.g. Mentra AI on "navigation settings"): the route sent while this screen is up, or the
  // one queued before it loaded. See background/uiNavigate.ts. "/search" is the map with its search field focused.
  useEffect(() => {
    const show = (path: string) => {
      const r = routeFor(path)
      if (!r) return
      goTo(r)
      if (path === "/search") setTimeout(() => window.dispatchEvent(new Event(FOCUS_SEARCH_EVENT)), 0)
    }
    const off = mentra.on("ui:navigate", ({route}) => show(route))
    mentra.request("ui:take-navigate", undefined).then(
      (queued) => queued && show(queued.route),
      () => {},
    )
    return off
  }, [goTo])

  // No AnimatePresence wrapper. iOS WKWebView owns the back-swipe
  // animation natively — its snapshot at the moment of history.pushState
  // is the previous route (the home map), so swiping AddPlace back slides
  // it off and reveals the home screen for free. Wrapping with
  // AnimatePresence and adding a motion `exit` produced a double slide:
  // iOS slid the live AddPlace off, then AnimatePresence kept AddPlace
  // mounted long enough to play its own exit transition on top. Just
  // mount/unmount the route — the entry slide from motion still plays
  // on first mount.
  return (
    <>
      <NavigationPage savedPlacesVersion={savedPlacesVersion} />
      {route.name === "add-place" ? (
        <AddPlacePage
          presetType={route.presetType}
          onSave={async (place, name, type) => {
            const saved = {
              ...place,
              ...(name ? {savedName: name} : {}),
              ...(type ? {type} : {}),
            }
            await mentra.request("storage:add-saved", saved)
            setSavedPlacesVersion((v) => v + 1)
            pop()
          }}
          onClose={pop}
        />
      ) : null}
      {route.name === "settings" ? <SettingsPage onClose={pop} /> : null}
    </>
  )
}

export default function App() {
  // Follow the host-reported color scheme (window.MentraOS.colorScheme) by
  // toggling the `.dark` class on <html>, which drives the `dark:` variants.
  const scheme = useColorScheme()
  useEffect(() => {
    document.documentElement.classList.toggle("dark", scheme === "dark")
  }, [scheme])

  // Kick off Mapbox GL JS init as soon as the tree mounts. getMapbox() is
  // the singleton initialiser — first call resolves the token and sets
  // mapboxgl.accessToken; subsequent calls are no-ops. NavMap awaits the
  // same singleton's whenReady() before constructing its map.
  useEffect(() => {
    getMapbox()
  }, [])

  return (
    <ToastProvider>
      <RouterProvider>
        <Pages />
      </RouterProvider>
    </ToastProvider>
  )
}
