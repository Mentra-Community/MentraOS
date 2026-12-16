/**
 * Main gallery screen component
 * Refactored to use gallerySyncService for background sync capability
 */

import {getModelCapabilities} from "@mentra/engine"
import {FlashList} from "@shopify/flash-list"
import {LinearGradient} from "expo-linear-gradient"
import {useFocusEffect} from "expo-router"
import {StatusBar} from "expo-status-bar"
import {useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type RefObject} from "react"
import {
  ActivityIndicator,
  Animated,
  BackHandler,
  FlatList,
  Platform,
  Pressable,
  TextStyle,
  TouchableOpacity,
  View,
  ViewStyle,
  useWindowDimensions,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native"
import * as RNFS from "@dr.pogodin/react-native-fs"
import {createShimmerPlaceholder} from "react-native-shimmer-placeholder"

import {createMediaViewerSnapshot, MediaViewer} from "@/components/glasses/Gallery/MediaViewer"
import {FLOATING_TOUCH_INSET, FloatingSurface} from "@/components/glasses/Gallery/FloatingControls"
import {justifyRows, type JustifiedRow} from "@/components/glasses/Gallery/galleryLayout"
import {
  createGalleryLoadCoordinator,
  type GalleryLoadOptions,
} from "@/components/glasses/Gallery/galleryLoadCoordinator"
import {GALLERY} from "@/components/glasses/Gallery/galleryMetrics"
import {PhotoImage} from "@/components/glasses/Gallery/PhotoImage"
import {ProgressRing} from "@/components/glasses/Gallery/ProgressRing"
import {validateGalleryFiles} from "@/components/glasses/Gallery/validateGalleryFiles"
import {Icon, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {useEngineSnapshot} from "@/hooks/useEngineSnapshot"
import {cameraPackageName} from "@/constants/miniapps"
import {useRegisterCapsule} from "@/stores/capsule"
import {useNavigationStore} from "@/stores/navigation"
import {isRTL, translate} from "@/i18n"
import {engine, MediaLibraryPermissions, SETTINGS, useSetting} from "@mentra/engine"
import type {MiniappChrome, MiniappChromeEvent} from "@mentra/engine/miniapp-view"
import {cameraRollExportCoordinator, localStorageService} from "@mentra/engine-host-internal"
import {spacing, ThemedStyle} from "@/theme"
import {PhotoInfo} from "@/types/asg"
import Share from "react-native-share"
import showAlert, {showBluetoothAlert} from "@/utils/AlertUtils"
import {logPermissionAlert} from "@/utils/permissionLog"
import {canShareGallerySelection, MAX_GALLERY_SHARE_ITEMS} from "@/utils/galleryShareLimits"
import {SettingsNavigationUtils} from "@/utils/SettingsNavigationUtils"
import {ENABLE_TEST_GALLERY_DATA, TEST_GALLERY_ITEMS} from "@/utils/testGalleryData"
import {useSaferAreaInsets} from "@/contexts/SaferAreaContext"

const ShimmerPlaceholder = createShimmerPlaceholder(LinearGradient)

// Gallery timing constants
const TIMING = {
  PROGRESS_RING_DISPLAY_MS: 3000, // How long to show completed/failed progress rings
  ALERT_DELAY_MS: 100, // Delay before showing alerts to allow UI to settle
} as const
// The shape of each picture as it loaded, by media name. The media's records carry no pixel size, so a tile starts
// in the camera's shape, and takes its picture's own the next time the wall is laid out. Kept for the app's run.
const loadedAspectRatios = new Map<string, number>()
const aspectRatioOf = (photo: PhotoInfo) => loadedAspectRatios.get(photo.name) ?? GALLERY.photoAspectRatio

/** Format video duration in milliseconds to m:ss display string */
function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${seconds.toString().padStart(2, "0")}`
}

interface GalleryItem {
  id: string
  type: "server" | "local" | "placeholder"
  index: number
  photo?: PhotoInfo
  isOnServer?: boolean
}

/** One item of the wall's list: a justified row of tiles. */
type WallRow = JustifiedRow<GalleryItem>

const getWallRowKey = (row: WallRow) => row.tiles[0].item.id

/** The capsule's action that opens Gallery Settings. */
const SETTINGS_ACTION = "settings"

/** Gallery, the camera's miniapp. `viewShotRef` is its screen's, for the switcher's picture of it. */
export function GalleryScreen({viewShotRef}: {viewShotRef: RefObject<ComponentRef<typeof View> | null>}) {
  const {push} = useNavigationStore.getState()
  const {theme, themed} = useAppTheme()
  const insets = useSaferAreaInsets()

  const {width: screenWidth, height: screenHeight} = useWindowDimensions()
  const [defaultWearable] = useSetting(SETTINGS.default_wearable.key)
  const features = getModelCapabilities(defaultWearable)
  const glassesConnected =
    useEngineSnapshot(engine.glasses.status, (onChange) => engine.glasses.onStatus(onChange)).state === "connected"

  const galleryStatus = useEngineSnapshot(engine.gallery.status, (onChange) => engine.gallery.onStatus(onChange))
  const syncState = galleryStatus.syncState
  const currentFile = galleryStatus.currentFile
  const currentFileProgress = galleryStatus.currentFileProgress
  const completedFiles = galleryStatus.completedFiles
  const totalFiles = galleryStatus.totalFiles
  const failedFiles = galleryStatus.failedFiles
  const processingFiles = useMemo(() => new Set(galleryStatus.processingFiles), [galleryStatus.processingFiles])
  const processedFiles = galleryStatus.processedFiles
  const syncQueue = galleryStatus.queue
  const glassesGalleryStatus = galleryStatus.glassesGallery

  // Permission state - no longer blocking, permission is requested lazily when saving
  const [_hasMediaLibraryPermission, setHasMediaLibraryPermission] = useState(false)

  // Data state
  const [downloadedPhotos, setDownloadedPhotos] = useState<PhotoInfo[]>([])
  const [selectedPhoto, setSelectedPhoto] = useState<PhotoInfo | null>(null)
  const [viewerPhotos, setViewerPhotos] = useState<PhotoInfo[]>([])
  const [viewerInitialIndex, setViewerInitialIndex] = useState(0)
  const galleryPhotosRef = useRef<GalleryItem[]>([])
  const galleryLoadCoordinator = useMemo(() => createGalleryLoadCoordinator(), [])

  // Photo sync states for UI (progress rings on thumbnails)
  const [photoSyncStates, setPhotoSyncStates] = useState<
    Map<
      string,
      {
        status: "pending" | "downloading" | "processing" | "completed" | "failed"
        progress: number
      }
    >
  >(new Map())

  // Selection mode state
  const [isSelectionMode, setIsSelectionMode] = useState(false)
  const [selectedPhotos, setSelectedPhotos] = useState<Set<string>>(new Set())

  // Initial loading state for first gallery load
  const [isInitialLoading, setIsInitialLoading] = useState(true)
  const [loadingPhotoCount, setLoadingPhotoCount] = useState(0)
  const [showLoadingPlaceholders, setShowLoadingPlaceholders] = useState(false)

  // Post-sync validation state
  const [isValidating, setIsValidating] = useState(false)
  const [validatingCount, setValidatingCount] = useState(0)

  // Animation for smooth transition from placeholders to photos
  const fadeAnim = useRef(new Animated.Value(1)).current

  // Render the island gallery sync's structured notices (it no longer shows its own
  // alerts). The host owns the alert text/buttons/i18n + the OS-settings deep-links.
  useEffect(() => {
    return engine.gallery.onNotice((notice) => {
      switch (notice.code) {
        case "glasses_disconnected":
          showAlert("Glasses Disconnected", "Please connect your glasses before syncing the gallery.", [{text: "OK"}])
          break
        case "insufficient_storage":
          showAlert(
            "Insufficient Storage",
            `Only ${notice.data?.freeSpaceMB ?? 0} MB free. Please free up at least 500 MB before syncing.`,
            [{text: "OK"}],
          )
          break
        case "wifi_initializing":
          showAlert("Please Wait", "Wi-Fi is initializing. Please wait a moment before trying to sync again.", [
            {text: "OK"},
          ])
          break
        case "wifi_off":
          showAlert(
            "Wi-Fi is disabled",
            "Please enable Wi-Fi to sync photos and videos from your glasses. Would you like to open Wi-Fi settings?",
            [
              // Cancel arms nothing — the island only arms the retry/cooldown via ack().
              {text: "Cancel", style: "cancel"},
              {
                text: "Open Settings",
                onPress: () => {
                  // Affirmative choice → let the island arm its WiFi auto-retry + cooldown,
                  // then navigate to OS settings (host-owned UI).
                  notice.ack?.()
                  void SettingsNavigationUtils.openWifiSettings()
                },
              },
            ],
            {cancelable: false},
          )
          break
        case "location_services_off":
          logPermissionAlert("location", notice.data?.systemAnswer, notice.code)
          showAlert(
            "Location Services Required",
            "Android requires Location Services to be enabled to connect to your glasses’ Wi-Fi hotspot. Would you like to enable them?",
            [
              {text: "Cancel", style: "cancel"},
              {text: "Enable", onPress: () => void SettingsNavigationUtils.showLocationServicesDialog()},
            ],
            {cancelable: false},
          )
          break
        case "local_network_permission_required":
          logPermissionAlert("local_network", notice.data?.systemAnswer, notice.code)
          showAlert(
            "Local Network Access Required",
            "Allow Local Network access to sync with your glasses. If you denied it before, turn it on in Settings, or cancel the sync.",
            [
              {text: "Cancel Sync", style: "cancel", onPress: () => void engine.gallery.cancel()},
              {text: "Open Settings", onPress: () => void SettingsNavigationUtils.openAppSettings()},
            ],
          )
          break
        case "camera_roll_permission_required":
          logPermissionAlert("photo_library", notice.data?.systemAnswer, notice.code)
          showAlert(
            "Camera Roll Access Required",
            "Automatic saving is enabled. Allow photo-library access, or turn automatic saving off in Gallery Settings before syncing.",
            [
              {text: "Cancel", style: "cancel"},
              {text: "Open Settings", onPress: () => void SettingsNavigationUtils.openAppSettings()},
            ],
          )
          break
        case "bluetooth_off":
          // Same copy the host's old pre-sync connectivity gate showed.
          logPermissionAlert("bluetooth", notice.data?.systemAnswer, notice.code)
          showBluetoothAlert(
            translate("pairing:connectionIssueTitle"),
            "Bluetooth is required to connect to glasses. Please enable Bluetooth and try again.",
          )
          break
        case "connect_to_glasses": {
          const ssid = (notice.data?.ssid as string) ?? ""
          const message =
            notice.data?.platform === "ios"
              ? translate("glasses:wifiJoinExplanationIos", {ssid})
              : translate("glasses:wifiJoinExplanationAndroid", {ssid})
          showAlert(translate("glasses:connectToGlassesTitle"), message, [
            {text: translate("common:ok"), onPress: () => notice.ack?.()},
          ])
          break
        }
      }
    })
  }, [])

  // DEBUG: Log state changes
  useEffect(() => {
    console.log("[GalleryScreen] 🔍 STATE CHANGE - isInitialLoading:", isInitialLoading)
  }, [isInitialLoading])

  useEffect(() => {
    console.log("[GalleryScreen] 🔍 STATE CHANGE - showLoadingPlaceholders:", showLoadingPlaceholders)
  }, [showLoadingPlaceholders])

  useEffect(() => {
    console.log("[GalleryScreen] 🔍 STATE CHANGE - loadingPhotoCount:", loadingPhotoCount)
  }, [loadingPhotoCount])

  useEffect(() => {
    console.log("[GalleryScreen] 🔍 STATE CHANGE - downloadedPhotos.length:", downloadedPhotos.length)
  }, [downloadedPhotos.length])

  // Load downloaded photos (validates files exist and cleans up stale entries)
  const performGalleryLoad = useCallback(async () => {
    const loadStartTime = Date.now()
    console.log("[GalleryScreen] ⏱️ LOAD START at", loadStartTime)
    try {
      // console.log("[GalleryScreen] 🔍 Loading downloaded photos from storage...")
      const downloadedFiles = await localStorageService.getDownloadedFiles()
      const metadataLoadTime = Date.now()
      console.log(
        "[GalleryScreen] ⏱️ METADATA LOADED at",
        metadataLoadTime,
        "- took",
        metadataLoadTime - loadStartTime,
        "ms",
      )

      const totalFromStorage = Object.keys(downloadedFiles).length
      console.log(`[GalleryScreen] 📦 Found ${totalFromStorage} files in storage metadata`)

      // Set count immediately for placeholder display (FAST - no file validation yet)
      setLoadingPhotoCount(totalFromStorage)
      console.log("[GalleryScreen] ⏱️ SET loadingPhotoCount to", totalFromStorage)

      // Show validating status only for newly downloaded photos from this sync session
      // Use completedFiles from sync store (photos downloaded this session) instead of total gallery count
      if (completedFiles > 0) {
        setIsValidating(true)
        setValidatingCount(completedFiles)
        console.log(`[GalleryScreen] 🔄 Validating ${completedFiles} newly downloaded pictures`)
      }

      const validPhotoInfos: PhotoInfo[] = []
      const staleFileNames: string[] = []

      // Check all files with bounded concurrency. Scheduling thousands of native
      // exists/stat calls together overwhelms the Android bridge on large galleries.
      // Returns one of three states per entry:
      //   "ok"           — keep the metadata, file is present and non-empty
      //   "stale"        — drop the metadata (file missing OR zero-byte)
      //   "unknown"      — keep the metadata (transient stat error; don't lose entries)
      // Zero-byte files also flag for disk unlink so they don't accumulate.
      const validationResults = await validateGalleryFiles(Object.entries(downloadedFiles))

      // Process results
      const filesToUnlink: string[] = []
      for (const result of validationResults) {
        if (result.status === "ok" || result.status === "unknown") {
          validPhotoInfos.push(localStorageService.convertToPhotoInfo(result.file))
        } else {
          console.log(`[GalleryScreen] Cleaning up stale entry for missing file: ${result.name}`)
          staleFileNames.push(result.name)
          if (result.shouldUnlink) {
            filesToUnlink.push(result.file.filePath)
          }
        }
      }

      // Preserve stale metadata for path recovery/support instead of deleting the only record.
      for (const fileName of staleFileNames) {
        await localStorageService.quarantineDownloadedFile(fileName, "local media missing or empty during gallery load")
      }

      // Also unlink zero-byte files from disk so they don't accumulate.
      for (const path of filesToUnlink) {
        try {
          await RNFS.unlink(path)
        } catch (unlinkError) {
          console.warn(`[GalleryScreen] Failed to unlink zero-byte file ${path}:`, unlinkError)
        }
      }

      if (staleFileNames.length > 0) {
        console.log(`[GalleryScreen] Cleaned up ${staleFileNames.length} stale photo entries`)
      }

      const validationCompleteTime = Date.now()
      console.log(
        "[GalleryScreen] ⏱️ VALIDATION COMPLETE at",
        validationCompleteTime,
        "- took",
        validationCompleteTime - loadStartTime,
        "ms",
      )
      console.log(`[GalleryScreen] ✅ Loaded ${validPhotoInfos.length} valid photos`)

      // Add test data in development mode
      if (ENABLE_TEST_GALLERY_DATA) {
        console.log(`[GalleryScreen] 🧪 Adding ${TEST_GALLERY_ITEMS.length} test items for development`)
        const allPhotos = [...TEST_GALLERY_ITEMS, ...validPhotoInfos]
        setDownloadedPhotos(allPhotos)
      } else {
        setDownloadedPhotos(validPhotoInfos)
      }

      const finalTime = Date.now()
      console.log("[GalleryScreen] ⏱️ LOAD COMPLETE at", finalTime, "- TOTAL TIME:", finalTime - loadStartTime, "ms")

      // Clear validation state
      setIsValidating(false)
      setValidatingCount(0)
    } catch (err) {
      console.error("Error loading downloaded photos:", err)
      // Clear validation state on error too
      setIsValidating(false)
      setValidatingCount(0)
    }
  }, [completedFiles])

  // Mount and focus can share their lifecycle scan. Calls after a storage mutation
  // (sync completion or deletion) queue one fresh pass if a scan is already active.
  const loadDownloadedPhotos = useCallback(
    (options?: GalleryLoadOptions) => galleryLoadCoordinator.run(performGalleryLoad, options),
    [galleryLoadCoordinator, performGalleryLoad],
  )

  // Initialize pending status for all files when sync starts
  useEffect(() => {
    if (syncState === "syncing" && syncQueue.length > 0) {
      // On first render of syncing state, initialize all files as pending
      setPhotoSyncStates((prev) => {
        // Only initialize if we don't have states yet (avoid overwriting progress)
        if (prev.size === 0) {
          const initialStates = new Map()
          syncQueue.forEach((file) => {
            initialStates.set(file.name, {
              status: "pending" as const,
              progress: 0,
            })
          })
          console.log(`[GalleryScreen] Initialized ${syncQueue.length} files as pending`)
          return initialStates
        }
        return prev
      })
    }
  }, [syncState, syncQueue])

  // Update photo sync states based on store state
  useEffect(() => {
    if (syncState !== "syncing") {
      // Clear photo sync states when not syncing (after a delay to show completion)
      // But only if processing queue is also empty
      if (syncState === "complete" || syncState === "cancelled" || syncState === "error") {
        setTimeout(() => {
          setPhotoSyncStates(new Map())
        }, TIMING.PROGRESS_RING_DISPLAY_MS)
      }
      return
    }

    setPhotoSyncStates((prev) => {
      const newStates = new Map(prev)

      // Update current downloading file
      if (currentFile) {
        if (currentFileProgress >= 100) {
          // Download done — will transition to processing via processingFiles
          newStates.delete(currentFile)
        } else {
          newStates.set(currentFile, {
            status: "downloading",
            progress: currentFileProgress,
          })
        }
      }

      // Remove completed files (fully processed)
      for (let i = 0; i < completedFiles; i++) {
        const completedFileName = syncQueue[i]?.name
        if (completedFileName && !processingFiles.has(completedFileName)) {
          newStates.delete(completedFileName)
        }
      }

      // Mark files currently being processed
      for (const processingFileName of processingFiles) {
        // Don't overwrite download state (it's still downloading)
        if (processingFileName !== currentFile) {
          newStates.set(processingFileName, {
            status: "processing",
            progress: 0,
          })
        }
      }

      // Mark failed files
      for (const failedFileName of failedFiles) {
        newStates.set(failedFileName, {
          status: "failed",
          progress: 0,
        })
      }

      return newStates
    })
  }, [syncState, currentFile, currentFileProgress, completedFiles, failedFiles, processingFiles, syncQueue])

  // Reload photos when sync completes to populate downloadedPhotos state
  // This ensures all photos (old + new) are visible in the gallery
  useEffect(() => {
    if (syncState === "complete") {
      console.log("[GalleryScreen] 🔄 Sync complete - reloading all photos from storage")
      loadDownloadedPhotos()
    }
  }, [syncState, loadDownloadedPhotos])

  // Exit selection mode
  // Memoized for stable reference in other callbacks
  const exitSelectionMode = useCallback(() => {
    setIsSelectionMode(false)
    setSelectedPhotos(new Set())
  }, [])

  // Toggle photo selection
  // Memoized for stable reference in handlePhotoPress
  const togglePhotoSelection = useCallback(
    (photoName: string) => {
      setSelectedPhotos((prev) => {
        const newSet = new Set(prev)
        if (newSet.has(photoName)) {
          newSet.delete(photoName)
          // Exit selection mode if no photos are selected
          if (newSet.size === 0) {
            setTimeout(() => exitSelectionMode(), 0)
          }
        } else {
          newSet.add(photoName)
        }
        return newSet
      })
    },
    [exitSelectionMode],
  )

  // Enter selection mode
  // Memoized for stable reference in renderPhotoItem
  const enterSelectionMode = useCallback((photoName: string) => {
    setIsSelectionMode(true)
    setSelectedPhotos(new Set([photoName]))
  }, [])

  // Handle photo selection - direct open (no fancy transition)
  // Memoized for stable reference to prevent FlatList re-renders
  const handlePhotoPress = useCallback(
    (item: GalleryItem) => {
      if (!item.photo) return

      // If in selection mode, toggle selection
      if (isSelectionMode) {
        togglePhotoSelection(item.photo.name)
        return
      }

      // Prevent opening photos that are currently being downloaded (but allow completed ones)
      const itemSyncState = photoSyncStates.get(item.photo.name)
      if (itemSyncState && (itemSyncState.status === "downloading" || itemSyncState.status === "pending")) {
        console.log(`[GalleryScreen] Photo ${item.photo.name} is being synced, preventing open`)
        return
      }

      if (item.photo.is_video && item.isOnServer) {
        showAlert("Video Not Downloaded", "Please sync this video to your device to watch it", [
          {text: translate("common:ok")},
        ])
        return
      }

      // Open MediaViewer directly (no floating transition)
      // Snapshot the list so background gallery polling does not continually
      // rebuild and re-render full-resolution viewer items.
      const snapshot = createMediaViewerSnapshot(
        galleryPhotosRef.current.map((galleryItem) => galleryItem.photo),
        item.photo.name,
        (photo) => {
          const status = photoSyncStates.get(photo.name)?.status
          return !!photo.filePath && status !== "downloading" && status !== "pending"
        },
      )
      if (!snapshot) {
        console.warn(`[GalleryScreen] Ignoring stale media selection: ${item.photo.name}`)
        return
      }
      setViewerPhotos(snapshot.photos)
      setViewerInitialIndex(snapshot.initialIndex)
      setSelectedPhoto(item.photo)
    },
    [isSelectionMode, photoSyncStates, togglePhotoSelection],
  )

  // Handle photo sharing — copies to cache dir for Android FileProvider compatibility
  const handleSharePhoto = useCallback(async (photo: PhotoInfo) => {
    if (!photo) {
      console.error("No photo provided to share")
      return
    }

    try {
      // Resolve the local file path
      let filePath = ""
      if (photo.filePath) {
        filePath = photo.filePath.startsWith("file://") ? photo.filePath.replace("file://", "") : photo.filePath
      } else if (photo.download?.startsWith("file://")) {
        filePath = photo.download.replace("file://", "")
      }

      if (!filePath) {
        const mediaType = photo.is_video ? "video" : "photo"
        showAlert("Info", `Please sync this ${mediaType} first to share it`, [{text: translate("common:ok")}])
        return
      }

      // Verify file exists
      const exists = await RNFS.exists(filePath)
      if (!exists) {
        showAlert("Error", "File not found. It may have been deleted.", [{text: translate("common:ok")}])
        return
      }

      // Copy to cache dir so react-native-share's FileProvider can access it
      // (files in DocumentDirectoryPath aren't exposed by RNShareFileProvider)
      const cacheDir = `${RNFS.CachesDirectoryPath}/share`
      await RNFS.mkdir(cacheDir)
      const basename = filePath.split("/").pop() || photo.name
      const cachePath = `${cacheDir}/${basename}`
      // Remove stale cache copy if it exists from a previous share
      await RNFS.unlink(cachePath).catch(() => {})
      await RNFS.copyFile(filePath, cachePath)

      const mimeType = photo.mime_type || (photo.is_video ? "video/mp4" : "image/jpeg")

      await Share.open({
        url: `file://${cachePath}`,
        type: mimeType,
        filename: photo.name,
      })

      // Clean up cache copy after share sheet closes
      RNFS.unlink(cachePath).catch(() => {})
    } catch (error: any) {
      // react-native-share throws when user dismisses the share sheet — that's normal
      if (error?.message?.includes("User did not share")) {
        return
      }
      console.error("Error sharing photo:", error)
      showAlert("Error", "Failed to share. Please try again.", [{text: translate("common:ok")}])
    }
  }, [])

  const handleCloseMediaViewer = useCallback(() => {
    setSelectedPhoto(null)
  }, [])

  // Handle sync button press - delegate to the island gallery service.
  const handleSyncPress = async () => {
    if (galleryStatus.isSyncing || galleryStatus.isStarting) {
      console.log("[GalleryScreen] Already syncing, ignoring press")
      return
    }

    // Check if glasses are connected before starting sync
    if (!glassesConnected) {
      showAlert("Glasses Disconnected", "Please connect your glasses before syncing the gallery.", [{text: "OK"}])
      return
    }

    // Connectivity preconditions (BT adapter, Android location) live in the island
    // sync pre-flight now — it emits structured notices that the onNotice handler
    // above renders as alerts.
    void engine.gallery.sync()
  }

  // Handle deletion of selected photos
  const handleDeleteSelectedPhotos = async () => {
    if (selectedPhotos.size === 0) return

    const selectedCount = selectedPhotos.size
    const itemText = selectedCount === 1 ? "item" : "items"
    const notExportedCount = await cameraRollExportCoordinator.countNotExported(Array.from(selectedPhotos))
    const exportWarning =
      notExportedCount > 0
        ? ` ${notExportedCount} ${
            notExportedCount === 1 ? "item has" : "items have"
          } not been confirmed in your camera roll and may be permanently lost.`
        : " Copies already saved to your camera roll will not be affected."

    showAlert(
      "Delete selected items?",
      `Are you sure you want to delete ${selectedCount} ${itemText}?${exportWarning}`,
      [
        {text: translate("common:cancel"), style: "cancel"},
        {
          text: translate("common:delete"),
          style: "destructive",
          onPress: async () => {
            try {
              const photosToDelete = Array.from(selectedPhotos)

              // All photos in gallery screen are local (downloaded) photos
              // Server photos are only shown during sync
              const localPhotos = photosToDelete

              let deleteErrors: string[] = []
              const deletedPhotoNames: string[] = []

              // Delete local photos
              if (localPhotos.length > 0) {
                for (const photoName of localPhotos) {
                  try {
                    const deleted = await cameraRollExportCoordinator.deleteLocalMedia(photoName)
                    if (deleted) {
                      deletedPhotoNames.push(photoName)
                    } else {
                      deleteErrors.push(`Failed to delete ${photoName} from local storage`)
                    }
                  } catch (err) {
                    console.error(`Error deleting local photo ${photoName}:`, err)
                    deleteErrors.push(`Failed to delete ${photoName} from local storage`)
                  }
                }
                console.log(`[GalleryScreen] Deleted ${localPhotos.length} photos from local storage`)
              }

              if (deletedPhotoNames.length > 0) {
                setDownloadedPhotos((prev) => prev.filter((photo) => !deletedPhotoNames.includes(photo.name)))
                engine.gallery.removeFilesFromQueue(deletedPhotoNames)
              }

              // Refresh gallery
              await loadDownloadedPhotos()

              // Exit selection mode
              exitSelectionMode()

              if (deleteErrors.length > 0) {
                showAlert("Partial Success", deleteErrors.join(". "), [{text: translate("common:ok")}])
              } else {
                showAlert("Success", `${selectedCount} ${itemText} deleted successfully!`, [
                  {text: translate("common:ok")},
                ])
              }
            } catch (err) {
              console.error("Error deleting photos:", err)
              showAlert("Error", "Failed to delete photos", [{text: translate("common:ok")}])
            }
          },
        },
      ],
    )
  }

  // Handle sharing multiple selected photos/videos
  const handleShareSelectedPhotos = async () => {
    if (selectedPhotos.size === 0) return
    if (!canShareGallerySelection(selectedPhotos.size)) {
      showAlert(
        "Share Limit",
        `You can share up to ${MAX_GALLERY_SHARE_ITEMS} items at a time. You currently have ${selectedPhotos.size} selected.`,
        [{text: translate("common:ok")}],
      )
      return
    }

    try {
      const photosToShare = allPhotos.filter((p) => p.photo && selectedPhotos.has(p.photo.name)).map((p) => p.photo!)

      const cacheDir = `${RNFS.CachesDirectoryPath}/share`
      await RNFS.mkdir(cacheDir)

      // Track resolved file paths to avoid duplicating the same physical file
      const seenFilePaths = new Set<string>()
      const shareUrls: string[] = []

      for (const photo of photosToShare) {
        let filePath = ""
        if (photo.filePath) {
          filePath = photo.filePath.startsWith("file://") ? photo.filePath.slice("file://".length) : photo.filePath
        } else if (photo.download?.startsWith("file://")) {
          filePath = photo.download.slice("file://".length)
        }

        if (!filePath) {
          console.warn(`[GalleryShare] Skipping ${photo.name}: no local file path`)
          continue
        }

        // Skip duplicate file paths — prevents sharing the same physical file N times
        if (seenFilePaths.has(filePath)) {
          console.warn(`[GalleryShare] Skipping ${photo.name}: duplicate filePath ${filePath}`)
          continue
        }
        seenFilePaths.add(filePath)

        const exists = await RNFS.exists(filePath)
        if (!exists) {
          console.warn(`[GalleryShare] Skipping ${photo.name}: file not found at ${filePath}`)
          continue
        }

        // Use the photo's unique name (not the basename of filePath) as the cache filename.
        // For v2 capture-aware photos every filePath ends with the same leaf (e.g. "base.jpg.processed.jpg"),
        // so basing the cache name on filePath.split("/").pop() would make every cache file appear
        // identical to the receiving app even though they have different content.
        // Prefix with a zero-padded index so two photos whose names sanitize to the same string
        // (e.g. "My Photo!" and "My Photo?") don't collide in the cache directory.
        const ext = filePath.includes(".") ? filePath.slice(filePath.lastIndexOf(".")) : ""
        const safeName = photo.name.replace(/[^a-zA-Z0-9_.-]/g, "_")
        const cacheIndex = String(shareUrls.length + 1).padStart(3, "0")
        const cachePath = `${cacheDir}/${cacheIndex}-${safeName}${ext}`

        console.log(`[GalleryShare] Copying ${photo.name}: ${filePath} → ${cachePath}`)
        await RNFS.unlink(cachePath).catch(() => {})
        await RNFS.copyFile(filePath, cachePath)
        shareUrls.push(`file://${cachePath}`)
      }

      if (shareUrls.length === 0) {
        showAlert("Info", "No files available to share. Please sync first.", [{text: translate("common:ok")}])
        return
      }

      console.log(`[GalleryShare] Sharing ${shareUrls.length} file(s)`)

      // Determine a shared MIME type so Android ACTION_SEND_MULTIPLE works correctly.
      // Mixed image+video → "*/*"; all images → "image/*"; all videos → "video/*".
      const hasVideo = photosToShare.some((p) => p.is_video)
      const hasPhoto = photosToShare.some((p) => !p.is_video)
      const mimeType = hasVideo && hasPhoto ? "*/*" : hasVideo ? "video/*" : "image/*"

      await Share.open({urls: shareUrls, type: mimeType})

      // Clean up cache copies
      for (const url of shareUrls) {
        RNFS.unlink(url.replace("file://", "")).catch(() => {})
      }
    } catch (error: any) {
      if (error?.message?.includes("User did not share")) return
      console.error("Error sharing selected photos:", error)
      showAlert("Error", "Failed to share. Please try again.", [{text: translate("common:ok")}])
    }
  }

  // Initial mount - load gallery data
  useEffect(() => {
    const mountTime = Date.now()
    console.log("[GalleryScreen] ⏱️ COMPONENT MOUNTED at", mountTime)
    console.log("[GalleryScreen] Component mounted - initializing gallery")

    // Check permission status in background (for state tracking, not blocking)
    MediaLibraryPermissions.checkPermission().then((hasPermission) => {
      setHasMediaLibraryPermission(hasPermission)
      console.log("[GalleryScreen] Media library permission status:", hasPermission)
    })

    // Initialize gallery immediately - no permission blocking
    // Only show placeholders if loading takes > 150ms (avoid flicker for cached photos)
    console.log("[GalleryScreen] ⏱️ SET isInitialLoading = true")
    setIsInitialLoading(true)

    console.log("[GalleryScreen] ⏱️ SET TIMEOUT for placeholders (150ms)")
    const placeholderTimeout = setTimeout(() => {
      console.log("[GalleryScreen] ⏱️ TIMEOUT FIRED - SET showLoadingPlaceholders = true")
      setShowLoadingPlaceholders(true)
    }, 150) // Delay showing placeholders by 150ms

    loadDownloadedPhotos({refreshAfterCurrent: false}).finally(() => {
      const completeTime = Date.now()
      console.log(
        "[GalleryScreen] ⏱️ FINALLY BLOCK at",
        completeTime,
        "- elapsed since mount:",
        completeTime - mountTime,
        "ms",
      )
      console.log("[GalleryScreen] ⏱️ CLEARING timeout")
      clearTimeout(placeholderTimeout)
      console.log("[GalleryScreen] ⏱️ SET showLoadingPlaceholders = false")
      setShowLoadingPlaceholders(false)
      console.log("[GalleryScreen] ⏱️ SET isInitialLoading = false")
      setIsInitialLoading(false)
      console.log("[GalleryScreen] Initial gallery load complete")
    })

    // Only query glasses if we have glasses info (meaning glasses are connected) AND glasses have gallery capability
    if (glassesConnected && features?.hasCamera) {
      console.log("[GalleryScreen] Glasses connected with gallery capability - querying gallery status")
      void engine.gallery.refreshStatus()
    }

    // Note: Sync service is initialized globally in GallerySyncEffect
  }, [])

  // Reset gallery state when glasses disconnect
  useEffect(() => {
    if (!glassesConnected) {
      console.log("[GalleryScreen] Glasses disconnected - clearing gallery state")
      engine.gallery.clearGlassesGalleryStatus()
    }
  }, [glassesConnected])

  // Refresh downloaded photos when screen comes into focus
  useFocusEffect(
    useCallback(() => {
      console.log("[GalleryScreen] Screen focused - refreshing downloaded photos")
      loadDownloadedPhotos({refreshAfterCurrent: false})
    }, []),
  )

  // Handle back button
  useFocusEffect(
    useCallback(() => {
      const onBackPress = () => {
        if (isSelectionMode) {
          exitSelectionMode()
          return true
        }
        // Handle modal viewer dismissal
        if (selectedPhoto) {
          setSelectedPhoto(null)
          return true
        }
        return false
      }

      const subscription = BackHandler.addEventListener("hardwareBackPress", onBackPress)
      return () => subscription.remove()
    }, [selectedPhoto, isSelectionMode, exitSelectionMode]),
  )

  // Combine syncing photos with downloaded photos
  const allPhotos = useMemo(() => {
    console.log("[GalleryScreen] 🖼️ Computing allPhotos display list...")
    console.log(`[GalleryScreen] 📊 Input state:`)
    console.log(`[GalleryScreen]   - syncQueue.length: ${syncQueue.length}`)
    console.log(`[GalleryScreen]   - downloadedPhotos.length: ${downloadedPhotos.length}`)
    console.log(`[GalleryScreen]   - syncState: ${syncState}`)

    const items: GalleryItem[] = []

    // Show photos from the sync queue in chronological order (newest first for UX)
    // Files download in chronological order (oldest first), but we re-sort for display
    // Keep showing queue even when state transitions to idle after sync
    if (syncQueue.length > 0) {
      console.log(`[GalleryScreen] 📋 syncQueue contains:`)
      syncQueue.forEach((photo, idx) => {
        console.log(`[GalleryScreen]   ${idx + 1}. ${photo.name} (filePath: ${photo.filePath ? "✅" : "❌"})`)
      })

      const sortedQueue = [...syncQueue].sort((a, b) => {
        const aTime = typeof a.modified === "string" ? new Date(a.modified).getTime() : a.modified || 0
        const bTime = typeof b.modified === "string" ? new Date(b.modified).getTime() : b.modified || 0
        return bTime - aTime // Newest first
      })

      sortedQueue.forEach((photo, i) => {
        items.push({
          id: `sync-${photo.name}`,
          type: "server",
          index: i,
          photo,
          // File is only on server if it hasn't been downloaded yet (no filePath)
          isOnServer: !photo.filePath,
        })
      })
      // console.log(`[GalleryScreen] ➕ Added ${sortedQueue.length} items from syncQueue`)
    }

    // Downloaded photos (exclude any that are in the sync queue or are AVIF artifacts)
    const syncQueueNames = new Set(syncQueue.map((p) => p.name))
    // console.log(
    //   `[GalleryScreen] 🚫 Will exclude these names from downloadedPhotos: ${Array.from(syncQueueNames).join(", ")}`,
    // )

    const isAvifArtifact = (name: string) => {
      // Filter out AVIF transfer artifacts by pattern
      return (
        name.match(/^I\d+$/) || // "I" + digits
        name.match(/^ble_\d+$/) || // "ble_" + digits
        name.match(/^\d+$/) || // Pure digits
        name.endsWith(".avif") ||
        name.endsWith(".avifs")
      )
    }

    // console.log(`[GalleryScreen] 📥 Processing downloadedPhotos:`)
    // const filteredBeforeAvif = downloadedPhotos.filter(p => !syncQueueNames.has(p.name))
    // console.log(`[GalleryScreen]   - After removing syncQueue duplicates: ${filteredBeforeAvif.length}`)
    // filteredBeforeAvif.forEach((photo, idx) => {
    //   const isAvif = isAvifArtifact(photo.name)
    //   console.log(`[GalleryScreen]     ${idx + 1}. ${photo.name}${isAvif ? " (AVIF - will be filtered)" : ""}`)
    // })

    const downloadedOnly = downloadedPhotos
      .filter((p) => !syncQueueNames.has(p.name) && !isAvifArtifact(p.name))
      .sort((a, b) => {
        const aTime = typeof a.modified === "string" ? new Date(a.modified).getTime() : a.modified
        const bTime = typeof b.modified === "string" ? new Date(b.modified).getTime() : b.modified
        return bTime - aTime
      })

    // console.log(`[GalleryScreen]   - After AVIF filtering: ${downloadedOnly.length}`)

    downloadedOnly.forEach((photo, i) => {
      items.push({
        id: `local-${photo.name}`,
        type: "local",
        index: (syncState === "syncing" ? syncQueue.length : 0) + i,
        photo,
        isOnServer: false,
      })
    })
    // console.log(`[GalleryScreen] ➕ Added ${downloadedOnly.length} items from downloadedPhotos`)

    // console.log(`[GalleryScreen] ✅ Final allPhotos list: ${items.length} items`)
    // items.forEach((item, idx) => {
    //   console.log(`[GalleryScreen]   ${idx + 1}. ${item.photo?.name} (type: ${item.type})`)
    // })

    return items
  }, [syncState, syncQueue, downloadedPhotos])
  galleryPhotosRef.current = allPhotos

  // Create placeholder items during initial load (only if loading is taking a while)
  const placeholderItems = useMemo(() => {
    // Don't show placeholders if we already have photos from syncQueue
    if (!showLoadingPlaceholders || loadingPhotoCount === 0 || allPhotos.length > 0) return []

    // Create placeholder items matching expected photo count
    return Array.from({length: loadingPhotoCount}, (_, i) => ({
      id: `placeholder-${i}`,
      type: "placeholder" as const,
      index: i,
      photo: undefined,
      isOnServer: false,
    }))
  }, [showLoadingPlaceholders, loadingPhotoCount, allPhotos.length])

  // Use placeholders during initial load, otherwise use real photos
  // Only show placeholders if allPhotos is truly empty (no syncQueue photos)
  const displayItems =
    showLoadingPlaceholders && placeholderItems.length > 0 && allPhotos.length === 0 ? placeholderItems : allPhotos

  // DEBUG: Log what we're displaying
  useEffect(() => {
    console.log("[GalleryScreen] 🎨 RENDER displayItems:", {
      showLoadingPlaceholders,
      placeholderItemsCount: placeholderItems.length,
      allPhotosCount: allPhotos.length,
      displayItemsCount: displayItems.length,
      usingPlaceholders: showLoadingPlaceholders && placeholderItems.length > 0,
    })
  }, [displayItems.length, showLoadingPlaceholders, placeholderItems.length, allPhotos.length])

  // Animate transition from placeholders to photos
  const wasShowingPlaceholders = useRef(false)
  useEffect(() => {
    const isShowingPlaceholders = showLoadingPlaceholders && placeholderItems.length > 0

    // Detect transition from placeholders to real photos
    if (wasShowingPlaceholders.current && !isShowingPlaceholders && allPhotos.length > 0) {
      console.log("[GalleryScreen] 🎬 Animating fade-in from placeholders to photos")
      // The wall stays visible: fading it in from nothing blanked the whole screen, header included, for a frame.
      // Fade in over 300ms
      Animated.timing(fadeAnim, {
        toValue: 1,
        duration: 300,
        useNativeDriver: true,
      }).start()
    }

    wasShowingPlaceholders.current = isShowingPlaceholders
  }, [showLoadingPlaceholders, placeholderItems.length, allPhotos.length, fadeAnim])

  // Viewability tracking - DISABLED for performance
  // onViewableItemsChanged callbacks block touch input when scroll stops (~0.5s delay)
  // FlatList calculates viewable items even if callback is empty, blocking main thread
  // We don't need this for current functionality, so commenting out entirely
  //
  // const onViewableItemsChanged = useRef(({viewableItems: _viewableItems}: {viewableItems: ViewToken[]}) => {
  //   // Could be used for lazy loading thumbnails in the future
  // }).current
  //
  // const viewabilityConfig = useRef({
  //   itemVisiblePercentThreshold: 10,
  //   minimumViewTime: 100,
  // }).current

  // NOTE: getItemLayout is intentionally REMOVED for multi-column grids
  // While it provides performance benefits, it causes critical scroll bugs at edges:
  // - Scroll gets stuck at bottom when trying to scroll back up
  // - Last row calculation errors when row isn't fully filled
  // - React Native's FlatList has known issues with getItemLayout + numColumns > 1
  //
  // Without getItemLayout, FlatList measures items dynamically, which is:
  // - Slightly slower initial render
  // - But MUCH more reliable for edge scrolling
  // - Handles partial last rows correctly
  // - No scroll position miscalculations
  //
  // The performance trade-off is acceptable for correct scrolling behavior.

  // UI state
  const isLoading =
    syncState === "connecting_wifi" ||
    syncState === "requesting_hotspot" ||
    syncState === "preparing" ||
    isInitialLoading
  const isSyncing = syncState === "syncing"

  const shouldShowSyncButton =
    glassesGalleryStatus.hasContent || galleryStatus.isSyncing || syncState === "complete" || syncState === "error"

  // The Sync button is the card it has always been: the width of the screen less its margins, well above the
  // bottom edge. The wall ends with the room it takes, whatever its height is at the moment.
  const syncButtonBottom = insets.bottom + spacing.s12
  const [syncButtonHeight, setSyncButtonHeight] = useState<number>(GALLERY.syncButton.height)

  const renderStatusBar = () => {
    if (!shouldShowSyncButton) return null
    // While the first load is still on its spinner, the card waits for the wall: shown at once, it was all of the
    // screen there was for a moment, ahead of the photos it belongs under.
    if (isInitialLoading && !showLoadingPlaceholders && displayItems.length === 0) return null
    // While photos are being selected the offer to sync steps aside, so it never covers a tile's selection mark. A
    // sync that is running stays in view.
    if (isSelectionMode && syncState === "idle") return null

    // What the idle pill offers, as its text and as its name: the icon beside the text is not part of the name.
    const syncOffer = `Sync ${glassesGalleryStatus.total} ${
      glassesGalleryStatus.photos > 0 && glassesGalleryStatus.videos > 0
        ? glassesGalleryStatus.total === 1
          ? "item"
          : "items"
        : glassesGalleryStatus.photos > 0
          ? glassesGalleryStatus.photos === 1
            ? "photo"
            : "photos"
          : glassesGalleryStatus.videos === 1
            ? "video"
            : "videos"
    }`

    const statusContent = () => {
      switch (syncState) {
        case "idle":
          if (!glassesGalleryStatus.hasContent) return null
          return (
            <View style={themed($syncButtonRow)}>
              <Icon name="download" size={20} color={theme.colors.text} containerStyle={{marginRight: spacing.s2}} />
              <Text style={themed($syncButtonText)}>{syncOffer}</Text>
            </View>
          )

        case "requesting_hotspot":
          return (
            <View style={themed($syncButtonRow)}>
              <ActivityIndicator size="small" color={theme.colors.foreground} style={{marginRight: spacing.s2}} />
              <Text style={themed($syncButtonText)}>Starting connection...</Text>
            </View>
          )

        case "connecting_wifi":
          return (
            <View style={themed($syncButtonRow)}>
              <ActivityIndicator size="small" color={theme.colors.foreground} style={{marginRight: spacing.s2}} />
              <Text style={themed($syncButtonText)}>Connecting...</Text>
            </View>
          )

        case "preparing":
        case "syncing":
          if (syncState === "preparing" || totalFiles === 0) {
            return (
              <View style={themed($syncButtonRow)}>
                <ActivityIndicator size="small" color={theme.colors.foreground} style={{marginRight: spacing.s2}} />
                <Text style={themed($syncButtonText)} tx="glasses:preparingGallerySync" />
              </View>
            )
          }
          // Show processing status when all downloads are done but processing is still running
          if (completedFiles >= totalFiles && processingFiles.size > 0) {
            const totalToProcess = processedFiles + processingFiles.size
            return (
              <>
                <Text style={themed($syncButtonText)}>
                  Processing {processedFiles + 1} of {totalToProcess} items
                </Text>
                <View style={themed($syncButtonProgressBar)}>
                  <View
                    style={[
                      themed($syncButtonProgressFill),
                      {
                        width: `${Math.round((processedFiles / totalToProcess) * 100)}%`,
                      },
                    ]}
                  />
                </View>
              </>
            )
          }
          return (
            <>
              <Text style={themed($syncButtonText)}>
                Syncing {Math.min(completedFiles + 1, totalFiles)} of {totalFiles} items
              </Text>
              <View style={themed($syncButtonProgressBar)}>
                <View
                  style={[
                    themed($syncButtonProgressFill),
                    {
                      width: `${Math.round(((completedFiles + currentFileProgress / 100) / totalFiles) * 100)}%`,
                    },
                  ]}
                />
              </View>
            </>
          )

        case "complete":
          // Show validating status for newly downloaded photos
          if (isValidating && validatingCount > 0) {
            return (
              <View style={themed($syncButtonRow)}>
                <ActivityIndicator size="small" color={theme.colors.foreground} style={{marginRight: spacing.s2}} />
                <Text style={themed($syncButtonText)}>
                  Validating {validatingCount} {validatingCount === 1 ? "picture" : "pictures"}...
                </Text>
              </View>
            )
          }
          return (
            <View style={themed($syncButtonRow)}>
              <Text style={themed($syncButtonText)}>Sync complete!</Text>
            </View>
          )

        case "error":
          return (
            <View style={themed($syncButtonRow)}>
              <Text style={themed($syncButtonText)}>Sync failed - tap to retry</Text>
            </View>
          )

        default:
          return null
      }
    }

    const isTappable = syncState === "idle" || syncState === "error"

    return (
      <TouchableOpacity
        testID="gallery.syncControl"
        style={[themed($syncButtonFixed), {bottom: syncButtonBottom}]}
        onLayout={(event) => setSyncButtonHeight(event.nativeEvent.layout.height)}
        onPress={isTappable ? handleSyncPress : undefined}
        activeOpacity={isTappable ? 0.8 : 1}
        disabled={!isTappable}
        accessibilityLabel={syncState === "idle" && glassesGalleryStatus.hasContent ? syncOffer : undefined}>
        <View style={themed($syncButtonContent)}>{statusContent()}</View>
      </TouchableOpacity>
    )
  }

  // A picture reports its own shape once it has loaded. The shape is kept for the next time the wall is laid out
  // (when its media change, or Gallery is opened again): rows already on screen are not moved under the finger.
  const handleDimensions = useCallback((photo: PhotoInfo, width: number, height: number) => {
    if (width > 0 && height > 0) loadedAspectRatios.set(photo.name, width / height)
  }, [])

  // While a sync is being prepared there is nothing to list yet: the wall shows a placeholder for each item the
  // glasses reported, so the screen is not blank.
  const wallItems = useMemo<GalleryItem[]>(() => {
    if (displayItems.length > 0 || !(isLoading || isSyncing) || isInitialLoading) return displayItems
    return Array.from({length: glassesGalleryStatus.total || 6}, (_, index) => ({
      id: `preparing-${index}`,
      type: "placeholder" as const,
      index,
    }))
  }, [displayItems, isLoading, isSyncing, isInitialLoading, glassesGalleryStatus.total])

  // The wall: one unbroken run of rows that fill the screen's width. Loading placeholders take the camera's shape.
  const wallRows = useMemo(
    () =>
      justifyRows(wallItems, (item) => (item.photo ? aspectRatioOf(item.photo) : GALLERY.photoAspectRatio), {
        width: screenWidth,
        gap: GALLERY.gap,
        targetRowHeight: screenWidth * GALLERY.targetRowHeight,
        maxRowHeight: screenWidth * GALLERY.maxRowHeight,
      }),
    [wallItems, screenWidth],
  )

  // Memoize the tile so recycled rows only update when their UI state changes.
  // CRITICAL: Without useCallback, this function is recreated on every render,
  // causing the virtualized wall to lose scroll momentum.
  const renderTile = useCallback(
    (item: GalleryItem, width: number, height: number) => {
      if (!item.photo) {
        return (
          <View key={item.id} style={[themed($tile), {width, height}]}>
            <ShimmerPlaceholder
              shimmerColors={[theme.colors.primary_foreground, theme.colors.border, theme.colors.primary_foreground]}
              shimmerStyle={{width, height, borderRadius: 0}}
              duration={1500}
            />
          </View>
        )
      }

      const itemSyncState = photoSyncStates.get(item.photo.name)
      const isDownloading =
        itemSyncState && (itemSyncState.status === "downloading" || itemSyncState.status === "pending")
      // Don't include "completed" - those are accessible and should allow interaction
      const isSelected = selectedPhotos.has(item.photo.name)

      return (
        <Pressable
          key={item.id}
          style={[themed($tile), {width, height}]}
          onPress={() => handlePhotoPress(item)}
          onLongPress={() => {
            if (item.photo && !isDownloading) {
              enterSelectionMode(item.photo.name)
            }
          }}
          disabled={isDownloading}>
          <PhotoImage photo={item.photo} style={{width, height}} onDimensions={handleDimensions} large />
          {isDownloading && <View style={themed($photoDimmingOverlay)} />}
          {isSelected && <View testID="gallery.selectedTile" style={themed($selectedOverlay)} />}
          {item.isOnServer && !isSelectionMode && (
            <View style={themed($serverBadge)}>
              <Icon name="glasses" size={14} color="white" />
            </View>
          )}
          {item.photo.is_video && (
            <View style={themed($videoIndicator)}>
              <Icon name="player-play-filled" size={10} color="white" />
              {!!item.photo.duration && <Text style={$videoDurationText}>{formatDuration(item.photo.duration)}</Text>}
            </View>
          )}
          {isSelectionMode &&
            (isSelected ? (
              <View style={themed($selectionCheckbox)}>
                <Icon name={"check"} size={24} color={"white"} />
              </View>
            ) : (
              <View style={themed($unselectedCheckbox)}>
                <Icon name={"circle"} size={24} color={"white"} />
              </View>
            ))}
          {(() => {
            const syncStateForItem = photoSyncStates.get(item.photo.name)
            if (!syncStateForItem) return null

            if (syncStateForItem.status === "processing") {
              return (
                <View style={themed($progressRingOverlay)}>
                  <View
                    style={{
                      justifyContent: "center",
                      alignItems: "center",
                      width: 50,
                      height: 50,
                      backgroundColor: "rgba(0,0,0,0.4)",
                      borderRadius: 25,
                    }}>
                    <Icon name="sparkles" size={24} color={theme.colors.primary} />
                  </View>
                </View>
              )
            }

            if (
              syncStateForItem.status === "pending" ||
              syncStateForItem.status === "downloading" ||
              syncStateForItem.status === "failed"
            ) {
              const isFailed = syncStateForItem.status === "failed"

              return (
                <View style={themed($progressRingOverlay)}>
                  <ProgressRing
                    progress={Math.max(0, Math.min(100, syncStateForItem.progress || 0))}
                    size={50}
                    strokeWidth={4}
                    progressColor={isFailed ? theme.colors.error : theme.colors.primary}
                  />
                  {isFailed && (
                    <View
                      style={{
                        position: "absolute",
                        justifyContent: "center",
                        alignItems: "center",
                        width: 50,
                        height: 50,
                      }}>
                      <Icon name="alert-circle" size={20} color={theme.colors.error} />
                    </View>
                  )}
                </View>
              )
            }
            return null
          })()}
        </Pressable>
      )
    },
    [
      theme.colors,
      photoSyncStates,
      selectedPhotos,
      isSelectionMode,
      themed,
      handlePhotoPress,
      enterSelectionMode,
      handleDimensions,
    ],
  )

  const renderWallRow = useCallback(
    ({item: row}: {item: WallRow}) => (
      <View style={[$wallRow, {height: row.height}]}>
        {row.tiles.map((tile) => renderTile(tile.item, tile.width, row.height))}
      </View>
    ),
    [renderTile],
  )

  // The wall scrolls under everything. Opened afresh it starts at the top, with nothing behind the floating
  // controls, even where the screen was kept with its old scroll position; coming back from Gallery Settings it
  // stays where it was left. (The photo viewer is a modal over this screen, so it never takes the focus away.)
  const wall = useRef<{scrollToOffset: (to: {offset: number; animated?: boolean}) => void} | null>(null)
  const isReturningFromSettings = useRef(false)
  // Gallery Settings is the capsule's action, its gear before minimize, as any miniapp's page declares one; on a screen
  // with a side column the system's bar there shows it. It is Gallery's while Gallery is in front and nothing is
  // selected: the selection has its own controls.
  const [focused, setFocused] = useState(true)
  useFocusEffect(
    useCallback(() => {
      setFocused(true)
      return () => setFocused(false)
    }, []),
  )
  const chrome = useMemo<MiniappChrome>(
    () => ({
      back: false,
      actions:
        focused && !isSelectionMode
          ? [{id: SETTINGS_ACTION, label: translate("glasses:gallerySettings"), icon: "settings"}]
          : [],
      tabs: null,
    }),
    [focused, isSelectionMode],
  )
  useRegisterCapsule({
    packageName: cameraPackageName,
    viewShotRef,
    visibleOnRoutes: ["/asg/gallery"],
    chrome,
    onChromePress: (event: MiniappChromeEvent) => {
      if (event.type !== "action" || event.id !== SETTINGS_ACTION) return
      isReturningFromSettings.current = true
      push("/asg/gallery-settings")
    },
  })
  useFocusEffect(
    useCallback(() => {
      if (isReturningFromSettings.current) {
        isReturningFromSettings.current = false
        return
      }
      wall.current?.scrollToOffset({offset: 0, animated: false})
      setPhotosUnderStatusBar(false)
      coverShift.setValue(0)
    }, []),
  )
  // At rest the title starts a margin below the row of floating controls. The header is plain content: it scrolls
  // with the wall, one for one, and nothing about it changes with the offset. So that its text never shows under
  // the controls or the clock, the page's own background covers the status bar and the row of controls wherever
  // the header is behind them; the text slides up out of sight under that cover, as under a toolbar. The cover
  // never reaches below the header: as the header's lower edge comes up through it the cover rides up with that
  // edge, so the photos run under the controls uncovered. The status bar keeps its dark icons over the header, and
  // turns light over a shade once photos are under it.
  const coverHeight = insets.top + GALLERY.capsule.top + GALLERY.capsule.height + spacing.s2
  const coverShift = useRef(new Animated.Value(0)).current
  const [photosUnderStatusBar, setPhotosUnderStatusBar] = useState(false)
  const headerHeight = useRef(0)
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const y = event.nativeEvent.contentOffset.y
      if (headerHeight.current > 0) {
        // How far the header's lower edge has come up past the cover's own (its soft edge included).
        coverShift.setValue(Math.min(0, headerHeight.current - y - (coverHeight + spacing.s2)))
      }
      // As soon as the first row's top edge passes the bottom of the status bar.
      setPhotosUnderStatusBar(headerHeight.current > 0 && y > headerHeight.current - insets.top)
    },
    [insets.top, coverHeight, coverShift],
  )
  // The shade fades in and out with the status bar's switch.
  const shadeOpacity = useRef(new Animated.Value(0)).current
  useEffect(() => {
    Animated.timing(shadeOpacity, {
      toValue: photosUnderStatusBar ? 1 : 0,
      duration: 200,
      useNativeDriver: true,
    }).start()
  }, [photosUnderStatusBar, shadeOpacity])

  // The header is the first of the wall's content, so it scrolls away and leaves the photos the whole screen. It
  // starts below the status bar and the row of floating controls: the screen itself has no top inset.
  const photoCount = allPhotos.filter((item) => item.photo && !item.photo.is_video).length
  const videoCount = allPhotos.length - photoCount
  const counts = [
    photoCount > 0 && translate("glasses:galleryPhotoCount", {count: photoCount}),
    videoCount > 0 && translate("glasses:galleryVideoCount", {count: videoCount}),
  ].filter(Boolean)
  const header = (
    <View
      testID="gallery.header"
      onLayout={(event) => {
        headerHeight.current = event.nativeEvent.layout.height
      }}
      style={[themed($header), {paddingTop: insets.top + GALLERY.capsule.top + GALLERY.capsule.height + spacing.s4}]}>
      <View testID="gallery.headerText">
        <Text
          accessibilityRole="header"
          // The home screen's tile is also called Gallery: this names the open screen apart from it.
          accessibilityLabel={translate("glasses:glassesGallery")}
          weight="bold"
          text={translate("glasses:gallery")}
          style={themed($title)}
        />
        {/* The count's line is laid out from the first frame, with a space until the count arrives, so the header
            is the same height before and after and the wall does not move. */}
        <Text testID="gallery.counts" text={counts.join(" · ") || " "} style={themed($counts)} />
      </View>
    </View>
  )
  // The floating controls are drawn at the capsule's height inside taller touch targets.
  const touchInset = FLOATING_TOUCH_INSET
  // The wall runs to the bottom edge under the Sync button, and ends with exactly the space the button takes, so
  // its last row can be scrolled clear of it and no further. With no button it ends at the navigation bar.
  const wallEnd = (
    <View
      testID="gallery.wallEnd"
      style={{height: shouldShowSyncButton ? syncButtonBottom + syncButtonHeight + spacing.s2 : insets.bottom}}
    />
  )

  return (
    <View style={themed($screenContainer)}>
      {photosUnderStatusBar && <StatusBar style="light" />}
      {(() => {
        const showEmpty = allPhotos.length === 0 && !isLoading && !isSyncing
        const showSpinner = isInitialLoading && !showLoadingPlaceholders && displayItems.length === 0

        // Show spinner during initial load before placeholders appear
        if (showSpinner) {
          return (
            <>
              {header}
              <View style={themed($loadingSpinnerContainer)}>
                <ActivityIndicator size="large" color={theme.colors.foreground} />
                <Text style={themed($loadingSpinnerText)}>Loading gallery...</Text>
              </View>
            </>
          )
        }

        if (showEmpty) {
          return (
            <>
              {header}
              <View style={themed($emptyContainer)}>
                <Icon name="photo" size={64} color={theme.colors.textDim} containerStyle={{marginBottom: spacing.s6}} />
                <Text style={themed($emptyText)}>{translate("glasses:noPhotos")}</Text>
                <Text style={themed($emptySubtext)}>{translate("glasses:takePhotoWithButton")}</Text>
              </View>
            </>
          )
        }

        const wallProps = {
          data: wallRows,
          renderItem: renderWallRow,
          keyExtractor: getWallRowKey,
          ListHeaderComponent: header,
          ListFooterComponent: wallEnd,
          onScroll: handleScroll,
          scrollEventThrottle: 16,
          showsVerticalScrollIndicator: false,
          bounces: false,
          overScrollMode: "never" as const,
          decelerationRate: "fast" as const,
        }
        return (
          <Animated.View testID="gallery.wall" style={[themed($wall), {opacity: fadeAnim}]}>
            {isRTL ? (
              <FlatList
                {...wallProps}
                ref={wall as never}
                initialNumToRender={6}
                maxToRenderPerBatch={6}
                windowSize={5}
                removeClippedSubviews={Platform.OS === "android"}
              />
            ) : (
              <FlashList
                {...wallProps}
                ref={wall as never}
                drawDistance={screenHeight / 2}
                maintainVisibleContentPosition={{disabled: true}}
              />
            )}
          </Animated.View>
        )
      })()}

      <Animated.View
        testID="gallery.headerCover"
        pointerEvents="none"
        style={[themed($headerCover), {transform: [{translateY: coverShift}]}]}>
        <View style={[themed($headerCoverFill), {height: coverHeight}]} />
        {/* A soft lower edge, so the title slides out of sight rather than being cut by a line. */}
        <LinearGradient colors={[theme.colors.background, `${theme.colors.background}00`]} style={$coverEdge} />
      </Animated.View>
      {/* Light status-bar icons need something darker than a bright photo behind them: a soft shade, darkest
          behind the icons and gone just below the status bar. */}
      <Animated.View
        testID="gallery.statusBarShade"
        pointerEvents="none"
        style={[themed($statusBarShade), {height: insets.top + spacing.s3, opacity: shadeOpacity}]}>
        <LinearGradient
          // Behind the icons a white photo comes out no lighter than a mid grey, which white icons read on.
          colors={["rgba(0, 0, 0, 0.62)", "rgba(0, 0, 0, 0.58)", "rgba(0, 0, 0, 0.2)", "rgba(0, 0, 0, 0)"]}
          locations={[0, 0.58, 0.86, 1]}
          style={$fill}
        />
      </Animated.View>
      {/* While photos are selected, their controls float over the photos at the top left, on the line of the
          capsule at the top right. */}
      {isSelectionMode && (
        <View
          testID="gallery.topLeftControls"
          style={[
            themed($topLeftControls),
            {top: insets.top + GALLERY.capsule.top - touchInset, left: GALLERY.capsule.side - touchInset},
          ]}
          pointerEvents="box-none">
          <View style={[themed($selectionBar), {marginLeft: touchInset}]}>
            <FloatingSurface testID="gallery.selectionSurface" style={themed($selectionBarSurface)} />
            <TouchableOpacity onPress={() => exitSelectionMode()} style={themed($selectionAction)}>
              <Icon name="x" size={GALLERY.selectionIcon} color={theme.colors.foreground} />
              <Text style={themed($selectionCountText)}>{selectedPhotos.size}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => {
                if (selectedPhotos.size > 0) {
                  handleDeleteSelectedPhotos()
                }
              }}
              disabled={selectedPhotos.size === 0}
              style={themed($selectionAction)}>
              <Icon name="trash" size={GALLERY.selectionIcon} color={theme.colors.foreground} />
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => {
                if (selectedPhotos.size > 0) {
                  handleShareSelectedPhotos()
                }
              }}
              disabled={selectedPhotos.size === 0}
              accessibilityRole="button"
              accessibilityLabel={translate("common:share")}
              style={themed($selectionAction)}>
              <Icon name="share" size={GALLERY.selectionIcon} color={theme.colors.foreground} />
            </TouchableOpacity>
          </View>
        </View>
      )}

      {renderStatusBar()}

      {/* Gallery viewer - direct open (no floating transition) */}
      {selectedPhoto && viewerPhotos.length > 0 && (
        <MediaViewer
          visible
          photo={selectedPhoto}
          photos={viewerPhotos}
          initialIndex={viewerInitialIndex}
          onClose={handleCloseMediaViewer}
          onShare={handleSharePhoto}
        />
      )}
    </View>
  )
}

// Styles
const $screenContainer: ThemedStyle<ViewStyle> = () => ({
  flex: 1,
})

// The wall fills the screen, edge to edge and under the status bar and every control.
const $wall: ThemedStyle<ViewStyle> = () => ({
  flex: 1,
})

const $wallRow: ViewStyle = {
  flexDirection: "row",
  gap: GALLERY.gap,
  marginBottom: GALLERY.gap,
}

const $tile: ThemedStyle<ViewStyle> = ({colors}) => ({
  overflow: "hidden",
  backgroundColor: colors.primary_foreground,
})

const $header: ThemedStyle<ViewStyle> = ({spacing}) => ({
  paddingHorizontal: spacing.s4,
  paddingBottom: spacing.s4,
})

const $title: ThemedStyle<TextStyle> = ({colors}) => ({
  color: colors.text,
  fontSize: GALLERY.title.fontSize,
  lineHeight: GALLERY.title.lineHeight,
})

const $counts: ThemedStyle<TextStyle> = ({colors}) => ({
  color: colors.muted_foreground,
  fontSize: 14,
  lineHeight: 20,
  fontVariant: ["tabular-nums"],
})

const $topLeftControls: ThemedStyle<ViewStyle> = () => ({
  position: "absolute",
  height: GALLERY.touchTarget,
  flexDirection: "row",
  alignItems: "center",
})

// Centred at the bottom, above the system's bar: the Sync pill, and the way back to the top above it.
const $loadingSpinnerContainer: ThemedStyle<ViewStyle> = () => ({
  flex: 1,
  justifyContent: "center",
  alignItems: "center",
})

const $loadingSpinnerText: ThemedStyle<TextStyle> = ({colors, spacing}) => ({
  fontSize: 16,
  color: colors.textDim,
  marginTop: spacing.s4,
})

const $emptyContainer: ThemedStyle<ViewStyle> = ({spacing}) => ({
  flex: 1,
  justifyContent: "flex-start",
  alignItems: "center",
  padding: spacing.s8,
  paddingTop: spacing.s12,
})

const $emptyText: ThemedStyle<TextStyle> = ({colors, spacing}) => ({
  fontSize: 20,
  fontWeight: "600",
  color: colors.text,
  marginBottom: spacing.s2,
})

const $emptySubtext: ThemedStyle<TextStyle> = ({colors, spacing}) => ({
  fontSize: 14,
  color: colors.textDim,
  textAlign: "center",
  lineHeight: 20,
  paddingHorizontal: spacing.s6,
})

const $videoIndicator: ThemedStyle<ViewStyle> = ({spacing}) => ({
  position: "absolute",
  top: spacing.s1_5,
  left: spacing.s1_5,
  flexDirection: "row",
  alignItems: "center",
  gap: spacing.s1,
  backgroundColor: "rgba(0,0,0,0.7)",
  borderRadius: 12,
  paddingHorizontal: 7,
  paddingVertical: 3,
})

const $videoDurationText: TextStyle = {
  color: "white",
  fontSize: 11,
  lineHeight: 14,
  fontWeight: "600",
  fontVariant: ["tabular-nums"],
}

const $progressRingOverlay: ThemedStyle<ViewStyle> = () => ({
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  justifyContent: "center",
  alignItems: "center",
  borderRadius: 0,
})

const $syncButtonFixed: ThemedStyle<ViewStyle> = ({colors, spacing, isDark}) => ({
  position: "absolute",
  left: spacing.s6,
  right: spacing.s6,
  backgroundColor: colors.primary_foreground,
  borderRadius: spacing.s4,
  borderWidth: 1,
  borderColor: colors.border,
  paddingVertical: spacing.s6,
  paddingHorizontal: spacing.s6,
  ...(isDark
    ? {}
    : {
        shadowColor: "#000",
        shadowOffset: {width: 0, height: 2},
        shadowOpacity: 0.15,
        shadowRadius: 3.84,
        elevation: 5,
      }),
})

const $syncButtonContent: ThemedStyle<ViewStyle> = () => ({
  alignItems: "center",
  justifyContent: "center",
})

const $syncButtonRow: ThemedStyle<ViewStyle> = () => ({
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "center",
})

const $syncButtonText: ThemedStyle<TextStyle> = ({colors}) => ({
  fontSize: 16,
  fontWeight: "600",
  color: colors.text,
})

const $serverBadge: ThemedStyle<ViewStyle> = ({spacing}) => ({
  position: "absolute",
  top: spacing.s1_5,
  right: spacing.s1_5,
  width: 22,
  height: 22,
  borderRadius: 11,
  backgroundColor: "rgba(0,0,0,0.7)",
  justifyContent: "center",
  alignItems: "center",
})

const $syncButtonProgressBar: ThemedStyle<ViewStyle> = ({colors, spacing}) => ({
  height: 6,
  backgroundColor: colors.border,
  borderRadius: 3,
  overflow: "hidden",
  marginTop: spacing.s2,
  width: "100%",
})

const $syncButtonProgressFill: ThemedStyle<ViewStyle> = ({colors}) => ({
  height: "100%",
  backgroundColor: colors.primary,
  borderRadius: 2,
})

const $photoDimmingOverlay: ThemedStyle<ViewStyle> = () => ({
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  backgroundColor: "rgba(0,0,0,0.5)",
  borderRadius: 0,
})

// The selection's marks are at the bottom left of a tile. A tile's top corners sit under the floating controls
// while most of the tile is still in view; its bottom corner only passes under them as the tile leaves the screen.
// A selected tile is dimmed a little inside a frame in the accent colour.
const $headerCover: ThemedStyle<ViewStyle> = () => ({
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
})

const $headerCoverFill: ThemedStyle<ViewStyle> = ({colors}) => ({
  backgroundColor: colors.background,
})

const $coverEdge: ViewStyle = {height: spacing.s2}

const $statusBarShade: ThemedStyle<ViewStyle> = () => ({
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
})

const $fill: ViewStyle = {flex: 1}

const $selectedOverlay: ThemedStyle<ViewStyle> = ({colors}) => ({
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  backgroundColor: "rgba(0,0,0,0.25)",
  borderWidth: 3,
  borderColor: colors.primary,
})

const $selectionCheckbox: ThemedStyle<ViewStyle> = ({colors, spacing}) => ({
  position: "absolute",
  bottom: spacing.s1,
  left: spacing.s1,
  backgroundColor: colors.primary,
  borderRadius: 20,
  padding: 2,
  elevation: 3,
})

const $unselectedCheckbox: ThemedStyle<ViewStyle> = ({spacing}) => ({
  position: "absolute",
  bottom: spacing.s1,
  left: spacing.s1,
  backgroundColor: "rgba(0, 0, 0, 0.3)",
  borderRadius: 20,
  padding: 2,
})

// The selection's count, delete and share share one surface at the capsule's height; each has a full-height touch
// target over it.
const $selectionBar: ThemedStyle<ViewStyle> = ({spacing}) => ({
  flexDirection: "row",
  alignItems: "center",
  height: GALLERY.touchTarget,
  paddingHorizontal: spacing.s1,
  gap: spacing.s1,
})

// The pill is the full height of its row, taller than the capsule and centred on the same line.
const $selectionBarSurface: ThemedStyle<ViewStyle> = () => ({
  position: "absolute",
  top: 0,
  bottom: 0,
  left: 0,
  right: 0,
  borderRadius: GALLERY.touchTarget / 2,
})

// Each action is at least a touch target wide and the full height of the pill.
const $selectionAction: ThemedStyle<ViewStyle> = ({spacing}) => ({
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "center",
  gap: spacing.s2,
  height: GALLERY.touchTarget,
  minWidth: GALLERY.touchTarget + spacing.s2,
  paddingHorizontal: spacing.s3,
})

const $selectionCountText: ThemedStyle<TextStyle> = ({colors}) => ({
  color: colors.foreground,
  fontSize: 18,
  lineHeight: 24,
  fontWeight: "600",
})
