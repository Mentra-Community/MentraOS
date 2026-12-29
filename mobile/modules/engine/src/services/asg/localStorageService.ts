/**
 * Local Storage Service for ASG Gallery
 * Manages downloaded files and sync state
 */

import * as RNFS from "@dr.pogodin/react-native-fs"

import {type PhotoInfo} from "../../types/asg"
import {BgTimer} from "../../utils/timers"
import {storage, StorageValueNotFoundError} from "../../utils/storage"
import {galleryTransferLedger, type GalleryAssetReceipt} from "./galleryTransferLedger"
import {toPortableGalleryPath} from "./galleryPathMigration"

export interface DownloadedFile {
  name: string
  filePath: string // Path to file on filesystem
  size: number
  modified: number
  mime_type: string
  is_video: boolean
  thumbnailPath?: string // Path to thumbnail file
  downloaded_at: number
  glassesModel?: string // Model of glasses that captured this media
  duration?: number // Video duration in milliseconds
  capture_id?: string // Capture folder name (when synced via capture-aware pipeline)
  assetReceipt?: GalleryAssetReceipt
}

interface SyncState {
  last_sync_time: number
  client_id: string
  total_downloaded: number
  total_size: number
}

export interface SyncQueueData {
  files: PhotoInfo[]
  currentIndex: number
  startedAt: number
  hotspotInfo: {
    ssid: string
    password: string
    ip: string
  }
}

export class LocalStorageService {
  private static instance: LocalStorageService
  private readonly DOWNLOADED_FILES_KEY = "asg_downloaded_files"
  private readonly SYNC_STATE_KEY = "asg_sync_state"
  private readonly CLIENT_ID_KEY = "asg_client_id"
  private readonly SYNC_QUEUE_KEY = "asg_sync_queue"
  private readonly QUARANTINED_FILES_KEY = "asg_quarantined_downloaded_files_v1"
  private readonly ASG_PHOTOS_DIR = `${RNFS.DocumentDirectoryPath}/MentraPhotos`
  private readonly ASG_THUMBNAILS_DIR = `${RNFS.DocumentDirectoryPath}/MentraPhotos/thumbnails`

  private constructor() {
    this.initializeDirectories()
  }

  static getInstance(): LocalStorageService {
    if (!LocalStorageService.instance) {
      LocalStorageService.instance = new LocalStorageService()
    }
    return LocalStorageService.instance
  }

  /**
   * Initialize ASG photo directories
   */
  private async initializeDirectories(): Promise<void> {
    try {
      // Create main photos directory if it doesn't exist
      const photoDirExists = await RNFS.exists(this.ASG_PHOTOS_DIR)
      if (!photoDirExists) {
        await RNFS.mkdir(this.ASG_PHOTOS_DIR)
        console.log(`[LocalStorage] Created Mentra photos directory: ${this.ASG_PHOTOS_DIR}`)
      }

      // Create thumbnails directory if it doesn't exist
      const thumbDirExists = await RNFS.exists(this.ASG_THUMBNAILS_DIR)
      if (!thumbDirExists) {
        await RNFS.mkdir(this.ASG_THUMBNAILS_DIR)
        console.log(`[LocalStorage] Created Mentra thumbnails directory: ${this.ASG_THUMBNAILS_DIR}`)
      }
    } catch (error) {
      console.error("[LocalStorage] Error initializing directories:", error)
    }
  }

  /**
   * Get the full file path for a photo
   */
  getPhotoFilePath(filename: string): string {
    return `${this.ASG_PHOTOS_DIR}/${filename}`
  }

  /**
   * Get the full file path for a thumbnail
   */
  getThumbnailFilePath(filename: string): string {
    return `${this.ASG_THUMBNAILS_DIR}/${filename}_thumb.jpg`
  }

  /**
   * Initialize client ID if not exists
   */
  async initializeClientId(): Promise<string> {
    let res = storage.load<string>(this.CLIENT_ID_KEY)
    let clientId
    if (res.is_error()) {
      clientId = `mobile_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
      storage.save(this.CLIENT_ID_KEY, clientId)
    } else {
      clientId = res.value
    }
    return clientId
  }

  /**
   * Get current sync state
   */
  async getSyncState(): Promise<SyncState> {
    const clientId = await this.initializeClientId()
    const res = storage.load<SyncState>(this.SYNC_STATE_KEY)

    if (res.is_error()) {
      // A missing key is the expected first-sync state (fresh install / never
      // synced) — start from scratch quietly. Real storage failures still log.
      if (!(res.error instanceof StorageValueNotFoundError)) {
        console.error("Error getting sync state:", res.error)
      }
      return {
        last_sync_time: 0,
        client_id: clientId,
        total_downloaded: 0,
        total_size: 0,
      }
    }

    const syncState = res.value
    return {...syncState, client_id: clientId}
  }

  /**
   * Update sync state
   */
  async updateSyncState(updates: Partial<SyncState>): Promise<void> {
    try {
      const currentState = await this.getSyncState()
      const newState = {...currentState, ...updates}
      await storage.save(this.SYNC_STATE_KEY, newState)
    } catch (error) {
      console.error("Error updating sync state:", error)
      throw error
    }
  }

  /**
   * Save downloaded file (only metadata, file should already be written to filesystem)
   */
  async saveDownloadedFile(file: DownloadedFile): Promise<void> {
    try {
      const rawFiles = this.loadRawDownloadedFiles()
      const files: Record<string, DownloadedFile> = {}
      const quarantined = this.loadQuarantinedFiles()
      const missingCaptureIds: string[] = []
      for (const [name, existing] of Object.entries(rawFiles)) {
        const existingPath = this.toPortableRelativePath(existing.filePath)
        const existingThumbnail = existing.thumbnailPath
          ? this.toPortableRelativePath(existing.thumbnailPath) || undefined
          : undefined
        if (!existingPath) {
          quarantined[name] = existing
          missingCaptureIds.push(name)
          continue
        }
        files[name] = {...existing, filePath: existingPath, thumbnailPath: existingThumbnail}
      }

      // 🔍 DIAGNOSTIC: Check if file already exists
      // const existingFile = files[file.name]
      // if (existingFile) {
      //   console.log(`[LocalStorage] ⚠️ WARNING: File ${file.name} ALREADY EXISTS - will be REPLACED!`)
      //   console.log(`[LocalStorage]   📁 Existing file:`)
      //   console.log(`[LocalStorage]      - Downloaded at: ${new Date(existingFile.downloaded_at).toISOString()}`)
      //   console.log(`[LocalStorage]      - Modified: ${new Date(existingFile.modified).toISOString()}`)
      //   console.log(`[LocalStorage]      - Size: ${existingFile.size} bytes`)
      //   console.log(`[LocalStorage]      - Path: ${existingFile.filePath}`)
      //   console.log(`[LocalStorage]   📁 New file:`)
      //   console.log(`[LocalStorage]      - Downloaded at: ${new Date(file.downloaded_at).toISOString()}`)
      //   console.log(`[LocalStorage]      - Modified: ${new Date(file.modified).toISOString()}`)
      //   console.log(`[LocalStorage]      - Size: ${file.size} bytes`)
      //   console.log(`[LocalStorage]      - Path: ${file.filePath}`)
      //   console.log(`[LocalStorage]   🔄 This will OVERWRITE the existing entry!`)
      // } else {
      //   console.log(`[LocalStorage] ✅ File ${file.name} is NEW - saving metadata`)
      // }

      // Store relative paths to handle iOS app container changes between launches
      // Convert absolute paths to relative (remove DocumentDirectoryPath prefix)
      const relativePath = this.toPortableRelativePath(file.filePath)
      const relativeThumbnailPath = file.thumbnailPath
        ? this.toPortableRelativePath(file.thumbnailPath) || undefined
        : undefined

      if (!relativePath) {
        throw new Error(`Cannot persist non-portable gallery path: ${file.filePath}`)
      }

      files[file.name] = {
        ...file,
        // Store relative paths instead of absolute
        filePath: relativePath,
        thumbnailPath: relativeThumbnailPath,
      }
      const saveResult = storage.save(this.DOWNLOADED_FILES_KEY, files)
      if (saveResult.is_error()) throw saveResult.error
      const quarantineResult = storage.save(this.QUARANTINED_FILES_KEY, quarantined)
      if (quarantineResult.is_error()) throw quarantineResult.error
      for (const captureId of missingCaptureIds) {
        galleryTransferLedger.releaseMissingLocalCommit(captureId, true)
      }
      // console.log(`[LocalStorage] 💾 Saved metadata for ${file.name} with relative path: ${relativePath}`)
    } catch (error) {
      console.error("Error saving downloaded file metadata:", error)
      throw error
    }
  }

  /**
   * Get all downloaded files
   */
  async getDownloadedFiles(): Promise<Record<string, DownloadedFile>> {
    const res = storage.load<Record<string, DownloadedFile>>(this.DOWNLOADED_FILES_KEY)
    if (res.is_error()) {
      // Not an error - just means no files have been downloaded yet (first use)
      // Only log as debug, not error, since this is expected on first launch
      console.log("[LocalStorage] No downloaded files found (first use or empty gallery)")
      return {}
    }

    const files = res.value
    const reconstructedFiles: Record<string, DownloadedFile> = {}
    const normalizedFiles: Record<string, DownloadedFile> = {}
    const quarantined = this.loadQuarantinedFiles()
    const missingCaptureIds: string[] = []
    let didMigrate = false

    // Normalize every record before saving. This fixes the old read-absolute/write-one-relative
    // bug and migrates stale iOS container UUID paths via their Documents/MentraPhotos suffix.
    for (const [name, file] of Object.entries(files as Record<string, DownloadedFile>)) {
      const relativePath = this.toPortableRelativePath(file.filePath)
      const relativeThumbnailPath = file.thumbnailPath
        ? this.toPortableRelativePath(file.thumbnailPath) || undefined
        : undefined
      if (!relativePath) {
        quarantined[name] = {...file, downloaded_at: file.downloaded_at || Date.now()}
        missingCaptureIds.push(name)
        didMigrate = true
        continue
      }
      const absolutePath = `${RNFS.DocumentDirectoryPath}/${relativePath}`
      const absoluteThumbnailPath = relativeThumbnailPath
        ? `${RNFS.DocumentDirectoryPath}/${relativeThumbnailPath}`
        : undefined

      normalizedFiles[name] = {
        ...file,
        filePath: relativePath,
        thumbnailPath: relativeThumbnailPath,
      }

      reconstructedFiles[name] = {
        ...file,
        filePath: absolutePath,
        thumbnailPath: absoluteThumbnailPath,
      }
      if (file.filePath !== relativePath || file.thumbnailPath !== relativeThumbnailPath) didMigrate = true
    }

    if (didMigrate) {
      const saveResult = storage.save(this.DOWNLOADED_FILES_KEY, normalizedFiles)
      if (saveResult.is_error()) throw saveResult.error
      const quarantineResult = storage.save(this.QUARANTINED_FILES_KEY, quarantined)
      if (quarantineResult.is_error()) throw quarantineResult.error
      for (const captureId of missingCaptureIds) {
        galleryTransferLedger.releaseMissingLocalCommit(captureId, true)
      }
    }

    return reconstructedFiles
  }

  /**
   * Reconcile the remote manifest against the app-local gallery index before ledger filtering.
   * Android backup/restore and data-preserving reinstalls can restore MMKV ledger rows without
   * restoring app-private media. Only captures currently advertised by the glasses are released,
   * so acknowledged captures that remain in glasses trash are not resurrected unnecessarily.
   */
  async reconcileRemoteCaptures(
    captureIds: string[],
    downloadedFiles?: Record<string, DownloadedFile>,
  ): Promise<number> {
    const localFiles = downloadedFiles || (await this.getDownloadedFiles())
    let released = 0
    for (const captureId of captureIds) {
      const entry = galleryTransferLedger.get(captureId)
      if (!entry || !galleryTransferLedger.isLocallyCommitted(captureId)) continue
      const localFile = localFiles[captureId]
      const localFileExists = localFile?.filePath ? await RNFS.exists(localFile.filePath).catch(() => false) : false
      if (localFileExists) continue

      // The transfer ledger and gallery index are persisted independently. A crash can leave the
      // committed media in place after its index write was lost, so repair the index from the
      // ledger before deciding that the capture needs to be restored from the glasses.
      const committedPath = entry.finalPath?.replace(/^file:\/\//, "")
      const committedFileExists = committedPath ? await RNFS.exists(committedPath).catch(() => false) : false
      if (committedPath && committedFileExists) {
        try {
          const stat = await RNFS.stat(committedPath)
          const size = Number(stat.size)
          if (Number.isFinite(size) && size > 0) {
            const recovered = this.convertToDownloadedFile(
              {
                name: captureId,
                url: "",
                download: "",
                size,
                modified: entry.timestamp,
                mime_type: entry.captureType === "video" ? "video/mp4" : "image/jpeg",
                is_video: entry.captureType === "video",
                filePath: committedPath,
              },
              committedPath,
              entry.thumbnailPath,
            )
            recovered.capture_id = captureId
            recovered.assetReceipt = entry.assetReceipt
            await this.saveDownloadedFile(recovered)
            localFiles[captureId] = recovered
            continue
          }
        } catch (error) {
          console.warn(`[LocalStorage] Could not recover gallery index for ${captureId}:`, error)
        }
      }
      galleryTransferLedger.releaseMissingLocalCommit(captureId, true)
      released++
    }
    if (released > 0) {
      console.warn(`[LocalStorage] Released ${released} stale gallery ledger commit(s) missing local media`)
    }
    return released
  }

  /**
   * Get downloaded file by name
   */
  async getDownloadedFile(fileName: string): Promise<DownloadedFile | null> {
    try {
      const files = await this.getDownloadedFiles()
      return files[fileName] || null
    } catch (error) {
      console.error("Error getting downloaded file:", error)
      return null
    }
  }

  /** Persist a durable camera-roll receipt without replacing the local-file generation. */
  async updateDownloadedFileAssetReceipt(fileName: string, assetReceipt: GalleryAssetReceipt): Promise<void> {
    const files = await this.getDownloadedFiles()
    const file = files[fileName]
    if (!file) throw new Error(`Downloaded file is missing: ${fileName}`)
    await this.saveDownloadedFile({...file, assetReceipt})
  }

  /**
   * Delete downloaded file (both metadata and actual files)
   */
  async deleteDownloadedFile(fileName: string): Promise<boolean> {
    try {
      const files = await this.getDownloadedFiles()
      if (files[fileName]) {
        const file = files[fileName]

        await this.deleteFilesOf(file)

        // Delete metadata - need to get raw data to maintain relative paths
        const res = storage.load<Record<string, DownloadedFile>>(this.DOWNLOADED_FILES_KEY)
        if (res.is_error()) {
          console.error("Error loading downloaded files:", res.error)
          return false
        }
        const rawFiles = res.value
        delete rawFiles[fileName]
        await storage.save(this.DOWNLOADED_FILES_KEY, rawFiles)
        galleryTransferLedger.releaseMissingLocalCommit(fileName)
        return true
      }
      return false
    } catch (error) {
      console.error("Error deleting downloaded file:", error)
      return false
    }
  }

  /** Preserve unresolved metadata for repair instead of silently deleting it from the gallery. */
  async quarantineDownloadedFile(fileName: string, reason: string): Promise<void> {
    const rawFiles = this.loadRawDownloadedFiles()
    const file = rawFiles[fileName]
    if (!file) return
    const quarantined = this.loadQuarantinedFiles()
    quarantined[fileName] = {...file, quarantineReason: reason} as DownloadedFile
    delete rawFiles[fileName]
    const quarantineResult = storage.save(this.QUARANTINED_FILES_KEY, quarantined)
    if (quarantineResult.is_error()) throw quarantineResult.error
    const filesResult = storage.save(this.DOWNLOADED_FILES_KEY, rawFiles)
    if (filesResult.is_error()) throw filesResult.error
    galleryTransferLedger.releaseMissingLocalCommit(fileName, true)
  }

  async getQuarantinedDownloadedFiles(): Promise<Record<string, DownloadedFile>> {
    return this.loadQuarantinedFiles()
  }

  /**
   * Convert PhotoInfo to DownloadedFile (assumes files are already saved to filesystem)
   */
  convertToDownloadedFile(
    photoInfo: PhotoInfo,
    filePath: string,
    thumbnailPath?: string,
    glassesModel?: string,
  ): DownloadedFile {
    return {
      name: photoInfo.name,
      filePath: filePath,
      size: photoInfo.size,
      modified: new Date(photoInfo.modified).getTime(),
      mime_type: photoInfo.mime_type || (photoInfo.is_video ? "video/mp4" : "image/jpeg"),
      is_video: photoInfo.is_video || false,
      thumbnailPath: thumbnailPath,
      downloaded_at: Date.now(),
      glassesModel: glassesModel || photoInfo.glassesModel,
      duration: photoInfo.duration,
    }
  }

  /**
   * Convert DownloadedFile to PhotoInfo
   */
  convertToPhotoInfo(downloadedFile: DownloadedFile): PhotoInfo {
    // Use file:// URLs for local files
    // On iOS, ensure we have proper file:// URL format with correct number of slashes
    const fileUrl = downloadedFile.filePath.startsWith("file://")
      ? downloadedFile.filePath
      : downloadedFile.filePath.startsWith("/")
      ? `file://${downloadedFile.filePath}` // Path already has leading slash
      : `file:///${downloadedFile.filePath}` // Path needs leading slash

    const thumbnailUrl = downloadedFile.thumbnailPath
      ? downloadedFile.thumbnailPath.startsWith("file://")
        ? downloadedFile.thumbnailPath
        : downloadedFile.thumbnailPath.startsWith("/")
        ? `file://${downloadedFile.thumbnailPath}` // Path already has leading slash
        : `file:///${downloadedFile.thumbnailPath}` // Path needs leading slash
      : undefined

    return {
      name: downloadedFile.name,
      url: fileUrl,
      download: fileUrl,
      size: downloadedFile.size,
      modified: new Date(downloadedFile.modified).toISOString(),
      mime_type: downloadedFile.mime_type,
      is_video: downloadedFile.is_video,
      thumbnail_data: undefined,
      downloaded_at: downloadedFile.downloaded_at,
      filePath: downloadedFile.filePath,
      glassesModel: downloadedFile.glassesModel,
      thumbnailPath: thumbnailUrl, // Use the file:// URL version for thumbnailPath
      duration: downloadedFile.duration,
    }
  }

  /**
   * Get storage statistics
   */
  async getStorageStats(): Promise<{
    total_files: number
    total_size: number
    last_sync: number
  }> {
    try {
      const files = await this.getDownloadedFiles()
      const syncState = await this.getSyncState()

      const totalSize = Object.values(files).reduce((sum, file) => sum + file.size, 0)

      return {
        total_files: Object.keys(files).length,
        total_size: totalSize,
        last_sync: syncState.last_sync_time,
      }
    } catch (error) {
      console.error("Error getting storage stats:", error)
      return {
        total_files: 0,
        total_size: 0,
        last_sync: 0,
      }
    }
  }

  /**
   * Clear all downloaded files (both metadata and actual files): every capture this account's gallery lists,
   * quarantined ones included, with all its files. The photos directory is the phone's, and another account that signed out
   * keeps its own gallery in it for its next sign-in, so the directory itself stays.
   */
  async clearAllFiles(): Promise<void> {
    const listed = [...Object.values(this.loadRawDownloadedFiles()), ...Object.values(this.loadQuarantinedFiles())]
    for (const file of listed) await this.deleteFilesOf(file)
    console.log(`[LocalStorage] Deleted the ${listed.length} captures the gallery lists`)

    // Recreate empty directories
    await this.initializeDirectories()

    // Clear metadata
    const res = await storage.remove(this.DOWNLOADED_FILES_KEY)
    if (res.is_error()) {
      console.error("[LocalStorage] Error clearing downloaded files:", res.error)
      throw res.error
    }
    storage.remove(this.QUARANTINED_FILES_KEY)
    galleryTransferLedger.releaseAllMissingLocalCommits()
    console.log("[LocalStorage] Cleared all downloaded files and thumbnails")
  }

  // ============================================
  // Sync Queue Persistence (for background sync resume)
  // ============================================

  /**
   * Save sync queue for potential resume after app restart
   */
  async saveSyncQueue(queue: SyncQueueData): Promise<void> {
    try {
      await storage.save(this.SYNC_QUEUE_KEY, queue)
      console.log(`[LocalStorage] Saved sync queue: ${queue.files.length} files, index ${queue.currentIndex}`)
    } catch (error) {
      console.error("[LocalStorage] Error saving sync queue:", error)
      throw error
    }
  }

  /**
   * Get saved sync queue (for resume on app restart)
   */
  async getSyncQueue(): Promise<SyncQueueData | null> {
    try {
      const res = storage.load<SyncQueueData>(this.SYNC_QUEUE_KEY)
      if (res.is_error()) {
        // No queue saved - this is normal
        return null
      }
      const queue = res.value
      console.log(`[LocalStorage] Loaded sync queue: ${queue.files.length} files, index ${queue.currentIndex}`)
      return queue
    } catch (error) {
      console.error("[LocalStorage] Error loading sync queue:", error)
      return null
    }
  }

  /**
   * Update the current index of the sync queue (called after each file completes)
   */
  async updateSyncQueueIndex(newIndex: number): Promise<void> {
    // S6: Let errors propagate — caller uses .catch() for non-critical updates
    const queue = await this.getSyncQueue()
    if (queue) {
      queue.currentIndex = newIndex
      await this.saveSyncQueue(queue)
    }
  }

  /**
   * Clear sync queue (called on sync complete or cancel)
   */
  async clearSyncQueue(): Promise<void> {
    // S6: Retry up to 3 times to ensure queue is cleared
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await storage.remove(this.SYNC_QUEUE_KEY)
        if (res.is_error()) {
          console.error(`[LocalStorage] Error clearing sync queue (attempt ${attempt}/3):`, res.error)
          if (attempt < 3) continue
          return
        }
        console.log("[LocalStorage] Cleared sync queue")
        return
      } catch (error) {
        console.error(`[LocalStorage] Error clearing sync queue (attempt ${attempt}/3):`, error)
        if (attempt < 3) {
          await new Promise<void>((resolve) => BgTimer.setTimeout(() => resolve(), 100))
        }
      }
    }
  }

  /**
   * Check if there's a resumable sync queue
   */
  async hasResumableSyncQueue(): Promise<boolean> {
    const queue = await this.getSyncQueue()
    if (!queue) return false
    // Has resumable queue if there are still files to process
    return queue.currentIndex < queue.files.length
  }

  /**
   * Delete every file of a capture the gallery lists: its media and thumbnail, and for a capture synced through the
   * capture-aware pipeline its whole folder (original, HDR brackets, IMU sidecar, thumbnail). Paths may be stored
   * relative or absolute. A file that can't be deleted is logged.
   */
  private async deleteFilesOf(file: DownloadedFile): Promise<void> {
    const paths = [file.filePath, file.thumbnailPath].flatMap((path) => {
      const relative = path ? this.toPortableRelativePath(path) : null
      return relative ? [`${RNFS.DocumentDirectoryPath}/${relative}`] : []
    })
    const captureId = file.capture_id?.trim()
    if (captureId && !captureId.includes("/") && captureId !== "." && captureId !== ".." && captureId !== "thumbnails")
      paths.push(this.getPhotoFilePath(captureId))
    for (const path of paths) {
      try {
        if (await RNFS.exists(path)) await RNFS.unlink(path)
      } catch (error) {
        console.error(`[LocalStorage] Error deleting ${path}:`, error)
      }
    }
  }

  private loadRawDownloadedFiles(): Record<string, DownloadedFile> {
    const result = storage.load<Record<string, DownloadedFile>>(this.DOWNLOADED_FILES_KEY)
    return result.is_error() ? {} : result.value
  }

  private loadQuarantinedFiles(): Record<string, DownloadedFile> {
    const result = storage.load<Record<string, DownloadedFile>>(this.QUARANTINED_FILES_KEY)
    return result.is_error() ? {} : result.value
  }

  private toPortableRelativePath(path: string): string | null {
    return toPortableGalleryPath(path, RNFS.DocumentDirectoryPath)
  }
}

export const localStorageService = LocalStorageService.getInstance()
