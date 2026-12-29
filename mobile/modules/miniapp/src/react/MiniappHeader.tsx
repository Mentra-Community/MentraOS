/**
 * @fileoverview MiniappHeader — a miniapp's header, drawn the way the screen it is on draws headers.
 *
 * Say what the screen has and the header and the Mentra App place it:
 *
 *   <MiniappHeader title="Teleprompter" icon={<ScrollText />} color="#16a34a" />
 *   <MiniappHeader title="Settings" onBack={() => setPage("home")} />
 *
 * - On a phone, `color` makes it a band in the miniapp's colour that runs up under the status bar, with the title at
 *   its left: the app's capsule is at its right. Without `color` it is a plain row on the page.
 * - On a screen with its status in a column at the side (a foldable folded, or opened in landscape), there is no
 *   band: the title is on the page, with the icon on a tile of the miniapp's colour, and Back is the system's
 *   Back button at the top of the column.
 *
 * Put it first in a root that pads the safe area (`useSafeArea().insets`), with nothing between them that clips. It
 * lines up with `MiniappColumn` on a wide window. `left` and `right` are slots for anything else; the screen's one
 * action belongs to the capsule (`useCapsuleAction`).
 *
 * If `title` is a string it renders as a semantic <h1>. Pass a ReactNode if you need custom styling.
 */
import type {CSSProperties, ReactNode} from "react"

import type {ChromeAction} from "../chrome"
import {Avatar} from "./Account"
import {
  ChevronLeftIcon,
  HelpIcon,
  InfoIcon,
  MoreIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  ShareIcon,
  UserIcon,
} from "./icons"
import {useMiniappUiStyles} from "./miniappUiStyles"
import {useCapsuleHeaderStyle, type UseCapsuleHeaderStyleOptions} from "./useCapsuleHeaderStyle"
import {useChrome, useHostDrawsChrome} from "./useChrome"
import {useHostBack} from "./useHostBack"
import {useSafeArea} from "./useSafeArea"

export interface MiniappHeaderProps extends UseCapsuleHeaderStyleOptions {
  /** Title — string renders as <h1>; pass a node for custom markup. */
  title?: ReactNode
  /** The miniapp's icon, beside the title: an SVG or an image. A wide one (a wordmark's mark, say) keeps its shape. */
  icon?: ReactNode
  /**
   * The miniapp's colour: any CSS background, a gradient included. On a phone the header is a band of it, up to the
   * top of the screen; on a screen with a side column it is the tile behind `icon`.
   */
  color?: string
  /** The colour of the title and icon on the band, and of the icon on its tile. Default white. */
  foreground?: string
  /** Left slot, typically a logo. Overrides onBack if both set. */
  left?: ReactNode
  /**
   * This screen goes back to another of the miniapp's: draws a back chevron in the left slot that calls this, or, on
   * a screen with a side column, has the Mentra App draw Back there. Ignored if `left` is explicitly set: a header
   * with its own Back declares it with `useHostBack`.
   */
  onBack?: () => void
  /** Right slot, typically a badge. Sits to the left of the capsule. */
  right?: ReactNode
  /** Custom className applied to the header element. */
  className?: string
  /** Inline style overrides merged over the computed layout style. */
  style?: CSSProperties
  /**
   * When true, leaves 8px under the header's row so your next content doesn't sit flush against it: inside the band
   * when there is one. Default true.
   */
  bottomSpacer?: boolean
}

const ACTION_ICONS = {
  settings: SettingsIcon,
  account: UserIcon,
  info: InfoIcon,
  help: HelpIcon,
  more: MoreIcon,
  add: PlusIcon,
  search: SearchIcon,
  share: ShareIcon,
  edit: PencilIcon,
}

function BackChevron({onBack}: {onBack: () => void}): ReactNode {
  return (
    <button
      type="button"
      onClick={onBack}
      aria-label="Back"
      className="mentra-header-action"
      style={{marginLeft: -8, borderRadius: 8}}>
      <ChevronLeftIcon />
    </button>
  )
}

/**
 * The page's action (`useCapsuleAction`) as a button in the page, for a Mentra App that doesn't draw it; nothing on
 * one that does. `MiniappHeader` has one at its right. A header of your own puts one where its action should go.
 *
 * BACKWARDS COMPATIBILITY: only a Mentra App from before the capsule drew a miniapp's action needs this. Delete it,
 * and every use of `useHostDrawsChrome` that guards a fallback, after the next major version of the Mentra App: from
 * then every app that installs this SDK's miniapps draws the action itself.
 */
export function CapsuleActionButton(): ReactNode {
  useMiniappUiStyles()
  const hostDraws = useHostDrawsChrome()
  const {actions} = useChrome()
  if (hostDraws || !actions?.length) return null
  return (
    <>
      {actions.map((action) => (
        <ActionButton key={action.id} action={action} />
      ))}
    </>
  )
}

function ActionButton({action}: {action: ChromeAction}): ReactNode {
  const Glyph = ACTION_ICONS[action.icon]
  return (
    <button type="button" className="mentra-header-action" aria-label={action.label} onClick={action.onPress}>
      {action.avatar ? <Avatar initials={action.avatar} size={28} /> : <Glyph />}
    </button>
  )
}

export function MiniappHeader({
  title,
  icon,
  color,
  foreground = "#ffffff",
  left,
  onBack,
  right,
  className,
  style,
  bottomSpacer = true,
  ...styleOptions
}: MiniappHeaderProps): ReactNode {
  useMiniappUiStyles()
  const computedStyle = useCapsuleHeaderStyle(styleOptions)
  const {insets, sideColumn} = useSafeArea()

  // Back is declared for the host, which draws it in a side column. Elsewhere it is the chevron here.
  const hostDrawsBack = useHostBack(left === undefined ? onBack : null)

  const inColumn = sideColumn !== null
  const band = !!color && !inColumn
  const resolvedLeft = left ?? (onBack && !hostDrawsBack ? <BackChevron onBack={onBack} /> : null)
  const marginTop = typeof computedStyle.marginTop === "number" ? computedStyle.marginTop : 0

  const titleNode =
    typeof title === "string" ? (
      <h1
        style={{
          fontSize: inColumn ? 19 : 18,
          fontWeight: inColumn ? 700 : 600,
          letterSpacing: inColumn ? -0.2 : undefined,
          lineHeight: 1,
          margin: 0,
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}>
        {title}
      </h1>
    ) : (
      title
    )
  const iconNode = icon ? (
    inColumn && color ? (
      <span
        className="mentra-header-icon tile"
        style={{width: 26, height: 26, background: color, color: foreground}}
        aria-hidden="true">
        {icon}
      </span>
    ) : (
      <span className="mentra-header-icon" style={{height: 20}} aria-hidden="true">
        {icon}
      </span>
    )
  ) : null

  return (
    <>
      <header
        className={`mentra-header ${className ?? ""}`}
        style={{
          ...computedStyle,
          ...(band
            ? {
                position: "relative",
                isolation: "isolate",
                boxSizing: "content-box",
                color: foreground,
                paddingBottom: bottomSpacer ? 8 : 0,
              }
            : null),
          ...style,
        }}>
        {band ? (
          // The band's colour, from the top of the screen and its sides to the header's foot.
          <div
            aria-hidden="true"
            style={{
              position: "absolute",
              zIndex: -1,
              top: -(marginTop + insets.top),
              right: -insets.right,
              bottom: 0,
              left: -insets.left,
              background: color,
            }}
          />
        ) : null}
        <div style={{display: "flex", alignItems: "center", gap: inColumn ? 9 : 8, minWidth: 0, flex: 1}}>
          {resolvedLeft}
          {iconNode}
          {titleNode}
        </div>
        <div style={{display: "flex", alignItems: "center", gap: 8, flexShrink: 0}}>
          {right}
          <CapsuleActionButton />
        </div>
      </header>
      {bottomSpacer && !band ? <div style={{height: 8, flexShrink: 0}} /> : null}
    </>
  )
}
