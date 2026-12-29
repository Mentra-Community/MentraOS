/**
 * Gallery types (relocated from the host `@/types/asg`). `PhotoInfo` lives with the gallerySync
 * store that owns it; the rest describe the glasses' gallery list, which comes as glasses messages.
 * The host `@/types/asg` re-exports these from `@mentra/engine`.
 */
import type {PhotoInfo} from "../stores/gallerySync"
export type {PhotoInfo}

export interface CaptureFile {
  name: string // "IMG_xxx/base.jpg" or "IMG_xxx.jpg" (legacy)
  size: number
  role: "primary" | "bracket" | "sidecar"
}

export interface CaptureGroup {
  capture_id: string // folder name: "IMG_20250302_143022_456_123" or "IMG_..._<requestId>"
  request_id?: string // originating SDK requestId embedded in the folder name (absent for button captures / legacy files)
  type: "photo" | "video"
  timestamp: number
  total_size: number
  files: CaptureFile[]
  thumbnail_data?: string
  duration?: number // video only
}

export interface GalleryEvent {
  type: "photo_added" | "photo_deleted" | "gallery_updated"
  photo?: PhotoInfo
  timestamp: string
}
