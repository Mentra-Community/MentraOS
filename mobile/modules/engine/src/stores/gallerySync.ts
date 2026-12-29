/**
 * Gallery Sync Store
 * Manages gallery sync state independently of UI lifecycle
 */

import {create} from "zustand"
import {subscribeWithSelector} from "zustand/middleware"

// Relocated from the host @/types/asg so this store is self-contained inside
// engine. The host barrel re-exports this (a shim), so its importers are unchanged.
export interface PhotoInfo {
  name: string
  url: string
  download: string
  size: number
  modified: string | number // Unix timestamp (milliseconds) - can be string or number from API
  mime_type?: string
  is_video?: boolean
  thumbnail_data?: string
  downloaded_at?: number
  // Video duration in milliseconds (from glasses sync response)
  duration?: number
  // New fields for filesystem storage
  filePath?: string
  thumbnailPath?: string
  // Glasses model that captured this media
  glassesModel?: string
}

// Sync state machine states
export type SyncState =
  | "idle"
  | "requesting_hotspot"
  | "connecting_wifi"
  | "preparing"
  | "syncing"
  | "complete"
  | "error"
  | "cancelled"

export interface HotspotInfo {
  ssid: string
  password: string
  ip: string
  /** The AP's channel in MHz, when the glasses report it. */
  frequency?: number
}

export interface SyncQueue {
  files: PhotoInfo[]
  currentIndex: number
  startedAt: number
  hotspotInfo: HotspotInfo
}

export interface GallerySyncInfo {
  // State machine
  syncState: SyncState
  syncStarting: boolean

  // Progress tracking
  currentFile: string | null
  currentFileProgress: number // 0-100
  completedFiles: number
  totalFiles: number
  failedFiles: string[]

  // Queue (persisted separately via localStorageService)
  queue: PhotoInfo[]
  queueIndex: number

  // Hotspot info
  hotspotInfo: HotspotInfo | null

  // Gallery status from glasses
  glassesGalleryStatusKnown: boolean
  glassesPhotoCount: number
  glassesVideoCount: number
  glassesTotalCount: number
  glassesHasContent: boolean

  // Error tracking
  lastError: string | null
  // Why each transfer the engine resumed by itself died, in this sync the person started.
  interruptions: string[]
}

export interface GallerySyncState extends GallerySyncInfo {
  // State transitions
  setSyncState: (state: SyncState) => void
  setSyncStarting: (starting: boolean) => void
  setRequestingHotspot: () => void
  setConnectingWifi: () => void
  setSyncing: (files: PhotoInfo[]) => void
  setSyncComplete: () => void
  setSyncError: (error: string) => void
  setSyncCancelled: () => void
  addInterruption: (reason: string) => void
  clearInterruptions: () => void

  // Progress updates
  setCurrentFile: (fileName: string | null, progress: number) => void
  onFileProgress: (fileName: string, progress: number) => void
  onFileComplete: (fileName: string) => void
  onFileFailed: (fileName: string, error?: string) => void
  onFileProcessing: (fileName: string) => void
  onFileProcessed: (fileName: string) => void
  updateFileInQueue: (fileName: string, updatedFile: PhotoInfo) => void
  removeFilesFromQueue: (fileNames: string[]) => void

  // Processing queue tracking
  processingFiles: Set<string>
  processedFiles: number

  // Hotspot management
  setHotspotInfo: (info: HotspotInfo | null) => void

  // Gallery status from glasses
  setGlassesGalleryStatus: (photos: number, videos: number, total: number, hasContent: boolean) => void
  clearGlassesGalleryStatus: () => void

  // Queue management (for resume)
  setQueue: (files: PhotoInfo[], startIndex?: number) => void
  advanceQueue: () => void
  clearQueue: () => void

  // Full reset
  reset: () => void
}

const initialState: GallerySyncInfo & {processingFiles: Set<string>; processedFiles: number} = {
  syncState: "idle",
  syncStarting: false,
  currentFile: null,
  currentFileProgress: 0,
  completedFiles: 0,
  totalFiles: 0,
  failedFiles: [],
  queue: [],
  queueIndex: 0,
  hotspotInfo: null,
  glassesGalleryStatusKnown: false,
  glassesPhotoCount: 0,
  glassesVideoCount: 0,
  glassesTotalCount: 0,
  glassesHasContent: false,
  lastError: null,
  interruptions: [],
  processingFiles: new Set<string>(),
  processedFiles: 0,
}

export const useGallerySyncStore = create<GallerySyncState>()(
  subscribeWithSelector((set, get) => ({
    ...initialState,

    // State transitions
    setSyncState: (syncState: SyncState) => set({syncState}),
    setSyncStarting: (syncStarting: boolean) => set({syncStarting}),

    setRequestingHotspot: () =>
      set({
        syncState: "requesting_hotspot",
        lastError: null,
        failedFiles: [],
      }),

    setConnectingWifi: () =>
      set({
        syncState: "connecting_wifi",
      }),

    setSyncing: (files: PhotoInfo[]) =>
      set({
        syncState: "syncing",
        // C4: Strip thumbnail_data (base64) from store to prevent OOM
        queue: files.map(({thumbnail_data: _thumbnailData, ...rest}) => rest),
        queueIndex: 0,
        totalFiles: files.length,
        completedFiles: 0,
        currentFile: files.length > 0 ? files[0].name : null,
        currentFileProgress: 0,
        failedFiles: [],
        lastError: null,
        processedFiles: 0,
        processingFiles: new Set<string>(),
      }),

    setSyncComplete: () =>
      set({
        syncState: "complete",
        currentFile: null,
        currentFileProgress: 0,
        // Keep queue intact so photos remain visible after sync
        // Don't clear: queue: [], queueIndex: 0
      }),

    setSyncError: (error: string) =>
      set({
        syncState: "error",
        lastError: error,
        currentFile: null,
        currentFileProgress: 0,
      }),

    addInterruption: (reason: string) => set({interruptions: [...get().interruptions, reason]}),
    clearInterruptions: () => set({interruptions: []}),

    setSyncCancelled: () =>
      set({
        syncState: "cancelled",
        currentFile: null,
        currentFileProgress: 0,
        queue: [],
        queueIndex: 0,
      }),

    // Progress updates
    setCurrentFile: (fileName: string | null, progress: number) =>
      set({
        currentFile: fileName,
        currentFileProgress: Math.max(0, Math.min(100, progress)),
      }),

    onFileProgress: (fileName: string, progress: number) => {
      const state = get()
      const clampedProgress = Math.max(0, Math.min(100, progress))
      // Throttle: skip update if same file and same percentage (prevents Zustand flood)
      if (clampedProgress === state.currentFileProgress && fileName === state.currentFile) {
        return
      }
      set({
        currentFile: fileName,
        currentFileProgress: clampedProgress,
      })
    },

    onFileComplete: (_fileName: string) => {
      const state = get()
      const newCompletedFiles = state.completedFiles + 1
      const newQueueIndex = state.queueIndex + 1
      const nextFile = state.queue[newQueueIndex]

      set({
        completedFiles: newCompletedFiles,
        queueIndex: newQueueIndex,
        currentFile: nextFile?.name || null,
        currentFileProgress: 0,
      })
    },

    onFileFailed: (fileName: string, _error?: string) => {
      const state = get()
      const newQueueIndex = state.queueIndex + 1
      const nextFile = state.queue[newQueueIndex]

      set({
        failedFiles: [...state.failedFiles, fileName],
        queueIndex: newQueueIndex,
        currentFile: nextFile?.name || null,
        currentFileProgress: 0,
      })
    },

    onFileProcessing: (fileName: string) => {
      const state = get()
      const newSet = new Set(state.processingFiles)
      newSet.add(fileName)
      set({processingFiles: newSet})
    },

    onFileProcessed: (fileName: string) => {
      const state = get()
      const newSet = new Set(state.processingFiles)
      newSet.delete(fileName)
      set({processingFiles: newSet, processedFiles: state.processedFiles + 1})
    },

    updateFileInQueue: (fileName: string, updatedFile: PhotoInfo) => {
      const state = get()
      const updatedQueue = state.queue.map((file) => (file.name === fileName ? updatedFile : file))
      set({queue: updatedQueue})
    },

    removeFilesFromQueue: (fileNames: string[]) => {
      if (fileNames.length === 0) return

      const filesToRemove = new Set(fileNames)
      const state = get()
      const failedFilesSet = new Set(state.failedFiles)
      const filesBeforeQueueIndex = state.queue
        .slice(0, state.queueIndex)
        .filter((file) => filesToRemove.has(file.name))
      const removedBeforeQueueIndex = filesBeforeQueueIndex.length
      const removedCompletedBeforeQueueIndex = filesBeforeQueueIndex.filter(
        (file) => !failedFilesSet.has(file.name),
      ).length
      const filteredQueue = state.queue.filter((file) => !filesToRemove.has(file.name))
      const removedCount = state.queue.length - filteredQueue.length

      if (removedCount === 0) return

      const nextQueueIndex = state.queueIndex - removedBeforeQueueIndex
      const currentFileRemoved = state.currentFile !== null && filesToRemove.has(state.currentFile)

      set({
        queue: filteredQueue,
        totalFiles: state.totalFiles - removedCount,
        completedFiles: Math.max(0, state.completedFiles - removedCompletedBeforeQueueIndex),
        queueIndex: nextQueueIndex,
        failedFiles: state.failedFiles.filter((fileName) => !filesToRemove.has(fileName)),
        processingFiles: new Set(Array.from(state.processingFiles).filter((fileName) => !filesToRemove.has(fileName))),
        currentFile: currentFileRemoved ? filteredQueue[nextQueueIndex]?.name || null : state.currentFile,
      })
    },

    // Hotspot management
    setHotspotInfo: (info: HotspotInfo | null) => set({hotspotInfo: info}),

    // Gallery status from glasses
    setGlassesGalleryStatus: (photos: number, videos: number, total: number, hasContent: boolean) => {
      const state = get()
      // Reset to idle if sync is in a terminal state and new content is available
      // This allows syncing again after taking new photos
      const shouldResetToIdle =
        hasContent && (state.syncState === "complete" || state.syncState === "error" || state.syncState === "cancelled")

      set({
        glassesGalleryStatusKnown: true,
        glassesPhotoCount: photos,
        glassesVideoCount: videos,
        glassesTotalCount: total,
        glassesHasContent: hasContent,
        ...(shouldResetToIdle ? {syncState: "idle" as SyncState} : {}),
      })
    },

    clearGlassesGalleryStatus: () =>
      set({
        glassesGalleryStatusKnown: false,
        glassesPhotoCount: 0,
        glassesVideoCount: 0,
        glassesTotalCount: 0,
        glassesHasContent: false,
      }),

    // Queue management
    setQueue: (files: PhotoInfo[], startIndex: number = 0) =>
      set({
        // C4: Strip thumbnail_data (base64) from store to prevent OOM
        queue: files.map(({thumbnail_data: _thumbnailData, ...rest}) => rest),
        queueIndex: startIndex,
        totalFiles: files.length,
        completedFiles: startIndex,
      }),

    advanceQueue: () => {
      const state = get()
      set({queueIndex: state.queueIndex + 1})
    },

    clearQueue: () =>
      set({
        queue: [],
        queueIndex: 0,
        totalFiles: 0,
        completedFiles: 0,
      }),

    // Full reset
    reset: () => set({...initialState, processingFiles: new Set<string>()}),
  })),
)

// Selector helpers for common subscriptions
export const selectSyncProgress = (state: GallerySyncState) => ({
  syncState: state.syncState,
  currentFile: state.currentFile,
  currentFileProgress: state.currentFileProgress,
  completedFiles: state.completedFiles,
  totalFiles: state.totalFiles,
  failedFiles: state.failedFiles,
  processingFiles: state.processingFiles,
})

export const selectIssyncing = (state: GallerySyncState) =>
  state.syncState === "syncing" ||
  state.syncState === "preparing" ||
  state.syncState === "requesting_hotspot" ||
  state.syncState === "connecting_wifi"

export const selectGlassesGalleryStatus = (state: GallerySyncState) => ({
  known: state.glassesGalleryStatusKnown,
  photos: state.glassesPhotoCount,
  videos: state.glassesVideoCount,
  total: state.glassesTotalCount,
  hasContent: state.glassesHasContent,
})
