package io.silentsuite.sync.ui

import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.View

/**
 * Haptic feedback, used sparingly and by meaning. The vocabulary mirrors the
 * web app's haptics helper so the same gesture feels the same everywhere:
 *
 * - [selection]: a barely-there tick when a choice changes.
 * - [tap]: a light confirmation for a primary action just committed to.
 * - [success]: a soft confirmation when an outcome lands well.
 * - [warning]: a firmer pulse for a destructive confirmation.
 * - [error]: a distinct rejection pulse for a failed outcome.
 * - [longPress]: one solid pulse when a long press engages.
 *
 * Only outcomes and committed choices buzz; ordinary taps, scrolling and
 * typing never do. Feedback goes through [View.performHapticFeedback]
 * without FLAG_IGNORE_GLOBAL_SETTING, so the system haptic setting is
 * always respected, and no VIBRATE permission is needed for this path.
 */
object Haptics {

    fun selection(view: View) = perform(view, HapticFeedbackConstants.CLOCK_TICK)

    fun tap(view: View) = perform(view, HapticFeedbackConstants.CONTEXT_CLICK)

    fun success(view: View) = perform(
        view,
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            HapticFeedbackConstants.CONFIRM
        } else {
            HapticFeedbackConstants.CONTEXT_CLICK
        }
    )

    fun warning(view: View) = perform(view, HapticFeedbackConstants.LONG_PRESS)

    fun error(view: View) = perform(
        view,
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            HapticFeedbackConstants.REJECT
        } else {
            HapticFeedbackConstants.LONG_PRESS
        }
    )

    fun longPress(view: View) = perform(view, HapticFeedbackConstants.LONG_PRESS)

    private fun perform(view: View, constant: Int) {
        // Never let feedback break the action it confirms.
        runCatching { view.performHapticFeedback(constant) }
    }
}
