export type SnoozeMinutes = 5 | 10 | 60

export interface NotificationActionLabels {
  snooze: string
  dismiss: string
}

/**
 * Keep the existing two-action flow: one snooze action using the duration the
 * user chose in Settings (5 minutes by default), plus Dismiss. Browsers that
 * allow only one action keep Snooze; the notification can still be swiped away.
 */
export function reminderNotificationActions(
  labels: NotificationActionLabels,
  snoozeMinutes: SnoozeMinutes,
  maxActions: number,
) {
  return [
    { action: `snooze-${snoozeMinutes}`, title: labels.snooze },
    { action: 'dismiss', title: labels.dismiss },
  ].slice(0, Math.max(0, maxActions))
}

/**
 * Shared presentation for reminder notifications. The PNG icon renders
 * reliably on Android Chrome where SVG notification icons may be dropped;
 * the monochrome badge is the same SilentSuite mark as a status-bar
 * silhouette. renotify makes a snoozed reminder alert again instead of
 * silently replacing the dismissed one under the same tag, and
 * requireInteraction keeps a reminder visible until the user acts on it
 * (desktop; mobile platforms may ignore it). No image is attached: a large
 * image would expose more on the lock screen without adding information.
 */
export function reminderNotificationOptions(input: {
  body: string
  tag: string
  timestamp: number
  locale: string
  silent: boolean
}): NotificationOptions {
  return {
    body: input.body,
    icon: '/icon-192.png',
    badge: '/notification-badge.svg',
    tag: input.tag,
    timestamp: input.timestamp,
    lang: input.locale,
    dir: 'auto',
    silent: input.silent,
    renotify: true,
    requireInteraction: true,
    vibrate: input.silent ? undefined : [200, 100, 200],
  } as NotificationOptions
}
