/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.accounts.Account
import android.accounts.AccountManager
import android.app.job.JobScheduler
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Bundle
import android.provider.CalendarContract
import androidx.core.content.ContextCompat
import androidx.test.platform.app.InstrumentationRegistry
import com.etebase.client.Client
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.SavedSignIn
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.awaitSystemSync
import io.silentsuite.sync.syncadapter.requestSyncDispatchOverride
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebCalendarWake
import kotlinx.coroutines.runBlocking
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.unifiedpush.android.connector.internal.MessagingReceiverImpl
import org.unifiedpush.android.connector.internal.RaiseToForegroundService
import java.io.IOException
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

internal const val WAKE_ORIGIN = "https://push.example.org"

/** A sync server that knows only the wake routes, and an ntfy that answers from this process. */
internal class CalendarWakeFixture(private val context: Context, private val account: Account, private val generation: String) :
    AutoCloseable {
    val requests = CopyOnWriteArrayList<String>()
    /** Extras of each calendar sync the app asked Android for. */
    val dispatched = CopyOnWriteArrayList<Bundle>()
    @Volatile var online = true
    @Volatile var answering = true
    @Volatile var token: String? = null
    @Volatile var registration: JSONObject? = null
    @Volatile var id: String? = null
    @Volatile var active = false
    val challenge = encode(ByteArray(32) { 7 })
    private val previousInterceptor = HttpClient.testInterceptor
    private val previousDispatch = requestSyncDispatchOverride

    private val push = object : BroadcastReceiver() {
        override fun onReceive(receiver: Context, intent: Intent) {
            if (intent.action != "org.unifiedpush.android.distributor.REGISTER") return
            assertFalse("no server key is sent", intent.hasExtra("vapid"))
            token = intent.getStringExtra("token")
            if (answering) endpoint("$WAKE_ORIGIN/upAAAAbbbb1234?up=1")
        }
    }

    init {
        val manager = AccountManager.get(context)
        val fake = FakeEtebaseServer()
        val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
        useSessionOfAnyAccount(context, account, com.etebase.client.Account.signup(client,
            User("wake-${System.nanoTime()}", "fixture@example.invalid"), "stand-in-server-only").save(null))
        check(manager.getUserData(account, AccountSettings.KEY_CREATION_ID) == generation)
        HttpClient.testInterceptor = Interceptor(::serve)
        requestSyncDispatchOverride = { owner, authority, extras ->
            if (owner == account && extras.containsKey(EXTRA_CALENDAR_WAKE)) {
                assertEquals(CalendarContract.AUTHORITY, authority)
                dispatched += Bundle(extras)
            }
        }
        CalendarWake.pushAppForTesting = context.packageName
        ContextCompat.registerReceiver(context, push, IntentFilter().apply {
            addAction("org.unifiedpush.android.distributor.REGISTER")
            addAction("org.unifiedpush.android.distributor.UNREGISTER")
        }, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    private fun serve(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val path = request.url.encodedPath.substringAfter("/api/v1/calendar-wake/", "other")
        if (!online || path == "other") throw IOException("the wake fixture has no route")
        assertTrue(request.header("Authorization")!!.startsWith("Token "))
        val body = request.body?.let {
            assertEquals("application/json", it.contentType().toString())
            JSONObject(Buffer().also(it::writeTo).readUtf8())
        }
        requests += "${request.method} $path"
        val target = path.removePrefix("registration/").substringBefore('/')
        var code = 200
        when {
            path.isEmpty() -> return respond(request, 200, """{"version":1,"origin":"$WAKE_ORIGIN","later":true}""")
            request.method == "PUT" -> {
                if (id != target) active = false
                id = target
                registration = body
            }
            request.method == "DELETE" -> {
                if (id == target) id = null
                return respond(request, 204, "")
            }
            path.endsWith("/confirm/") -> when {
                id != target -> return respond(request, 404, """{"code":"unknown_registration"}""")
                body!!.getString("challenge") != challenge -> return respond(request, 403, """{"code":"invalid_challenge"}""")
                else -> active = true
            }
            path != "registration/" -> code = 404
        }
        return respond(request, code, JSONObject().put("id", id ?: JSONObject.NULL).put("active", active && id != null)
            .put("expiresAt", JSONObject.NULL).put("lastError", JSONObject.NULL).toString())
    }

    private fun respond(request: okhttp3.Request, code: Int, body: String) = Response.Builder().request(request)
        .protocol(Protocol.HTTP_1_1).code(code).message("fixture").body(body.toResponseBody("application/json".toMediaType())).build()

    fun endpoint(url: String) = send("NEW_ENDPOINT") { putExtra("endpoint", url) }

    private fun send(event: String, extras: Intent.() -> Unit) = context.sendBroadcast(
        Intent("org.unifiedpush.android.connector.$event").setPackage(context.packageName)
            .putExtra("token", token).apply(extras))

    /** Encrypts for the keys the app registered, as the server does, and delivers it as ntfy does. */
    fun push(kind: String, registration: String? = id) = send("MESSAGE") {
        val keys = requireNotNull(this@CalendarWakeFixture.registration)
        putExtra("bytesMessage", encrypt(
            """{"v":1,"k":"$kind","r":"$registration","c":"$challenge"}""".toByteArray(), keys.getString("p256dh"), keys.getString("auth")))
    }

    val record get() = CalendarWake.store(context).get(generation)

    /** One job pass on this thread, in place of Android's scheduler. */
    fun reconcile() {
        settle()
        context.getSystemService(JobScheduler::class.java).cancel(CalendarWakeJob.JOB_ID)
        CalendarWakeJob.runPass(context)
    }

    /** Waits for queued push and connector work. */
    fun settle() {
        val done = java.util.concurrent.CountDownLatch(1)
        CalendarWake.onWorker("fixture") { done.countDown() }
        assertTrue(done.await(10, java.util.concurrent.TimeUnit.SECONDS))
    }

    /** The switch in the web settings, without its page. */
    private val setting = WebCalendarWake(context, ExactAccountIdentity(account.type, account.name, generation))

    /** From the web settings to an active registration, as if the consent dialog was answered. */
    fun turnOnThroughSettings() {
        awaitSystemSync("the switch to be usable") { switch().let { it.second && it.third } }
        assertEquals(WAKE_ORIGIN, runBlocking { setting.discover() }.origin)
        assertEquals("nothing is saved before consent", WakePhase.OFF, record?.phase ?: WakePhase.OFF)
        assertFalse(connectorEnabled())
        runBlocking { setting.turnOn(WAKE_ORIGIN) }
        awaitSystemSync("ntfy's answer") { record?.enrollment?.endpoint != null }
        assertTrue(connectorEnabled())
        awaitSystemSync("the registration") { reconcile(); id != null && id == record?.enrollment?.id }
        push("verify")
        awaitSystemSync("the confirmation") { reconcile(); record?.phase == WakePhase.ACTIVE }
        assertTrue(active)
        assertTrue("the switch shows it", switch().first)
    }

    fun turnOff() = setting.turnOff()

    /** Checked, enabled and visible, as shown now. */
    fun switch(): Triple<Boolean, Boolean, Boolean> = runBlocking { setting.snapshot() }
        .let { Triple(it.optBoolean("on"), it.optBoolean("enabled"), it.getBoolean("visible")) }

    fun connectorEnabled() = calendarWakeConnectorEnabled(context)

    override fun close() {
        CalendarWake.turnOff(context, generation)
        settle()
        CalendarWake.store(context).remove(generation)
        CalendarWake.applyComponentState(context)
        context.getSystemService(JobScheduler::class.java).cancel(CalendarWakeJob.JOB_ID)
        context.unregisterReceiver(push)
        CalendarWake.pushAppForTesting = null
        requestSyncDispatchOverride = previousDispatch
        HttpClient.testInterceptor = previousInterceptor
    }

    private companion object {
        fun encode(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

        fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
            init(SecretKeySpec(key, "HmacSHA256"))
            parts.forEach { update(it) }
            doFinal()
        }

        /** RFC 8291 with a fresh sender key; independent of the connector's own code. */
        fun encrypt(content: ByteArray, p256dh: String, auth: String): ByteArray {
            val receiver = Base64.getUrlDecoder().decode(p256dh)
            val curve = AlgorithmParameters.getInstance("EC").run {
                init(ECGenParameterSpec("secp256r1"))
                getParameterSpec(ECParameterSpec::class.java)
            }
            val sender = KeyPairGenerator.getInstance("EC").run {
                initialize(ECGenParameterSpec("secp256r1"))
                generateKeyPair()
            }
            fun fixed(value: BigInteger) = value.toByteArray().let { ByteArray(maxOf(0, 32 - it.size)) + it.takeLast(32).toByteArray() }
            val point = (sender.public as ECPublicKey).w
            val senderKey = byteArrayOf(4) + fixed(point.affineX) + fixed(point.affineY)
            val secret = KeyAgreement.getInstance("ECDH").run {
                init(sender.private)
                doPhase(KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(
                    BigInteger(1, receiver.copyOfRange(1, 33)), BigInteger(1, receiver.copyOfRange(33, 65))), curve)), true)
                generateSecret()
            }
            val one = byteArrayOf(1)
            val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }
            val input = hmac(hmac(Base64.getUrlDecoder().decode(auth), secret),
                "WebPush: info\u0000".toByteArray(), receiver, senderKey, one)
            val key = hmac(salt, input)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.ENCRYPT_MODE,
                    SecretKeySpec(hmac(key, "Content-Encoding: aes128gcm\u0000".toByteArray(), one).copyOf(16), "AES"),
                    GCMParameterSpec(128, hmac(key, "Content-Encoding: nonce\u0000".toByteArray(), one).copyOf(12)))
            }
            return salt + byteArrayOf(0, 0, 16, 0, 65) + senderKey + cipher.doFinal(content + byteArrayOf(2))
        }
    }
}

internal fun calendarWakeConnectorStates(context: Context): List<Int> =
    listOf(MessagingReceiverImpl::class.java, RaiseToForegroundService::class.java).map {
        context.packageManager.getComponentEnabledSetting(ComponentName(context, it))
    }

/** Only for a settled state: the app switches the two parts one after the other. */
internal fun calendarWakeConnectorEnabled(context: Context): Boolean {
    context.packageManager.run {
        assertFalse("off in the installed manifest", getReceiverInfo(ComponentName(context, MessagingReceiverImpl::class.java),
            PackageManager.MATCH_DISABLED_COMPONENTS).enabled)
        assertFalse("off in the installed manifest", getServiceInfo(ComponentName(context, RaiseToForegroundService::class.java),
            PackageManager.MATCH_DISABLED_COMPONENTS).enabled)
    }
    val states = calendarWakeConnectorStates(context)
    val enabled = states.map { it == PackageManager.COMPONENT_ENABLED_STATE_ENABLED }.distinct()
    assertEquals("both connector parts change together: $states", 1, enabled.size)
    return enabled.single()
}

/** The fixture signs up a new stand-in account, which the row would refuse as another one's. */
private fun useSessionOfAnyAccount(context: Context, account: Account, session: String?) {
    check(AccountSettings.writeVerified(AccountManager.get(context), account, SavedSignIn.KEY_OWNER, null))
    AccountSettings(context, account).etebaseSession = session
}

/**
 * Runs on the account created by the previous release. Called from the upgrade lane's last step, where the
 * calendar is active again and both Android switches are on.
 */
internal fun checkCalendarWakeAfterUpgrade(context: Context, account: Account, generation: String) {
    assertEquals("the upgrade turned nothing on", null, CalendarWake.store(context).get(generation))
    assertFalse(calendarWakeConnectorEnabled(context))
    val session = AccountSettings(context, account).etebaseSession
    val before = requireNotNull(SystemSyncPolicy(context).read(account, generation))
    CalendarWakeFixture(context, account, generation).use { fixture ->
        fixture.turnOnThroughSettings()
        assertNotNull(fixture.registration)
        fixture.push("wake  ")
        awaitSystemSync("the upgraded account's wake to ask for a sync") { fixture.dispatched.size == 1 }
    }
    useSessionOfAnyAccount(context, account, session)
    assertFalse(calendarWakeConnectorEnabled(context))
    assertEquals("the sync choices are unchanged", before, SystemSyncPolicy(context).read(account, generation))
    InstrumentationRegistry.getInstrumentation().waitForIdleSync()
}
