# Hosted calendar renewal load test

The `Hosted Calendar Renewal Load` workflow runs `run.py` on a disposable runner.
It covers the load checks in `server/connected-calendars.md` ("Access for calendar
shares" and "Hosted access") before calendar shares are enabled.

Everything is synthetic: a job-local PostgreSQL, a CalDAV provider that answers
after 25 seconds and an access service that answers yes after a set delay. The
access service applies the documented service limits: four concurrent requests per
process, with the delay held inside a slot as the worst case, and 3,000 checks a
minute per credential. Both services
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
The workflow summary has the same data in a table. A test-only trigger in the
throwaway database records when each lease's expiry changes. A renewal counts as on
time only if it was recorded at least 0.25 seconds before the expiry it replaced,
which allows for the commit that follows. A confirmation passes only if every owner
was renewed on time for the simultaneous expiry, no renewal was late, no sampled
check saw a lapse, the full 100 seconds were observed and every lease is valid at
the end. The job fails if no attempt confirms a count, if the
provider children were not busy (on average at least 3.5 leased jobs, and some
provider requests), if any background API call failed or none had access, if a background call
lacked access while access answers are fast, or if access does not lapse
during the outage and recover after it. The results also show sampled overdue
renewals and the oldest overdue age, the values to monitor in production. All
values are aggregate counts.

Not covered: the real access service, the edge in front of it and any shared public
rate limit; signed sign-in over HTTP; more than one API process. The background
traffic writes sign-in sessions and calls the hosted API directly. The measured
counts are therefore application-side limits. Verifying the edge and application
limits together remains a separate step before enabling calendar shares.

The only test change to the worker is name resolution. Within these processes,
`caldav.loadtest.test` resolves to loopback, because the worker refuses
non-public provider addresses. TLS checks, deadlines, request handling and the
access lookup subprocess are unchanged.

Run it only on a throwaway host. `setup-host.sh` adds a CA to the system trust
store, edits `/etc/hosts` and allows unprivileged binding to port 443.
