package io.silentsuite.sync.ui.importlocal

import android.content.Context
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat

/** Runtime permissions for "Import from an account on this phone". Checked again right before the copy. */
internal object DeviceImportAccess {
    fun granted(context: Context, permissions: List<String>): Boolean = permissions.all {
        ContextCompat.checkSelfPermission(context, it) == PackageManager.PERMISSION_GRANTED
    }
}
