package io.silentsuite.sync.mtls;

import android.app.admin.DevicePolicyManager;
import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import java.util.Arrays;

/**
 * Lets the app under test install, grant and revoke its own synthetic certificates.
 *
 * Runs in the test package's own process (started by adb, not by the instrumentation), the
 * only process with the device owner's identity. Plain Java: the test APK does not carry the
 * Kotlin runtime outside an instrumentation run.
 */
public class MtlsCertificateDelegation extends BroadcastReceiver {
    static final String APP = "io.silentsuite.android";

    @Override
    public void onReceive(Context context, Intent intent) {
        DevicePolicyManager policy = context.getSystemService(DevicePolicyManager.class);
        if (!policy.isDeviceOwnerApp(context.getPackageName())) {
            setResultCode(2);
            return;
        }
        policy.setDelegatedScopes(new ComponentName(context, MtlsDeviceAdmin.class), APP, Arrays.asList(
            DevicePolicyManager.DELEGATION_CERT_INSTALL, DevicePolicyManager.DELEGATION_CERT_SELECTION));
        setResultCode(1);
    }
}
