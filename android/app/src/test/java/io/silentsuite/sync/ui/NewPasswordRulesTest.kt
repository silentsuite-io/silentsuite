package io.silentsuite.sync.ui

import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.TemporaryServerErrorException
import com.etebase.client.exceptions.UnauthorizedException
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class NewPasswordRulesTest {

    @Test
    fun minimumLengthMatchesWebApp() {
        // apps/web sign-up and settings password change both use z.string().min(8).
        assertEquals(8, NewPasswordRules.MIN_LENGTH)
        assertFalse(NewPasswordRules.isLongEnough("a"))
        assertFalse(NewPasswordRules.isLongEnough("1234567"))
        assertTrue(NewPasswordRules.isLongEnough("12345678"))
    }

    @Test
    fun confirmationMustMatchExactly() {
        assertTrue(NewPasswordRules.matches("Secret123", "Secret123"))
        assertFalse(NewPasswordRules.matches("Secret123", "secret123"))
        assertFalse(NewPasswordRules.matches("Secret123", "Secret123 "))
        assertFalse(NewPasswordRules.matches("Secret123", ""))
    }

    @Test
    fun aLostAnswerIsCheckedWithTheNewPasswordBeforeAnythingIsReported() {
        fun change(error: Exception?, signIn: () -> String) =
            ChangeEncryptionPasswordActivity.changeOrConfirm("old session", { error?.let { throw it } }, signIn)
        assertEquals("old session", change(null) { error("not asked") })
        for (lost in listOf(ConnectionException("no answer"), TemporaryServerErrorException("504"))) {
            assertEquals("new session", change(lost) { "new session" })
            assertThrows(ChangeUnconfirmed::class.java) { change(lost) { throw UnauthorizedException("no") } }
        }
        // A clear refusal stays a failure.
        assertThrows(UnauthorizedException::class.java) { change(UnauthorizedException("no")) { "new session" } }
    }

    @Test
    fun aChangeIsNotSentAgainWhenItsConnectionDrops() {
        // The server saves the password, the kept connection drops, and a second change would be refused.
        fun changeAfterSignIn(client: OkHttpClient, server: MockWebServer): Int {
            server.enqueue(MockResponse().setBody("challenge"))
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST))
            server.enqueue(MockResponse().setResponseCode(401))
            fun post(path: String) = client.newCall(Request.Builder().url(server.url("/api/v1/authentication/$path/"))
                .post("body".toRequestBody()).build()).execute().use { it.body!!.string(); it.code }
            assertEquals(200, post("login_challenge"))
            return post("change_password")
        }
        MockWebServer().use { server ->
            assertEquals(401, changeAfterSignIn(OkHttpClient(), server))
            assertEquals(3, server.requestCount)
        }
        MockWebServer().use { server ->
            val client = OkHttpClient.Builder().addInterceptor(ChangeEncryptionPasswordActivity.sendChangeOnce).build()
            assertThrows(IOException::class.java) { changeAfterSignIn(client, server) }
            assertEquals(2, server.requestCount)
            server.takeRequest()
            val change = server.takeRequest()
            assertEquals("the change used the kept connection", 1, change.sequenceNumber)
            assertEquals("body", change.body.readUtf8())
        }
    }
}
