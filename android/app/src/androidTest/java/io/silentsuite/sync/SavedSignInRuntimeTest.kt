/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.etebase.client.Client
import com.etebase.client.User
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.BaseConfigurationFinder.Configuration
import io.silentsuite.sync.ui.setup.CredentialReplacement
import io.silentsuite.sync.ui.setup.SignInAgain
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import java.net.URI
import java.security.KeyStore
import java.security.ProviderException
import java.util.UUID

/** Deletes every key this app sealed a sign-in with, as a phone does that lost them. */
internal fun loseSavedSignInKeys() {
    val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    store.aliases().toList().filter { it.startsWith(KeystoreVault.ALIAS) }.forEach(store::deleteEntry)
    SavedSignIn.restartForTesting()
}

/** The saved sign-in on a real account row with the phone's own key store and real SDK sessions. */
@RunWith(AndroidJUnit4::class)
class SavedSignInRuntimeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val server = "https://etebase-fake.invalid/"
    private val account = Account("saved-sign-in-${UUID.randomUUID()}@example.invalid", App.accountType)
    private val creationId = UUID.randomUUID().toString()
    private val grant = "g".repeat(43)

    private object Broken : SignInVault {
        override fun seal(aad: ByteArray, plain: ByteArray, avoid: (String) -> Boolean) = throw ProviderException("fixture")
        override fun open(keyId: String, aad: ByteArray, sealed: ByteArray) = throw ProviderException("fixture")
    }

    private fun user(name: String, token: String = "A".repeat(40)): com.etebase.client.Account {
        val fake = FakeEtebaseServer(server).apply { signupToken = token }
        return com.etebase.client.Account.signup(
            Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl),
            User(name, "fixture@example.invalid"), "fixture-only")
    }

    private fun raw(key: String = AccountSettings.KEY_ETEBASE_SESSION): String? = manager.getUserData(account, key)
    private fun settings() = AccountSettings(context, account)

    @Before fun addRow() {
        SavedSignIn.restartForTesting()
        assertTrue(manager.addAccountExplicitly(account, null, null))
        for (adapter in ContentResolver.getSyncAdapterTypes().filter { it.accountType == account.type })
            ContentResolver.setIsSyncable(account, adapter.authority, 0)
        for ((key, value) in listOf(
            AccountSettings.KEY_SETTINGS_VERSION to AccountSettings.CURRENT_VERSION.toString(),
            AccountSettings.KEY_URI to server, AccountSettings.KEY_USERNAME to account.name,
            AccountSettings.KEY_CREATION_ID to creationId, AccountSettings.KEY_POST_LOGIN_SETUP_STATE to "COMPLETE",
        )) check(AccountSettings.writeVerified(manager, account, key, value))
    }

    @After fun removeRow() {
        SavedSignIn.restartForTesting()
        manager.removeAccountExplicitly(account)
    }

    /** As an earlier version stored it. */
    private fun storePlain(session: String) {
        manager.setUserData(account, AccountSettings.KEY_ETEBASE_SESSION, session)
        manager.setUserData(account, AccountSettings.KEY_ETEBASE_REFRESH,
            SessionGrant.encode(requireNotNull(SessionBlob.token(session)), grant))
    }

    @Test fun anExistingSignInIsSealedInPlaceAndOpensAfterARestart() {
        val session = user("existing").save(null)
        storePlain(session)
        SavedSignIn.protectExisting(context)
        for (key in listOf(AccountSettings.KEY_ETEBASE_SESSION, AccountSettings.KEY_ETEBASE_REFRESH))
            assertTrue(key, SavedSignIn.isSealed(raw(key)))
        assertFalse(grant in raw(AccountSettings.KEY_ETEBASE_REFRESH).orEmpty())
        val sealed = raw()
        // Nothing opened stays in memory across a process, and a second start changes nothing.
        SavedSignIn.restartForTesting()
        SavedSignIn.protectExisting(context)
        assertEquals(sealed, raw())
        assertEquals(session, settings().etebaseSession)
        val pair = requireNotNull(AccountSessionStore(context, account, creationId).read())
        assertEquals(session, pair.session)
        assertEquals(grant, pair.grant)
        assertEquals(creationId, raw(AccountSettings.KEY_CREATION_ID))
        assertTrue(SavedSignIn.owns(manager, account, creationId, session))
        assertFalse(SavedSignIn.owns(manager, account, creationId, user("other").save(null)))
    }

    @Test fun aRenewedSessionAndItsGrantStaySealed() {
        val old = user("renewed").save(null)
        settings().etebaseSession = old
        assertTrue(SavedSignIn.isSealed(raw()))
        val store = AccountSessionStore(context, account, creationId)
        val token = "R".repeat(40)
        val refreshed = "h".repeat(43)
        assertTrue(store.ready())
        assertTrue(store.writeGrant(SessionGrant.encode("A".repeat(40), grant)))
        assertEquals(token, SessionRenewal.renew(store, "A".repeat(40),
            refresh = { assertEquals(grant, it); SessionRenewal.Refresh.Rotated(token, refreshed) }, logout = {}))
        assertTrue(SavedSignIn.isSealed(raw()))
        assertTrue(SavedSignIn.isSealed(raw(AccountSettings.KEY_ETEBASE_REFRESH)))
        SavedSignIn.restartForTesting()
        val now = requireNotNull(store.read())
        assertEquals(token, now.token)
        assertEquals(refreshed, now.grant)
    }

    @Test fun aPhoneThatCannotSealKeepsAnExistingSignInAndAddsNoNewOne() {
        val session = user("broken").save(null)
        storePlain(session)
        SavedSignIn.restartForTesting(Broken)
        SavedSignIn.protectExisting(context)
        assertEquals(session, raw())
        assertEquals(session, settings().etebaseSession)
        // The row works as before, a renewal included.
        assertTrue(SavedSignIn.canStore(manager, account))
        val renewed = requireNotNull(SessionBlob.withToken(session, "A".repeat(40), "R".repeat(40)))
        assertTrue(AccountSessionStore(context, account, creationId).writeSession(renewed))
        assertEquals(renewed, settings().etebaseSession)
        assertNull(SavedSignIn.protect(account, creationId, listOf(AccountSettings.KEY_ETEBASE_SESSION to session)))
        // Once the phone can, the next start seals it.
        SavedSignIn.restartForTesting()
        SavedSignIn.protectExisting(context)
        assertTrue(SavedSignIn.isSealed(raw()))
        assertEquals(renewed, settings().etebaseSession)
    }

    @Test fun aKeyStoreThatDoesNotAnswerChangesNothingAndIsReadAgainLater() {
        val original = user("waiting")
        val session = original.save(null)
        settings().etebaseSession = session
        val sealed = raw()
        SavedSignIn.restartForTesting(Broken)
        val store = AccountSessionStore(context, account, creationId)
        // A network-like failure: the sync repeats and nobody is asked to sign in.
        assertTrue(runCatching { settings().etebaseSession }.exceptionOrNull() is ConnectionException)
        assertTrue(runCatching { store.read() }.exceptionOrNull() is IOException)
        assertFalse(store.ready())
        assertFalse(SignInAgain.lost(context, ExactAccountIdentity(account.type, account.name, creationId)))
        assertFalse(store.writeSession(original.save(null)))
        assertTrue(runCatching { CredentialReplacement(context, account, creationId) }.isFailure)
        assertEquals(sealed, raw())
        SavedSignIn.restartForTesting()
        assertEquals(session, settings().etebaseSession)
    }

    @Test fun aLostKeyAsksToSignInAgainAndOnlyTheSameAccountTakesTheRow() {
        val row = ExactAccountIdentity(account.type, account.name, creationId)
        val original = user("lost")
        settings().etebaseSession = original.save(null)
        val notes = PendingNotesStore.forIdentity(context, account.type, account.name, creationId)
        assertTrue(notes.saveLocal("note", "notebook", "r1", byteArrayOf(1, 2, 3), isCreate = false)
            is PendingNotesStore.SaveOutcome.Saved)
        try {
            loseSavedSignInKeys()
            val sealed = raw()
            assertTrue(runCatching { settings().etebaseSession }.exceptionOrNull() is UnauthorizedException)
            assertNull(AccountSessionStore(context, account, creationId).read())
            assertTrue(SignInAgain.lost(context, row))
            SavedSignIn.protectExisting(context)
            assertEquals(sealed, raw())

            val target = CredentialReplacement(context, account, creationId)
            assertTrue(target.lost && target.current())
            fun signedIn(session: String) = target.Verified(Configuration(URI(server), account.name, session, null))
            assertTrue(runCatching { signedIn(user("someone-else").save(null)) }.isFailure)
            // The same account at another server is not this row's account either.
            val elsewhere = requireNotNull(SessionBlob.withServer(original.save(null), "https://other.invalid/"))
            assertTrue(runCatching { signedIn(elsewhere) }.isFailure)
            assertEquals(sealed, raw())

            val next = original.save(null)
            assertTrue(signedIn(next).save(active = { true }))
            SavedSignIn.restartForTesting()
            assertEquals(next, settings().etebaseSession)
            assertFalse(SignInAgain.lost(context, row))
            assertEquals(creationId, raw(AccountSettings.KEY_CREATION_ID))
            assertEquals("the unsent note is still there", 1, notes.unsynced().count)
        } finally {
            notes.discard("note")
            // Tests after this one need a device without any note store.
            PendingNotesStore.identityDir(context.noBackupFilesDir, account.type, account.name, creationId).deleteRecursively()
        }
    }

    @Test fun aKeyThatIsThereButStaysUnusableLeadsToSigningInAgainInTheSameRow() {
        val row = ExactAccountIdentity(account.type, account.name, creationId)
        val original = user("unusable")
        val session = original.save(null)
        settings().etebaseSession = session
        val sealed = requireNotNull(raw())
        val broken = sealed.split('.')[1]
        // The phone's real key store, except that this one key fails.
        val vault = object : SignInVault by KeystoreVault {
            override fun open(keyId: String, aad: ByteArray, sealed: ByteArray) =
                if (keyId == broken) throw ProviderException("fixture") else KeystoreVault.open(keyId, aad, sealed)
        }
        var time = System.currentTimeMillis()
        SavedSignIn.restartForTesting(vault) { time }
        repeat(2) {
            assertTrue(runCatching { settings().etebaseSession }.exceptionOrNull() is ConnectionException)
            assertFalse(SignInAgain.lost(context, row))
            time += 60 * 60 * 1000L
        }
        assertTrue(SignInAgain.lost(context, row))
        assertTrue(runCatching { settings().etebaseSession }.exceptionOrNull() is UnauthorizedException)
        assertEquals("nothing is removed", sealed, raw())
        val target = CredentialReplacement(context, account, creationId)
        assertTrue(target.lost)
        assertTrue(target.Verified(Configuration(URI(server), account.name, session, null)).save(active = { true }))
        assertFalse(SignInAgain.lost(context, row))
        assertEquals(session, settings().etebaseSession)
        assertFalse(broken == raw()?.split('.')?.get(1))
        assertEquals(creationId, raw(AccountSettings.KEY_CREATION_ID))
        // The key opens again after all: later tests start without a note about it.
        SavedSignIn.restartForTesting()
        manager.setUserData(account, AccountSettings.KEY_ETEBASE_SESSION, sealed)
        assertEquals(session, settings().etebaseSession)
    }

    @Test fun anAccountWhoseSignInIsLostCanStillBeRemoved() {
        settings().etebaseSession = user("removed").save(null)
        loseSavedSignInKeys()
        assertNotNull(raw())
        assertTrue(DepartingSession.removeExplicitly(manager, account, creationId))
        assertFalse(account in manager.getAccountsByType(account.type))
    }

    @Test fun theWebHomesSecretIsSealedKeptForItsProfileAndReplacedOnlyWhenLost() {
        val key = "saved_sign_in_web_secret_v1"
        fun secret(web: String = "profile-one") = SavedSignIn.webSecret(manager, account, creationId, web)
        fun value(saved: SavedValue) = (saved as SavedValue.Value).text
        val first = value(secret())
        assertTrue(Regex("[0-9a-f]{64}").matches(first))
        val stored = raw(key)
        assertTrue(SavedSignIn.isSealed(stored))
        assertFalse(first in stored.orEmpty())
        SavedSignIn.restartForTesting()
        assertEquals(first, value(secret()))
        // A key store that fails for now neither replaces it nor makes it look missing.
        SavedSignIn.restartForTesting(Broken)
        assertTrue(secret() === SavedValue.Unavailable)
        assertEquals(stored, raw(key))
        SavedSignIn.restartForTesting()
        // Another row gets nothing, another profile and a phone that lost its keys get a new one.
        assertTrue(SavedSignIn.webSecret(manager, account, UUID.randomUUID().toString(), "profile-one") === SavedValue.Unavailable)
        val second = value(secret("profile-two"))
        assertFalse(first == second)
        loseSavedSignInKeys()
        val third = value(secret("profile-two"))
        assertFalse(second == third)
        assertEquals(third, value(secret("profile-two")))
        // Without a stored one, a phone that can't seal is told apart from one that can't answer.
        assertTrue(SavedSignIn.forgetWebSecret(manager, account))
        SavedSignIn.restartForTesting(Broken)
        assertTrue(secret() === SavedValue.None)
        assertNull(raw(key))
    }
}
