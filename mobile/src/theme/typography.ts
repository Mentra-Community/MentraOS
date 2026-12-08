// TODO: write documentation about fonts and typography along with guides on how to add custom fonts in own
// markdown file and add links from here

import {
  Inter_300Light as interLight,
  Inter_400Regular as interRegular,
  Inter_500Medium as interMedium,
  Inter_600SemiBold as interSemiBold,
  Inter_700Bold as interBold,
} from "@expo-google-fonts/inter"
// import {
//   SpaceGrotesk_300Light as spaceGroteskLight,
//   SpaceGrotesk_400Regular as spaceGroteskRegular,
//   SpaceGrotesk_500Medium as spaceGroteskMedium,
//   SpaceGrotesk_600SemiBold as spaceGroteskSemiBold,
//   SpaceGrotesk_700Bold as spaceGroteskBold,
// } from "@expo-google-fonts/space-grotesk"
import {Platform} from "react-native"

export const customFontsToLoad = {
  // spaceGroteskLight,
  // spaceGroteskRegular,
  // spaceGroteskMedium,
  // spaceGroteskSemiBold,
  // spaceGroteskBold,
  glassesMirror: require("@assets/fonts/glassesmirror.ttf"),
  tablerIcons: require("@assets/icons/tabler/tabler-icons.ttf"),
  interLight,
  interRegular,
  interMedium,
  interSemiBold,
  interBold,
}

const fonts = {
  // spaceGrotesk: {
  //   // Cross-platform Google font.
  //   light: "spaceGroteskLight",
  //   normal: "spaceGroteskRegular",
  //   medium: "spaceGroteskMedium",
  //   semibold: "spaceGroteskSemiBold",
  //   bold: "spaceGroteskBold",
  // },
  helveticaNeue: {
    // iOS only font.
    thin: "HelveticaNeue-Thin",
    light: "HelveticaNeue-Light",
    normal: "Helvetica Neue",
    medium: "HelveticaNeue-Medium",
  },
  courier: {
    // iOS only font.
    normal: "Courier",
  },
  sansSerif: {
    // Android only font.
    thin: "sans-serif-thin",
    light: "sans-serif-light",
    normal: "sans-serif",
    medium: "sans-serif-medium",
  },
  monospace: {
    // Android only font.
    normal: "monospace",
  },
  glassesMirror: {
    // Custom font for glasses display mirror
    normal: "glassesMirror",
  },
  inter: {
    light: "interLight",
    normal: "interRegular",
    medium: "interMedium",
    semibold: "interSemiBold",
    bold: "interBold",
  },
}

// The same typeface on iOS and Android.
const primaryFonts = fonts.inter
const codeFonts = Platform.select({ios: fonts.courier, android: fonts.monospace}) ?? fonts.monospace

export const typography = {
  /**
   * The fonts are available to use, but prefer using the semantic name.
   */
  fonts,
  /**
   * The primary font. Used in most places.
   */
  primary: primaryFonts,
  /**
   * An alternate font used for perhaps titles and stuff.
   */
  // secondary: fonts.spaceGrotesk,
  /**
   * Lets get fancy with a monospace font!
   */
  code: codeFonts,
}
