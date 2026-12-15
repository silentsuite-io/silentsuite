/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.app.Dialog
import android.os.Bundle
import android.widget.Toast
import androidx.fragment.app.DialogFragment
import androidx.lifecycle.lifecycleScope
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.utils.ProgressDialogHelper
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class LoginCredentialsChangeFragment : DialogFragment() {
    private lateinit var account: Account
    private var lease: SetupSecretHolder.OwnerLease? = null
    private var bindingToken: SetupSecretHolder.BindingToken? = null
    private var operation: SetupSecretHolder.OperationToken? = null
    private var started = false
    private val instanceNonce = UUID.randomUUID().toString()

    override fun onCreateDialog(savedInstanceState: Bundle?): Dialog {
        isCancelable = false
        return ProgressDialogHelper.createIndeterminate(
            requireContext(),
            R.string.sign_in_again,
            getString(R.string.sign_in_again_progress)
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        account = requireArguments().getParcelable(ARG_ACCOUNT)!!
    }

    override fun onStart() {
        super.onStart()
        if (started) return
        started = true

        lease = parseLeaseRef()?.let(SetupSecretHolder::resolve)
        bindingToken = lease?.let { SetupSecretHolder.bind(it, this, instanceNonce) }
        operation = lease?.let(SetupSecretHolder::beginOperation)
        val credentials = operation?.credentials
        if (bindingToken == null || credentials == null) {
            Logger.log.warning("Updated login credentials expired before configuration detection")
            if (bindingToken == null)
                lease?.let(SetupSecretHolder::retireUnboundOrRebinding)
            else
                bindingToken?.let { SetupSecretHolder.releaseBinding(it, this, changingConfigurations = false) }
            bindingToken = null
            parentFragmentManager.beginTransaction()
                    .add(DetectConfigurationFragment.NothingDetectedFragment.newInstance(R.string.setup_state_expired), null)
                    .commitAllowingStateLoss()
            dismissAllowingStateLoss()
        } else {
            findConfiguration(credentials)
        }
    }

    override fun onDestroy() {
        bindingToken?.let {
            SetupSecretHolder.releaseBinding(it, this, activity?.isChangingConfigurations == true)
        }
        bindingToken = null
        super.onDestroy()
    }

    private class Result(val error: Throwable?, val verified: CredentialReplacement.Verified?)

    private fun findConfiguration(credentials: LoginCredentials) {
        val mfaPrompt = MfaCodePrompt.forFragment(this)
        val context = requireContext().applicationContext
        lifecycleScope.launch {
            val data = try {
                withContext(Dispatchers.IO) {
                    val target = requireNotNull(credentials.replacement)
                    check(target.account == account && target.current())
                    val config = BaseConfigurationFinder(context, credentials, mfaPrompt).findInitialConfiguration()
                    if (config.isFailed) Result(config.error, null) else Result(null, target.Verified(config))
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                Logger.log.warning("Updated configuration detection failed: ${e.javaClass.name}")
                null
            }
            // The user may be in the authenticator app when the sign-in finishes; publish on return.
            val host = activity ?: return@launch
            publishWhenHostStarted(lifecycle, host.lifecycle) { onLoadFinished(data) }
        }
    }

    private fun onLoadFinished(data: Result?) {
        val currentLease = lease
        val currentBinding = bindingToken
        val currentOperation = operation
        if (currentLease == null || currentBinding == null || currentOperation == null ||
            !SetupSecretHolder.compareBinding(currentBinding, this) ||
            !SetupSecretHolder.compareOperation(currentOperation)) return
        if (!listOf(
                SetupSecretHolder.CommitKind.SETTINGS_WRITE,
                SetupSecretHolder.CommitKind.HOLDER_MUTATION,
                SetupSecretHolder.CommitKind.UI_PUBLICATION,
                SetupSecretHolder.CommitKind.DISMISSAL,
            ).all { SetupSecretHolder.commitIfCurrent(currentOperation, it) }) return
        if (data?.error != null) {
            NothingDetectedFragment.forLoginError(data.error, messageResource(data.error))?.let {
                parentFragmentManager.beginTransaction().add(it, null).commitAllowingStateLoss()
            }
        } else {
            val saved = try {
                data?.verified?.save(active = { SetupSecretHolder.compareOperation(currentOperation) }) == true
            } catch (e: Exception) {
                Logger.log.warning("Updated credentials could not be saved: ${e.javaClass.name}")
                false
            }
            if (saved) {
                Toast.makeText(requireContext(), R.string.sign_in_again_success, Toast.LENGTH_LONG).show()
            } else {
                parentFragmentManager.beginTransaction()
                    .add(NothingDetectedFragment.newInstance(R.string.sign_in_again_failed), null)
                    .commitAllowingStateLoss()
            }
        }

        SetupSecretHolder.revoke(currentLease)
        dismissAllowingStateLoss()
    }

    private fun messageResource(error: Throwable?): Int = when (LoginFailureMessagePolicy.messageFor(error)) {
        LoginFailureMessagePolicy.Message.Authentication -> R.string.login_wrong_username_or_password
        LoginFailureMessagePolicy.Message.Connection -> R.string.login_connection_error
        LoginFailureMessagePolicy.Message.Generic -> R.string.login_error_generic
        LoginFailureMessagePolicy.Message.ClientCertificateRequired -> R.string.login_client_certificate_required
        LoginFailureMessagePolicy.Message.ClientCertificateRejected -> R.string.login_client_certificate_rejected
    }

    private fun parseLeaseRef(): SetupSecretHolder.LeaseRefV1? {
        val args = arguments ?: return null
        if ((args.get(ARG_LEASE_VERSION) as? Int) != SetupSecretHolder.LEASE_REF_VERSION) return null
        val ownerId = args.getString(ARG_LEASE_OWNER)?.takeIf { it.isNotBlank() } ?: return null
        val generation = (args.get(ARG_LEASE_GENERATION) as? Long)?.takeIf { it > 0 } ?: return null
        val kind = runCatching {
            SetupSecretHolder.LeaseKind.valueOf(args.getString(ARG_LEASE_KIND).orEmpty())
        }.getOrNull() ?: return null
        if (kind != SetupSecretHolder.LeaseKind.CREDENTIAL_CHANGE) return null
        return SetupSecretHolder.LeaseRefV1(ownerId, generation, kind)
    }


    class NothingDetectedFragment : DialogFragment() {

        override fun onCreateDialog(savedInstanceState: Bundle?): Dialog {
            return MaterialAlertDialogBuilder(requireActivity())
                    .setTitle(R.string.login_failed_title)
                    .setIcon(R.drawable.ic_error_dark)
                    .setMessage(mfaMessage() ?: getString(requireArguments().getInt(KEY_MESSAGE_RES)))
                    .setNeutralButton(R.string.login_view_logs) { _, _ ->
                        startActivity(DebugInfoActivity.newIntent(requireContext()))
                    }
                    .setPositiveButton(android.R.string.ok) { dialog, which ->
                        // dismiss
                    }
                    .create()
        }

        private fun mfaMessage(): String? {
            val kind = requireArguments().getString(KEY_MFA_KIND) ?: return null
            val failure = MfaFailure(MfaFailure.Kind.valueOf(kind), requireArguments().getLong(KEY_MFA_RETRY_AFTER))
            return MfaMessages.text(requireContext(), failure)
        }

        companion object {
            private const val KEY_MESSAGE_RES = "message_res"
            private const val KEY_MFA_KIND = "mfa_failure"
            private const val KEY_MFA_RETRY_AFTER = "mfa_retry_after"

            fun newInstance(messageRes: Int): NothingDetectedFragment {
                val args = Bundle()
                args.putInt(KEY_MESSAGE_RES, messageRes)
                val fragment = NothingDetectedFragment()
                fragment.arguments = args
                return fragment
            }

            /** The sign-in error dialog, or null after a cancelled two-factor step, which shows nothing. */
            fun forLoginError(error: Throwable?, messageRes: Int): NothingDetectedFragment? = when {
                error !is MfaFailure -> newInstance(messageRes)
                error.kind == MfaFailure.Kind.Cancelled -> null
                else -> newInstance(messageRes).apply {
                    requireArguments().putString(KEY_MFA_KIND, error.kind.name)
                    requireArguments().putLong(KEY_MFA_RETRY_AFTER, error.retryAfterSeconds)
                }
            }
        }
    }

    companion object {
        protected val ARG_ACCOUNT = "account"
        private const val ARG_LEASE_VERSION = "lease_ref_version"
        private const val ARG_LEASE_OWNER = "lease_owner_v1"
        private const val ARG_LEASE_GENERATION = "lease_generation_v1"
        private const val ARG_LEASE_KIND = "lease_kind_v1"

        fun newInstance(account: Account, credentials: LoginCredentials): LoginCredentialsChangeFragment {
            val lease = SetupSecretHolder.issue(
                SetupSecretHolder.LeaseKind.CREDENTIAL_CHANGE,
                credentials,
                bound = false,
            )
            val reference = SetupSecretHolder.reference(lease)
            val frag = LoginCredentialsChangeFragment()
            val args = Bundle(5)
            args.putParcelable(ARG_ACCOUNT, account)
            args.putInt(ARG_LEASE_VERSION, SetupSecretHolder.LEASE_REF_VERSION)
            args.putString(ARG_LEASE_OWNER, reference.ownerId)
            args.putLong(ARG_LEASE_GENERATION, reference.generation)
            args.putString(ARG_LEASE_KIND, reference.kind.name)
            frag.arguments = args
            return frag
        }
    }
}
