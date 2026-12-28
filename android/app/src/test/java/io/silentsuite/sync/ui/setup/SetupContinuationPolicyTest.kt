package io.silentsuite.sync.ui.setup

import org.junit.Assert.assertEquals
import org.junit.Test

class SetupContinuationPolicyTest {
    @Test fun `all state inventory and action combinations are explicit`() {
        PostLoginSetupState.values().forEach { state ->
            PostLoginSetupOrchestrator.InventoryOutcome.values().forEach { outcome ->
                SetupContinuationPolicy.Action.values().forEach { action ->
                    val expected = when (action) {
                        SetupContinuationPolicy.Action.Continue,
                        SetupContinuationPolicy.Action.SkipIntegrations ->
                            state == PostLoginSetupState.PERMISSIONS &&
                                (outcome == PostLoginSetupOrchestrator.InventoryOutcome.USABLE ||
                                    outcome == PostLoginSetupOrchestrator.InventoryOutcome.LIMITED)
                        SetupContinuationPolicy.Action.RetryInventory ->
                            (state == PostLoginSetupState.COLLECTIONS ||
                                state == PostLoginSetupState.PERMISSIONS) &&
                                outcome == PostLoginSetupOrchestrator.InventoryOutcome.RECOVERY
                    }
                    assertEquals(
                        "$state / $outcome / $action",
                        expected,
                        SetupContinuationPolicy.permits(state, outcome, action),
                    )
                }
            }
        }
    }
}
