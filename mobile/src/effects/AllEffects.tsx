import {DebugSettings} from "@/effects/DebugSettings"
import {GalleryModeSync} from "@/effects/GalleryModeSync"
import {GlassesHeatNotice} from "@/effects/GlassesHeatNotice"
import {MemoryWarningMonitor} from "@/effects/MemoryWarningMonitor"
import {MtkUpdateAlert} from "@/effects/MtkUpdateAlert"
import {NetworkStatusLog} from "@/effects/NetworkStatusLog"
import {Reconnect} from "@/effects/Reconnect"
import {ConsoleLogger} from "@/utils/dev/console"
import {FirebaseAnalyticsSetup} from "@/effects/FirebaseAnalyticsSetup"
import {OtaUpdateChecker} from "@/effects/OtaUpdateChecker"
import {BtClassicPairing} from "@/effects/BtClassicPairing"
import {PairingModePopup} from "@/effects/PairingModePopup"
import {ScreenshotFeedbackPrompt} from "@/effects/ScreenshotFeedbackPrompt"
import NavigationHost from "@/effects/NavigationHost"
import {SideColumnBar} from "@/effects/SideColumnBar"
import CapsuleMenu from "@/effects/CapsuleMenu"
import Compositor from "@/effects/Compositor"
import {MiniappOpenWait} from "@/effects/MiniappOpenWait"
import {MiniappZoomSurface} from "@/effects/MiniappZoom"
import {MiniappLinkOpen} from "@/effects/MiniappLinkOpen"
import {PhoneCameraOverlay} from "@/effects/PhoneCameraOverlay"
import {PhoneWifiOverlay} from "@/effects/PhoneWifiOverlay"
import {FleetSheets} from "@/effects/FleetSheets"
import {CompanySessionEnded} from "@/effects/CompanySessionEnded"
import {RunningUpdatePrompt} from "@/effects/RunningUpdatePrompt"
import {useDeployment} from "@/services/deployment"
// import TranscriptionsListener from "@/effects/TranscriptionsListener"
// import SherpaTest from "@/effects/SherpaTest"
// import WhisperTest from "@/effects/WhisperTest"
// import SherpaTest from "@/effects/SherpaTest"

export const AllEffects = () => {
  const {selectionResolved} = useDeployment()

  return (
    <>
      <NavigationHost />
      <SideColumnBar />
      <FirebaseAnalyticsSetup />
      <NetworkStatusLog />
      <DebugSettings />
      {selectionResolved && (
        <>
          <Reconnect />
          <BtClassicPairing />
          <PairingModePopup />
          <GlassesHeatNotice />
          {/* <WhisperTest /> */}
          {/* <SherpaTest /> */}
          {/* <TranscriptionsListener /> */}
          <MtkUpdateAlert />
          <OtaUpdateChecker />
          <GalleryModeSync />
          <ConsoleLogger />
          <ScreenshotFeedbackPrompt />
          <CapsuleMenu forceShow={false} />
          {/* Under every miniapp screen: the surface they zoom in and out with. */}
          <MiniappZoomSurface />
          {/* Below the Compositor: a miniapp that waited opens over its waiting splash. */}
          <MiniappOpenWait />
          <Compositor />
          {/* Above the Compositor: a miniapp opened from a link opens under its splash, which then closes. */}
          <MiniappLinkOpen />
          <PhoneCameraOverlay />
          <PhoneWifiOverlay />
          <RunningUpdatePrompt />
          <FleetSheets />
          <CompanySessionEnded />
          <MemoryWarningMonitor />
        </>
      )}
    </>
  )
}
