/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import android.os.SystemClock
import io.silentsuite.sync.ClientCertificateAlerts
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.ui.webapp.CustomSyncServer
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/** The requests of one sign-in at the user's own server, and why it failed as a word the sign-in page knows. */
internal class OwnServerSignIn(
    private val server: CustomSyncServer,
    codes: MfaCodeProvider,
    clock: () -> Long = { SystemClock.elapsedRealtime() },
) {
    private val alerts = ClientCertificateAlerts()
    private val mfa = MfaLoginInterceptor(codes, clock)

    /** [certified] already has Android's trust and the KeyChain selection for this server. */
    fun client(certified: OkHttpClient): OkHttpClient = server.restrict(certified).newBuilder()
        // The person may still have to trust the server's certificate or type a code, so only each read is limited.
        .callTimeout(0, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .addInterceptor(alerts.interceptor(EtebaseClientCertificates.origin(server.base)))
        .addInterceptor(mfa)
        // The second-factor request starts below the outer check.
        .addInterceptor(server.destination)
        .build()

    fun reason(error: Throwable): String {
        mfa.failure()?.let {
            return when (it.kind) {
                MfaFailure.Kind.Cancelled -> "cancelled"
                MfaFailure.Kind.Expired -> "expired"
                MfaFailure.Kind.Locked -> "locked"
                MfaFailure.Kind.Unavailable -> "mfaUnavailable"
            }
        }
        val message = LoginFailureMessagePolicy.messageFor(error)
        return when (if (message == LoginFailureMessagePolicy.Message.Authentication) message else alerts.current ?: message) {
            LoginFailureMessagePolicy.Message.Authentication -> "credentials"
            LoginFailureMessagePolicy.Message.Connection -> "connection"
            LoginFailureMessagePolicy.Message.ClientCertificateRequired -> "certificateRequired"
            LoginFailureMessagePolicy.Message.ClientCertificateRejected -> "certificateRejected"
            LoginFailureMessagePolicy.Message.Generic -> "failed"
        }
    }
}
