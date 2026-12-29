import { isAndroidBundle } from "@/app/lib/android-bundle";
import {
  connectAndroidSettings,
  type AndroidSettingsClient,
} from "@/app/lib/android-settings-channel";
import { usePreferencesStore } from "@/app/stores/use-preferences-store";
import { getAccountEpoch } from "@/app/lib/account-epoch";

/**
 * One cue for one deliberate action. Automatic messages never call this.
 *
 * The Settings switch starts from the phone on Android: until the person
 * changes it, the stored choice is null and native performHapticFeedback
 * follows Android touch feedback by itself. Turning the switch on in
 * SilentSuite while the phone is off asks native for its explicit override.
 * A browser cannot read the phone setting, so the website stays quiet until
 * the person turns the switch on there.
 */
export type HapticKind =
  "selection" | "tap" | "success" | "warning" | "error" | "longPress";

const PATTERNS: Record<HapticKind, number | number[]> = {
  selection: 8,
  tap: 14,
  success: [12, 45, 18],
  warning: [28, 55, 28],
  error: [35, 60, 35, 60, 35],
  longPress: 30,
};

let client: AndroidSettingsClient | null = null;
let clientEpoch = -1;

function androidClient(): AndroidSettingsClient | null {
  // The bridge client is bound to one account epoch and closes on pagehide.
  // Reconnect instead of losing the first cue after an account switch or a
  // page restore to a stale client.
  if (client && clientEpoch !== getAccountEpoch()) {
    client.close();
    client = null;
  }
  if (!client) {
    client = connectAndroidSettings();
    clientEpoch = getAccountEpoch();
    if (client && typeof window !== "undefined") {
      const connected = client;
      window.addEventListener(
        "pagehide",
        () => {
          if (client === connected) client = null;
        },
        { once: true },
      );
    }
  }
  return client;
}

function forgetClient(used: AndroidSettingsClient | null) {
  if (used && client === used) client = null;
}

export async function readPhoneHapticFeedback(): Promise<boolean | null> {
  if (!isAndroidBundle) return null;
  const bridge = androidClient();
  try {
    return (
      (await bridge?.request({ operation: "readHapticFeedback", args: {} }))
        ?.phoneEnabled ?? null
    );
  } catch {
    forgetClient(bridge);
    return null;
  }
}

export function haptic(kind: HapticKind): void {
  try {
    if (typeof document !== "undefined" && document.hidden) return;

    const choice = usePreferencesStore.getState().hapticFeedback;
    if (choice === false) return;
    // Reduced motion is only a proxy for wanting less feedback. Turning the
    // switch on in SilentSuite is a direct choice, so it wins over the proxy;
    // following the phone (no choice yet) still respects it.
    if (
      choice !== true &&
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    )
      return;

    if (isAndroidBundle) {
      const bridge = androidClient();
      if (!bridge) return;
      void bridge
        .request({
          operation: "performHaptic",
          args: { kind, mode: choice === true ? "on" : "phone" },
        })
        .catch(() => forgetClient(bridge));
      return;
    }

    if (
      choice !== true ||
      typeof navigator === "undefined" ||
      typeof navigator.vibrate !== "function"
    )
      return;
    navigator.vibrate(PATTERNS[kind]);
  } catch {
    // Feedback must never break the action it confirms.
  }
}
