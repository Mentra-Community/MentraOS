import {GalleryScreen} from "@/components/glasses/Gallery/GalleryScreen"
import {Screen} from "@/components/ignite"
import {cameraPackageName} from "@/constants/miniapps"
import {useRegisterCapsule} from "@/stores/capsule"
import {useRef, type ComponentRef} from "react"
import {View} from "react-native"

export default function AsgGallery() {
  const viewShotRef = useRef<ComponentRef<typeof View>>(null)

  useRegisterCapsule({
    packageName: cameraPackageName,
    viewShotRef,
    visibleOnRoutes: ["/asg/gallery"],
  })
  // No insets or side padding: the photos fill the screen, and GalleryScreen keeps its own controls clear of the
  // system's bars. Gallery has nothing to type in, and on Android the keyboard-avoiding view would otherwise cut the
  // screen short by the height of the system's bars once any keyboard had been hidden.
  return (
    <Screen
      preset="fixed"
      readableWidth={false}
      safeAreaEdges={[]}
      className="px-0"
      KeyboardAvoidingViewProps={{enabled: false}}
      ref={viewShotRef}>
      <GalleryScreen />
    </Screen>
  )
}
