/**
 * MiniappLinkOpen — the screen of a miniapp a person opens from a link, like a browser opening a page. It comes with
 * the same zoom as a miniapp opened from Home (stores/miniappZoom.ts), out of the link's row in search, and is only the
 * page's plain background: no icon, no name, no spinner, just the capsule and a browser's progress line along the top,
 * which follows the page's load underneath. It stays while the miniapp installs and its page starts drawing
 * underneath, then goes at once. A dev link that can't open says why in one line here instead. Android back stops the
 * link.
 */
import {useEffect, useState} from "react"
import {BackHandler, View} from "react-native"
import Animated from "react-native-reanimated"

import {Text} from "@/components/ignite"
import PageLoadBar from "@/components/miniapp/PageLoadBar"
import {useAppTheme} from "@/contexts/ThemeContext"
import {CapsuleOnly} from "@/effects/CapsuleMenu"
import {useMiniappZoomContentStyle} from "@/effects/MiniappZoom"
import {useOpensHeldStore} from "@/stores/miniappLaunch"
import {cancelMiniappLinkOpens, useMiniappLinkOpenStore} from "@/stores/miniappLinkOpen"
import {resetMiniappLoadProgress, useMiniappLoadProgressStore} from "@/stores/miniappLoadProgress"
import {
  dismissMiniappZoom,
  LINK_ZOOM_KEY,
  playMiniappZoomOpen,
  prepareMiniappZoom,
  settleMiniappZoom,
  takeMiniappZoomOrigin,
} from "@/stores/miniappZoom"

export function MiniappLinkOpen() {
  const id = useMiniappLinkOpenStore((state) => state.view?.id ?? null)
  // The keyboard leaves first; the zoom starts once it has gone.
  const held = useOpensHeldStore((state) => state.held)
  if (id === null || held) return null
  return <OpeningScreen key={id} />
}

function endZooming() {
  useMiniappLinkOpenStore.setState({zooming: false})
}

function OpeningScreen() {
  const {theme} = useAppTheme()
  // One plain light grey, the same for every miniapp, like a browser's blank tab; fixed as it appears.
  const [color] = useState(() => theme.colors.primary_foreground)
  // Hidden from its first frame, before its zoom starts. The page it opens starts loading from nothing.
  useState(() => {
    resetMiniappLoadProgress()
    prepareMiniappZoom("link")
  })
  const progress = useMiniappLoadProgressStore((state) => state.progress)
  const error = useMiniappLinkOpenStore((state) => state.view?.error)
  // Where it grows from: the link's row in search.
  const [origin] = useState(() => takeMiniappZoomOrigin(LINK_ZOOM_KEY))
  const zoomStyle = useMiniappZoomContentStyle("link")
  useEffect(() => {
    useMiniappLinkOpenStore.setState({zooming: true})
    let current = true
    playMiniappZoomOpen("link", origin, color, () => {
      if (!current) return
      // The miniapp's WebView may be created from the frame after this screen took the zoom's place.
      requestAnimationFrame(() => {
        endZooming()
        settleMiniappZoom("link")
      })
    })
    return () => {
      current = false
      endZooming()
      // A link that asks first, can't be opened or was stopped closes this screen mid-zoom: its surface goes too.
      dismissMiniappZoom("link")
    }
    // Once, as it appears: the colour is fixed then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      cancelMiniappLinkOpens()
      return true
    })
    return () => subscription.remove()
  }, [])

  return (
    // Over the Compositor (zIndex 10): a miniapp in front stays as it is until the link's miniapp opens over it.
    <Animated.View
      style={[
        {position: "absolute", top: 0, bottom: 0, left: 0, right: 0, zIndex: 11},
        {backgroundColor: color},
        zoomStyle,
      ]}
      // Once the miniapp's page shows under it, it goes at once: the miniapp's screen under it is the same colour, with
      // the same capsule in the same place, and its page already drawing.
      // A screen reader stays here: what is behind it isn't there for the person.
      accessibilityViewIsModal={true}
      testID="miniapp-link-open">
      {error ? (
        <View className="flex-1 items-center justify-center px-8" pointerEvents="none">
          <Text className="text-sm text-textDim text-center" text={error} testID="miniapp-link-open-error" />
        </View>
      ) : (
        <PageLoadBar progress={progress} ready={false} />
      )}
      {/* The capsule shows with this screen, as the zoom ends; the miniapp's own takes its place when it opens. */}
      <CapsuleOnly onClose={cancelMiniappLinkOpens} onMinimize={cancelMiniappLinkOpens} />
    </Animated.View>
  )
}
