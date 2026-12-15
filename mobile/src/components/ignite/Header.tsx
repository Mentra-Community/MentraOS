import {ReactElement, useContext, useEffect, useRef, useState} from "react"
import {Pressable, StyleProp, TextStyle, TouchableOpacity, View, ViewStyle} from "react-native"

import {useAppTheme} from "@/contexts/ThemeContext"
import {isRTL, translate} from "@/i18n"
import type {ThemedStyle} from "@/theme"
import {ExtendedEdge, useSafeAreaInsetsStyle} from "@/utils/useSafeAreaInsetsStyle"
import {useColumnEdge, useSideColumnStore} from "@/stores/sideColumn"

import {Icon, IconTypes} from "./Icon"
import {ColumnBackContext} from "./columnBack"
import {Text, TextProps} from "./Text"

interface HeaderProps {
  /**
   * The layout of the title relative to the action components.
   * - `center` will force the title to always be centered relative to the header. If the title or the action buttons are too long, the title will be cut off.
   * - `flex` will attempt to center the title relative to the action buttons. If the action buttons are different widths, the title will be off-center relative to the header.
   */
  titleMode?: "center" | "flex"
  /**
   * Optional title style override.
   */
  titleStyle?: StyleProp<TextStyle>
  /**
   * Optional outer title container style override.
   */
  titleContainerStyle?: StyleProp<ViewStyle>
  /**
   * Optional inner header wrapper style override.
   */
  style?: StyleProp<ViewStyle>
  /**
   * Background color
   */
  backgroundColor?: string
  /**
   * Title text to display if not using `tx` or nested components.
   */
  title?: TextProps["text"]

  /**
   * Subtitle text to display if not using `tx` or nested components.
   */
  subtitle?: TextProps["text"]

  /**
   * Subtitle text which is looked up via i18n.
   */
  subtitleTx?: TextProps["tx"]
  /**
   * Title text which is looked up via i18n.
   */
  titleTx?: TextProps["tx"]
  /**
   * Optional options to pass to i18n. Useful for interpolation
   * as well as explicitly setting locale or translation fallbacks.
   */
  titleTxOptions?: TextProps["txOptions"]
  /**
   * Icon that should appear on the left.
   * Can be used with `onLeftPress`.
   */
  leftIcon?: IconTypes
  /**
   * An optional tint color for the left icon
   */
  leftIconColor?: string
  /**
   * Screen-reader label for an icon-only left action.
   */
  leftIconAccessibilityLabel?: string
  /**
   * Left action text to display if not using `leftTx`.
   * Can be used with `onLeftPress`. Overrides `leftIcon`.
   */
  leftText?: TextProps["text"]
  /**
   * Left action text text which is looked up via i18n.
   * Can be used with `onLeftPress`. Overrides `leftIcon`.
   */
  leftTx?: TextProps["tx"]
  /**
   * Left action custom ReactElement if the built in action props don't suffice.
   * Overrides `leftIcon`, `leftTx` and `leftText`.
   */
  LeftActionComponent?: ReactElement
  MiddleActionComponent?: ReactElement
  /**
   * Optional options to pass to i18n. Useful for interpolation
   * as well as explicitly setting locale or translation fallbacks.
   */
  leftTxOptions?: TextProps["txOptions"]
  /**
   * What happens when you press the left icon or text action.
   */
  onLeftPress?: () => void
  /**
   * Icon that should appear on the right.
   * Can be used with `onRightPress`.
   */
  rightIcon?: IconTypes
  /**
   * An optional tint color for the right icon
   */
  rightIconColor?: string
  /**
   * Right action text to display if not using `rightTx`.
   * Can be used with `onRightPress`. Overrides `rightIcon`.
   */
  rightText?: TextProps["text"]
  /**
   * Right action text text which is looked up via i18n.
   * Can be used with `onRightPress`. Overrides `rightIcon`.
   */
  rightTx?: TextProps["tx"]
  /**
   * Right action custom ReactElement if the built in action props don't suffice.
   * Overrides `rightIcon`, `rightTx` and `rightText`.
   */
  RightActionComponent?: ReactElement
  /**
   * Optional options to pass to i18n. Useful for interpolation
   * as well as explicitly setting locale or translation fallbacks.
   */
  rightTxOptions?: TextProps["txOptions"]
  /**
   * What happens when you press the right icon or text action.
   */
  onRightPress?: () => void
  /**
   * Override the default edges for the safe area.
   */
  safeAreaEdges?: ExtendedEdge[]
}

interface HeaderActionProps {
  backgroundColor?: string
  icon?: IconTypes
  iconColor?: string
  subtitle?: TextProps["text"]
  subtitleTx?: TextProps["tx"]
  text?: TextProps["text"]
  tx?: TextProps["tx"]
  txOptions?: TextProps["txOptions"]
  onPress?: () => void
  accessibilityLabel?: string
  testID?: string
  ActionComponent?: ReactElement
}

/**
 * Header that appears on many screens. Will hold navigation buttons and screen title.
 * The Header is meant to be used with the `screenOptions.header` option on navigators, routes, or screen components via `navigation.setOptions({ header })`.
 * @see [Documentation and Examples]{@link https://docs.infinite.red/ignite-cli/boilerplate/app/components/Header/}
 * @param {HeaderProps} props - The props for the `Header` component.
 * @returns {JSX.Element} The rendered `Header` component.
 */
export function Header(props: HeaderProps) {
  const {themed} = useAppTheme()
  const {
    backgroundColor = "transparent",
    LeftActionComponent,
    MiddleActionComponent,
    leftIcon,
    leftIconColor,
    leftIconAccessibilityLabel,
    leftText,
    leftTx,
    leftTxOptions,
    onLeftPress,
    onRightPress,
    RightActionComponent,
    rightIcon,
    rightIconColor,
    rightText,
    rightTx,
    rightTxOptions,
    safeAreaEdges = ["top"],
    title,
    titleMode = "flex",
    titleTx,
    titleTxOptions,
    subtitle,
    subtitleTx,
    titleContainerStyle: $titleContainerStyleOverride,
    style: $styleOverride,
    titleStyle: $titleStyleOverride,
  } = props

  const $containerInsets = useSafeAreaInsetsStyle(safeAreaEdges, "margin")

  const titleContent = titleTx ? translate(titleTx, titleTxOptions) : title
  const subtitleContent = subtitleTx ? translate(subtitleTx) : subtitle

  // On a screen with its status in a column at the side, Back goes in that column, in the system's bar there, given
  // while its screen is the focused one, and the title starts at the margin. Everywhere else it is the chevron here.
  const columnScreen = useContext(ColumnBackContext)
  const inSideColumn = useColumnEdge() !== null
  const backInColumn =
    inSideColumn &&
    columnScreen !== null &&
    leftIcon === "chevron-left" &&
    !!onLeftPress &&
    !LeftActionComponent &&
    !leftTx &&
    !leftText
  const onBackRef = useRef(onLeftPress)
  onBackRef.current = onLeftPress
  const [columnOwner] = useState(() => ({}))
  const giveBack = backInColumn && !!columnScreen?.focused
  const over = columnScreen?.over ?? false
  useEffect(() => {
    if (!giveBack) return undefined
    const {setBack} = useSideColumnStore.getState()
    setBack(columnOwner, {onPress: () => onBackRef.current?.(), over})
    return () => setBack(columnOwner, null)
  }, [giveBack, over, columnOwner])

  // const {theme} = useAppTheme()

  return (
    <View style={[themed($wrapper), $containerInsets, {backgroundColor}, $styleOverride]}>
      {!backInColumn && (
        <HeaderAction
          tx={leftTx}
          text={leftText}
          icon={leftIcon}
          iconColor={leftIconColor}
          accessibilityLabel={
            leftIconAccessibilityLabel ?? (leftIcon === "chevron-left" ? translate("common:back") : undefined)
          }
          testID={leftIcon === "chevron-left" ? "navigation.back" : undefined}
          onPress={onLeftPress}
          txOptions={leftTxOptions}
          backgroundColor={backgroundColor}
          ActionComponent={LeftActionComponent}
        />
      )}

      {!!MiddleActionComponent && (
        <HeaderAction
          // tx={leftTx}
          // text={leftText}
          // icon={leftIcon}
          // iconColor={leftIconColor}
          // onPress={onLeftPress}
          // txOptions={leftTxOptions}
          backgroundColor={backgroundColor}
          ActionComponent={MiddleActionComponent}
        />
      )}

      {!!titleContent && (
        <View
          style={[
            titleMode === "center" && themed($titleWrapperCenter),
            titleMode === "flex" && themed($titleWrapperFlex),
            backInColumn && titleMode === "flex" && $titleAtMargin,
            $titleContainerStyleOverride,
          ]}
          pointerEvents="none">
          <Text weight="normal" size="lg" text={titleContent} style={[$title, $titleStyleOverride]} />
          {!!subtitleContent && <Text weight="normal" size="xs" text={subtitleContent} />}
        </View>
      )}

      <HeaderAction
        tx={rightTx}
        text={rightText}
        icon={rightIcon}
        iconColor={rightIconColor}
        onPress={onRightPress}
        txOptions={rightTxOptions}
        backgroundColor={backgroundColor}
        ActionComponent={RightActionComponent}
      />
    </View>
  )
}

/**
 * @param {HeaderActionProps} props - The props for the `HeaderAction` component.
 * @returns {JSX.Element} The rendered `HeaderAction` component.
 */
function HeaderAction(props: HeaderActionProps) {
  const {backgroundColor, icon, text, tx, txOptions, onPress, accessibilityLabel, testID, ActionComponent, iconColor} =
    props
  const {theme, themed} = useAppTheme()

  const content = tx ? translate(tx, txOptions) : text

  if (ActionComponent) return ActionComponent

  if (content) {
    return (
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel ?? content}
        testID={testID}
        style={themed([$actionTextContainer, {backgroundColor}])}
        onPress={onPress}
        disabled={!onPress}
        activeOpacity={0.8}>
        <Text weight="medium" size="md" text={content} style={themed($actionText)} />
      </TouchableOpacity>
    )
  }

  if (icon) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        disabled={!onPress}
        testID={testID}
        onAccessibilityTap={onPress}
        onPress={onPress}
        style={({pressed}) => [
          themed($actionIconContainer),
          {backgroundColor: theme.colors.primary_foreground, borderRadius: theme.spacing.s10, width: 40, height: 40},
          {opacity: pressed ? 0.2 : 1},
        ]}>
        <Icon
          size={24}
          name={icon}
          color={iconColor ?? theme.colors.secondary_foreground}
          style={isRTL ? {transform: [{rotate: "180deg"}]} : {}}
        />
      </Pressable>
    )
  }

  // return null
  return <View style={[$actionFillerContainer, {backgroundColor}]} />
}

const $wrapper: ThemedStyle<ViewStyle> = () => ({
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "space-between",
  minHeight: 48,
})

const $title: TextStyle = {
  textAlign: "left",
  fontSize: 20,
}

const $actionTextContainer: ThemedStyle<ViewStyle> = () => ({
  flexGrow: 0,
  alignItems: "center",
  justifyContent: "center",
  zIndex: 2,
})

const $actionText: ThemedStyle<TextStyle> = ({colors}) => ({
  color: colors.text,
})

const $actionIconContainer: ThemedStyle<ViewStyle> = ({spacing}) => ({
  flexGrow: 0,
  alignItems: "center",
  justifyContent: "center",
  height: "100%",
  paddingHorizontal: spacing.s4,
  zIndex: 2,
})

const $titleAtMargin: ViewStyle = {
  paddingLeft: 0,
}

const $actionFillerContainer: ViewStyle = {
  width: 16,
}

const $titleWrapperCenter: ThemedStyle<ViewStyle> = ({spacing}) => ({
  alignItems: "center",
  justifyContent: "center",
  height: "100%",
  width: "100%",
  position: "absolute",
  paddingHorizontal: spacing.s12,
  zIndex: 1,
})

const $titleWrapperFlex: ThemedStyle<ViewStyle> = ({spacing}) => ({
  justifyContent: "center",
  flexGrow: 1,
  paddingLeft: spacing.s3,
})
