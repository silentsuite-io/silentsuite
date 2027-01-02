/** Imported by the main service worker. Never persist event text or event IDs. */
(() => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  const snoozeDurations = { snooze: 300000, 'snooze-5': 300000, 'snooze-10': 600000, 'snooze-60': 3600000 }
  const actionLabels = {
    en: { 5: 'Snooze 5 min', 10: 'Snooze 10 min', 60: 'Snooze 1 hour', dismiss: 'Dismiss', body: 'Reminder', title: 'Calendar reminder' },
    de: { 5: '5 Min. schlummern', 10: '10 Min. schlummern', 60: '1 Std. schlummern', dismiss: 'Schließen', body: 'Erinnerung', title: 'Kalendererinnerung' },
    it: { 5: 'Rimanda di 5 min', 10: 'Rimanda di 10 min', 60: 'Rimanda di 1 ora', dismiss: 'Ignora', body: 'Promemoria', title: 'Promemoria del calendario' },
    ru: { 5: 'Отложить на 5 мин', 10: 'Отложить на 10 мин', 60: 'Отложить на час', dismiss: 'Закрыть', body: 'Напоминание', title: 'Напоминание календаря' },
  }
  let writes = Promise.resolve()
  let cleared = 0
  const snoozes = new Map()

  function alarms(mode, operation) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open('silentsuite-alarms', 2)
      open.onupgradeneeded = () => {
        // Discard v1 titles before any read. The page supplies a fresh schedule.
        if (open.result.objectStoreNames.contains('alarms')) open.result.deleteObjectStore('alarms')
        open.result.createObjectStore('alarms', { keyPath: 'id' })
      }
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        db.onversionchange = () => db.close()
        const tx = db.transaction('alarms', mode)
        const request = operation(tx.objectStore('alarms'))
        tx.oncomplete = () => resolve(request?.result)
        tx.onabort = () => reject(tx.error)
        db.close()
      }
    })
  }

  // Never create, upgrade or hold open the page's credential database.
  function readAuthority() {
    return new Promise((resolve) => {
      const open = indexedDB.open('silentsuite-secure')
      open.onupgradeneeded = () => open.transaction.abort()
      open.onerror = () => resolve(null)
      open.onsuccess = () => {
        const db = open.result
        db.onversionchange = () => db.close()
        if (!db.objectStoreNames.contains('keyval')) { db.close(); resolve(null); return }
        const tx = db.transaction('keyval', 'readwrite')
        const store = tx.objectStore('keyval')
        const session = store.get('etebase_session')
        const identity = store.get('etebase_session_identity')
        const owner = store.get('etebase_session_owner')
        const key = store.get('reminder-key-v1')
        key.onsuccess = () => {
          // A worker can wake after the remembered session expired with no page open.
          if (key.result?.expires <= Date.now()) store.delete('reminder-key-v1')
        }
        tx.onabort = () => resolve(null)
        tx.oncomplete = async () => {
          if (key.result?.expires <= Date.now()) await closeShown(key.result.generation).catch(() => {})
          const record = session.result
          const who = identity.result
          const entry = key.result
          resolve(record?.v === 1 && record.iv?.byteLength === 12 && record.ct?.byteLength >= 16
            && entry?.v === 1 && entry.key?.extractable === false && entry.key.algorithm?.name === 'AES-GCM'
            && entry.owner === (owner.result ?? null)
            && Number.isSafeInteger(who?.id) && who.id > 0 && Number.isSafeInteger(who.loginVersion)
            && who.loginVersion >= 0 && typeof who.username === 'string' && who.username
            && entry.identity && who.id === entry.identity.id && who.username === entry.identity.username
            && who.loginVersion === entry.identity.loginVersion && entry.expires > Date.now() ? entry : null)
        }
        db.close()
      }
    })
  }

  function authorized(alarm, entry) {
    return entry && entry.generation === alarm.generation && alarm.expires <= entry.expires && Date.now() < alarm.expires
  }

  function sanitize(raw) {
    if (typeof raw?.id !== 'string' || !uuid.test(raw.id) || !Number.isSafeInteger(raw.triggerAt)) return null
    const { id, triggerAt, generation, expires, iv, ct, locale, snoozeMinutes, snoozeUntil, fired } = raw
    if (locale !== undefined && !Object.hasOwn(actionLabels, locale)) return null
    if (snoozeUntil !== undefined && !Number.isSafeInteger(snoozeUntil)) return null
    if (snoozeMinutes !== undefined && ![5, 10, 60].includes(snoozeMinutes)) return null
    if (fired !== undefined && typeof fired !== 'boolean') return null
    const common = { id, triggerAt, ...(locale ? { locale } : {}), ...(raw.silent === true ? { silent: true } : {}),
      ...(snoozeMinutes ? { snoozeMinutes } : {}), ...(snoozeUntil ? { snoozeUntil } : {}), ...(fired ? { fired } : {}) }
    if (generation === undefined) return common
    if (typeof generation !== 'string' || !uuid.test(generation) || !Number.isSafeInteger(expires)
      || Object.prototype.toString.call(iv) !== '[object Uint8Array]' || iv.length !== 12
      || Object.prototype.toString.call(ct) !== '[object ArrayBuffer]' || ct.byteLength < 16) return null
    return { ...common, generation, expires, iv, ct }
  }

  function schedule(rows, clear = false) {
    const next = writes.then(async () => {
      const batch = rows.map(sanitize)
      if (batch.some(row => !row)) return
      if (batch.some(row => row.generation)) {
        const entry = await readAuthority()
        if (batch.some(row => !authorized(row, entry))) return
      }
      await alarms('readwrite', store => {
        const old = store.getAll()
        old.onsuccess = () => {
          const now = Date.now()
          const incomingIds = new Set(batch.map(row => row.id))
          store.clear()
          // Keep fired rows briefly for click resolution, and preserve missed
          // unfired reminders or snoozes still within the 1 hour recovery window.
          if (!clear) for (const row of old.result) {
            const snoozed = Number.isSafeInteger(row.snoozeUntil)
            const keepFired = row.fired && Math.max(row.triggerAt, row.snoozeUntil ?? 0) > now - 86400000
            const keepMissed = !incomingIds.has(row.id) && (
              snoozed ? row.snoozeUntil > now - 3600000
                : !row.fired && row.triggerAt <= now && row.triggerAt > now - 3600000
            )
            if (keepFired || keepMissed) store.put(row)
          }
          const previous = new Map(old.result.map(row => [row.id, row]))
          for (const row of batch) {
            const before = previous.get(row.id)
            // A routine schedule refresh must not cancel a snooze the user just chose.
            if (!clear && before?.fired && before.triggerAt === row.triggerAt
              && before.generation === row.generation) {
              store.put({ ...row, fired: true, snoozeUntil: before.snoozeUntil })
            } else store.put(row)
          }
        }
      })
    })
    writes = next.catch(() => {})
    return next
  }

  async function closeShown(generation) {
    const shown = await self.registration.getNotifications()
    for (const notification of shown) {
      if (!generation || notification.data?.generation === generation) notification.close()
    }
  }

  async function markFired(id, delivered, fromPage = false) {
    if (!uuid.test(id)) return
    const generation = cleared
    await alarms('readwrite', store => {
      const req = store.get(id)
      req.onsuccess = () => {
        if (generation !== cleared || !req.result) return
        // A click can snooze the notification before showNotification resolves.
        if (fromPage && req.result.snoozeUntil !== undefined) return
        if (delivered && (req.result.triggerAt !== delivered.triggerAt
          || req.result.generation !== delivered.generation || req.result.snoozeUntil !== delivered.snoozeUntil)) return
        const { snoozeUntil, ...shown } = req.result
        store.put({ ...shown, fired: true })
      }
    }).catch(() => {})
  }

  async function clearAll() {
    cleared++
    for (const [timer, resolve] of snoozes) {
      clearTimeout(timer)
      snoozes.delete(timer)
      resolve()
    }
    await Promise.all([schedule([], true), closeShown().catch(() => {})])
  }

  async function display(row, generation) {
    const labels = actionLabels[row.locale] ?? actionLabels.en
    let title = labels.title
    if (row.generation) {
      const entry = await readAuthority()
      if (!authorized(row, entry)) return
      const { server, profile, owner, identity, key } = entry
      const additionalData = new TextEncoder().encode(JSON.stringify(['reminder', 1, server, profile, owner,
        identity.id, identity.username, identity.loginVersion, row.generation, row.expires, row.id, row.triggerAt]))
      try {
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv, additionalData }, key, row.ct)
        title = new TextDecoder().decode(plain) || title
      } catch {
        // An unauthenticated title is never displayed.
      }
    }
    const current = await alarms('readonly', store => store.get(row.id))
    if (!current || current.triggerAt !== row.triggerAt || current.generation !== row.generation
      || current.fired !== row.fired || current.snoozeUntil !== row.snoozeUntil
      || current.expires !== row.expires || String(current.iv) !== String(row.iv)) return
    if (row.generation && !authorized(row, await readAuthority())) return
    if (generation !== cleared) return
    const minutes = [5, 10, 60].includes(row.snoozeMinutes) ? row.snoozeMinutes : 5
    // Preserve the existing flow exactly: chosen Snooze duration, then Dismiss.
    const actions = [
      { action: `snooze-${minutes}`, title: labels[minutes] },
      { action: 'dismiss', title: labels.dismiss },
    ]
    const when = new Date(row.snoozeUntil ?? row.triggerAt)
    const time = new Intl.DateTimeFormat(row.locale ?? 'en', { hour: 'numeric', minute: '2-digit' }).format(when)
    await self.registration.showNotification(title, {
      body: `${labels.body} · ${time}`,
      icon: '/icon-192.png', badge: '/notification-badge.svg', tag: row.id,
      timestamp: when.getTime(), lang: row.locale ?? 'en', dir: 'auto',
      renotify: true, requireInteraction: true,
      ...(row.silent ? { silent: true } : { vibrate: [200, 100, 200] }),
      actions: actions.slice(0, Math.max(0, self.Notification?.maxActions ?? 2)),
      data: { alarmId: row.id, generation: row.generation, triggerAt: row.triggerAt },
    })
    if (generation !== cleared || (row.generation && !authorized(row, await readAuthority()))) {
      for (const notification of await self.registration.getNotifications({ tag: row.id })) notification.close()
      return
    }
    return true
  }

  // Keep the row retryable until delivery succeeds. Queue simultaneous wakeups
  // so two checks cannot both display the same pending row.
  let checks = Promise.resolve()
  function check() {
    const next = checks.then(checkDue)
    checks = next.catch(() => {})
    return next
  }

  async function checkDue() {
    const generation = cleared
    const now = Date.now()
    const due = []
    const rows = await alarms('readonly', store => store.getAll())
    const sealed = rows.filter(row => row.generation)
    const entry = sealed.length ? await readAuthority() : null
    const observed = new Set(sealed.map(row => row.generation))
    await alarms('readwrite', store => {
      const request = store.openCursor()
      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) return
        const row = cursor.value
        // A schedule can be replaced while the secure database is read.
        if (row.generation && !observed.has(row.generation)) { cursor.continue(); return }
        const snoozed = Number.isSafeInteger(row.snoozeUntil)
        if ((row.generation && !authorized(row, entry))
          || (snoozed ? row.snoozeUntil <= now - 86400000
            : row.triggerAt <= now - (row.fired ? 86400000 : 3600000))) {
          cursor.delete()
        } else if (snoozed ? row.snoozeUntil <= now : !row.fired && row.triggerAt <= now) {
          due.push(row)
        }
        cursor.continue()
      }
    })
    for (const row of due) {
      if (generation !== cleared) return
      // Do not replace a richer notification already shown by the open page. One still on screen
      // from before the event moved must not stand in for the new time.
      const shown = await self.registration.getNotifications({ tag: row.id }).catch(() => [])
      if (shown.some(notification => notification.tag === row.id
        && (notification.data?.triggerAt ?? row.triggerAt) === row.triggerAt) || await display(row, generation).catch(() => false)) {
        await markFired(row.id, row)
      }
    }
  }

  self.addEventListener('activate', event => {
    event.waitUntil(Promise.all([
      check().catch(() => {}),
      alarms('readonly', store => store.count()).catch(() => {}),
      self.registration.getNotifications().then(shown => {
        for (const notification of shown) {
          if (!uuid.test(notification.data?.alarmId)) notification.close()
        }
      }).catch(() => {}),
    ]))
  })

  self.addEventListener('message', event => {
    if (event.data?.type === 'SCHEDULE_ALARMS_V2' && Array.isArray(event.data.alarms)) {
      const scheduled = schedule(event.data.alarms)
      event.waitUntil?.(scheduled)
    } else if (event.data?.type === 'CLEAR_ALARMS') {
      const done = clearAll()
      event.waitUntil?.(done)
    } else if (event.data?.type === 'MARK_ALARM_FIRED' && uuid.test(event.data.alarmId)) {
      const done = markFired(event.data.alarmId, undefined, true)
      event.waitUntil?.(done)
    } else if (event.data?.type === 'CHECK_ALARMS') {
      const done = check().catch(() => {})
      event.waitUntil?.(done)
    } else if (event.data?.type === 'SYNC_SNOOZES') {
      const done = (async () => {
        const now = Date.now()
        const rows = await alarms('readonly', store => store.getAll()).catch(() => [])
        const pendingSnoozes = rows.filter(row => Number.isSafeInteger(row.snoozeUntil) && row.snoozeUntil > now)
        if (!pendingSnoozes.length) return
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => [])
        for (const client of clients) {
          for (const row of pendingSnoozes) {
            client.postMessage?.({ type: 'ALARM_SNOOZED', alarmId: row.id, snoozeUntil: row.snoozeUntil })
          }
        }
      })()
      event.waitUntil?.(done)
    }
  })

  self.addEventListener('sync', event => {
    if (event.tag === 'check-alarms') event.waitUntil(check())
  })

  self.addEventListener('periodicsync', event => {
    if (event.tag === 'check-alarms') event.waitUntil(check())
  })

  self.addEventListener('notificationclick', event => {
    event.notification.close()
    const id = event.notification.data?.alarmId
    if (Object.hasOwn(snoozeDurations, event.action)) {
      if (!uuid.test(id)) return
      const generation = cleared
      const delay = snoozeDurations[event.action]
      const snoozeUntil = Date.now() + delay
      // Persist the choice on the sealed alarm row for restarts. For 5 minutes,
      // keep the worker timer too. An open page can wake a worker that stopped early.
      event.waitUntil((async () => {
        const row = await alarms('readonly', store => store.get(id)).catch(() => null)
        if (!row || generation !== cleared) return
        if (row.generation && !authorized(row, await readAuthority())) return
        await alarms('readwrite', store => {
          if (generation === cleared) store.put({ ...row, fired: true, snoozeUntil })
        }).catch(() => {})
        if (generation !== cleared) return
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => [])
        if (generation !== cleared) return
        for (const client of clients) {
          client.postMessage?.({ type: 'ALARM_SNOOZED', alarmId: id, snoozeUntil })
        }
        if (delay <= 300000) {
          await new Promise(resolve => {
            const timer = setTimeout(async () => {
              snoozes.delete(timer)
              if (generation === cleared) await check().catch(() => {})
              resolve()
            }, delay)
            snoozes.set(timer, resolve)
          })
        }
      })())
    } else if (event.action === 'dismiss') {
      event.waitUntil(markFired(id))
    } else {
      event.waitUntil(Promise.all([
        markFired(id),
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
          const client = clients.find(c => c.url.includes('/calendar')) ?? clients[0]
          return client ? client.focus() : self.clients.openWindow('/calendar')
        }),
      ]))
    }
  })

  setInterval(() => { check().catch(() => {}) }, 30000)
})()
