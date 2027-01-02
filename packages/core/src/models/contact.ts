import { parseVCard, generateVCard, hasContactValue } from '../utils/vcard-parser.js';
import type { VCard } from '../utils/vcard-parser.js';

export interface Contact {
  id: string;
  uid: string;
  displayName: string;
  name: {
    prefix: string;
    given: string;
    /** Opaque additional-name component with vCard escaping. */
    additional?: string;
    family: string;
    suffix: string;
  };
  phones: Array<{ type: string; value: string }>;
  emails: Array<{ type: string; value: string }>;
  addresses: Array<{
    type: string;
    /** Opaque address components with vCard escaping. */
    poBox?: string;
    extended?: string;
    street: string;
    city: string;
    state: string;
    postalCode: string;
    country: string;
  }>;
  organization: string;
  departments?: string[];
  title: string;
  notes: string;
  /** A birthday without a year is `--MM-DD`; never given an invented year. */
  birthday: string | null;
  /** The birthday was read as `VALUE=text`, so it is never treated as a date.
   *  Optional so existing callers keep compiling; absence means a date. */
  birthdayIsText?: boolean;
  photoUrl: string | null;
  /** Original oversized PHOTO property, kept for serialization only. */
  photoSourceLine?: string;
  /** The photo was declared as a URI, so it is never rewritten as base64.
   *  Optional so existing callers keep compiling; absence means guess from the value. */
  photoIsUri?: boolean;
  /** User-defined labels/categories for grouping and filtering.
   *  Round-tripped via the vCard CATEGORIES property (comma-separated).
   *  Optional so existing callers keep compiling; deserialize paths default to []. */
  categories?: string[];
  /** Favorite/starred state, round-tripped via the SilentSuite-owned
   *  `X-SILENTSUITE-FAVORITE:1` vCard extension. Optional so existing callers
   *  keep compiling; deserialize paths default to false. */
  favorite?: boolean;
  /** Unsupported vCard properties kept opaque across edits and export (#865).
   *  Absent when the card has none, so older records are unchanged. */
  unknownProperties?: string[];
  listId?: string;
  created_at: Date;
  updated_at: Date;
}

/** Whether this card is a group of contacts, as phones and other apps save them, and not a person. */
export function isContactGroup(contact: Pick<Contact, 'unknownProperties'>): boolean {
  return contact.unknownProperties?.some((line) => /^(?:[^.;:]+\.)?(?:X-ADDRESSBOOKSERVER-)?KIND(?:;[^:]*)?:group$/i.test(line)) === true;
}

/**
 * Convert a Contact to a vCard 3.0 string.
 */
export function toVCard(contact: Contact): string {
  const vcard: VCard = {
    uid: contact.uid,
    fn: contact.displayName || `${contact.name.given} ${contact.name.family}`.trim(),
    n: {
      family: contact.name.family,
      given: contact.name.given,
      ...(contact.name.additional ? { additional: contact.name.additional } : {}),
      prefix: contact.name.prefix || undefined,
      suffix: contact.name.suffix || undefined,
    },
    org: contact.organization || undefined,
    departments: contact.departments,
    title: contact.title || undefined,
    categories: contact.categories && contact.categories.length > 0 ? contact.categories : undefined,
    note: contact.notes || undefined,
    bday: contact.birthday ?? undefined,
    bdayIsText: contact.birthdayIsText === true ? true : undefined,
    photo: contact.photoUrl ?? undefined,
    photoSourceLine: contact.photoSourceLine,
    photoIsUri: contact.photoIsUri === true ? true : undefined,
    favorite: contact.favorite === true ? true : undefined,
    rev: formatRevTimestamp(contact.updated_at),
    unknownProperties: contact.unknownProperties && contact.unknownProperties.length > 0 ? contact.unknownProperties : undefined,
  };

  // A row left empty in an editor is not a number, email or address.
  vcard.tel = contact.phones.filter(hasContactValue);
  vcard.email = contact.emails.filter(hasContactValue);
  vcard.adr = contact.addresses.filter(hasContactValue);

  return generateVCard(vcard);
}

/**
 * Parse a vCard 3.0 string into a Contact.
 */
export function fromVCard(vcardStr: string): Contact {
  const vcard = parseVCard(vcardStr);
  const now = new Date();

  return {
    id: vcard.uid,
    uid: vcard.uid,
    displayName: vcard.fn,
    name: {
      prefix: vcard.n?.prefix ?? '',
      given: vcard.n?.given ?? '',
      ...(vcard.n?.additional ? { additional: vcard.n.additional } : {}),
      family: vcard.n?.family ?? '',
      suffix: vcard.n?.suffix ?? '',
    },
    phones: vcard.tel ?? [],
    emails: vcard.email ?? [],
    addresses: vcard.adr ?? [],
    organization: vcard.org ?? '',
    ...(vcard.departments ? { departments: vcard.departments } : {}),
    title: vcard.title ?? '',
    notes: vcard.note ?? '',
    birthday: vcard.bday ?? null,
    ...(vcard.bdayIsText === true ? { birthdayIsText: true } : {}),
    photoUrl: vcard.photo ?? null,
    ...(vcard.photoSourceLine ? { photoSourceLine: vcard.photoSourceLine } : {}),
    ...(vcard.photoIsUri === true ? { photoIsUri: true } : {}),
    // Preserve CATEGORIES for round-trip; default to [] for legacy records
    categories: vcard.categories ?? [],
    // Preserve favorite state; legacy/absent cards deserialize to false
    favorite: vcard.favorite ?? false,
    ...(vcard.unknownProperties ? { unknownProperties: vcard.unknownProperties } : {}),
    created_at: now,
    updated_at: vcard.rev ? parseRevTimestamp(vcard.rev) : now,
  };
}

/**
 * Serialize a Contact to a string for Etebase item content.
 */
export function serializeContact(contact: Contact): string {
  return toVCard(contact);
}

/**
 * Deserialize Etebase item content to a Contact.
 */
export function deserializeContact(content: string): Contact {
  return fromVCard(content);
}

// ── Helpers ──

function formatRevTimestamp(date: Date): string {
  const y = date.getUTCFullYear();
  const mo = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  const h = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const s = String(date.getUTCSeconds()).padStart(2, '0');
  return `${y}${mo}${d}T${h}${mi}${s}Z`;
}

function parseRevTimestamp(rev: string): Date {
  const clean = rev.replace(/[^0-9TZ]/g, '');
  const year = parseInt(clean.slice(0, 4), 10);
  const month = parseInt(clean.slice(4, 6), 10) - 1;
  const day = parseInt(clean.slice(6, 8), 10);

  if (clean.length <= 8) {
    return new Date(year, month, day);
  }

  const hour = parseInt(clean.slice(9, 11), 10);
  const minute = parseInt(clean.slice(11, 13), 10);
  const second = parseInt(clean.slice(13, 15), 10);

  if (clean.endsWith('Z')) {
    return new Date(Date.UTC(year, month, day, hour, minute, second));
  }
  return new Date(year, month, day, hour, minute, second);
}
