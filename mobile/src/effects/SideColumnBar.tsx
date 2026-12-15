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
 * Back, then the miniapp's minimize and close, its action, and a dev build's marker. They are the system's own bar's
 * buttons, so the system places them: under the status items, clear of the camera, lower while the camera's housing
 * is grown to show the microphone or camera indicator. It also says where the system draws the column, which the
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

  // Top to bottom, under Back: the page's own action, then the capsule (close nearest the top, as it is nearest the
  // corner on a phone), then a dev build's marker.
  const groups = useMemo<SideColumnGroup[]>(() => {
    if (!capsule) return []
    const result: SideColumnGroup[] = []
    const action = capsule.action
    if (action) {
      result.push({
        items: [
          {
            id: "action",
            symbol: ACTION_SYMBOLS[action.icon] ?? "circle",
            initials: action.avatar ?? undefined,
            label: action.label,
            testID: "miniapp.action",
          },
        ],
      })
    }
    result.push({
      items: [
        {id: "close", symbol: "xmark", label: translate("navigation:closeMiniapp"), testID: "miniapp.close"},
        {
          id: "minimize",
          symbol: "minus",
          label: translate("navigation:minimizeMiniapp"),
          testID: "miniapp.minimize",
        },
      ],
    })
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
          case "action":
            return controls?.onAction?.()
        }
      }}
    />
  )
}
