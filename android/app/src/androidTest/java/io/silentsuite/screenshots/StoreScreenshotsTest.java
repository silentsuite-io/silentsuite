/*
 * SilentSuite store screenshot capture test.
 *
 * Captures the native screens a new user sees first and saves raw screencaps to
 * /sdcard/Download/SilentSuiteScreenshots/. Every screen behind the sign-in is the
 * bundled web app and is captured from the web app itself.
 *
 * Uses UIAutomator to navigate without depending on app internals, so it
 * survives UI refactors better than Espresso.
 *
 * Screens captured:
 *   1. welcome            - Welcome / encryption promise
 *   2. login              - Add account (custom server toggle for self-host)
 *
 * Copyright (c) SilentSuite. GPL-3.0.
 */

package io.silentsuite.screenshots;

import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;

import androidx.appcompat.app.AppCompatDelegate;
import androidx.test.core.app.ActivityScenario;
import org.junit.AfterClass;
import org.junit.BeforeClass;
import org.junit.FixMethodOrder;
import org.junit.Test;
import org.junit.runners.MethodSorters;

import java.io.File;

import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.uiautomator.By;
import androidx.test.uiautomator.UiDevice;
import androidx.test.uiautomator.UiObject2;
import androidx.test.uiautomator.Until;

@FixMethodOrder(MethodSorters.NAME_ASCENDING)
public class StoreScreenshotsTest {

    private static final String PACKAGE = "io.silentsuite.android";
    private static final long LAUNCH_TIMEOUT = 20000;
    private static final long NAV_TIMEOUT = 6000;
    private static final String DEFAULT_CAPTURE_DIR = "/sdcard/Download/SilentSuiteScreenshots";

    private static UiDevice device;
    private static File captureDir;

    private static String requireSafeScreenshotDir(String value) {
        if (DEFAULT_CAPTURE_DIR.equals(value)) {
            return value;
        }
        String parityPrefix = "/sdcard/Android/data/" + PACKAGE + "/files/color-parity-evidence/";
        if (!value.startsWith(parityPrefix)) {
            throw new IllegalArgumentException("Unsupported screenshot directory");
        }
        String nonce = value.substring(parityPrefix.length());
        if (!nonce.matches("[A-Za-z0-9._-]+") || ".".equals(nonce) || "..".equals(nonce)) {
            throw new IllegalArgumentException("Invalid screenshot evidence nonce");
        }
        return value;
    }

    @BeforeClass
    public static void setUp() {
        device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());

        // Read instrumentation arguments (passed by CI).
        Bundle args = InstrumentationRegistry.getArguments();
        String screenshotDir = requireSafeScreenshotDir(
                args.getString("screenshotDir", DEFAULT_CAPTURE_DIR));
        captureDir = new File(screenshotDir);

        // Only the exact legacy shared directory reaches the shell. Parity evidence
        // uses its validated app-owned path and File.mkdirs().
        if (DEFAULT_CAPTURE_DIR.equals(screenshotDir)) {
            try {
                InstrumentationRegistry.getInstrumentation()
                        .getUiAutomation()
                        .executeShellCommand("mkdir -p " + DEFAULT_CAPTURE_DIR);
            } catch (Exception ignored) {
            }
        }
        if (!captureDir.exists() && !captureDir.mkdirs()) {
            throw new AssertionError("Failed to create screenshot directory");
        }

        launchApp();
    }

    @AfterClass
    public static void finish() {
        // Captures are pulled by the CI script via adb pull
    }

    private static void launchApp() {
        Context targetContext = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Intent intent = targetContext.getPackageManager().getLaunchIntentForPackage(PACKAGE);
        if (intent == null) {
            throw new AssertionError("No launch intent for " + PACKAGE);
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        targetContext.startActivity(intent);
        device.wait(Until.hasObject(By.pkg(PACKAGE).depth(0)), LAUNCH_TIMEOUT);
        SystemClock.sleep(2000);
    }

    private static void launchLogin() {
        Context targetContext = InstrumentationRegistry.getInstrumentation().getTargetContext();
        Intent intent = new Intent(targetContext, io.silentsuite.sync.ui.setup.LoginActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        // These captures show the native form, also where account entry would open the web app.
        io.silentsuite.sync.ui.webapp.WebHomeGateOverride.INSTANCE.setForceOff(true);
        try {
            targetContext.startActivity(intent);
            device.wait(Until.hasObject(By.pkg(PACKAGE).depth(0)), LAUNCH_TIMEOUT);
            SystemClock.sleep(2000);
            UiObject2 signIn = device.findObject(By.res(PACKAGE, "account_choice_sign_in"));
            if (signIn == null) {
                throw new AssertionError("Account-choice Sign in action was not available");
            }
            signIn.click();
            device.wait(Until.hasObject(By.res(PACKAGE, "user_name")), LAUNCH_TIMEOUT);
        } finally {
            io.silentsuite.sync.ui.webapp.WebHomeGateOverride.INSTANCE.setForceOff(false);
        }
        SystemClock.sleep(500);
    }

    private void capture(String name) {
        String currentPackage = device.getCurrentPackageName();
        if (!PACKAGE.equals(currentPackage)) {
            launchApp();
            currentPackage = device.getCurrentPackageName();
        }
        if (!PACKAGE.equals(currentPackage)) {
            throw new AssertionError("Cannot capture " + name + ": current package is " + currentPackage);
        }
        if (!captureDir.exists()) {
            captureDir.mkdirs();
        }
        File out = new File(captureDir, name + ".png");
        boolean ok = device.takeScreenshot(out);
        if (!ok) {
            throw new AssertionError("Failed to save screenshot: " + out.getAbsolutePath());
        }
        SystemClock.sleep(400);
    }

    private void sleep(long ms) {
        SystemClock.sleep(ms);
    }

    private static void waitForLogging(ActivityScenario<io.silentsuite.sync.ui.LoggingControlsActivity> scenario) {
        for (int attempt = 0; attempt < 40; attempt++) {
            final boolean[] ready = {false};
            scenario.onActivity(activity -> {
                View row = activity.findViewById(io.silentsuite.sync.R.id.logging_scheduling);
                ready[0] = row != null && row.isAttachedToWindow() && row.isShown();
            });
            if (ready[0]) return;
            InstrumentationRegistry.getInstrumentation().waitForIdleSync();
            SystemClock.sleep(50);
        }
        throw new AssertionError("LoggingControlsActivity was not attached and shown");
    }

    /**
     * Screenshot 1: Welcome / encryption promise screen.
     * On a fresh emulator install the app has no data, so it naturally shows
     * the welcome screen. Do NOT call pm clear here: it kills the app process,
     * which also kills the instrumentation test running inside it.
     */
    @Test
    public void test01_welcome() {
        // The app was already launched in @BeforeClass. Just wait and capture.
        sleep(2500);
        capture("1-welcome");
    }

    /**
     * Screenshot 2: Login / add account with custom server toggle (self-host).
     * Shows the login screen with the Custom server toggle visible.
     */
    @Test
    public void test02_login_selfhost() {
        launchLogin();
        UiObject2 emailField = device.wait(Until.findObject(By.res(PACKAGE, "user_name")), NAV_TIMEOUT);
        if (emailField == null) throw new AssertionError("Focused sign-in form was not available");

        // Expand the Custom server toggle to show the self-host field
        UiObject2 advanced = device.wait(Until.findObject(By.res(PACKAGE, "show_advanced")), NAV_TIMEOUT);
        if (advanced != null) {
            advanced.click();
            sleep(800);
        }
        capture("2-login");
    }

    /**
     * Credential-free parity evidence for the retained Material 3
     * routes. This is intentionally separately selectable from store captures.
     */
    private static void setNightModeOnMainThread(int mode) {
        InstrumentationRegistry.getInstrumentation().runOnMainSync(
                () -> AppCompatDelegate.setDefaultNightMode(mode));
        InstrumentationRegistry.getInstrumentation().waitForIdleSync();
    }

    private void captureRecovery(boolean night) {
        setNightModeOnMainThread(night ? AppCompatDelegate.MODE_NIGHT_YES : AppCompatDelegate.MODE_NIGHT_NO);
        new io.silentsuite.sync.ui.webapp.WebAppActivityRuntimeTest().captureMissingProvider(night, this::capture);
    }

    @Test
    public void testParityEvidence() {
        int prior = AppCompatDelegate.getDefaultNightMode();
        Context targetContext = InstrumentationRegistry.getInstrumentation().getTargetContext();
        try {
            setNightModeOnMainThread(AppCompatDelegate.MODE_NIGHT_NO);
            try (ActivityScenario<io.silentsuite.sync.ui.LoggingControlsActivity> scenario =
                         ActivityScenario.launch(new Intent(targetContext, io.silentsuite.sync.ui.LoggingControlsActivity.class)
                                 .putExtra("global", true))) {
                waitForLogging(scenario);
                capture("parity-m3-logging-light");
                setNightModeOnMainThread(AppCompatDelegate.MODE_NIGHT_YES);
                scenario.recreate();
                waitForLogging(scenario);
                capture("parity-m3-logging-dark");
            }
            captureRecovery(false);
            captureRecovery(true);
        } finally {
            setNightModeOnMainThread(prior);
        }
    }
}
