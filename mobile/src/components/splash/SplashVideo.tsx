import {MentraLogoStandalone} from "@/components/brands/MentraLogoStandalone"
// import {useVideoPlayer, VideoView} from "expo-video"
import * as SplashScreen from "expo-splash-screen"
import {View} from "react-native"

import {Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"

// The native splash icon (expo-splash-screen in app.config.ts) is
// logo_light.png, cropped to the logo, at imageWidth 100: Android 12+ draws it
// 100dp wide and 53.3dp tall, centred in the window. Draw the logo the same
// way, with the viewBox cropped to the logo so its aspect is kept exactly; a
// 100 x 53 box over the 50 x 27 viewBox drew it about 1dp short, so it seemed
// to shrink as the splash handed over.
const SPLASH_LOGO_WIDTH = 100
const SPLASH_LOGO_HEIGHT = (SPLASH_LOGO_WIDTH * 26.6529) / 50
const SPLASH_LOGO_VIEW_BOX = "0 0 50 26.6529"

// const LOADING_ANIMATION = require("@assets/splash/loading_animation.mp4")

export function SplashVideo({label}: {label?: string}) {
  const {theme} = useAppTheme()
  // const player = useVideoPlayer(LOADING_ANIMATION, (player) => {
  //   player.loop = false
  //   player.play()
  // })

  return (
    // Same background and logo, at the same size and screen position, as the
    // native splash, so handing over from it on first layout is invisible: one
    // loading screen from launch until the first real screen.
    <View className="flex-1 justify-center items-center bg-background" onLayout={() => SplashScreen.hideAsync()}>
      {/* Keep the logo perfectly centered; the label is absolutely positioned
          below it so showing/hiding the text never shifts the logo. */}
      <MentraLogoStandalone width={SPLASH_LOGO_WIDTH} height={SPLASH_LOGO_HEIGHT} viewBox={SPLASH_LOGO_VIEW_BOX} />
      {/* <VideoView player={player} style={{width: "50%", height: "50%"}} contentFit="contain" nativeControls={false} /> */}
      {label ? (
        <Text
          text={label}
          className="text-xs text-center absolute"
          style={{top: "55%", color: theme.colors.textDim, paddingHorizontal: theme.spacing.s6}}
        />
      ) : null}
    </View>
  )
}
