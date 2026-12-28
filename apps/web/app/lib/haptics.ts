/**
 * Haptic feedback, used sparingly and by meaning.
 *
 * The vocabulary is deliberately small so the same gesture always feels the
 * same across the app:
 *
 * - selection: a barely-there tick when a choice changes (navigation tab,
 *   view switch, pull-to-refresh arming). Never on scroll or typing.
 * - tap: a light confirmation for a primary action the user just committed
 *   to (the floating add button, completing a task).
 * - success: a soft double pulse when an outcome the user was waiting for
 *   lands well (a success toast).
 * - warning: a firmer double pulse for a destructive confirmation or a
 *   warning outcome.
 * - error: a distinct triple pulse for a failed outcome, so failure can be
 *   told apart from success without looking.
 * - longPress: one solid pulse when a long press engages (calendar drag).
 *
 * Rules that keep this professional rather than buzzy:
 * - Only outcomes and committed choices buzz. Ordinary taps, scrolling,
 *   typing and hovering never do.
 * - Calls are throttled, so a burst of toasts or rapid tab switches cannot
 *   turn into a continuous vibration.
 * - Nothing fires while the page is hidden.
 * - A reduced-motion preference suppresses haptics too: the web has no
 *   haptic-specific setting to read, and reduced motion is the closest
 *   signal that the user wants less sensory feedback. On Android the
 *   native side uses the system haptic setting directly.
 * - Platforms without the Vibration API (iOS Safari) are a silent no-op.
 *   In the Android app the WebView can vibrate because the host declares
 *   the normal VIBRATE permission.
 */

export type HapticKind = 'selection' | 'tap' | 'success' | 'warning' | 'error' | 'longPress'

const PATTERNS: Record<HapticKind, number | number[]> = {
  selection: 8,
  tap: 14,
  success: [12, 45, 18],
  warning: [28, 55, 28],
  error: [35, 60, 35, 60, 35],
  longPress: 30,
}

/** Minimum gap between two haptics, so feedback never stacks into a buzz. */
const MIN_INTERVAL_MS = 90

let lastFiredAt = 0

function suppressed(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return true
  if (typeof document !== 'undefined' && document.hidden) return true
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return true
  }
  return false
}

export function haptic(kind: HapticKind): void {
  if (suppressed()) return
  const now = Date.now()
  if (now - lastFiredAt < MIN_INTERVAL_MS) return
  lastFiredAt = now
  try {
    navigator.vibrate(PATTERNS[kind])
  } catch {
    // A browser that refuses vibration must never break the action itself.
  }
}

/** Test hook: forget the throttle clock between cases. */
export function resetHapticThrottleForTests(): void {
  lastFiredAt = 0
}
