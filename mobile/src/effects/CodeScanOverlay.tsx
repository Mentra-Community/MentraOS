import {CameraView, useCameraPermissions} from "expo-camera"
import * as Haptics from "expo-haptics"
import {useEffect, useRef, useState, useSyncExternalStore, type ReactNode} from "react"
import {Linking, Modal, Text as RNText, View} from "react-native"

import {engine} from "@mentra/engine"
import {Button, Header, Screen, Text} from "@/components/ignite"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n"
import {
  codeRead,
  completeCodeScan,
  getCodeScanRequest,
  requestPhoneCodeScan,
  subscribeCodeScan,
} from "@/services/codeScanRequest"
import showAlert from "@/utils/AlertUtils"
import {logPermissionAlert} from "@/utils/permissionLog"
import {pickQrFromPhoto, showNoQrInPhotoAlert} from "@/utils/qrFromPhoto"

function useCodeScanRequest() {
  return useSyncExternalStore(subscribeCodeScan, getCodeScanRequest, getCodeScanRequest)
}

/**
 * The phone's code scanner, presented as a Modal over the still-mounted miniapp WebView, for the scan pending in
 * `codeScanRequest`. Photos don't come here: they are the phone's own camera app (`phonePhoto`). Do not navigate or
 * clearForeground from here — that fires UI_CLOSE.
 */
export function CodeScanOverlay() {
  const request = useCodeScanRequest()
  const {theme} = useAppTheme()
  const [permission, requestPermission] = useCameraPermissions()
  const [done, setDone] = useState(false)
  const askedPermissionForId = useRef<number | null>(null)

  useEffect(() => {
    if (typeof engine.updateUiSeams === "function") engine.updateUiSeams({scanCode: requestPhoneCodeScan})
  }, [])

  useEffect(() => {
    setDone(false)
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
  const cancel = () => completeCodeScan({cancelled: true}, requestId)
  const qrOnly = request.options.types.length === 1 && request.options.types[0] === "qr"
  const title =
    request.options.title?.trim() || translate(qrOnly ? "phoneCamera:defaultTitle" : "phoneCamera:scanTitle")
  const hint = request.options.hint?.trim() || translate(qrOnly ? "phoneCamera:defaultHint" : "phoneCamera:scanHint")

  const onScanned = ({data, type}: {data: string; type: string}) => {
    if (done) return
    const code = codeRead(type, data, request.options.types)
    if (!code) return
    setDone(true)
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {})
    completeCodeScan(code, requestId)
  }

  // A QR on this phone's own screen (a screenshot, a photo) answers the request
  // like a camera scan, when the request takes QR codes. Cancelling the picker
  // leaves the scanner open.
  const acceptsQr = request.options.types.includes("qr")
  const scanFromPhoto = async () => {
    if (done) return
    const result = await pickQrFromPhoto()
    if (getCodeScanRequest()?.id !== requestId) return
    if ("data" in result) onScanned({data: result.data, type: "qr"})
    else if ("notFound" in result) showNoQrInPhotoAlert()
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
  } else {
    body = (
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
