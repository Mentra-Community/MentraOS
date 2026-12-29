import {act, render} from "@testing-library/react-native"
import {useEffect} from "react"

import {focusEffectLockScreen} from "@/contexts/NavigationHistoryContext"
import {useNavigationStore} from "@/stores/navigation"

const mockSetOptions = jest.fn()
const mockNavigation = {
  addListener: jest.fn(() => jest.fn()),
  setOptions: mockSetOptions,
}

type PreventRemoveCallback = (options: {data: {action: {type: string}}; repeat: () => void}) => void
/** The latest usePreventRemove registration, as expo-router's navigator sees it. */
const mockPreventRemove: {prevent: boolean; callback?: PreventRemoveCallback} = {prevent: false}

jest.mock("expo-router", () => ({
  // React Navigation's useFocusEffect is a focus-scoped useEffect, and these
  // screens render focused, so a plain effect reproduces both run and cleanup.
  useFocusEffect: (effect: () => void | (() => void)) => {
    const React = require("react")
    React.useEffect(effect, [effect])
  },
  useNavigation: () => mockNavigation,
  usePreventRemove: (prevent: boolean, callback?: PreventRemoveCallback) => {
    mockPreventRemove.prevent = prevent
    mockPreventRemove.callback = callback
    return jest.fn()
  },
  router: {
    back: jest.fn(),
    canGoBack: () => true,
    dismissAll: jest.fn(),
    dismissTo: jest.fn(),
    push: jest.fn(),
    replace: jest.fn(),
  },
}))

function LockedScreen() {
  focusEffectLockScreen()
  return null
}

/** A screen that only asks the navigator not to go back, as most screens do. */
function PreviousScreen({onBack}: {onBack: () => void}) {
  const {incPreventBack, decPreventBack, setAndroidBackFn} = useNavigationStore.getState()
  useEffect(() => {
    incPreventBack()
    setAndroidBackFn(onBack)
    return () => decPreventBack()
  }, [decPreventBack, incPreventBack, onBack, setAndroidBackFn])
  return null
}

/**
 * Dispatch a removal as the navigator does: while removal is prevented, the action is held
 * and handed to the callback, which lets it through by calling `repeat`.
 * Returns whether the removal went through.
 */
function dispatchRemoval(actionType: string) {
  if (!mockPreventRemove.prevent) return true
  let repeated = false
  act(() => {
    mockPreventRemove.callback?.({data: {action: {type: actionType}}, repeat: () => (repeated = true)})
  })
  return repeated
}

describe("focusEffectLockScreen", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockPreventRemove.prevent = false
    mockPreventRemove.callback = undefined
    useNavigationStore.setState({androidBackFn: undefined, preventBack: false, preventBackCount: 0})
  })

  it("claims the shared back-handler slot from the screen it was pushed on top of", () => {
    // The slot itself is platform-independent; NavigationHost is its Android
    // consumer. decPreventBack only clears androidBackFn once the prevent-back
    // count reaches zero, so the screen underneath still holds the slot when it
    // blurs — NavigationHost would run its handler (minimize / goBack) and pop
    // the user off the locked screen.
    const previousScreenBack = jest.fn()
    const previous = render(<PreviousScreen onBack={previousScreenBack} />)
    const locked = render(<LockedScreen />)
    previous.unmount()

    const {androidBackFn, preventBack} = useNavigationStore.getState()
    expect(preventBack).toBe(true)
    androidBackFn?.()
    expect(previousScreenBack).not.toHaveBeenCalled()

    locked.unmount()
    expect(useNavigationStore.getState().preventBack).toBe(false)
  })

  it("disables the back gesture on its own screen, not just navigator-wide", () => {
    // The navigator's default is `forceGestureEnabled || !preventBack`, so a
    // lingering forceGestureEnabled re-enables the iOS edge swipe everywhere.
    // A per-screen option beats that default.
    const locked = render(<LockedScreen />)
    expect(mockSetOptions).toHaveBeenCalledWith({gestureEnabled: false})

    mockSetOptions.mockClear()
    locked.unmount()
    expect(mockSetOptions).toHaveBeenCalledWith({gestureEnabled: undefined})
  })

  it("blocks a back action dispatched in JS", () => {
    render(<LockedScreen />)
    expect(dispatchRemoval("GO_BACK")).toBe(false)
    expect(dispatchRemoval("POP")).toBe(false)
  })

  it("still lets the screen's own controls leave", () => {
    // handleFinished leaves via replace() / clearHistoryAndGoHome(); blocking
    // those would strand the user on the locked screen for good.
    for (const actionType of ["REPLACE", "POP_TO_TOP", "POP_TO", "NAVIGATE"]) {
      const locked = render(<LockedScreen />)
      expect(dispatchRemoval(actionType)).toBe(true)
      locked.unmount()
    }
  })
})
