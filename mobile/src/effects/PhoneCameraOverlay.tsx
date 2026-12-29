import {CameraView, useCameraPermissions} from "expo-camera"
import * as Haptics from "expo-haptics"
import {useEffect, useRef, useState, useSyncExternalStore, type ReactNode} from "react"
import {ActivityIndicator, AppState, Linking, Modal, Pressable, Text as RNText, View} from "react-native"
import {useSafeAreaInsets} from "react-native-safe-area-context"

import {engine} from "@mentra/engine"
import {Button, Header, Icon, Screen, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {
  codeRead,
  completePhoneCamera,
  getPhoneCameraRequest,
  requestPhoneCodeScan,
  requestPhonePhoto,
  subscribePhoneCamera,
} from "@/services/phoneCameraRequest"
import {preparePhonePhoto} from "@/services/phonePhotoFile"
import showAlert from "@/utils/AlertUtils"
import {logPermissionAlert} from "@/utils/permissionLog"
import {pickQrFromPhoto, showNoQrInPhotoAlert} from "@/utils/qrFromPhoto"

function usePhoneCameraRequest() {
  return useSyncExternalStore(subscribePhoneCamera, getPhoneCameraRequest, getPhoneCameraRequest)
}

/**
 * The phone's camera, presented as a Modal over the still-mounted miniapp WebView, for the request pending in
 * `phoneCameraRequest`: a code to scan, or a photo. A photo is full screen, and one tap on the shutter takes it and
 * hands it back to the miniapp: no review and no confirmation (retaking is the miniapp's, later). Do not navigate or
 * clearForeground from here — that fires UI_CLOSE.
 */
export function PhoneCameraOverlay() {
  const request = usePhoneCameraRequest()
  const {theme} = useAppTheme()
  const insets = useSafeAreaInsets()
  const [permission, requestPermission, getPermission] = useCameraPermissions()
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

  // The hook reads the permission once, at mount. Read it again for every request and whenever the app comes back to
  // the foreground with one pending, so access granted in Settings (or revoked there) shows at once.
  const pending = request !== null
  useEffect(() => {
    if (!pending) return
    void getPermission()
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void getPermission()
    })
    return () => subscription.remove()
  }, [pending, request?.id, getPermission])

  useEffect(() => {
    if (!request || !permission || permission.granted || !permission.canAskAgain) return
    if (askedPermissionForId.current === request.id) return
    askedPermissionForId.current = request.id
    void requestPermission()
  }, [request, permission, requestPermission])

  if (!request) return null

  const requestId = request.id
  const cancel = () => completePhoneCamera({cancelled: true}, requestId)

  const onScanned = ({data, type}: {data: string; type: string}) => {
    if (done || request.kind !== "scan") return
    const code = codeRead(type, data, request.options.types)
    if (!code) return
    setDone(true)
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
    completePhoneCamera(code, requestId)
  }

  // A QR on this phone's own screen (a screenshot, a photo) answers a scan like the camera would, when the scan takes
  // QR codes. Cancelling the picker leaves the scanner open.
  const scanFromPhoto = async () => {
    if (done || request.kind !== "scan") return
    const result = await pickQrFromPhoto()
    if (getPhoneCameraRequest()?.id !== requestId) return
    if ("data" in result) onScanned({data: result.data, type: "qr"})
    else if ("notFound" in result) showNoQrInPhotoAlert()
  }

  const takePhoto = async () => {
    if (taking || request.kind !== "photo" || !camera.current) return
    setTaking(true)
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {})
    try {
      const picture = await camera.current.takePictureAsync({quality: 0.9})
      completePhoneCamera(await preparePhonePhoto(picture, request.options.maxLongSide), requestId)
    } catch (err) {
      console.warn("PhoneCameraOverlay: taking the photo failed", err)
      setTaking(false)
      showAlert(translate("phoneCamera:photoTitle"), translate("phoneCamera:photoFailed"), [{text: "OK"}])
    }
  }

  let permissionBody: ReactNode = null
  if (!permission) {
    permissionBody = (
      <View className="flex-1 items-center justify-center">
        <Text className="text-[14px]" tx="phoneCamera:checkingPermission" />
      </View>
    )
  } else if (!permission.granted) {
    permissionBody = (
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
  }

  if (request.kind === "photo") {
    return (
      <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={cancel} statusBarTranslucent>
        <View className="flex-1 bg-black">
          {permissionBody ?? (
            <CameraView ref={camera} style={{flex: 1}} facing="back" mode="picture" testID="phone-camera-view" />
          )}
          <Pressable
            testID="phone-camera-close"
            accessibilityRole="button"
            accessibilityLabel={translate("phoneCamera:close")}
            onPress={cancel}
            hitSlop={12}
            style={{top: insets.top + 12}}
            className="absolute left-4 w-11 h-11 rounded-full bg-black/40 items-center justify-center">
            <Icon name="x" size={24} color="white" />
          </Pressable>
          {!permissionBody && (
            <View style={{bottom: insets.bottom + 28}} className="absolute left-0 right-0 items-center">
              <Pressable
                testID="phone-camera-shutter"
                accessibilityRole="button"
                accessibilityLabel={translate("phoneCamera:takePhoto")}
                disabled={taking}
                onPress={takePhoto}
                className="w-[78px] h-[78px] rounded-full border-4 border-white items-center justify-center">
                {taking ? (
                  <ActivityIndicator color="white" />
                ) : (
                  <View className="w-[62px] h-[62px] rounded-full bg-white" />
                )}
              </Pressable>
            </View>
          )}
        </View>
      </Modal>
    )
  }

  const qrOnly = request.options.types.length === 1 && request.options.types[0] === "qr"
  const title =
    request.options.title?.trim() || translate(qrOnly ? "phoneCamera:defaultTitle" : "phoneCamera:scanTitle")
  const hint = request.options.hint?.trim() || translate(qrOnly ? "phoneCamera:defaultHint" : "phoneCamera:scanHint")
  const acceptsQr = request.options.types.includes("qr")
  const body = permissionBody ?? (
    <>
      <View
        className={`flex-1 mx-4 mt-4 ${acceptsQr ? "mb-4" : "mb-12"} rounded-xl max-h-[420px] overflow-hidden bg-white`}>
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
        {!done && (
          <View className="absolute left-0 right-0 bottom-6 items-center" pointerEvents="none">
            <RNText className="text-[13px] px-3 py-1.5 rounded-full overflow-hidden text-white bg-black/50">
              {hint}
            </RNText>
          </View>
        )}
      </View>
      {acceptsQr && (
        <View className="mx-4 mb-12">
          <Button
            tx="phoneCamera:choosePhoto"
            onPress={scanFromPhoto}
            disabled={done}
            preset="alternate"
            flexContainer={false}
          />
        </View>
      )}
    </>
  )

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={cancel}>
      <Screen preset="fixed" backgroundColor={theme.colors.background} readableWidth={false}>
        <Header title={title} leftIcon="chevron-left" onLeftPress={cancel} />
        {body}
      </Screen>
    </Modal>
  )
}
