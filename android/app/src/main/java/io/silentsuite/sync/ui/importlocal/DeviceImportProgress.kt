package io.silentsuite.sync.ui.importlocal

import android.app.Dialog
import android.os.Handler
import android.os.Looper
import androidx.fragment.app.Fragment
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.Observer
import io.silentsuite.sync.R
import io.silentsuite.sync.utils.ProgressDialogHelper

/** The copy belongs to the retained picker, but each window belongs to just one view. */
internal class DeviceImportProgress(private val picker: Fragment) : DefaultLifecycleObserver {
    private val main = Handler(Looper.getMainLooper())
    private var dialog: Dialog? = null
    private val views = Observer<LifecycleOwner> { owner ->
        if (owner != null) {
            owner.lifecycle.addObserver(this)
            dialog = ProgressDialogHelper.createHorizontal(
                picker.requireContext(), R.string.import_dialog_title,
                picker.getString(R.string.import_dialog_adding_entries),
                iconRes = R.drawable.ic_import_export_black
            ).apply { show() }
        }
    }

    init {
        picker.viewLifecycleOwnerLiveData.observe(picker, views)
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

    override fun onDestroy(owner: LifecycleOwner) {
        dialog?.dismiss()
        dialog = null
    }

    fun close() {
        picker.viewLifecycleOwnerLiveData.removeObserver(views)
        picker.viewLifecycleOwnerLiveData.value?.lifecycle?.removeObserver(this)
        dialog?.dismiss()
        dialog = null
    }
}
