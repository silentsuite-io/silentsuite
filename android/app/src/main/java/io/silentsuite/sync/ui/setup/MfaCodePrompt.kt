package io.silentsuite.sync.ui.setup

import android.app.Activity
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
import androidx.activity.ComponentActivity
import androidx.appcompat.app.AlertDialog
import androidx.fragment.app.Fragment
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.LifecycleOwner
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputLayout
import io.silentsuite.sync.R
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * The sign-in code step, shown while a login waits on a network thread.
 *
 * A stop (the user switching to the authenticator app) only delays the prompt: it shows, or stays
 * open, until the next start. Destroying [lifecycle] answers null; a recreated screen starts the
 * sign-in again, and the unused challenge expires on the server. Once the time left runs out the
 * prompt is dismissed and a late answer is ignored.
 */
internal class MfaCodePrompt(
    private val lifecycle: Lifecycle,
    /** Runs on the thread that owns [lifecycle]. */
    private val onMain: (Runnable) -> Unit,
    /** Shows the prompt; completes the answer on Verify or cancel, and closes when it completes. */
    private val present: (Request, CompletableFuture<MfaCode?>) -> Unit,
) : MfaCodeProvider {
    data class Request(val methods: List<String>, val method: String, val previousCodeInvalid: Boolean)

    /** Kept across retries, so a wrong recovery code asks for a recovery code again. */
    @Volatile private var method: String? = null

    override fun requestCode(methods: List<String>, previousCodeInvalid: Boolean, timeoutMillis: Long): MfaCode? {
        val first = method?.takeIf { it in methods }
            ?: listOf(TOTP, RECOVERY).firstOrNull { it in methods }
            ?: return null
        if (timeoutMillis <= 0) return null
        val answer = CompletableFuture<MfaCode?>()
        onMain(Runnable { attach(Request(methods, first, previousCodeInvalid), answer) })
        val code = try {
            answer.get(timeoutMillis, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            // An answer racing the timeout is dropped too; completing also closes the prompt.
            answer.complete(null)
            null
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            answer.complete(null)
            null
        } catch (_: ExecutionException) {
            null
        }
        if (code != null) method = code.method
        return code
    }

    private fun attach(request: Request, answer: CompletableFuture<MfaCode?>) {
        if (answer.isDone) return
        if (lifecycle.currentState == Lifecycle.State.DESTROYED) {
            answer.complete(null)
            return
        }
        var presented = false
        val observer = object : LifecycleEventObserver {
            override fun onStateChanged(source: LifecycleOwner, event: Lifecycle.Event) {
                if (event == Lifecycle.Event.ON_DESTROY) {
                    answer.complete(null)
                } else if (!presented && !answer.isDone &&
                    (event == Lifecycle.Event.ON_START || event == Lifecycle.Event.ON_RESUME)) {
                    presented = true
                    present(request, answer)
                }
            }
        }
        answer.whenComplete { _, _ -> onMain(Runnable { lifecycle.removeObserver(observer) }) }
        lifecycle.addObserver(observer)
    }

    companion object {
        const val TOTP = "totp"
        const val RECOVERY = "recovery"

        fun forFragment(fragment: Fragment): MfaCodePrompt {
            val main = Handler(Looper.getMainLooper())
            return MfaCodePrompt(fragment.lifecycle, { main.post(it) }) { request, answer ->
                showDialog(fragment.activity, main, request, answer)
            }
        }

        fun forActivity(activity: ComponentActivity): MfaCodePrompt {
            val main = Handler(Looper.getMainLooper())
            return MfaCodePrompt(activity.lifecycle, { main.post(it) }) { request, answer ->
                showDialog(activity, main, request, answer)
            }
        }

        private fun showDialog(host: Activity?, main: Handler, request: Request, answer: CompletableFuture<MfaCode?>) {
            val activity = host ?: run {
                answer.complete(null)
                return
            }
            var current = request.method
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
            if (request.previousCodeInvalid) field.error = activity.getString(R.string.mfa_err_invalid)
            switchMethod.visibility =
                if (TOTP in request.methods && RECOVERY in request.methods) View.VISIBLE else View.GONE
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
            dialog.setOnShowListener {
                val verify = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
                verify.setOnClickListener {
                    val code = input.text?.toString()?.trim().orEmpty()
                    if (code.isNotEmpty()) answer.complete(MfaCode(current, code))
                }
                input.setOnEditorActionListener { _, actionId, _ ->
                    (actionId == EditorInfo.IME_ACTION_DONE).also { if (it) verify.performClick() }
                }
                input.requestFocus()
            }
            dialog.setOnDismissListener { _: DialogInterface -> answer.complete(null) }
            // An answer, a timeout or the screen going away all close the dialog. On destroy this
            // runs on the main thread, before the window is gone.
            answer.whenComplete { _, _ ->
                val close = Runnable { if (dialog.isShowing) dialog.dismiss() }
                if (Looper.myLooper() == Looper.getMainLooper()) close.run() else main.post(close)
            }
            dialog.show()
            // A timeout between the start check and show() already ran the close above.
            if (answer.isDone) dialog.dismiss()
        }
    }
}
