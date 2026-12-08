/**
 * PhotoImage component that handles AVIF and other image formats
 * Shows a placeholder for AVIF files since React Native doesn't support them natively
 */

import {Image} from "expo-image"
import {LinearGradient} from "expo-linear-gradient"
import {memo, useEffect, useState} from "react"
import {View, ViewStyle, ImageStyle, TextStyle} from "react-native"
import {createShimmerPlaceholder} from "react-native-shimmer-placeholder"

import {useVideoStill} from "@/components/glasses/Gallery/videoStills"
import {Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {ThemedStyle} from "@/theme"
import {PhotoInfo} from "@/types/asg"

// @ts-ignore
const ShimmerPlaceholder = createShimmerPlaceholder(LinearGradient)

interface PhotoImageProps {
  photo: PhotoInfo
  style?: ImageStyle
  showPlaceholder?: boolean
  /** Called with the loaded picture's own pixel size, which the media's records do not carry. */
  onDimensions?: (photo: PhotoInfo, width: number, height: number) => void
  /**
   * For a tile much larger than a thumbnail: draw a photo from its full file, which the image view scales down to
   * the tile's size as it decodes, and draw anything that cannot be shown yet as a plain surface with no marks.
   */
  large?: boolean
}

export const PhotoImage = memo(function PhotoImage({
  photo,
  style,
  showPlaceholder = true,
  onDimensions,
  large = false,
}: PhotoImageProps) {
  const {theme, themed} = useAppTheme()
  const [isLoading, setIsLoading] = useState(true)
  const [hasError, setHasError] = useState(false)
  const [isAvif, setIsAvif] = useState(false)

  // Determine the image URL to use:
  // 1. For synced videos, use thumbnailPath if available
  // 2. For any file with thumbnail_data, use it (base64 data URL from sync response)
  // 3. Otherwise use the main URL (for photos) or null (for videos without thumbnail)
  // Note: Relative URLs (starting with /) are from server during sync and won't load
  const imageUrl = (() => {
    if (photo.is_video) {
      if (photo.thumbnailPath) {
        return photo.thumbnailPath
      }
      if (photo.thumbnail_data) {
        return photo.thumbnail_data.startsWith("data:")
          ? photo.thumbnail_data
          : `data:image/jpeg;base64,${photo.thumbnail_data}`
      }
      // No thumbnail available - return null to show video placeholder
      return null
    }
    // A large tile shows the photo's own file once it is on the phone: a thumbnail is soft at that size.
    if (large && photo.filePath) return photo.url
    // For photos: prefer thumbnail_data (small base64 from sync), then thumbnailPath
    // (local file saved during sync), then full URL as last resort
    if (photo.thumbnail_data) {
      return photo.thumbnail_data.startsWith("data:")
        ? photo.thumbnail_data
        : `data:image/jpeg;base64,${photo.thumbnail_data}`
    }
    if (photo.thumbnailPath) {
      return photo.thumbnailPath
    }
    return photo.url
  })()

  // Check if this is a video without a thumbnail
  const isVideoWithoutThumbnail = photo.is_video && !imageUrl
  // A large tile shows a video by a frame taken from its own file, once that is on the phone: the thumbnail the
  // glasses send is soft at that size. The thumbnail shows until the frame is ready, and stays if none can be made.
  const videoStill = useVideoStill(photo.name, large && photo.is_video && photo.filePath ? photo.url : null)

  // Check if URL is a relative path (from server during sync)
  const isRelativeUrl = imageUrl?.startsWith("/") ?? false

  // ALL HOOKS MUST BE CALLED BEFORE ANY CONDITIONAL RETURNS
  useEffect(() => {
    // FlashList reuses cell views. Clear state from the previous source before
    // evaluating the media now occupying this cell.
    setHasError(false)
    setIsAvif(false)
    setIsLoading(true)

    // If no imageUrl (e.g., video without thumbnail), skip validation
    if (!imageUrl) {
      setIsLoading(false)
      return
    }

    // For base64 data URLs, skip AVIF validation entirely - format is known
    if (imageUrl.startsWith("data:")) {
      setIsLoading(false)
      return
    }

    // For local files (file:// URLs), skip async validation and load immediately
    // Trust our storage system since these are downloaded files we manage
    if (imageUrl.startsWith("file://")) {
      // Check if it's AVIF by mime type or file path extension
      // Use imageUrl (actual file path) for extension check, not photo.name
      // (which may be a capture ID without extension)
      if (photo.mime_type === "image/avif" || imageUrl.match(/\.(avif|avifs)$/i)) {
        setIsAvif(true)
      }
      setIsLoading(false)
      return
    }

    // For remote files, do full async validation
    const checkFileAndFormat = async () => {
      // Check by mime type
      if (photo.mime_type === "image/avif") {
        setIsAvif(true)
        setIsLoading(false)
        return
      }

      // Check by file extension - use URL for extension check since photo.name
      // may be a capture ID without extension (e.g., "IMG_20250302_143022_456_123")
      if (photo.name.match(/\.(avif|avifs)$/i) || imageUrl.match(/\.(avif|avifs)$/i)) {
        setIsAvif(true)
        setIsLoading(false)
        return
      }

      // Check if the URL returns AVIF data
      if (imageUrl.includes("application/octet-stream") || imageUrl.includes("image/avif")) {
        setIsAvif(true)
        setIsLoading(false)
        return
      }

      setIsLoading(false)
    }

    checkFileAndFormat()
  }, [imageUrl, photo.mime_type, photo.name])

  const handleLoadEnd = () => {
    setIsLoading(false)
  }

  const handleError = (error: any) => {
    // Extract error message safely without passing complex circular objects
    const errorMessage = error?.error || error?.nativeEvent?.error || error?.message || String(error)
    console.error("[PhotoImage] Error loading image:", {
      name: photo.name,
      url: imageUrl,
      isVideo: photo.is_video,
      error: errorMessage,
    })
    setHasError(true)
    setIsLoading(false)
    // Might be AVIF if regular loading failed - but not for data URLs or known formats
    if (imageUrl && !imageUrl.startsWith("data:")) {
      const knownFormat = /\.(jpg|jpeg|png|gif|webp|bmp)$/i
      if (!knownFormat.test(photo.name) && !knownFormat.test(imageUrl)) {
        setIsAvif(true)
      }
    }
  }

  // NOW conditional returns can happen after all hooks are called
  // A large tile has one look for anything it cannot show yet: the tile's own surface. Its marks (a video's, the
  // glasses', the progress ring) are the tile's to draw, so none of them collide.
  if (large && videoStill && (!imageUrl || isRelativeUrl || hasError)) {
    return (
      <Image
        testID="photoImage.videoStill"
        source={videoStill as never}
        style={style}
        contentFit="cover"
        transition={0}
      />
    )
  }
  if (large && (isVideoWithoutThumbnail || isRelativeUrl || isAvif || hasError || !imageUrl)) {
    return <View style={[themed($loadingOverlay), {position: "relative"}, style as ViewStyle]} />
  }
  // Show video placeholder for videos without thumbnails
  if (isVideoWithoutThumbnail && showPlaceholder) {
    return (
      <View style={[themed($placeholderContainer), style as ViewStyle]}>
        <View style={themed($videoBadge)}>
          <Text style={themed($videoBadgeText)}>VIDEO</Text>
        </View>
        <Text style={themed($placeholderText)}>🎬</Text>
        <Text style={themed($placeholderSubtext)}>
          {photo.name.length > 15 ? photo.name.substring(0, 12) + "..." : photo.name}
        </Text>
      </View>
    )
  }

  // If URL is a relative path (from server during sync), show shimmer placeholder
  // These URLs won't work without the server base URL, so don't attempt to load them
  if (isRelativeUrl && showPlaceholder) {
    const imageStyle = style as ViewStyle
    return (
      <ShimmerPlaceholder
        shimmerColors={[theme.colors.primary_foreground, theme.colors.border, theme.colors.primary_foreground]}
        shimmerStyle={{
          width: imageStyle?.width || "100%",
          height: imageStyle?.height || imageStyle?.width || 100,
          borderRadius: 0,
        }}
        duration={1500}
      />
    )
  }

  // Show AVIF placeholder
  if (isAvif && showPlaceholder) {
    return (
      <View style={[themed($placeholderContainer), style as ViewStyle]}>
        <View style={themed($avifBadge)}>
          <Text style={themed($avifBadgeText)}>AVIF</Text>
        </View>
        <Text style={themed($placeholderText)}>📷</Text>
        <Text style={themed($placeholderSubtext)}>
          {photo.name.length > 15 ? photo.name.substring(0, 12) + "..." : photo.name}
        </Text>
      </View>
    )
  }

  // Show error placeholder as shimmer
  if (hasError && showPlaceholder) {
    const imageStyle = style as ViewStyle
    return (
      <ShimmerPlaceholder
        shimmerColors={[theme.colors.primary_foreground, theme.colors.border, theme.colors.primary_foreground]}
        shimmerStyle={{
          width: imageStyle?.width || "100%",
          height: imageStyle?.height || imageStyle?.width || 100,
          borderRadius: 0,
        }}
        duration={1500}
      />
    )
  }

  // URL determined and ready to use
  // Safety check: if no URL available, show error placeholder
  if (!imageUrl && showPlaceholder) {
    const imageStyle = style as ViewStyle
    return (
      <ShimmerPlaceholder
        shimmerColors={[theme.colors.primary_foreground, theme.colors.border, theme.colors.primary_foreground]}
        shimmerStyle={{
          width: imageStyle?.width || "100%",
          height: imageStyle?.height || imageStyle?.width || 100,
          borderRadius: 0,
        }}
        duration={1500}
      />
    )
  }

  return (
    <View style={style as ViewStyle}>
      {isLoading && <View style={[themed($loadingOverlay), style as ViewStyle]} />}
      <Image
        source={{uri: imageUrl || ""}}
        style={[style, isLoading && {opacity: 0}]}
        onLoad={onDimensions ? (event) => onDimensions(photo, event.source.width, event.source.height) : undefined}
        onLoadEnd={handleLoadEnd}
        onError={handleError}
        contentFit="cover"
        cachePolicy="disk"
        recyclingKey={imageUrl}
        transition={0}
        allowDownscaling
      />
      {videoStill && (
        <Image
          testID="photoImage.videoStill"
          source={videoStill as never}
          style={[style, $videoStill]}
          contentFit="cover"
          transition={0}
        />
      )}
    </View>
  )
})

const $placeholderContainer: ThemedStyle<ViewStyle> = ({colors, spacing}) => ({
  backgroundColor: colors.primary_foreground,
  justifyContent: "center",
  alignItems: "center",
  padding: spacing.s3,
  position: "relative",
})

const $avifBadge: ThemedStyle<ViewStyle> = ({colors, spacing}) => ({
  position: "absolute",
  top: spacing.s2,
  right: spacing.s2,
  backgroundColor: colors.primary,
  paddingHorizontal: spacing.s2,
  paddingVertical: 2,
  borderRadius: 4,
})

const $avifBadgeText: ThemedStyle<TextStyle> = ({colors}) => ({
  fontSize: 10,
  fontWeight: "bold",
  color: colors.background,
})

const $videoBadge: ThemedStyle<ViewStyle> = ({colors, spacing}) => ({
  position: "absolute",
  top: spacing.s2,
  right: spacing.s2,
  backgroundColor: colors.palette.secondary500 || colors.palette.primary500,
  paddingHorizontal: spacing.s2,
  paddingVertical: 2,
  borderRadius: 4,
})

const $videoBadgeText: ThemedStyle<TextStyle> = ({colors}) => ({
  fontSize: 10,
  fontWeight: "bold",
  color: colors.background,
})

const $placeholderText: ThemedStyle<TextStyle> = ({colors}) => ({
  fontSize: 32,
  color: colors.textDim,
})

const $placeholderSubtext: ThemedStyle<TextStyle> = ({colors, spacing}) => ({
  fontSize: 11,
  color: colors.textDim,
  marginTop: spacing.s2,
  textAlign: "center",
})

const $loadingOverlay: ThemedStyle<ViewStyle> = ({colors}) => ({
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  backgroundColor: colors.primary_foreground, // The shimmer placeholder's tone
  zIndex: 1,
})

const $videoStill = {position: "absolute", top: 0, left: 0} as const
