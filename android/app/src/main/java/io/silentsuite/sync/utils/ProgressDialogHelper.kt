package io.silentsuite.sync.utils

import android.app.Dialog
import android.content.Context
import android.view.LayoutInflater
import android.widget.ProgressBar
import android.widget.TextView
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.appDialog

object ProgressDialogHelper {

    fun createIndeterminate(
        context: Context,
        titleRes: Int,
        message: String,
        cancelable: Boolean = false
    ): Dialog {
        val builder = appDialog(context)
        val view = LayoutInflater.from(builder.context).inflate(R.layout.dialog_progress, null)
        view.findViewById<ProgressBar>(R.id.progress_bar).isIndeterminate = true
        view.findViewById<TextView>(R.id.progress_message).text = message
        return builder
            .setTitle(titleRes)
            .setView(view)
            .setCancelable(cancelable)
            .create()
    }

    fun setMessage(dialog: Dialog, message: String) {
        dialog.findViewById<TextView>(R.id.progress_message)?.text = message
    }
}
