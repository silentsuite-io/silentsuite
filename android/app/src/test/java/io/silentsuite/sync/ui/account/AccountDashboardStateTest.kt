package io.silentsuite.sync.ui.account

import io.silentsuite.sync.notes.NotesNetworkPolicy.Blocker
import io.silentsuite.sync.syncadapter.SyncSchedule
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.AccountInfo
import io.silentsuite.sync.ui.webapp.notesNetworkHold
import io.silentsuite.sync.ui.webapp.notesSyncLabel
import io.silentsuite.sync.ui.webapp.reduceWebHomeState
import io.silentsuite.sync.ui.webapp.webHomePresentation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AccountDashboardStateTest {
    private val windows = SyncLifecycleWindows(interruptionAfterMillis = 100)
    private fun input(
        loaded: Boolean = true, loadFailed: Boolean = false, running: Boolean = false, pending: Boolean = false,
        setup: Boolean = true, master: Boolean = true, permission: Boolean = true, provider: Boolean = true,
        collections: Boolean = true,
        status: SyncStatusStore.Status? = SyncStatusStore.Status(), now: Long = 10,
    ) = AccountDashboardInput(loaded, running, setup, master, permission, provider, collections, status,
        loadFailed = loadFailed, pending = pending, now = now, windows = windows)

    @Test fun `restored base reducer blocks remain deterministic`() {
        assertEquals(AccountDashboardState.LOADING, reduceAccountDashboardState(input(loaded = false)).state)
        assertEquals(AccountDashboardLabel.STORAGE,
            presentAccountDashboard(reduceAccountDashboardState(input(loadFailed = true)), null).label)
        assertEquals(AccountDashboardState.SETUP_REQUIRED, reduceAccountDashboardState(input(setup = false)).state)
        assertEquals(AccountDashboardState.RUNNING, reduceAccountDashboardState(input(running = true, master = false)).state)
        assertEquals(AccountDashboardBlock.MASTER_SYNC, reduceAccountDashboardState(input(master = false)).blockedBy)
        assertEquals(AccountDashboardBlock.PERMISSION, reduceAccountDashboardState(input(permission = false)).blockedBy)
        assertEquals(AccountDashboardBlock.PROVIDER, reduceAccountDashboardState(input(provider = false)).blockedBy)
        assertTrue(reduceAccountDashboardState(input(collections = false)).setupDueToMissingCollections)
    }

    @Test fun `lifecycle precedence is requested queued running settling then terminal`() {
        val request = SyncStatusStore.Status(activeRequestId = "request", requestedAt = 1)
        assertEquals(AccountDashboardState.REQUESTED, reduceAccountDashboardState(input(status = request)).state)
        assertEquals(AccountDashboardState.QUEUED, reduceAccountDashboardState(input(status = request, pending = true)).state)
        assertEquals(AccountDashboardState.RUNNING, reduceAccountDashboardState(input(status = request, running = true)).state)
        val attempt = request.copy(activeAttemptId = "attempt", attemptStartedAt = 1)
        assertEquals(AccountDashboardState.SETTLING, reduceAccountDashboardState(input(status = attempt)).state)
        val overdue = attempt.copy(attemptStartedAt = 1)
        assertEquals(AccountDashboardState.SETTLING, reduceAccountDashboardState(input(status = overdue, now = 101)).state)
        assertEquals(AccountDashboardState.RUNNING, reduceAccountDashboardState(input(status = overdue, now = 101, running = true)).state)
        assertEquals(AccountDashboardState.QUEUED, reduceAccountDashboardState(input(status = request, now = 101, pending = true)).state)
    }

    @Test fun `queued and requested work leave the permission action available`() {
        val request = SyncStatusStore.Status(activeRequestId = "request", requestedAt = 1)
        for (blocked in listOf(input(permission = false, pending = true),
            input(permission = false, status = request), input(permission = false, pending = true, status = request))) {
            val model = reduceAccountDashboardState(blocked)
            assertEquals(AccountDashboardBlock.PERMISSION, model.blockedBy)
            assertEquals(AccountDashboardAction.FIX_PERMISSIONS, presentAccountDashboard(model, null).action)
            assertEquals(AccountDashboardState.RUNNING, reduceAccountDashboardState(blocked.copy(running = true)).state)
        }
    }

    @Test fun `platform pending outranks historical outcomes without a durable request`() {
        val historicalFailure = SyncStatusStore.Status(lastFailureAt = 1,
            lastFailureCategory = SyncStatusStore.FailureCategory.NETWORK)
        assertEquals(AccountDashboardState.QUEUED,
            reduceAccountDashboardState(input(status = historicalFailure, pending = true)).state)
        assertEquals(AccountDashboardState.QUEUED,
            reduceAccountDashboardState(input(status = SyncStatusStore.Status(), pending = true)).state)
    }

    @Test fun `Notes settings show real work before an automatic network hold`() {
        val notes = AccountInfo.ServiceInfo()
        fun label() = notesSyncLabel(notes, master = true, loadFailed = false)
        val wifi = setOf(Blocker.NOTES_SETTING)
        assertEquals(AccountDashboardLabel.CHECKING, notesSyncLabel(null, true, false))
        assertEquals(AccountDashboardLabel.STORAGE, notesSyncLabel(null, true, true))
        assertEquals(AccountDashboardLabel.NEVER_SYNCED, label())
        assertEquals("wifi", notesNetworkHold(label(), wifi))
        notes.status = SyncStatusStore.Status(lastSuccessAt = 1)
        assertEquals(AccountDashboardLabel.SYNCED, label())
        assertEquals("wifi", notesNetworkHold(label(), setOf(Blocker.ACCOUNT_WIFI_ONLY)))
        assertEquals("savedWifi", notesNetworkHold(label(), wifi + Blocker.ACCOUNT_NETWORK_NAME))
        assertNull(notesNetworkHold(label(), emptySet()))
        notes.pending = true
        assertEquals(AccountDashboardLabel.QUEUED, label())
        assertNull(notesNetworkHold(label(), wifi))
        notes.refreshing = true
        assertEquals(AccountDashboardLabel.SYNCING, label())
        assertNull(notesNetworkHold(label(), wifi))
        notes.refreshing = false
        notes.pending = false
        notes.status = SyncStatusStore.Status(lastFailureAt = 2,
            lastFailureCategory = SyncStatusStore.FailureCategory.NETWORK)
        assertEquals(AccountDashboardLabel.NETWORK, label())
        assertNull(notesNetworkHold(label(), wifi))
    }

    @Test fun `work that only waits keeps the last result on the web home`() {
        val failed = SyncStatusStore.Status(lastSuccessAt = 1, lastFailureAt = 2,
            lastFailureCategory = SyncStatusStore.FailureCategory.NETWORK)
        val request = failed.copy(activeRequestId = "request", requestedAt = 3)
        for (waiting in listOf(input(status = failed, pending = true), input(status = request),
            input(status = request, pending = true)))
            assertEquals(SyncStatusStore.FailureCategory.NETWORK, reduceWebHomeState(waiting).failure)
        val synced = SyncStatusStore.Status(lastSuccessAt = 1)
        assertEquals(AccountDashboardState.SUCCESS, reduceWebHomeState(input(status = synced, pending = true)).state)
        assertEquals(AccountDashboardState.REQUESTED,
            reduceWebHomeState(input(status = synced.copy(activeRequestId = "request", requestedAt = 3))).state)
        assertEquals(AccountDashboardState.QUEUED,
            reduceWebHomeState(input(status = SyncStatusStore.Status(), pending = true)).state)
        assertEquals(AccountDashboardState.RUNNING,
            reduceWebHomeState(input(status = failed, pending = true, running = true)).state)
    }

    @Test fun `v1 incomplete contact evidence is interruption not generic failure`() {
        val reduced = reduceAccountDashboardState(input(status = SyncStatusStore.Status(
            lastSuccessAt = 1, latestGenerationIncomplete = true, pendingChildren = 1)))
        assertEquals(AccountDashboardState.INTERRUPTED, reduced.state)
        assertEquals(AccountDashboardLabel.INTERRUPTED, presentAccountDashboard(reduced, 1).label)
    }

    @Test fun `every terminal category has specific non generic presentation`() {
        SyncStatusStore.FailureCategory.values().forEach { category ->
            val model = reduceAccountDashboardState(input(status = SyncStatusStore.Status(
                lastFailureAt = 2, lastFailureCategory = category)))
            val presentation = presentAccountDashboard(model, 2)
            assertFalse("$category selected generic attention", presentation.label == AccountDashboardLabel.NEEDS_ATTENTION)
        }
    }

    @Test fun `every terminal category uses its approved label icon tone and action`() {
        val expected = mapOf(
            SyncStatusStore.FailureCategory.AUTHENTICATION to listOf(AccountDashboardLabel.AUTHENTICATION, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.OPEN_ACCOUNT_SETTINGS),
            SyncStatusStore.FailureCategory.PERMISSION to listOf(AccountDashboardLabel.PERMISSION_NEEDED, AccountDashboardIcon.PERMISSION, AccountDashboardTone.WARNING, AccountDashboardAction.FIX_PERMISSIONS),
            SyncStatusStore.FailureCategory.CONFIGURATION to listOf(AccountDashboardLabel.CONFIGURATION, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.OPEN_SYNC_SETTINGS),
            SyncStatusStore.FailureCategory.SETUP_REQUIRED to listOf(AccountDashboardLabel.SETUP_NEEDED, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.REVIEW_SETUP),
            SyncStatusStore.FailureCategory.INTERRUPTED to listOf(AccountDashboardLabel.INTERRUPTED, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.RETRY_SYNC),
            SyncStatusStore.FailureCategory.NETWORK to listOf(AccountDashboardLabel.NETWORK, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.RETRY_SYNC),
            SyncStatusStore.FailureCategory.PROVIDER to listOf(AccountDashboardLabel.PROVIDER, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.RETRY_SYNC),
            SyncStatusStore.FailureCategory.STORAGE to listOf(AccountDashboardLabel.STORAGE, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.RETRY_SYNC),
            SyncStatusStore.FailureCategory.PARENT_REFRESH to listOf(AccountDashboardLabel.PARENT_REFRESH, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.RETRY_SYNC),
            SyncStatusStore.FailureCategory.CHILD_REMOVED to listOf(AccountDashboardLabel.CHILD_REMOVED, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.RETRY_SYNC),
            SyncStatusStore.FailureCategory.UNKNOWN to listOf(AccountDashboardLabel.UNKNOWN, AccountDashboardIcon.WARNING, AccountDashboardTone.WARNING, AccountDashboardAction.RETRY_SYNC),
        )
        expected.forEach { (category, semantics) ->
            val presentation = presentAccountDashboard(reduceAccountDashboardState(input(status = SyncStatusStore.Status(
                lastFailureAt = 2, lastFailureCategory = category))), 2)
            assertEquals(category.name, semantics[0], presentation.label)
            assertEquals(category.name, semantics[1], presentation.icon)
            assertEquals(category.name, semantics[2], presentation.tone)
            assertEquals(category.name, semantics[3], presentation.action)
        }
    }

    @Test fun `a past success cannot cover a missing job or displace another service error`() {
        val success = input(status = SyncStatusStore.Status(lastSuccessAt = 5))
        val missing = success.copy(schedule = SyncSchedule.MISSING)
        val unscheduled = reduceAccountDashboardState(missing)
        assertEquals(AccountDashboardState.UNSCHEDULED, unscheduled.state)
        assertEquals(AccountDashboardAction.OPEN_SYNC_SETTINGS, presentAccountDashboard(unscheduled, null).action)
        assertEquals(AccountDashboardLabel.CONFIGURATION, webHomePresentation(listOf(reduceWebHomeState(missing))).label)
        val manual = success.copy(schedule = SyncSchedule.MANUAL)
        assertEquals(unscheduled, reduceWebHomeState(missing.copy(pending = true)))
        assertEquals(AccountDashboardState.MANUAL, reduceWebHomeState(manual.copy(pending = true)).state)
        assertEquals(AccountDashboardAction.SYNC_NOW, presentAccountDashboard(reduceAccountDashboardState(manual), 5).action)
        assertEquals(AccountDashboardLabel.MANUAL, webHomePresentation(listOf(reduceWebHomeState(manual))).label)
        val denied = reduceAccountDashboardState(input(permission = false))
        val network = AccountDashboardModel(AccountDashboardState.TRANSIENT, failure = SyncStatusStore.FailureCategory.NETWORK)
        for (problem in listOf(denied, network))
            assertEquals(problem, aggregateAccountDashboard(listOf(unscheduled, problem)))
    }

    @Test fun `structural storage and explicit v2 terminal result outrank timestamp ties`() {
        val successAtMaximum = SyncStatusStore.Status(
            lastSuccessAt = Long.MAX_VALUE,
            lastFailureAt = Long.MAX_VALUE,
            lastFailureCategory = SyncStatusStore.FailureCategory.NETWORK,
            lastTerminalAt = Long.MAX_VALUE,
            lastTerminalResult = SyncStatusStore.TerminalResult.SUCCESS,
        )
        assertEquals(AccountDashboardState.SUCCESS, reduceAccountDashboardState(input(status = successAtMaximum)).state)
        assertTrue(latestMeaningfulResult(listOf(successAtMaximum))!!.success)

        val malformed = successAtMaximum.copy(structuralStorageFailure = true)
        val presentation = presentAccountDashboard(reduceAccountDashboardState(input(status = malformed)), null)
        assertEquals(AccountDashboardLabel.STORAGE, presentation.label)
        assertEquals(AccountDashboardAction.RETRY_SYNC, presentation.action)
    }

    @Test fun `terminal auth and configuration follow their exact local block rank`() {
        val auth = SyncStatusStore.Status(lastFailureAt = 2,
            lastFailureCategory = SyncStatusStore.FailureCategory.AUTHENTICATION)
        val configuration = SyncStatusStore.Status(lastFailureAt = 2,
            lastFailureCategory = SyncStatusStore.FailureCategory.CONFIGURATION)
        // With a provider present the local ranks hold; without one, the missing task app comes first.
        val authInput = AccountDashboardInput(true, false, true, false, false, true, true, auth, now = 10, windows = windows)
        assertEquals(AccountDashboardAction.OPEN_ACCOUNT_SETTINGS,
            presentAccountDashboard(reduceAccountDashboardState(authInput), null).action)
        val configInput = AccountDashboardInput(true, false, true, true, true, true, true, configuration, now = 10, windows = windows)
        assertEquals(AccountDashboardAction.OPEN_SYNC_SETTINGS,
            presentAccountDashboard(reduceAccountDashboardState(configInput), null).action)
        listOf(authInput.copy(providerReady = false), configInput.copy(providerReady = false)).forEach { input ->
            assertEquals(AccountDashboardAction.INSTALL_TASK_APP,
                presentAccountDashboard(reduceAccountDashboardState(input), null).action)
        }
    }

    @Test fun `missing task provider outranks lifecycle setup storage system and failure states`() {
        val request = SyncStatusStore.Status(activeRequestId = "request", requestedAt = 1)
        val attempt = request.copy(activeAttemptId = "attempt", attemptStartedAt = 1)
        val storage = SyncStatusStore.Status(structuralStorageFailure = true)
        fun failure(category: SyncStatusStore.FailureCategory) =
            SyncStatusStore.Status(lastFailureAt = 2, lastFailureCategory = category)
        val masking = listOf(
            "running" to input(running = true),
            "open attempt" to input(status = attempt),
            "pending" to input(pending = true),
            "open request" to input(status = request),
            "setup" to input(setup = false),
            "no collections" to input(collections = false),
            "system sync off" to input(master = false),
            "permission" to input(permission = false),
            "structural storage" to input(status = storage),
            "authentication" to input(status = failure(SyncStatusStore.FailureCategory.AUTHENTICATION)),
            "permission failure" to input(status = failure(SyncStatusStore.FailureCategory.PERMISSION)),
            "configuration" to input(status = failure(SyncStatusStore.FailureCategory.CONFIGURATION)),
        )
        masking.forEach { (name, present) ->
            val absent = present.copy(providerReady = false)
            val model = reduceAccountDashboardState(absent)
            assertEquals(name, AccountDashboardState.BLOCKED, model.state)
            assertEquals(name, AccountDashboardBlock.PROVIDER, model.blockedBy)
            val presentation = presentAccountDashboard(model, null)
            assertEquals(name, AccountDashboardLabel.TASK_APP_NEEDED, presentation.label)
            assertEquals(name, AccountDashboardAction.INSTALL_TASK_APP, presentation.action)
            assertFalse("$name with a provider", reduceAccountDashboardState(present).blockedBy == AccountDashboardBlock.PROVIDER)
        }
        // With a provider present, every masking state keeps its current presentation.
        assertEquals(AccountDashboardState.RUNNING, reduceAccountDashboardState(input(running = true)).state)
        assertEquals(AccountDashboardState.SETTLING, reduceAccountDashboardState(input(status = attempt)).state)
        assertEquals(AccountDashboardState.QUEUED, reduceAccountDashboardState(input(pending = true)).state)
        assertEquals(AccountDashboardState.REQUESTED, reduceAccountDashboardState(input(status = request)).state)
        assertEquals(AccountDashboardState.SETUP_REQUIRED, reduceAccountDashboardState(input(setup = false)).state)
        assertEquals(AccountDashboardBlock.MASTER_SYNC, reduceAccountDashboardState(input(master = false)).blockedBy)
        assertEquals(AccountDashboardBlock.PERMISSION, reduceAccountDashboardState(input(permission = false)).blockedBy)
        assertEquals(AccountDashboardLabel.STORAGE,
            presentAccountDashboard(reduceAccountDashboardState(input(status = storage)), null).label)
        // Loading and a failed load still come first.
        assertEquals(AccountDashboardState.LOADING, reduceAccountDashboardState(input(loaded = false, provider = false)).state)
        assertEquals(AccountDashboardLabel.STORAGE,
            presentAccountDashboard(reduceAccountDashboardState(input(loadFailed = true, provider = false)), null).label)
    }

    @Test fun `aggregate retains blocked sibling issue and no work precedence is stable`() {
        val running = AccountDashboardModel(AccountDashboardState.RUNNING)
        val blocked = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.PERMISSION)
        val active = aggregateAccountDashboard(listOf(running, blocked))
        assertEquals(AccountDashboardState.RUNNING, active.state)
        assertEquals(AccountDashboardBlock.PERMISSION, active.secondaryIssues.single().blockedBy)

        val auth = AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.AUTHENTICATION)
        val master = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.MASTER_SYNC)
        val config = AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.CONFIGURATION)
        assertEquals(AccountDashboardState.ACTION_REQUIRED, aggregateAccountDashboard(listOf(config, master, auth)).state)
        assertEquals(SyncStatusStore.FailureCategory.AUTHENTICATION,
            aggregateAccountDashboard(listOf(config, master, auth)).failure)
    }

    @Test fun `missing task provider owns aggregate action while interrupted calendar retains retry`() {
        val interruptedCalendar = AccountDashboardModel(AccountDashboardState.INTERRUPTED,
            failure = SyncStatusStore.FailureCategory.INTERRUPTED)
        val readyContacts = AccountDashboardModel(AccountDashboardState.SUCCESS)
        val missingTaskProvider = AccountDashboardModel(AccountDashboardState.BLOCKED,
            blockedBy = AccountDashboardBlock.PROVIDER)

        val calendarPresentation = presentAccountDashboard(interruptedCalendar, null)
        assertEquals(AccountDashboardLabel.INTERRUPTED, calendarPresentation.label)
        assertEquals(AccountDashboardAction.RETRY_SYNC, calendarPresentation.action)

        val aggregate = aggregateAccountDashboard(listOf(interruptedCalendar, readyContacts, missingTaskProvider))
        val aggregatePresentation = presentAccountDashboard(aggregate, null)
        assertEquals(AccountDashboardState.BLOCKED, aggregate.state)
        assertEquals(AccountDashboardBlock.PROVIDER, aggregate.blockedBy)
        assertEquals(AccountDashboardLabel.TASK_APP_NEEDED, aggregatePresentation.label)
        assertEquals(AccountDashboardAction.INSTALL_TASK_APP, aggregatePresentation.action)
        assertTrue(aggregate.secondaryIssues.any {
            it.serviceIndex == 0 && it.state == AccountDashboardState.INTERRUPTED &&
                it.category == SyncStatusStore.FailureCategory.INTERRUPTED
        })
    }

    @Test fun `headline explains the missing task app only while no other issue takes its detail line`() {
        val success = AccountDashboardModel(AccountDashboardState.SUCCESS)
        val offline = AccountDashboardModel(AccountDashboardState.TRANSIENT,
            failure = SyncStatusStore.FailureCategory.NETWORK)
        val noTaskApp = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.PROVIDER)
        fun headline(vararg services: AccountDashboardModel) =
            presentAccountDashboard(aggregateAccountDashboard(services.toList()), null)

        assertTrue(headline(success, success, noTaskApp).explainsTaskApp)
        assertEquals(AccountDashboardLabel.TASK_APP_NEEDED, headline(offline, success, noTaskApp).label)
        assertFalse(headline(offline, success, noTaskApp).explainsTaskApp)
        assertFalse(headline(success, success, success).explainsTaskApp)
    }

    @Test fun `a network hold replaces an up to date headline and nothing else`() {
        fun headline(vararg services: AccountDashboardModel) =
            presentAccountDashboard(aggregateAccountDashboard(services.toList()), 5)
        val success = AccountDashboardModel(AccountDashboardState.SUCCESS)
        val offline = AccountDashboardModel(AccountDashboardState.TRANSIENT,
            failure = SyncStatusStore.FailureCategory.NETWORK)
        val current = headline(success, success, success, success)
        val notesHeld = listOf(false, false, false, true)

        assertEquals(3, heldServiceIndex(current, notesHeld))
        assertNull(heldServiceIndex(current, List(4) { false }))
        assertNull(heldServiceIndex(headline(offline, success, success, success), notesHeld))

        val held = current.heldByNetwork()
        assertEquals(AccountDashboardIcon.PAUSED, held.icon)
        assertEquals(AccountDashboardTone.NEUTRAL, held.tone)
        assertEquals(AccountDashboardAction.SYNC_NOW, held.action)
        val deduper = MeaningfulDashboardTransitionDeduper()
        assertTrue(deduper.shouldAnnounce(current))
        assertTrue(deduper.shouldAnnounce(held))
        assertFalse(deduper.shouldAnnounce(held))
    }

    @Test fun `restored aggregate safety never reports success for incomplete service sets`() {
        val success = AccountDashboardModel(AccountDashboardState.SUCCESS)
        assertEquals(AccountDashboardState.NEVER_SYNCED,
            aggregateAccountDashboard(listOf(success, AccountDashboardModel(AccountDashboardState.NEVER_SYNCED), success)).state)
        assertEquals(AccountDashboardState.LOADING, aggregateAccountDashboard(emptyList()).state)
        assertNull(latestMeaningfulResult(listOf(null, SyncStatusStore.Status(), null)))
    }

    @Test fun `current work headlines while sibling action required interrupted and transient issues remain`() {
        val running = AccountDashboardModel(AccountDashboardState.RUNNING)
        listOf(
            SyncStatusStore.FailureCategory.PERMISSION to AccountDashboardState.ACTION_REQUIRED,
            SyncStatusStore.FailureCategory.INTERRUPTED to AccountDashboardState.INTERRUPTED,
            SyncStatusStore.FailureCategory.NETWORK to AccountDashboardState.TRANSIENT,
            SyncStatusStore.FailureCategory.PROVIDER to AccountDashboardState.TRANSIENT,
            SyncStatusStore.FailureCategory.STORAGE to AccountDashboardState.TRANSIENT,
        ).forEach { (category, state) ->
            val aggregate = aggregateAccountDashboard(listOf(running, AccountDashboardModel(state, failure = category)))
            assertEquals(AccountDashboardState.RUNNING, aggregate.state)
            assertEquals(category, aggregate.secondaryIssues.single().category)
        }
    }

    @Test fun `stable permutations retain precedence and all success remains healthy`() {
        val success = AccountDashboardModel(AccountDashboardState.SUCCESS)
        val requested = AccountDashboardModel(AccountDashboardState.REQUESTED)
        val auth = AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.AUTHENTICATION)
        listOf(
            listOf(success, requested, auth), listOf(auth, success, requested), listOf(requested, auth, success),
        ).forEach { services ->
            val aggregate = aggregateAccountDashboard(services)
            assertEquals(AccountDashboardState.REQUESTED, aggregate.state)
            assertEquals(SyncStatusStore.FailureCategory.AUTHENTICATION, aggregate.secondaryIssues.single().category)
        }
        assertEquals(AccountDashboardState.SUCCESS, aggregateAccountDashboard(listOf(success, success, success)).state)
    }

    @Test fun `setup precedence and mixed terminal aggregation retain every sibling`() {
        val setup = AccountDashboardModel(AccountDashboardState.SETUP_REQUIRED)
        val auth = AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.AUTHENTICATION)
        val system = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.MASTER_SYNC)
        val permission = AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.PERMISSION)
        val configuration = AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.CONFIGURATION)
        val provider = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.PROVIDER)
        listOf(
            listOf(auth, system, permission, configuration, provider, setup),
            listOf(setup, provider, configuration, permission, system, auth),
        ).forEach { services ->
            val aggregate = aggregateAccountDashboard(services)
            assertEquals(AccountDashboardState.SETUP_REQUIRED, aggregate.state)
        }
        val interrupted = AccountDashboardModel(AccountDashboardState.INTERRUPTED,
            failure = SyncStatusStore.FailureCategory.INTERRUPTED)
        val network = AccountDashboardModel(AccountDashboardState.TRANSIENT,
            failure = SyncStatusStore.FailureCategory.NETWORK)
        val mixed = aggregateAccountDashboard(listOf(interrupted, network, interrupted))
        assertEquals(3, mixed.secondaryIssues.size)
        assertEquals(AccountDashboardLabel.MIXED_FAILURE, presentAccountDashboard(mixed, null).label)
    }

    @Test fun `per service setup system permission and configuration precedence follows the plan`() {
        val setupFailure = SyncStatusStore.Status(lastFailureAt = 2,
            lastFailureCategory = SyncStatusStore.FailureCategory.SETUP_REQUIRED)
        val authFailure = SyncStatusStore.Status(lastFailureAt = 2,
            lastFailureCategory = SyncStatusStore.FailureCategory.AUTHENTICATION)
        val permissionFailure = SyncStatusStore.Status(lastFailureAt = 2,
            lastFailureCategory = SyncStatusStore.FailureCategory.PERMISSION)
        val configurationFailure = SyncStatusStore.Status(lastFailureAt = 2,
            lastFailureCategory = SyncStatusStore.FailureCategory.CONFIGURATION)
        assertEquals(AccountDashboardState.SETUP_REQUIRED,
            reduceAccountDashboardState(input(setup = false, status = authFailure)).state)
        assertEquals(AccountDashboardBlock.MASTER_SYNC,
            reduceAccountDashboardState(input(master = false, status = permissionFailure)).blockedBy)
        assertEquals(AccountDashboardBlock.PERMISSION,
            reduceAccountDashboardState(input(permission = false, status = configurationFailure)).blockedBy)
        assertEquals(AccountDashboardState.ACTION_REQUIRED,
            reduceAccountDashboardState(input(status = configurationFailure)).state)
        assertEquals(AccountDashboardBlock.PROVIDER,
            reduceAccountDashboardState(input(provider = false, status = configurationFailure)).blockedBy)
        assertEquals(AccountDashboardState.SETUP_REQUIRED,
            reduceAccountDashboardState(input(collections = false, status = setupFailure)).state)
    }

    @Test fun `aggregate precedence ranks every three-service action permutation exactly`() {
        val setup = AccountDashboardModel(AccountDashboardState.SETUP_REQUIRED)
        val auth = AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.AUTHENTICATION)
        val system = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.MASTER_SYNC)
        val permission = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.PERMISSION)
        val configuration = AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.CONFIGURATION)
        val provider = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.PROVIDER)
        val siblings = listOf(setup, auth, system, permission, configuration, provider)

        siblings.forEach { first -> siblings.forEach { second -> siblings.forEach { third ->
            val services = listOf(first, second, third)
            val aggregate = aggregateAccountDashboard(services)
            val expected = siblings.first { it in services }
            assertEquals(expected.state, aggregate.state)
            assertEquals(expected.failure, aggregate.failure)
            assertEquals(expected.blockedBy, aggregate.blockedBy)
        } } }
    }

    @Test fun `identical terminal siblings retain their category while only mixed outcomes use mixed copy`() {
        val network = AccountDashboardModel(AccountDashboardState.TRANSIENT,
            failure = SyncStatusStore.FailureCategory.NETWORK)
        val interrupted = AccountDashboardModel(AccountDashboardState.INTERRUPTED,
            failure = SyncStatusStore.FailureCategory.INTERRUPTED)
        listOf(listOf(network, network), listOf(interrupted, interrupted)).forEach { services ->
            val aggregate = aggregateAccountDashboard(services)
            assertEquals(services.first().failure, aggregate.failure)
            assertEquals(presentAccountDashboard(services.first(), null).label, presentAccountDashboard(aggregate, null).label)
        }
        val mixed = aggregateAccountDashboard(listOf(network, interrupted))
        assertEquals(AccountDashboardLabel.MIXED_FAILURE, presentAccountDashboard(mixed, null).label)
    }

    @Test fun `current work retains every required sibling category in every service position`() {
        val running = AccountDashboardModel(AccountDashboardState.RUNNING)
        val siblings = listOf(
            AccountDashboardModel(AccountDashboardState.SETUP_REQUIRED),
            AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED, failure = SyncStatusStore.FailureCategory.AUTHENTICATION),
            AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.MASTER_SYNC),
            AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.PERMISSION),
            AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED, failure = SyncStatusStore.FailureCategory.CONFIGURATION),
            AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.PROVIDER),
            AccountDashboardModel(AccountDashboardState.INTERRUPTED, failure = SyncStatusStore.FailureCategory.INTERRUPTED),
            AccountDashboardModel(AccountDashboardState.TRANSIENT, failure = SyncStatusStore.FailureCategory.NETWORK),
            AccountDashboardModel(AccountDashboardState.TRANSIENT, failure = SyncStatusStore.FailureCategory.STORAGE),
        )
        siblings.forEach { sibling -> (0..2).forEach { runningIndex ->
            val services = MutableList(3) { AccountDashboardModel(AccountDashboardState.SUCCESS) }
            services[runningIndex] = running
            services[(runningIndex + 1) % 3] = sibling
            val aggregate = aggregateAccountDashboard(services)
            assertEquals(AccountDashboardState.RUNNING, aggregate.state)
            assertTrue(aggregate.secondaryIssues.any { it.state == sibling.state && it.category == sibling.failure && it.blockedBy == sibling.blockedBy })
        } }
    }

    @Test fun `web home keeps a problem visible while another service syncs`() {
        val settling = AccountDashboardModel(AccountDashboardState.SETTLING)
        val permission = AccountDashboardModel(AccountDashboardState.BLOCKED, AccountDashboardBlock.PERMISSION)
        val shown = webHomePresentation(listOf(settling, permission))
        assertEquals(AccountDashboardLabel.PERMISSION_NEEDED, shown.label)
        assertEquals(AccountDashboardAction.FIX_PERMISSIONS, shown.action)
        assertEquals(AccountDashboardLabel.SETTLING, webHomePresentation(listOf(settling)).label)
        assertEquals(AccountDashboardLabel.CHECKING, webHomePresentation(emptyList()).label)
    }

    @Test fun `an optional fourth service only shapes the aggregate while it is supplied`() {
        val synced = AccountDashboardModel(AccountDashboardState.SUCCESS)
        val threeSynced = listOf(synced, synced, synced)
        assertEquals(AccountDashboardState.SUCCESS, aggregateAccountDashboard(threeSynced).state)
        assertEquals(AccountDashboardState.NEVER_SYNCED,
            aggregateAccountDashboard(threeSynced + AccountDashboardModel(AccountDashboardState.NEVER_SYNCED)).state)
        assertEquals(AccountDashboardState.REQUESTED,
            aggregateAccountDashboard(threeSynced + AccountDashboardModel(AccountDashboardState.REQUESTED)).state)
        val notesFailure = AccountDashboardModel(AccountDashboardState.TRANSIENT, failure = SyncStatusStore.FailureCategory.NETWORK)
        val aggregate = aggregateAccountDashboard(threeSynced + notesFailure)
        assertEquals(AccountDashboardState.TRANSIENT, aggregate.state)
        assertEquals(SyncStatusStore.FailureCategory.NETWORK, aggregate.failure)
    }

    @Test fun `announcement dedupe ignores checking and repeats`() {
        val deduper = MeaningfulDashboardTransitionDeduper()
        val requested = presentAccountDashboard(AccountDashboardModel(AccountDashboardState.REQUESTED), null)
        assertTrue(deduper.shouldAnnounce(requested))
        assertFalse(deduper.shouldAnnounce(requested))
        assertFalse(deduper.shouldAnnounce(presentAccountDashboard(AccountDashboardModel(AccountDashboardState.LOADING), null)))
    }
}
