package io.silentsuite.sync.ui

import android.content.Context
import android.os.Build
import android.media.AudioAttributes
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.View

/**
 * Deliberate-action haptics. In phone mode, performHapticFeedback follows
 * Android touch feedback and needs no VIBRATE permission. Explicit on mode
 * is the SilentSuite switch override: if the phone is off, Vibrator gives
 * the same small cue, which is the only path that needs VIBRATE.
 */
object Haptics {
    fun phoneEnabled(context: Context): Boolean {
        val resolver = context.contentResolver
        val enabled = Settings.System.getInt(resolver, Settings.System.HAPTIC_FEEDBACK_ENABLED, 1) != 0
        val intensity = try {
            Settings.System.getInt(resolver, "haptic_feedback_intensity", -1)
        } catch (_: SecurityException) {
            -1 // Some devices restrict this optional setting.
        }
        return enabled && intensity != 0
    }

    fun perform(view: View, kind: String, mode: String) {
        runCatching {
            if (!shouldOverride(phoneEnabled(view.context), mode)) {
                view.performHapticFeedback(constant(kind))
            } else {
                vibrate(view.context, pattern(kind))
            }
        }
    }

    internal fun shouldOverride(phoneEnabled: Boolean, mode: String) = mode == "on" && !phoneEnabled

    private fun constant(kind: String) = when (kind) {
        "selection" -> HapticFeedbackConstants.CLOCK_TICK
        "tap" -> HapticFeedbackConstants.CONTEXT_CLICK
        "success" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.CONTEXT_CLICK
        "error" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS
        else -> HapticFeedbackConstants.LONG_PRESS
    }

    // Timings with amplitudes, so the override stays a small cue instead of
    // the motor's full strength. Devices without amplitude control ignore
    // the values and play the timings as on/off.
    private fun pattern(kind: String): Pair<LongArray, IntArray> = when (kind) {
        "selection" -> longArrayOf(0, 8) to intArrayOf(0, 70)
        "tap" -> longArrayOf(0, 14) to intArrayOf(0, 100)
        "success" -> longArrayOf(0, 12, 45, 18) to intArrayOf(0, 90, 0, 120)
        "warning" -> longArrayOf(0, 28, 55, 28) to intArrayOf(0, 170, 0, 170)
        "error" -> longArrayOf(0, 35, 60, 35, 60, 35) to intArrayOf(0, 190, 0, 190, 0, 190)
        else -> longArrayOf(0, 30) to intArrayOf(0, 140)
    }

    private fun vibrate(context: Context, pattern: Pair<LongArray, IntArray>) {
        val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
        } else {
            @Suppress("DEPRECATION") context.getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
        }
        if (!vibrator.hasVibrator()) return
        val effect = VibrationEffect.createWaveform(pattern.first, pattern.second, -1)
        // Explicit in-app opt-in only. Touch usage would be dropped by the
        // phone setting this override exists to bypass.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            vibrator.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_MEDIA))
        } else {
            vibrator.vibrate(effect, AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_UNKNOWN).build())
        }
    }
}
