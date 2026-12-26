package io.silentsuite.sync.ui.importlocal

import android.app.Dialog
import android.os.Handler
import android.os.Looper
import androidx.fragment.app.Fragment
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import io.silentsuite.sync.R
import io.silentsuite.sync.utils.ProgressDialogHelper

/** The copy belongs to the retained picker, but each window belongs to just one view. */
internal class DeviceImportProgress(private val picker: Fragment) : DefaultLifecycleObserver {
    private val main = Handler(Looper.getMainLooper())
    private var dialog: Dialog? = null
    private val window = object : DefaultLifecycleObserver {
        override fun onDestroy(owner: LifecycleOwner) {
            dialog?.dismiss()
            dialog = null
        }
    }

    init {
        picker.lifecycle.addObserver(this)
    }

    override fun onStart(owner: LifecycleOwner) {
        // Returning from the background can leave a duplicate prompt above this window.
        if (dialog != null) return
        picker.viewLifecycleOwner.lifecycle.addObserver(window)
        dialog = ProgressDialogHelper.createHorizontal(
            picker.requireContext(), R.string.import_dialog_title,
            picker.getString(R.string.import_dialog_adding_entries),
            iconRes = R.drawable.ic_import_export_black
        ).apply { show() }
    }

    fun update(done: Int, total: Int) {
        main.post {
            dialog?.let {
                val bar = ProgressDialogHelper.getProgressBar(it)
                bar.max = total
                bar.progress = done
            }
        }
    }

    fun close() {
        picker.lifecycle.removeObserver(this)
        picker.viewLifecycleOwnerLiveData.value?.lifecycle?.removeObserver(window)
        dialog?.dismiss()
        dialog = null
    }
}
