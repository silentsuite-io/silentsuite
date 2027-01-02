package io.silentsuite.sync.ui

import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.TemporaryServerErrorException
import com.etebase.client.exceptions.UnauthorizedException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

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
}
