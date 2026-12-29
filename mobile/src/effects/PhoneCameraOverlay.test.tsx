import {act, render} from "@testing-library/react-native"
import {AppState, type AppStateStatus} from "react-native"

import {PhoneCameraOverlay} from "./PhoneCameraOverlay"
import {completePhoneCamera, requestPhonePhoto} from "@/services/phoneCameraRequest"

const mockDenied = {granted: false, canAskAgain: false, status: "denied"}
const mockGranted = {granted: true, canAskAgain: true, status: "granted"}
let mockStored: typeof mockDenied | typeof mockGranted = mockDenied
const mockGetPermission = jest.fn(async () => mockStored)

jest.mock("expo-camera", () => {
  const React = require("react")
  const {View} = require("react-native")
  return {
    CameraView: React.forwardRef(function CameraView(props: object, _ref: unknown) {
      return <View {...props} />
    }),
    useCameraPermissions: () => {
      const [permission, setPermission] = React.useState(mockDenied)
      const read = React.useCallback(async () => {
        const next = await mockGetPermission()
        setPermission(next)
        return next
      }, [])
      return [permission, jest.fn(), read]
    },
  }
})
jest.mock("expo-haptics", () => ({impactAsync: jest.fn(async () => {}), notificationAsync: jest.fn(async () => {})}))
jest.mock("react-native-safe-area-context", () => ({useSafeAreaInsets: () => ({top: 0, bottom: 0, left: 0, right: 0})}))
jest.mock("@mentra/engine", () => ({engine: {updateUiSeams: jest.fn()}}))
jest.mock("@/contexts/ThemeContext", () => ({useAppTheme: () => ({theme: {colors: {}}})}))
jest.mock("@/i18n", () => ({translate: (key: string) => key}))
jest.mock("@/services/phonePhotoFile", () => ({preparePhonePhoto: jest.fn()}))
jest.mock("@/utils/AlertUtils", () => jest.fn())
jest.mock("@/utils/permissionLog", () => ({logPermissionAlert: jest.fn()}))
jest.mock("@/components/ignite", () => {
  const {Text, Pressable} = require("react-native")
  return {
    Icon: () => null,
    Header: () => null,
    Screen: ({children}: {children: unknown}) => children,
    Text: ({tx}: {tx: string}) => <Text>{tx}</Text>,
    Button: ({tx, onPress}: {tx: string; onPress: () => void}) => (
      <Pressable onPress={onPress}>
        <Text>{tx}</Text>
      </Pressable>
    ),
  }
})

test("access granted in Settings shows the camera when the app comes back", async () => {
  let onChange!: (state: AppStateStatus) => void
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_type: string, listener: typeof onChange) => {
    onChange = listener
    return {remove: jest.fn()}
  }) as typeof AppState.addEventListener)

  const screen = render(<PhoneCameraOverlay />)
  let photo!: Promise<unknown>
  await act(async () => {
    photo = requestPhonePhoto({})
  })
  expect(screen.getByText("phoneCamera:openSettings")).toBeTruthy()
  expect(screen.queryByTestId("phone-camera-shutter")).toBeNull()

  mockStored = mockGranted
  await act(async () => onChange("active"))
  expect(screen.getByTestId("phone-camera-shutter")).toBeTruthy()

  act(() => completePhoneCamera({cancelled: true}))
  await expect(photo).resolves.toEqual({cancelled: true})
})
