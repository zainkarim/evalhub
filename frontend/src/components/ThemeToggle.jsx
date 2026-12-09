import { Monitor, Moon, Sun } from "lucide-react"
import { useState } from "react"
import { THEME_VALUES, useTheme } from "../context/theme-context"
import ConfirmDialog from "./ui/ConfirmDialog"

const LABELS = { light: "light", dark: "dark", system: "system" }
const ICONS = { light: Sun, dark: Moon, system: Monitor }

// One icon button that steps through light -> dark -> system, skipping any choice
// that would look the same as now, so every click visibly switches the theme
// (e.g. from dark, one click goes to light, not to a "system" that is also dark).
// 36px square, so it fits next to the bell and the account button at 390px.
//
// A click that would take the page from dark to light (a sudden jump in
// brightness) asks first, for light-sensitive users such as people with
// photosensitive epilepsy. Cancel is the default focus, so Enter or Esc keeps
// dark mode. The warning is on by default; "Don't warn me again" here, or the
// setting in the account menu (UserMenu), turns it off.
function nextVisibleTheme(preference, resolved, resolveFor) {
  const start = THEME_VALUES.indexOf(preference)
  for (let step = 1; step <= THEME_VALUES.length; step++) {
    const candidate = THEME_VALUES[(start + step) % THEME_VALUES.length]
    if (resolveFor(candidate) !== resolved) return candidate
  }
  return THEME_VALUES[(start + 1) % THEME_VALUES.length]
}

function ThemeToggle({ className = "" }) {
  const { preference, resolved, setPreference, resolveFor, brightWarning, setBrightWarning } = useTheme()
  const [pending, setPending] = useState(null)
  const [dontWarn, setDontWarn] = useState(false)
  const next = nextVisibleTheme(preference, resolved, resolveFor)
  const label = `Theme: ${LABELS[preference]}. Click for ${LABELS[next]}`
  const Icon = ICONS[preference]

  function handleClick() {
    if (brightWarning && resolved === "dark" && resolveFor(next) === "light") {
      setDontWarn(false)
      setPending(next)
      return
    }
    setPreference(next)
  }

  function confirmSwitch() {
    if (dontWarn) setBrightWarning(false)
    setPreference(pending)
    setPending(null)
  }

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        aria-label={label}
        title={label}
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted hover:bg-surface-2 hover:text-ink ${className}`}
      >
        <Icon aria-hidden="true" className="h-4 w-4" />
      </button>
      <ConfirmDialog
        open={pending !== null}
        title="Switch to light mode?"
        description="The screen will get much brighter all at once. If sudden changes in brightness affect you, for example with photosensitive epilepsy, lower your screen brightness before you continue."
        confirmLabel="Switch to light mode"
        cancelLabel="Stay in dark mode"
        onConfirm={confirmSwitch}
        onCancel={() => setPending(null)}
      >
        <label className="mt-4 flex items-start gap-3 text-sm text-ink">
          <input
            type="checkbox"
            checked={dontWarn}
            onChange={(event) => setDontWarn(event.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-primary-ink"
          />
          <span>
            Don’t warn me again
            <span className="block text-muted">You can turn it back on in the account menu.</span>
          </span>
        </label>
      </ConfirmDialog>
    </>
  )
}

export default ThemeToggle
