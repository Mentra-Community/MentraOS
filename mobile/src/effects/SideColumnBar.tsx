import {SideColumnBarView, type SideColumnGroup, type SideColumnItem} from "@mentra/crust"
import {useMemo} from "react"

import {translate} from "@/i18n"
import {columnBack, columnCapsule, useSideColumnStore} from "@/stores/sideColumn"
import type {MiniappActionIcon} from "@mentra/engine/miniapp-view"

/** The SF Symbol for each of a miniapp's actions, as the capsule's own glyphs on a phone. */
const ACTION_SYMBOLS: Record<MiniappActionIcon, string> = {
  settings: "gearshape",
  account: "person.crop.circle",
  info: "info.circle",
  help: "questionmark.circle",
  more: "ellipsis",
  add: "plus",
  search: "magnifyingglass",
  share: "square.and.arrow.up",
  edit: "pencil",
}

/**
 * The app's own controls in the status column at the side of the screen (iPhone Duo folded, or opened in landscape):
 * Back, then the miniapp's capsule (close, minimize, its actions and the glasses' status) and a dev build's marker.
 * They are the system's own bar's buttons, so the system places them: under the status items, clear of the camera,
 * lower while the camera's housing is grown to show the microphone or camera indicator. It also says where the system draws the column, which the
 * screens read (`useColumnEdge`). Mount once, over the miniapps.
 */
export function SideColumnBar() {
  const backOf = useSideColumnStore((state) => columnBack(state)?.of ?? null)
  const capsule = useSideColumnStore(columnCapsule)

  const backItem = useMemo<SideColumnItem | null>(
    () =>
      backOf
        ? {
            id: "back",
            symbol: "chevron.backward",
            label: translate("common:back"),
            testID: backOf === "screen" ? "navigation.back" : "miniapp.back",
          }
        : null,
    [backOf],
  )

  // Top to bottom, under Back: the capsule, close nearest the top as it is nearest the corner on a phone, then minimize,
  // the page's own actions, first nearest minimize, and the glasses' status while they reconnect; then a dev build's
  // marker. One that comes or goes slides in or out (`SideColumnBarView`).
  const groups = useMemo<SideColumnGroup[]>(() => {
    if (!capsule) return []
    const result: SideColumnGroup[] = []
    const items: SideColumnItem[] = [
      {id: "close", symbol: "xmark", label: translate("navigation:closeMiniapp"), testID: "miniapp.close"},
      {
        id: "minimize",
        symbol: "minus",
        label: translate("navigation:minimizeMiniapp"),
        testID: "miniapp.minimize",
      },
      ...(capsule.actions ?? []).map((action, index) => ({
        id: `action:${action.id}`,
        symbol: ACTION_SYMBOLS[action.icon] ?? "circle",
        initials: action.avatar,
        label: action.label,
        testID: index === 0 ? "miniapp.action" : `miniapp.action.${action.id}`,
      })),
    ]
    if (capsule.glassesReconnecting) {
      items.push({
        id: "glasses",
        symbol: "eyeglasses.slash",
        label: translate("navigation:glassesReconnecting"),
        testID: "miniapp.glassesReconnecting",
        enabled: false,
        // The system's bar is drawn by the system, with no room for Home's arc around it: the symbol pulses instead.
        pulsing: true,
      })
    }
    result.push({items})
    if (capsule.devBuild) {
      result.push({
        items: [
          {
            id: "dev",
            symbol: "hammer",
            label: translate(
              capsule.devBuild === "lastSnapshot" ? "navigation:devBuildLastSnapshot" : "navigation:devBuild",
            ),
            testID: "miniapp.devChip",
            enabled: false,
          },
        ],
      })
    }
    return result
  }, [capsule])

  return (
    <SideColumnBarView
      // Over the miniapps (10) and a link's splash (11), as the capsule is on a phone.
      style={{zIndex: 12}}
      back={backItem}
      groups={groups}
      onBarEdge={({nativeEvent}) => useSideColumnStore.getState().setEdge(nativeEvent.edge)}
      onPressItem={({nativeEvent}) => {
        const state = useSideColumnStore.getState()
        const controls = columnCapsule(state)
        switch (nativeEvent.id) {
          case "back":
            return columnBack(state)?.onPress()
          case "minimize":
            return controls?.onMinimize()
          case "close":
            return controls?.onClose()
          default:
            if (nativeEvent.id.startsWith("action:"))
              return controls?.onAction?.(nativeEvent.id.slice("action:".length))
        }
      }}
    />
  )
}
