// Plays the Background refresh document's side of the host protocol in
// RefreshHostRuntimeTest. The row's session, which the host hands over on adoption,
// says what to do next:
// "fixture-refresh-report" asks for a reminder transfer with a stale lease and one with
//   the live lease but no stored schedule, then reports; the code is "ok" only if the
//   host refused both.
// "fixture-refresh-transfer" replaces the stored calendar schedule the host offered with
//   one entry (begin, stage, commit with the live lease), then reports; the code is "ok"
//   only if the host accepted all three.
// "fixture-refresh-replay" presents the spent token again; "fixture-refresh-reload"
//   reloads the document. Any other session holds the run open until the host ends it.
(function () {
  'use strict'

  var channel = window.silentsuiteRefresh
  var match = /^#t=([A-Za-z0-9_-]{43})$/.exec(location.hash)
  history.replaceState(null, '', location.pathname)
  window.fixtureRefresh = { channel: !!channel, token: !!match }
  if (!channel || !match) return

  var adopted = false
  var waiting = null
  function ask(message, then) {
    waiting = then
    channel.postMessage(JSON.stringify(message))
  }
  channel.addEventListener('message', function (event) {
    if (adopted) {
      var next = waiting
      waiting = null
      if (next) next(JSON.parse(event.data))
      return
    }
    adopted = true
    var reply = JSON.parse(event.data)
    if (!reply.ok) return
    if (reply.session === 'fixture-refresh-replay') {
      channel.postMessage(JSON.stringify({ v: 1, op: 'adopt', token: match[1] }))
      return
    }
    if (reply.session === 'fixture-refresh-reload') return location.reload()
    var report = function (ok) {
      var types = {}
      ;['calendar', 'contacts', 'tasks'].forEach(function (type) {
        var shown = reply.types.indexOf(type) >= 0
        types[type] = { state: shown ? 'ok' : 'not_eligible', pages: shown ? 1 : 0, omitted: 0 }
      })
      channel.postMessage(JSON.stringify({ v: 1, op: 'report', lease: reply.lease, result: {
        code: ok ? 'ok' : 'failed', wallMs: 5, types: types,
      } }))
    }
    if (reply.session === 'fixture-refresh-transfer') {
      var lease = reply.lease
      ask({ v: 1, op: 'beginReminders', type: 'calendar', revision: reply.reminders.calendar, count: 1, limited: false, lease: lease }, function (begun) {
        ask({ v: 1, op: 'stageReminder', index: 0, item: 'a'.repeat(64), slot: 'b'.repeat(64), at: Date.now() + 3600000,
          title: 'Refreshed', wall: '', offset: 0, lease: lease }, function (staged) {
          ask({ v: 1, op: 'commitReminders', lease: lease }, function (committed) {
            report(begun.ok && staged.ok && committed.ok)
          })
        })
      })
      return
    }
    if (reply.session !== 'fixture-refresh-report') return
    var begin = { v: 1, op: 'beginReminders', type: 'calendar', revision: 'fixture:1', count: 0, limited: false }
    ask(Object.assign({}, begin, { lease: 'A'.repeat(43) }), function (stale) {
      ask(Object.assign({}, begin, { lease: reply.lease }), function (unstored) {
        report(!stale.ok && !unstored.ok)
      })
    })
  })
  channel.postMessage(JSON.stringify({ v: 1, op: 'adopt', token: match[1] }))
})()
