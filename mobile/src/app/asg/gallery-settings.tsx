import {useState, useEffect} from "react"
import {Pressable, View, ViewStyle, TextStyle, ScrollView} from "react-native"

import {Screen, Text} from "@/components/ignite"
import {useColumnBack} from "@/components/ignite/columnBack"
import {FLOATING_TOUCH_INSET, FloatingRoundButton} from "@/components/glasses/Gallery/FloatingControls"
import {GalleryCameraRollSetting} from "@/components/glasses/Gallery/GalleryCameraRollSetting"
import {GALLERY} from "@/components/glasses/Gallery/galleryMetrics"
import {SETTINGS_LIST, SettingsGroup, SettingsStat} from "@/components/settings/SettingsList"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useEngineSnapshot} from "@/hooks/useEngineSnapshot"
import {useNavigationStore} from "@/stores/navigation"
import {translate} from "@/i18n"
import {engine, SETTINGS, useSetting} from "@mentra/engine"
import {cameraRollExportCoordinator, localStorageService} from "@mentra/engine-host-internal"
import {ThemedStyle} from "@/theme"
import showAlert from "@/utils/AlertUtils"

export default function GallerySettingsScreen() {
  const {goBack} = useNavigationStore.getState()
  const {theme, themed} = useAppTheme()
  const insets = useSaferAreaInsets()
  const [defaultWearable] = useSetting(SETTINGS.default_wearable.key)
  // On a screen with a side column, Back is the system's bar's there, as every screen's is; here it floats.
  const backInColumn = useColumnBack(goBack)

  const [localPhotoCount, setLocalPhotoCount] = useState(0)
  const [localVideoCount, setLocalVideoCount] = useState(0)
  const glassesConnected =
    useEngineSnapshot(engine.glasses.status, (onChange) => engine.glasses.onStatus(onChange)).state === "connected"
  const {glassesGallery} = useEngineSnapshot(engine.gallery.status, (onChange) => engine.gallery.onStatus(onChange))

  useEffect(() => {
    if (glassesConnected) void engine.gallery.refreshStatus()
  }, [glassesConnected])
  const [totalStorageSize, setTotalStorageSize] = useState(0)
  const [isLoadingStats, setIsLoadingStats] = useState(true)

  // Load settings and stats on mount
  useEffect(() => {
    loadStats()
  }, [])

  const loadStats = async () => {
    try {
      setIsLoadingStats(true)
      // Get local photos
      const files = await localStorageService.getDownloadedFiles()
      const fileArray = Object.values(files)

      let photos = 0
      let videos = 0
      let size = 0

      fileArray.forEach((file) => {
        if (file.is_video) {
          videos++
        } else {
          photos++
        }
        size += file.size
      })

      setLocalPhotoCount(photos)
      setLocalVideoCount(videos)
      setTotalStorageSize(size)
    } catch (error) {
      console.error("[GallerySettings] Error loading stats:", error)
    } finally {
      setIsLoadingStats(false)
    }
  }

  const handleDeleteAll = async () => {
    const totalLocalMedia = localPhotoCount + localVideoCount

    if (totalLocalMedia === 0) {
      showAlert("No Photos", "There are no photos to delete", [{text: translate("common:ok")}])
      return
    }

    const itemText = totalLocalMedia === 1 ? "item" : "items"
    const notExportedCount = await cameraRollExportCoordinator.countNotExported(
      Object.keys(await localStorageService.getDownloadedFiles()),
    )
    const exportWarning =
      notExportedCount > 0
        ? ` ${notExportedCount} ${
            notExportedCount === 1 ? "item has" : "items have"
          } not been confirmed in your camera roll and may be permanently lost.`
        : " Photos and videos already saved to your camera roll will not be affected."
    const message = `This will permanently delete all ${totalLocalMedia} ${itemText} from the Mentra App.${exportWarning} This action cannot be undone.`

    showAlert("Delete All Photos", message, [
      {text: translate("common:cancel"), style: "cancel"},
      {
        text: "Delete All",
        style: "destructive",
        onPress: async () => {
          try {
            // console.log("[GallerySettings] 🗑️ Clearing all downloaded files and sync queue")
            await cameraRollExportCoordinator.clearLocalMedia()

            engine.gallery.clearQueue()
            // console.log("[GallerySettings] ✅ Cleared sync queue from store")

            showAlert("Success", "All photos deleted from device storage", [{text: translate("common:ok")}])
            loadStats() // Refresh stats
          } catch {
            showAlert("Error", "Failed to delete photos", [{text: translate("common:ok")}])
          }
        },
      },
    ])
  }

  const formatBytes = (bytes: number): string => {
    if (bytes === 0) return "0 B"
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  }

  const glassesName = defaultWearable || translate("glasses:title")
  const onGlasses = (count: number) => (glassesConnected && glassesGallery.known ? count.toString() : "—")
  const nothingToDelete = isLoadingStats || localPhotoCount + localVideoCount === 0

  return (
    // The page starts below the status bar and below the row of the floating Back button and the host's capsule,
    // so its text never runs under the clock or under a control. It reaches the bottom of the screen, and its
    // content keeps clear of the system's navigation bar itself. The page has nothing to type in, and on Android the keyboard-avoiding view
    // could otherwise end it above that bar.
    <Screen preset="fixed" safeAreaEdges={["top"]} className="px-0" KeyboardAvoidingViewProps={{enabled: false}}>
      <ScrollView
        showsVerticalScrollIndicator={false}
        style={{marginTop: GALLERY.capsule.top + GALLERY.capsule.height + theme.spacing.s2}}
        contentContainerStyle={[
          themed($content),
          {
            paddingTop: theme.spacing.s2,
            // The last row can be scrolled clear of the system's navigation bar or home indicator.
            paddingBottom: insets.bottom + theme.spacing.s6,
          },
        ]}>
        <Text weight="bold" text={translate("glasses:gallery")} style={themed($eyebrow)} />
        {/* The page's name for a screen reader and the routines is Gallery Settings, as its button in Gallery is. */}
        <Text
          weight="bold"
          text={translate("glasses:gallerySettingsTitle")}
          accessibilityLabel={translate("glasses:gallerySettings")}
          style={themed($title)}
        />

        <View style={$groups}>
          <SettingsGroup title={translate("glasses:gallerySettingsSync")}>
            <GalleryCameraRollSetting />
          </SettingsGroup>

          <SettingsGroup title={translate("glasses:gallerySettingsStorage")}>
            <View style={$stats}>
              <SettingsStat label={translate("glasses:photosOnPhone")} value={localPhotoCount.toString()} />
              <SettingsStat label={translate("glasses:videosOnPhone")} value={localVideoCount.toString()} />
              <SettingsStat
                label={translate("glasses:photosOnGlasses", {glassesName})}
                value={onGlasses(glassesGallery.photos)}
              />
              <SettingsStat
                label={translate("glasses:videosOnGlasses", {glassesName})}
                value={onGlasses(glassesGallery.videos)}
              />
              <SettingsStat label={translate("glasses:storageUsed")} value={formatBytes(totalStorageSize)} />
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={translate("glasses:deleteAllPhotos")}
              accessibilityState={{disabled: nothingToDelete}}
              disabled={nothingToDelete}
              onPress={handleDeleteAll}
              style={({pressed}) => [$deleteButton, (pressed || nothingToDelete) && $dimmed]}>
              <Text weight="semibold" text={translate("glasses:deleteAllPhotos")} style={themed($deleteText)} />
            </Pressable>
          </SettingsGroup>
        </View>
      </ScrollView>

      {/* Floating at the top left, on the line of the host's capsule. */}
      {!backInColumn && (
        <View
          style={[
            $back,
            {top: GALLERY.capsule.top - FLOATING_TOUCH_INSET, left: GALLERY.capsule.side - FLOATING_TOUCH_INSET},
          ]}>
          <FloatingRoundButton
            icon="chevron-left"
            onPress={() => goBack()}
            accessibilityLabel={translate("common:back")}
            testID="navigation.back"
          />
        </View>
      )}
    </Screen>
  )
}

const $content: ThemedStyle<ViewStyle> = ({spacing}) => ({
  paddingHorizontal: spacing.s6,
})

const $eyebrow: ThemedStyle<TextStyle> = ({colors}) => ({
  ...SETTINGS_LIST.heading,
  color: colors.primary,
  textTransform: "uppercase",
})

const $title: ThemedStyle<TextStyle> = ({colors}) => ({
  color: colors.text,
  fontSize: GALLERY.title.fontSize,
  lineHeight: GALLERY.title.lineHeight,
  marginTop: 2,
})

const $groups: ViewStyle = {
  marginTop: 20,
  gap: SETTINGS_LIST.groupGap,
}

// The facts sit closer together than the settings above them.
const $stats: ViewStyle = {
  gap: 12,
}

const $back: ViewStyle = {
  position: "absolute",
}

const $deleteButton: ViewStyle = {
  alignSelf: "flex-start",
  height: 36,
  justifyContent: "center",
}

const $dimmed: ViewStyle = {opacity: 0.4}

const $deleteText: ThemedStyle<TextStyle> = ({colors}) => ({
  ...SETTINGS_LIST.label,
  color: colors.destructive,
})
