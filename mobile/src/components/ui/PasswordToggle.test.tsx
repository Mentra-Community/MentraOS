import {fireEvent, render, screen} from "@testing-library/react-native"
import {useState} from "react"

import {initI18n} from "@/i18n"

import {PasswordToggle} from "./PasswordToggle"

jest.mock("@/contexts/ThemeContext", () => ({
  useAppTheme: () => ({theme: require("@/theme").lightTheme}),
}))

beforeAll(async () => {
  await initI18n()
})

function Field() {
  const [shown, setShown] = useState(false)
  return <PasswordToggle shown={shown} onToggle={() => setShown(!shown)} color="gray" />
}

test("says what pressing it will do, and nothing of its icon", () => {
  render(<Field />)
  const toggle = screen.getByRole("button")
  expect(toggle.props.accessibilityLabel).toBe("Show password")
  // The eye is a font character; a screen reader must not reach it.
  expect(screen.queryAllByText(/./)).toEqual([])

  fireEvent.press(toggle)
  expect(screen.getByRole("button").props.accessibilityLabel).toBe("Hide password")
  fireEvent.press(screen.getByRole("button"))
  expect(screen.getByRole("button").props.accessibilityLabel).toBe("Show password")
})
