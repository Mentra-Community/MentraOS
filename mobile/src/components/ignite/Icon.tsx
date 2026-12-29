import {createIconSet} from "@expo/vector-icons"
import glyphMap from "@assets/icons/tabler/glyph-map.json"
import {
  Bell,
  Building2,
  CircleUser,
  CircleX,
  Square,
  Hammer,
  Wrench,
  Cog,
  Ellipsis,
  ExternalLink,
  FileType2,
  Fullscreen,
  Glasses,
  Grid3X3,
  Info,
  LayoutDashboard,
  Locate,
  Minus,
  PauseIcon,
  PlayIcon,
  PointerIcon,
  Share,
  Unlink,
  Unplug,
  UserRound,
  Wifi,
  WifiOff,
} from "lucide-react-native"
// custom icons:
import {MinimizeIcon, CloseIcon} from "@/components/icons"

import {
  ImageStyle,
  StyleProp,
  TextStyle,
  TouchableOpacity,
  TouchableOpacityProps,
  View,
  ViewProps,
  ViewStyle,
} from "react-native"

import {GridIcon, HomeIcon, ShoppingBagIcon} from "@/components/icons"
import {useAppTheme} from "@/contexts/ThemeContext"

const TablerIcon = createIconSet(glyphMap, "tablerIcons", "tabler-icons.ttf")

const lucideIcons = {
  "circle-user": CircleUser,
  "building-2": Building2,
  "fullscreen": Fullscreen,
  "glasses": Glasses,
  "bell": Bell,
  "file-type-2": FileType2,
  "user-round": UserRound,
  "user-round-filled": UserRound,
  "wifi": Wifi,
  "unplug": Unplug,
  "unlink": Unlink,
  "locate": Locate,
  "layout-dashboard": LayoutDashboard,
  "wifi-off": WifiOff,
  "info": Info,
  "ellipsis": Ellipsis,
  "minus": Minus,
  "grid-3x3": Grid3X3,
  "share": Share,
  "cog": Cog,
  "external-link": ExternalLink,
  "play": PlayIcon,
  "pause": PauseIcon,
  "pointer": PointerIcon,
  "circle-x": CircleX,
  "square": Square,
  "hammer": Hammer,
  "wrench": Wrench,
  // custom icons:
  "grid": GridIcon,
  "shopping-bag": ShoppingBagIcon,
  "shopping-bag-filled": ShoppingBagIcon,
  "house": HomeIcon,
  "house-filled": HomeIcon,
  "minimize": MinimizeIcon,
  "close": CloseIcon,
}

export const iconRegistry = {
  ...lucideIcons,
}

type TablerIconName = keyof typeof glyphMap
type LucideIconName = keyof typeof lucideIcons
/** A Tabler glyph or one of the app's own icon components: any other name would draw nothing. */
export type IconTypes = TablerIconName | LucideIconName

type BaseIconProps = {
  /** The name of the icon. */
  name?: IconTypes
  /** Legacy prop accepted by existing call sites. It is intentionally ignored here to preserve runtime behavior. */
  icon?: string
  /** An optional tint color for the icon. */
  color?: string
  /** An optional background color for the icon. */
  backgroundColor?: string
  /** An optional size for the icon. If not provided, the icon will be sized to the icon's resolution. */
  size?: number
  /** Style overrides for the icon image. */
  style?: StyleProp<ImageStyle>
  /** Style overrides for the icon container. */
  containerStyle?: StyleProp<ViewStyle>
}

type PressableIconProps = Omit<TouchableOpacityProps, "style"> & BaseIconProps
type IconProps = Omit<ViewProps, "style"> & BaseIconProps

export function PressableIcon(props: PressableIconProps) {
  const {
    name,
    color,
    // backgroundColor,
    size,
    // style: $imageStyleOverride,
    containerStyle: $containerStyleOverride,
    ...pressableProps
  } = props

  const {theme} = useAppTheme()

  return (
    <TouchableOpacity {...pressableProps} style={$containerStyleOverride}>
      <Icon name={name} size={size} color={color ?? theme.colors.secondary_foreground} />
    </TouchableOpacity>
  )
}

export function Icon(props: IconProps) {
  const {
    name,
    color,
    backgroundColor,
    size,
    style: $imageStyleOverride,
    containerStyle: $containerStyleOverride,
    ...viewProps
  } = props

  const {theme} = useAppTheme()

  const $imageStyle: StyleProp<ImageStyle> = [
    $imageStyleBase,
    {tintColor: color ?? theme.colors.text},
    size !== undefined && {width: size, height: size},
    $imageStyleOverride,
  ]

  const $textStyle: StyleProp<TextStyle> = [
    size !== undefined && {fontSize: size, lineHeight: size, width: size, height: size},
  ]

  // A glyph is a character, mostly a private-use one, but Tabler puts 512 of its icons among CJK compatibility
  // ideographs: Feedback's is U+F96A, 索. Android builds an unlabeled row's description from its children's text, so
  // without this a screen reader says the row's icon as that character, or as nothing, before its label.
  const container = {
    ...viewProps,
    accessible: false,
    importantForAccessibility: "no-hide-descendants" as const,
    accessibilityElementsHidden: true,
    style: [$containerStyleOverride, $iconCenterStyle],
  }

  if (name && isLucideIconName(name)) {
    const IconComponent = lucideIcons[name] as any

    return (
      <View {...container}>
        <IconComponent style={$imageStyle} size={size} color={color} fill={backgroundColor ?? "transparent"} />
      </View>
    )
  }

  if (name && isTablerIconName(name)) {
    return (
      <View {...container}>
        <TablerIcon style={$textStyle} name={name} size={size} color={color} />
      </View>
    )
  }

  // No icon (only the legacy `icon` prop), or a name from outside the app's code, which its type can't check: the
  // space the icon takes.
  return (
    <View {...container}>
      <View style={size !== undefined && {width: size, height: size}} />
    </View>
  )
}

function isLucideIconName(name: IconTypes): name is LucideIconName {
  return name in lucideIcons
}

function isTablerIconName(name: IconTypes): name is TablerIconName {
  return name in glyphMap
}

const $iconCenterStyle: ViewStyle = {}

const $imageStyleBase: ImageStyle = {
  resizeMode: "contain",
}
