import { randomUUID } from 'node:crypto';
import { getBasicAuthHeaders } from 'tsdav';
import { saveApprovalV2 } from 'fixture:approval';
import { approvalV2 } from 'fixture:grants-v2';
import { publishCalendarGrant } from 'fixture:publish-v2';

export async function exerciseHosted({
  origin, owner, context, accountName, selected, control, makeGrant, publish, connect, findCalendars,
  event, bookingUid, credentialId, time, at, sameSpans, check, caseRun, outcome, maskedBusy, eventComponent,
  verifyNative,
}) {
  const calendars = control.calendars;
  const session = { ...context, owner: { origin, userId: accountName, fingerprint: randomUUID() } };

  async function post(action, body, status = 200) {
    const reply = await fetch(origin + '/api/v1/hosted-caldav/' + action, {
      method: 'POST', redirect: 'error', body: JSON.stringify(body),
      headers: { Origin: origin, Authorization: 'Token ' + owner.authToken, 'Content-Type': 'application/json' },
    });
    check(reply.status === status, 'Hosted owner request failed at ' + action);
    return reply.json();
  }

  const hosted = await caseRun('discover and connect two synthetic CalDAV calendars', async () => {
    check((await control.capability()).grantsV2, 'Expected versioned calendar sharing');
    const connected = [];
    for (const path of ['work', 'other']) {
      const discovery = await post('discover', {
        endpoint: 'https://provider.invalid/' + path + '/', username: 'fixture', appPassword: randomUUID(), consent: true,
      }, 202);
      const { state, candidates } = await post('discovery', discovery);
      check(state === 'ready' && candidates.length === 1, 'Expected one readable calendar at this endpoint');
      const { sourceIds } = await post('connect', {
        ...discovery, requestId: randomUUID(), selections: [{ candidateId: candidates[0].candidateId, consent: 'write' }],
      });
      const { sources } = await post('sources', {});
      const source = sources.find((s) => s.sourceId === sourceIds[0]);
      check(source?.state === 'active' && !source.stale, 'Expected a complete first poll');
      connected.push({ origin: 'hosted', uid: source.sourceId, epoch: source.epoch });
    }
    return connected;
  });

  async function share(mode) {
    const scheduler = mode === 'scheduler';
    const created = await calendars.create({
      mode, zone: 'UTC', label: 'Synthetic ' + mode, durable: true, accessLevel: 'read_write',
      sources: scheduler ? [...hosted, { origin: 'native', uid: selected.uid, epoch: null }] : hosted,
      destination: scheduler ? { origin: 'hosted', uid: hosted[0].uid } : null,
    });
    const { grant } = created;
    check(new URL(created.url).origin === origin, 'Expected loopback DAV URL');
    check((await request(created, created.url, 'OPTIONS')).status === 401, 'Pending credentials admitted');
    await saveApprovalV2(grant.id, approvalV2(session.owner, grant), session, 'create');
    const active = await calendars.activate(grant, grant.sources);
    await publishCalendarGrant(session, active);
    check((await calendars.state(grant.id)).grant.phase === 'fresh', 'Expected approved publication');
    await checkDiscovery(created, '/outbound-caldav-v2/');
    return { ...created, davUrl: created.url };
  }

  // tsdav probes the well-known URL even when given an explicit DAV root.
  // Check routing separately so a wrong redirect is distinguishable from bad credentials.
  async function checkDiscovery(share, root) {
    const probe = await fetch(origin + '/.well-known/caldav', {
      method: 'PROPFIND', redirect: 'manual',
      headers: getBasicAuthHeaders({ username: share.username, password: share.password }),
    });
    check(probe.status === 307 && probe.headers.get('location') === root,
      'CalDAV discovery redirected to the wrong version');
    check((await request(share, origin + root, 'OPTIONS')).status === 200,
      'Active credentials rejected at their DAV root');
  }

  function request(share, url, method = 'GET', headers = {}, body) {
    check(new URL(url).origin === origin, 'Expected loopback resource');
    const auth = share ? getBasicAuthHeaders({ username: share.username, password: share.password }) : {};
    return fetch(url, { method, redirect: 'error', headers: { ...auth, ...headers }, body });
  }

  async function read(share, url) {
    const response = await request(share, url);
    const etag = response.headers.get('etag');
    check(response.status === 200 && /^"[^"]+"$/.test(etag), 'Expected a strong recipient ETag');
    return { url, etag, text: await response.text() };
  }

  const put = (share, item, body, headers) => request(share, item.url, 'PUT', {
    'If-Match': item.etag, 'Content-Type': 'text/calendar', ...headers,
  }, body);

  await caseRun('full hosted projection, conditional writes and lost acknowledgement', async () => {
    const full = await share('full');
    const collections = await connect(full).listCalendars();
    check(collections.length === 2, 'Expected both full collections');
    const resources = [];
    for (const collection of collections) {
      const response = await request(full, collection.externalId, 'PROPFIND', { Depth: '1' });
      const xml = await response.text();
      const names = [...xml.matchAll(/>(\/outbound-caldav-v2\/calendars\/[^<]+\.ics)</g)];
      check(response.status === 207 && names.length === 1, 'Expected one full resource');
      const item = await read(full, origin + names[0][1]);
      check(!/ATTENDEE|ORGANIZER|fixture\.invalid|provider\.invalid|private-provider|URL:/i.test(item.text),
        'Full recipient received a private provider field');
      resources.push(item);
    }
    const ordinary = resources.find((item) => item.text.includes('SUMMARY:Office'));
    const meeting = resources.find((item) => item.text.includes('SUMMARY:Meeting'));
    check(ordinary && meeting, 'Missing supported event details');
    check((await put(full, meeting, meeting.text.replace('Meeting', 'Edited'))).status === 403,
      'Withheld participants became writable');
    const revised = ordinary.text.replace('SUMMARY:Office', 'SUMMARY:Revised');
    for (const line of ['X-BYPASS:1', 'ATTENDEE:mailto:fake@fixture.invalid', 'RRULE:FREQ=DAILY']) {
      const response = await put(full, ordinary, revised.replace('END:VEVENT', line + '\r\nEND:VEVENT'));
      check(response.status === 403, 'An unsupported full edit succeeded');
    }
    check((await put(full, ordinary, revised)).status === 503, 'Expected a pending operation timeout');
    const replay = await put(full, ordinary, revised);
    const current = await read(full, ordinary.url);
    check(replay.status === 204 && replay.headers.get('etag') === current.etag && current.etag !== ordinary.etag &&
      current.text === revised, 'Retry failed to recover the exact committed edit');
    check((await put(full, ordinary, revised.replace('Revised', 'Another'))).status === 412,
      'Stale precondition reused another request’s receipt');
  });

  const legacy = await caseRun('publish an overlapping native-only v1 scheduler', async () => {
    const grant = await makeGrant('Synthetic legacy recipient');
    await publish(grant);
    await checkDiscovery(grant, '/outbound-caldav/');
    const adapter = connect(grant);
    return { grant, adapter, ...await findCalendars(adapter) };
  });
  const primary = await caseRun('discover v2 Busy and Bookings over HTTPS', async () => {
    const grant = await share('scheduler');
    const adapter = connect(grant);
    return { grant, adapter, ...await findCalendars(adapter) };
  });

  const query = ({ busy }) => ({ dateFrom: time(0), dateTo: time(24), selectedCalendars: [busy] });
  async function availability(recipient, ...pairs) {
    const intervals = await recipient.adapter.getAvailability(query(recipient));
    check(sameSpans(intervals, at(...pairs)), 'Unexpected cross-calendar availability');
    const rows = await maskedBusy(recipient.adapter, recipient.grant, recipient.busy);
    for (const { data } of rows) {
      check(!/Office|Revised|Meeting|booking|fixture\.invalid|provider\.invalid|private-provider/i.test(data),
        'Busy disclosed an event or participant');
    }
  }
  const create = (recipient, uid, start) => outcome(recipient.adapter.createEvent(
    event(uid, start, recipient.bookings), credentialId,
  )).result;
  const resource = (uid) => new URL(uid + '.ics', primary.bookings.externalId).href;
  const uid = bookingUid();

  await caseRun('mask all sources and refuse overlapping slots before dispatch', async () => {
    await availability(primary, [9, 10], [13, 14], [15, 16]);
    await availability(legacy, [9, 10]);
    for (const start of [9, 13, 15]) {
      check(!(await create(primary, bookingUid(), start)).ok, 'A covered event accepted a collision');
    }
  });

  await caseRun('v1 booking blocks the mixed share through its native extra', async () => {
    const nativeBooking = bookingUid();
    check((await create(legacy, nativeBooking, 17)).ok, 'Legacy create failed');
    await availability(primary, [9, 10], [13, 14], [15, 16], [17, 17.5]);
    check(!(await create(primary, bookingUid(), 17)).ok, 'Mixed share ignored the native booking');
    check((await outcome(legacy.adapter.deleteEvent(nativeBooking)).result).ok, 'Legacy cancellation failed');
    await availability(primary, [9, 10], [13, 14], [15, 16]);
    await verifyNative();
  });

  const original = await caseRun('sanitized hosted create and exact private recipient read', async () => {
    const created = await create(primary, uid, 11);
    check(created.ok && created.value.uid === uid, 'Cal.diy failed to create the booking');
    const item = await read(primary.grant, resource(uid));
    const details = eventComponent(item.text);
    check(details.getFirstPropertyValue('uid') === uid && details.getFirstProperty('organizer') &&
      details.getFirstProperty('attendee'), 'Booking envelope lost recipient details');
    check((await request(null, item.url)).status === 401 &&
      (await request(legacy.grant, item.url)).status === 401, 'Unscoped login read the booking');
    check((await put(null, item, item.text)).status === 401 &&
      (await request(legacy.grant, item.url, 'DELETE', { 'If-Match': item.etag })).status === 401,
    'A foreign or unauthenticated request could change the booking');
    check((await request(primary.grant, legacy.grant.davUrl, 'OPTIONS')).status === 401,
      'Versioned credentials crossed into v1');
    await availability(legacy, [9, 10], [11, 11.5]);
    check(!(await create(legacy, bookingUid(), 11)).ok, 'Overlapping native booking succeeded');
    await verifyNative();
    return item;
  });

  await caseRun('reject unverified booking templates and caller-selected bypasses', async () => {
    for (const changed of [
      original.text.replace('adamgibbons/ics', 'unverified'),
      original.text.replace('END:VEVENT', 'X-BYPASS:1\r\nEND:VEVENT'),
      original.text.replace('SCHEDULE-AGENT=CLIENT', 'SCHEDULE-AGENT=SERVER'),
    ]) {
      check(changed !== original.text, 'Pinned adapter template changed');
      const response = await put(primary.grant, original, changed, { 'X-Booking-Template': 'caldiy' });
      check(response.status === 403, 'Unverified booking template accepted');
    }
  });

  await caseRun('move and cancel the original hosted booking with its ETag', async () => {
    const moved = await outcome(primary.adapter.updateEvent(uid, event(uid, 12, primary.bookings))).result;
    check(moved.ok, 'Cal.diy failed to reschedule');
    const updated = await read(primary.grant, original.url);
    check(updated.etag !== original.etag && updated.text !== original.text, 'Reschedule kept the old version');
    await availability(legacy, [9, 10], [12, 12.5]);
    check((await outcome(primary.adapter.deleteEvent(uid)).result).ok, 'Cal.diy failed to cancel');
    check((await request(primary.grant, original.url)).status === 404, 'Cancelled booking still served');
    await availability(primary, [9, 10], [13, 14], [15, 16]);
    await availability(legacy, [9, 10]);
    await verifyNative();
  });

  await caseRun('refuse cancellation if the provider added participants', async () => {
    const last = bookingUid();
    check((await create(primary, last, 14)).ok, 'Final booking failed');
    const item = await read(primary.grant, resource(last));
    const response = await request(primary.grant, item.url, 'DELETE', { 'If-Match': item.etag });
    check(response.status === 412, 'Provider-side participant change was not fenced');
    await verifyNative();
  });
}
