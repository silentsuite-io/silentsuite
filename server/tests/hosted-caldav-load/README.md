# Hosted calendar renewal load test

The `Hosted Calendar Renewal Load` workflow runs `run.py` on a disposable runner.
It covers the load checks in `server/connected-calendars.md` ("Access for calendar
shares" and "Hosted access") before calendar shares are enabled.

Everything is synthetic: a job-local PostgreSQL, a CalDAV provider that answers
after 25 seconds and an access service that answers yes after a set delay. Both
run on loopback behind a test CA that `setup-host.sh` creates on the runner. The
harness seeds 300 owners with a share and 40 background owners without one, through
the normal connect and sharing code. It then starts the unmodified
`hosted_caldav_worker` supervisor with four provider children and the renewal
child. The provider children work on background owners' calendars and stay inside
provider requests for their full 20-second deadline. Two extra processes write
sign-in sessions for background owners and call the hosted API, each with its own
access check. Every measured renewal is therefore the renewal child's own work,
under that contention.

Phases:

1. `fast-burst`: all 300 leases expire together in 20 seconds and access answers at
   once. The owners renewed before that expiry are the supported count.
2. `fast-confirm`: only that many owners keep a share. Their leases expire together
   again, and the run continues through two 40-second renewal cycles. At the first
   lapse the attempt stops and the next one tries 10% fewer owners than were renewed
   in time, up to four attempts.
3. `slow-burst` and `slow-confirm`: the same, with 2.9-second access responses
   (inside the 3-second client socket timeout).
4. `outage-recovery`: at the fast supported count, the access service stops for
   70 seconds, longer than a lease, and then returns. The harness measures how long
   it takes until every owner has access again.

Each phase prints one `RESULT` JSON line and the run ends with a `SUMMARY` line.
The workflow summary has the same data in a table. A confirmation passes only if
every owner was renewed before the simultaneous expiry and no access lapsed. The
results also show the most overdue renewals and the oldest overdue age, the values
to monitor in production. Overdue renewals, lapsed access and busy provider jobs
are aggregate counts only.

The only test change to the worker is name resolution. Within these processes,
`caldav.loadtest.test` resolves to loopback, because the worker refuses
non-public provider addresses. TLS checks, deadlines, request handling and the
access lookup subprocess are unchanged.

Run it only on a throwaway host. `setup-host.sh` adds a CA to the system trust
store, edits `/etc/hosts` and allows unprivileged binding to port 443.
