package io.silentsuite.sync.ui.setup

/** Plain caller-level dispatch after an exact durable account-id readback. */
class AccountCreationCompletionDispatcher(private val seams: Seams) {
    enum class Kind { Setup, Home, Retry }
    interface Seams { fun stageExact(name: String, type: String, id: String): Boolean; fun openSetup(); fun openHome(); fun finish() }
    fun dispatch(kind: Kind, name: String, type: String, id: String): Boolean {
        if (kind == Kind.Retry || !seams.stageExact(name, type, id)) return false
        if (kind == Kind.Setup) seams.openSetup() else seams.openHome()
        seams.finish()
        return true
    }
}
