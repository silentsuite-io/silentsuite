package io.silentsuite.sync.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HapticsTest {
    @Test fun phoneModeNeverOverridesThePhoneSetting() {
        assertFalse(Haptics.shouldOverride(phoneEnabled = true, mode = "phone"))
        assertFalse(Haptics.shouldOverride(phoneEnabled = false, mode = "phone"))
    }
    @Test fun explicitOnOnlyOverridesWhenThePhoneIsOff() {
        assertFalse(Haptics.shouldOverride(phoneEnabled = true, mode = "on"))
        assertTrue(Haptics.shouldOverride(phoneEnabled = false, mode = "on"))
    }
}
