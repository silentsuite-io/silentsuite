package io.silentsuite.sync.ui.setup

import android.content.DialogInterface
import android.os.Handler
import android.os.Looper
import android.text.InputFilter
import android.text.InputType
import android.view.LayoutInflater
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.fragment.app.Fragment
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputLayout
import io.silentsuite.sync.R
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException

/**
 * The sign-in code step, shown over [fragment] while its login waits on a network thread. The
 * answer is null when the user cancels or [fragment] goes away; a recreated fragment starts the
 * sign-in again, and the unused challenge expires on the server.
 */
internal class MfaCodePrompt(private val fragment: Fragment) : MfaCodeProvider {
    private val main = Handler(Looper.getMainLooper())

    /** Kept across retries, so a wrong recovery code asks for a recovery code again. */
    @Volatile private var method: String? = null

    override fun requestCode(methods: List<String>, previousCodeInvalid: Boolean): MfaCode? {
        if (Looper.myLooper() == Looper.getMainLooper()) return null
        val answer = CompletableFuture<MfaCode?>()
        main.post { show(methods, previousCodeInvalid, answer) }
        return try {
            answer.get()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            null
        } catch (_: ExecutionException) {
            null
        }
    }

    private fun show(methods: List<String>, previousCodeInvalid: Boolean, answer: CompletableFuture<MfaCode?>) {
        val activity = fragment.activity
        if (activity == null || !fragment.isAdded || !fragment.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            answer.complete(null)
            return
        }
        val canUseTotp = TOTP in methods
        val canUseRecovery = RECOVERY in methods
        if (!canUseTotp && !canUseRecovery) {
            answer.complete(null)
            return
        }
        var current = method?.takeIf { it in methods } ?: if (canUseTotp) TOTP else RECOVERY

        val view = LayoutInflater.from(activity).inflate(R.layout.dialog_mfa_code, null)
        val prompt = view.findViewById<TextView>(R.id.mfa_prompt)
        val field = view.findViewById<TextInputLayout>(R.id.mfa_code)
        val input = requireNotNull(field.editText)
        val switchMethod = view.findViewById<Button>(R.id.mfa_switch_method)
        fun applyMethod() {
            val totp = current == TOTP
            prompt.setText(if (totp) R.string.mfa_enter_totp else R.string.mfa_enter_recovery)
            switchMethod.setText(if (totp) R.string.mfa_use_recovery else R.string.mfa_use_totp)
            input.inputType = if (totp) InputType.TYPE_CLASS_NUMBER else
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            input.filters = arrayOf(InputFilter.LengthFilter(if (totp) 6 else 32))
        }
        applyMethod()
        if (previousCodeInvalid) field.error = activity.getString(R.string.mfa_err_invalid)
        switchMethod.visibility = if (canUseTotp && canUseRecovery) View.VISIBLE else View.GONE
        switchMethod.setOnClickListener {
            current = if (current == TOTP) RECOVERY else TOTP
            input.text = null
            field.error = null
            applyMethod()
        }

        val dialog = MaterialAlertDialogBuilder(activity)
            .setTitle(R.string.mfa_title)
            .setView(view)
            .setNegativeButton(R.string.mfa_cancel, null)
            .setPositiveButton(R.string.mfa_verify, null)
            .create()
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_DESTROY) dialog.dismiss()
        }
        dialog.setOnShowListener {
            val verify = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
            verify.setOnClickListener {
                val code = input.text?.toString()?.trim().orEmpty()
                if (code.isEmpty()) return@setOnClickListener
                method = current
                answer.complete(MfaCode(current, code))
                dialog.dismiss()
            }
            input.setOnEditorActionListener { _, actionId, _ ->
                (actionId == EditorInfo.IME_ACTION_DONE).also { if (it) verify.performClick() }
            }
            input.requestFocus()
        }
        dialog.setOnDismissListener { _: DialogInterface ->
            fragment.lifecycle.removeObserver(observer)
            answer.complete(null)
        }
        fragment.lifecycle.addObserver(observer)
        dialog.show()
    }

    private companion object {
        const val TOTP = "totp"
        const val RECOVERY = "recovery"
    }
}
