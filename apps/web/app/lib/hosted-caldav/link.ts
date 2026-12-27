import { isAndroidBundle } from '../android-bundle'
import { isDesktopBundle } from '../desktop-bundle'

export function connectedCalendarsHref() {
  if (isAndroidBundle) return '/settings/android/#caldav-connections'
  return isDesktopBundle ? '/settings/extras/#caldav-connections' : '/settings/import#caldav-connections'
}
