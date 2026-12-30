import {
  invitationOverrides,
  invitationStamp,
  mailboxKey,
  plannedDeliveries,
  type CalendarEvent,
  type InvitationIcsInput,
  type InvitationMethod,
  type InvitationRevision,
  type InvitationState,
} from '@silentsuite/core'

/**
 * The scheduling fields to save with a change. The first invitation keeps any existing SEQUENCE;
 * after that, a change a guest sees or a removed guest counts it up once. DTSTAMP is new whenever
 * anything about the invitation changes, and frozen for every recipient and retry of that revision.
 */
export function nextRevision(
  opened: InvitationState,
  organizer: string,
  guests: readonly string[],
  guestVisibleChange: boolean,
  now = new Date(),
): InvitationRevision {
  const removed = opened.guests.some((guest) => !guests.some((g) => mailboxKey(g) === mailboxKey(guest)))
  const bump = opened.managed && (guestVisibleChange || removed)
  const changed = bump || !sameGuests(opened.guests, guests) || !opened.managed
  return {
    organizer: opened.managed && opened.organizer ? opened.organizer : organizer,
    guests,
    sequence: opened.sequence + (bump ? 1 : 0),
    stamp: changed || !opened.stamp ? invitationStamp(now) : opened.stamp,
  }
}

export function sameGuests(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((guest, i) => mailboxKey(guest) === mailboxKey(b[i]!))
}

/** What one message is about: an event or series, or one occurrence of a series. */
export interface InvitationSubject {
  event: CalendarEvent
  series?: CalendarEvent
  recurrenceId?: Date
}

export interface PreparedDelivery {
  /** Random per delivery: the hosted service's idempotency key, reused for a retry. */
  id: string
  guest: string
  method: InvitationMethod
  /** The message, frozen apart from the organizer's notes choice. */
  build: (includeDescription: boolean) => InvitationIcsInput
}

export interface PreparedInvitations {
  current: InvitationSubject
  organizer: string
  deliveries: PreparedDelivery[]
  /** Whether "Include description" means anything for these messages. */
  hasDescription: boolean
}

export interface DeliverySpec {
  organizer: string
  sequence: number
  stamp: string
  /** The saved state: requests, and the cancellation of a deleted event or occurrence. */
  current: InvitationSubject
  /** The state before the change, for removed guests' cancellations. */
  previous?: InvitationSubject
  before: readonly string[]
  after: readonly string[]
  guestVisibleChange: boolean
  /** The whole event (or occurrence) was deleted: every former guest gets a cancellation. */
  deleted?: boolean
}

export function prepareDeliveries(spec: DeliverySpec): PreparedInvitations {
  const planned = spec.deleted
    ? spec.before.map((guest) => ({ guest, method: 'CANCEL' as const, cancelled: true }))
    : plannedDeliveries(spec.before, spec.after, spec.guestVisibleChange)
  const deliveries = planned.map(({ guest, method, cancelled }): PreparedDelivery => {
    const subject = method === 'CANCEL' && !cancelled ? (spec.previous ?? spec.current) : spec.current
    const series = !subject.recurrenceId && !!subject.event.recurrenceRule
    return {
      id: crypto.randomUUID(),
      guest,
      method,
      build: (includeDescription) => ({
        method,
        event: subject.event,
        ...(subject.series ? { series: subject.series } : {}),
        ...(subject.recurrenceId ? { recurrenceId: subject.recurrenceId } : {}),
        organizer: spec.organizer,
        guest,
        sequence: spec.sequence,
        stamp: spec.stamp,
        includeDescription: method === 'REQUEST' && includeDescription,
        ...(cancelled ? { cancelled: true } : {}),
        ...(series && method === 'REQUEST' ? { overrides: invitationOverrides(subject.event, guest) } : {}),
      }),
    }
  })
  return {
    organizer: spec.organizer,
    current: spec.current,
    deliveries,
    hasDescription: !!spec.current.event.description && deliveries.some((d) => d.method === 'REQUEST'),
  }
}
