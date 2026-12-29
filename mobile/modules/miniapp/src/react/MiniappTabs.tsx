/**
 * @fileoverview MiniappTabs — a miniapp's tabs, drawn where the screen puts tabs.
 *
 * On a phone they are a bar at the foot of the page. On a screen with its status in a column at the side, the Mentra
 * App draws them as a rail at the foot of that column, and the page keeps its full height. Give it the tabs and which
 * is selected:
 *
 *   const [tab, setTab] = useState("notes")
 *   <MiniappTabs
 *     value={tab}
 *     onChange={setTab}
 *     tint="#dc2626"
 *     tabs={[
 *       {id: "notes", label: "Notes", icon: <FileText />},
 *       {id: "search", label: "Search", icon: <Search />},
 *     ]}
 *   />
 *
 * Put it last in a root that pads the safe area (`useSafeArea().insets`) and is laid out as a column, with nothing
 * between them that clips: the bar's surface runs out to the screen's sides and its foot. Keep the selected tab in
 * plain state, not in history: switching tabs is not a step Back undoes. Tabs are for a miniapp's sections; Settings
 * is the capsule's action (`useCapsuleAction`).
 */
import {useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode} from "react"

import {declareChrome, retractChrome} from "../chrome"
import {MINIAPP_PAGE_WIDTH} from "./MiniappColumn"
import {useMiniappUiStyles} from "./miniappUiStyles"
import {useHostDrawsChrome} from "./useChrome"
import {useSafeArea} from "./useSafeArea"

export interface MiniappTab<Id extends string = string> {
  id: Id
  label: string
  /** An SVG icon, such as one of lucide-react's. Drawn in the tab's colour. */
  icon?: ReactNode
}

export interface MiniappTabsProps<Id extends string = string> {
  /** Two to five tabs. */
  tabs: Array<MiniappTab<Id>>
  /** The selected tab's id. */
  value: Id
  onChange: (id: Id) => void
  /** The selected tab's colour: any CSS colour. Defaults to the SDK's accent. */
  tint?: string
  className?: string
  style?: CSSProperties
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect

export function MiniappTabs<Id extends string = string>({
  tabs,
  value,
  onChange,
  tint,
  className,
  style,
}: MiniappTabsProps<Id>): ReactNode {
  useMiniappUiStyles()
  const {insets, sideColumn} = useSafeArea()
  const hostDraws = useHostDrawsChrome() && sideColumn !== null
  const owner = useRef({}).current
  const probe = useRef<HTMLSpanElement | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const declaredAs = useRef<string | null>(null)

  // The host draws the rail, so it needs each icon as markup and the tint as a colour it can read: both are read off
  // a hidden copy the page draws.
  useIsomorphicLayoutEffect(() => {
    if (!hostDraws) {
      if (declaredAs.current !== null) retractChrome("tabs", owner)
      declaredAs.current = null
      return
    }
    const root = probe.current
    const items = tabs.map((tab, index) => {
      const svg = root?.children[index]?.querySelector("svg")?.outerHTML
      return {id: tab.id as string, label: tab.label, ...(svg ? {icon: svg} : {})}
    })
    const computedTint = tint && root ? getComputedStyle(root).color : undefined
    const signature = JSON.stringify([items, value, computedTint])
    if (signature === declaredAs.current) return
    declaredAs.current = signature
    declareChrome("tabs", owner, {
      items,
      value,
      ...(computedTint ? {tint: computedTint} : {}),
      onChange: (id) => onChangeRef.current(id as Id),
    })
  })
  useEffect(
    () => () => {
      // Forgotten too, so an effect that runs again (React's StrictMode runs each twice) declares them again.
      declaredAs.current = null
      retractChrome("tabs", owner)
    },
    [owner],
  )

  if (hostDraws) {
    return (
      <span ref={probe} hidden aria-hidden="true" style={{display: "none", color: tint}}>
        {tabs.map((tab) => (
          <span key={tab.id}>{tab.icon}</span>
        ))}
      </span>
    )
  }

  const vars = tint ? ({"--mentra-tabs-tint": tint} as CSSProperties) : undefined
  return (
    <nav className={`mentra-tabs ${className ?? ""}`} style={{...vars, ...style}}>
      {/* The bar's surface, out to the screen's sides and its foot, through the safe area the page's root pads. */}
      <div
        aria-hidden="true"
        className="mentra-tabs-surface"
        style={{right: -insets.right, bottom: -insets.bottom, left: -insets.left}}
      />
      <div className="mentra-tabs-row" role="tablist" style={{maxWidth: MINIAPP_PAGE_WIDTH}}>
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={tab.id === value}
            aria-label={tab.label}
            className="mentra-tab"
            onClick={() => onChange(tab.id)}>
            <span className="mentra-tab-icon" aria-hidden="true">
              {tab.icon}
            </span>
            <span>{tab.label}</span>
          </button>
        ))}
      </div>
    </nav>
  )
}
