import { useCallback, useEffect, useMemo, useState } from "react"
import { BRIGHT_WARNING_STORAGE_KEY, THEME_STORAGE_KEY, THEME_VALUES, ThemeContext } from "./theme-context"

const DARK_QUERY = "(prefers-color-scheme: dark)"
// The browser toolbar colour (UTD Green, the same as --c-primary in light mode).
const BAR_COLOR = { light: "#154734", dark: "#154734" }

// Storage can throw (private window, blocked site data), so never trust it.
function readStored() {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY)
    return THEME_VALUES.includes(value) ? value : "system"
  } catch {
    return "system"
  }
}

function writeStored(value) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, value)
  } catch {
    // The choice just won't survive a reload.
  }
}

// The dark-to-light warning is on by default; only an explicit "off" turns it off.
function readBrightWarning() {
  try {
    return localStorage.getItem(BRIGHT_WARNING_STORAGE_KEY) !== "off"
  } catch {
    return true
  }
}

function writeBrightWarning(on) {
  try {
    localStorage.setItem(BRIGHT_WARNING_STORAGE_KEY, on ? "on" : "off")
  } catch {
    // The choice just won't survive a reload.
  }
}

function systemIsDark() {
  return window.matchMedia(DARK_QUERY).matches
}

export function ThemeProvider({ children }) {
  const [preference, setPreferenceState] = useState(readStored)
  const [systemDark, setSystemDark] = useState(systemIsDark)
  const [brightWarning, setBrightWarningState] = useState(readBrightWarning)

  // Follow the OS only while the preference is "system". The cleanup removes the
  // listener when the preference changes or the provider unmounts.
  useEffect(() => {
    if (preference !== "system") return undefined
    const query = window.matchMedia(DARK_QUERY)
    const onChange = (event) => setSystemDark(event.matches)
    query.addEventListener("change", onChange)
    return () => query.removeEventListener("change", onChange)
  }, [preference])

  const resolved = preference === "system" ? (systemDark ? "dark" : "light") : preference

  // Mirror the resolved theme onto <html> (the inline script in index.html did
  // the same before first paint).
  useEffect(() => {
    const root = document.documentElement
    root.classList.toggle("dark", resolved === "dark")
    root.style.colorScheme = resolved
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", BAR_COLOR[resolved])
  }, [resolved])

  const setPreference = useCallback((value) => {
    if (!THEME_VALUES.includes(value)) return
    // The OS may have changed while nobody was listening; refresh it here.
    setSystemDark(systemIsDark())
    setPreferenceState(value)
    writeStored(value)
  }, [])

  // What a preference would show right now ("system" asks the OS at call time).
  const resolveFor = useCallback((value) => (value === "system" ? (systemIsDark() ? "dark" : "light") : value), [])

  const setBrightWarning = useCallback((on) => {
    setBrightWarningState(on)
    writeBrightWarning(on)
  }, [])

  // light -> dark -> system -> light ...
  const cycle = useCallback(() => {
    setPreference(THEME_VALUES[(THEME_VALUES.indexOf(preference) + 1) % THEME_VALUES.length])
  }, [preference, setPreference])

  const value = useMemo(
    () => ({ preference, resolved, setPreference, cycle, resolveFor, brightWarning, setBrightWarning }),
    [preference, resolved, setPreference, cycle, resolveFor, brightWarning, setBrightWarning],
  )

  return <ThemeContext value={value}>{children}</ThemeContext>
}
