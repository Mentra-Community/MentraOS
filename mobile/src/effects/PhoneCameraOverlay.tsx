import {CameraView, useCameraPermissions} from "expo-camera"
import * as Haptics from "expo-haptics"
import {useEffect, useRef, useState, useSyncExternalStore, type ReactNode} from "react"
import {ActivityIndicator, Linking, Modal, Pressable, Text as RNText, View} from "react-native"

import {engine} from "@mentra/engine"
import {Button, Header, Screen, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {
  codeRead,
  completePhoneCamera,
  getPhoneCameraRequest,
  requestPhoneCodeScan,
  requestPhonePhoto,
  subscribePhoneCamera,
  type PhoneCameraRequest,
} from "@/services/phoneCameraRequest"
import {preparePhonePhoto} from "@/services/phonePhotoFile"
import showAlert from "@/utils/AlertUtils"
import {logPermissionAlert} from "@/utils/permissionLog"

function usePhoneCameraRequest() {
  return useSyncExternalStore(subscribePhoneCamera, getPhoneCameraRequest, getPhoneCameraRequest)
}

/** The header and hint for a request: the miniapp's own, else the scanner's or the photo's. */
function labels(request: PhoneCameraRequest): {title: string; hint?: string} {
  if (request.kind === "photo") return {title: translate("phoneCamera:photoTitle")}
  const qrOnly = request.options.types.length === 1 && request.options.types[0] === "qr"
  return {
    title: request.options.title?.trim() || translate(qrOnly ? "phoneCamera:defaultTitle" : "phoneCamera:scanTitle"),
    hint: request.options.hint?.trim() || translate(qrOnly ? "phoneCamera:defaultHint" : "phoneCamera:scanHint"),
  }
}

/**
 * The phone's camera, presented as a Modal over the still-mounted miniapp WebView: it scans a code
 * or takes a photo for the request pending in `phoneCameraRequest`. Do not navigate or
 * clearForeground from here — that fires UI_CLOSE.
 */
export function PhoneCameraOverlay() {
  const request = usePhoneCameraRequest()
  const {theme} = useAppTheme()
  const [permission, requestPermission] = useCameraPermissions()
  const [done, setDone] = useState(false)
  const [taking, setTaking] = useState(false)
  const camera = useRef<CameraView>(null)
  const askedPermissionForId = useRef<number | null>(null)

  useEffect(() => {
    if (typeof engine.updateUiSeams === "function") {
      engine.updateUiSeams({scanCode: requestPhoneCodeScan, takePhonePhoto: requestPhonePhoto})
    }
  }, [])

  useEffect(() => {
    setDone(false)
    setTaking(false)
    if (!request) askedPermissionForId.current = null
  }, [request?.id])

  useEffect(() => {
    if (!request || !permission || permission.granted || !permission.canAskAgain) return
    if (askedPermissionForId.current === request.id) return
    askedPermissionForId.current = request.id
    void requestPermission()
  }, [request, permission, requestPermission])

  if (!request) return null

  const requestId = request.id
  const cancel = () => completePhoneCamera({cancelled: true}, requestId)
  const {title, hint} = labels(request)

  const onScanned = ({data, type}: {data: string; type: string}) => {
    if (done || request.kind !== "scan") return
    const code = codeRead(type, data, request.options.types)
    if (!code) return
    setDone(true)
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
    completePhoneCamera(code, requestId)
  }

  const takePhoto = async () => {
    if (taking || request.kind !== "photo" || !camera.current) return
    setTaking(true)
    try {
      const picture = await camera.current.takePictureAsync({quality: 1, shutterSound: request.options.sound})
      const photo = await preparePhonePhoto(picture, request.options.maxLongSide)
      completePhoneCamera(photo, requestId)
    } catch (err) {
      console.warn("PhoneCameraOverlay: taking the photo failed", err)
      setTaking(false)
      showAlert(translate("phoneCamera:photoTitle"), translate("phoneCamera:photoFailed"), [{text: "OK"}])
    }
  }

  let body: ReactNode
  if (!permission) {
    body = (
      <View className="flex-1 items-center justify-center">
        <Text className="text-[14px]" tx="phoneCamera:checkingPermission" />
      </View>
    )
  } else if (!permission.granted) {
    body = (
      <View className="flex-1 justify-center px-6">
        <View className="rounded-xl bg-white dark:bg-zinc-900 p-6 items-center gap-3">
          <Text className="text-lg font-semibold text-center" tx="phoneCamera:permissionTitle" />
          <Text
            className="text-[13px] text-muted-foreground text-center mb-2 leading-[18px]"
            tx="phoneCamera:permissionBody"
          />
          <Button
            tx={permission.canAskAgain ? "phoneCamera:grantAccess" : "phoneCamera:openSettings"}
            onPress={async () => {
              if (permission.canAskAgain) {
                await requestPermission()
                return
              }
              try {
                await Linking.openSettings()
              } catch {
                logPermissionAlert(
                  "camera",
                  {status: permission.status, canAskAgain: permission.canAskAgain},
                  "phone_camera_permission_denied",
                )
                showAlert(
                  translate("phoneCamera:permissionDeniedTitle"),
                  translate("phoneCamera:permissionDeniedBody"),
                  [{text: "OK"}],
                )
              }
            }}
            preset="alternate"
            flexContainer={false}
          />
        </View>
      </View>
    )
  } else if (request.kind === "photo") {
    body = (
      <View className="flex-1">
        <View className="flex-1 mx-4 mt-4 rounded-xl overflow-hidden bg-black">
          <CameraView ref={camera} style={{flex: 1}} facing="back" mode="picture" />
        </View>
        <View className="items-center justify-center py-8">
          <Pressable
            testID="phone-camera-shutter"
            accessibilityRole="button"
            accessibilityLabel={translate("phoneCamera:takePhoto")}
            disabled={taking}
            onPress={takePhoto}
            className="w-[76px] h-[76px] rounded-full border-4 border-primary items-center justify-center">
            {taking ? (
              <ActivityIndicator color={theme.colors.primary} />
            ) : (
              <View className="w-[60px] h-[60px] rounded-full bg-primary" />
            )}
          </Pressable>
        </View>
      </View>
    )
  } else {
    body = (
      <View className="flex-1 mx-4 mt-4 mb-12 rounded-xl max-h-[420px] overflow-hidden bg-white">
        <CameraView
          style={{flex: 1}}
          facing="back"
          barcodeScannerSettings={{barcodeTypes: request.options.types}}
          onBarcodeScanned={done ? undefined : onScanned}
        />
        {!done && (
          <View className="absolute inset-0 items-center justify-center" pointerEvents="none">
            <View className="w-[240px] h-[240px] rounded-xl border-2 border-indigo-500" />
          </View>
        )}
        {!done && hint && (
          <View className="absolute left-0 right-0 bottom-6 items-center" pointerEvents="none">
            <RNText className="text-[13px] px-3 py-1.5 rounded-full overflow-hidden text-white bg-black/50">
              {hint}
            </RNText>
          </View>
        )}
      </View>
    )
  }

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={cancel}>
      <Screen preset="fixed" backgroundColor={theme.colors.background}>
        <Header title={title} leftIcon="chevron-left" onLeftPress={cancel} />
        {body}
      </Screen>
    </Modal>
  )
}
