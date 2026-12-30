package io.silentsuite.sync.ui

import android.content.Context
import android.content.res.Configuration
import androidx.appcompat.app.AppCompatDelegate
import androidx.appcompat.view.ContextThemeWrapper
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R

/**
 * The start of every native question. Inflate its content with `builder.context`.
 *
 * Android can put an activity's resources back on the system's light or dark setting without telling the
 * activity. The builder would then read its background from the system's palette, and the dialog its text
 * from the app's: dark on dark. So the question gets the app's choice itself, worked out as AppCompat does.
 */
internal fun appDialog(context: Context): MaterialAlertDialogBuilder {
    val night = when (AppCompatDelegate.getDefaultNightMode()) {
        AppCompatDelegate.MODE_NIGHT_YES -> Configuration.UI_MODE_NIGHT_YES
        AppCompatDelegate.MODE_NIGHT_NO -> Configuration.UI_MODE_NIGHT_NO
        else -> context.applicationContext.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
    }
    val base = ContextThemeWrapper(context, R.style.AppTheme_Material3).apply {
        applyOverrideConfiguration(Configuration().apply {
            fontScale = 0f // Unset, so the text size stays the person's.
            setLocales(context.resources.configuration.locales)
            uiMode = night
        })
    }
    // Some screens still use the older theme. A new theme takes nothing over from it.
    val theme = base.resources.newTheme().apply { applyStyle(R.style.AppTheme_Material3, true) }
    return MaterialAlertDialogBuilder(ContextThemeWrapper(base, theme))
}
