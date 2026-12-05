# Architecture

## Workspace and technology

The initial implementation uses native Node HTTP and ES modules, semantic HTML, CSS, and browser JavaScript. PostgreSQL provides relational persistence and booking constraints. The backend uses a bounded `pg` connection pool and parameterized queries.

The browser and JSON API will share an origin by default. This simplifies cookie sessions and keeps cross-origin access disabled unless a future deployment explicitly needs it. Move domain rules into backend modules as each feature arrives. Keep SQL migrations in version order, and let the database enforce invariants that must hold across processes.

## Data model

| Record | Relationships and purpose |
| --- | --- |
| Universities and departments | Departments belong to a university. Scope account and appointment queries by university. |
| Users and sessions | Users belong to a university and have a role and account state. Sessions reference users and expire. |
| Student and doctor profiles | Each profile references one user. Doctors can have a department and an office location. |
| Weekly office hours | Each recurring rule belongs to a doctor and defines a local weekday, time range, duration, and capacity. |
| Slots | Each slot belongs to a doctor and records its actual start and end as PostgreSQL timestamps with time zone. Generate slots in the university's Africa/Cairo time zone. |
| Appointments and events | Each appointment connects a student to a slot and has an active seat number. Events can record transitions and reschedules. Version one uses in-person appointments and stores both office labels on the slot. |
| Notifications | Each record connects a recipient and an appointment event and tracks read time. Event kinds can serve as keys for translated messages. |
| Settings | Each university owns booking and cancellation settings. |

## Booking and permissions

- Pending and approved appointments reserve capacity. Each active seat is unique within a slot and bounded by its capacity. A foreign key ties the appointment's capacity and time to the referenced slot. A second partial unique index prevents duplicate active bookings, and a GiST exclusion constraint prevents overlapping active appointments for a student across doctors.
- The booking repository locks the target slot and chooses the lowest free seat in a transaction. PostgreSQL also protects capacity when clients write directly. For future operations spanning multiple slots, lock the slot rows in ascending ID order and handle PostgreSQL serialization or deadlock errors.
- PostgreSQL validates that slots fit their weekly rules, that a doctor's slots never overlap, and that new bookings and reschedules use future slots within the booking window. The scheduling service generates a selected day's slots on demand in the university time zone. It serializes generation and schedule edits per doctor. Repeat reads of a materialized day skip the doctor lock and use current seat counts. Weekly rule changes invalidate the day's materialization marker.
- Edits retire the old schedule rule and create a replacement in one transaction. Referenced slots keep their time and location, and remain closed to new requests once their rule is retired. Unreferenced future slots under the old rule are removed.
- The appointment API applies the university cancellation notice to student requests. A PostgreSQL trigger delivers recipient-scoped notifications in the same transaction as the appointment event. The migration also backfills eligible events already recorded.
- Administration reports aggregate accounts and appointment statuses within the administrator's university. Date bounds are converted from local dates before filtering appointments.
- A booking idempotency key, its appointment, activity, and notification commit in one transaction. Retries return the recorded appointment, including after cancellation or rescheduling. Browser reads retry a transient failure once, with a 12-second timeout per attempt. Booking writes can also retry using their recorded key.
- [Authentication](authentication.md) covers Student registration, administrator bootstrap, Doctor creation and approval, and role-protected profile access. The server derives tenant, role, and account state from PostgreSQL.
- Passwords use salted scrypt. Opaque cookie sessions store token digests in PostgreSQL, expire after eight hours, and are revoked on logout or account security changes. The HTTP layer enforces an exact request origin and limits credential work per process.
- Store UI translations as keys and render dates using the active locale and the university time zone. Preserve form input in place when changing language.

## Browser interface

The same-origin browser application uses hash navigation and the session returned by `/api/auth/me` to select the dashboard. The server checks permissions independently. Localized labels and bilingual profile values update in place when the language changes. Form input and the current view stay intact. Search lists request paginated results from PostgreSQL.

Static assets are compressed at server startup and use ETags for browser revalidation. Authenticated responses keep their `no-store` behavior. Date and number formatters are reused within each rendering pass.

## Phase 7 measurements

The loopback benchmark ran on Windows with Node.js 26.13.1, PostgreSQL 17.12, and eight logical CPUs available. The mixed case used 25 signed-in student sessions, four doctor sessions, and one administrator session. It issued 465 requests across four rounds with short think times. Separate bursts sent 30 requests for one cold availability date and 30 booking requests for one two-seat slot. The fixture uses existing sessions and measures HTTP request latency including body reads. Password hashing, public network latency, and a prolonged workload are outside this measurement.

| Metric | Before, pool 10 | After, pool 10 |
| --- | ---: | ---: |
| Mixed HTTP successes | 465 / 465 | 465 / 465 |
| Mixed p50 | 52.1 ms | 44.8 ms |
| Mixed p95 | 193.6 ms | 159.3 ms |
| Mixed maximum | 4,309.8 ms | 3,694.1 ms |
| Availability p95 | 205.9 ms | 122.7 ms |
| Booking p95 | 233.9 ms | 165.5 ms |
| Cold availability burst p95 | 267.6 ms | 167.1 ms |
| Static response bodies | 70,578 bytes | 22,519 bytes |

The first post-change run recorded slower p95s on appointment lists (139.5 to 165.8 ms) and unread counts (97.2 to 109.4 ms). A second post-change run with a pool of 10 completed 465 of 465 mixed requests with a 154.2 ms p95 and a 4,116.4 ms maximum. Every pool configuration committed exactly two bookings for the contested slot. The successful mixed runs ended with 27 appointments, 27 activity events, and 27 notifications across the mixed and contention stages.

| Pool maximum | Mixed p95 | Mixed successes | Peak waiting clients |
| --- | ---: | ---: | ---: |
| 4 | 182.5 ms | 465 / 465 | 27 |
| 10 | 159.3 ms | 465 / 465 | 20 |
| 20 | 110.9 ms | 458 / 465 | 10 |

The 20-connection run returned seven HTTP 503 responses during the startup burst. The default remains 10 connections with a five-second acquisition timeout, a 30-second idle timeout, and a ten-second statement timeout. Size the pool per process against the database's overall connection budget. [node-postgres pool sizing](https://node-postgres.com/guides/pool-sizing)

`EXPLAIN ANALYZE` on the benchmark's doctor-and-date slot lookup chose a sequential scan on the small fixture and took 0.057 ms in the first post-change run. The existing indexes remain available for larger datasets, and the new booking-request table indexes its appointment and slot references. No extra search index was added based on this small dataset. [PostgreSQL index usage](https://www.postgresql.org/docs/17/indexes-examine.html)

A committed booking, its request key, its activity event, and its notification survived a clean PostgreSQL stop and restart with `fsync` and `synchronous_commit` enabled. Replaying the key after restart returned the same appointment. This verifies local restart persistence. Backup restoration, crash recovery after storage loss, and performance on the eventual public deployment remain to be verified.

## Migrations

Apply migrations with `npm run db:migrate`. The runner takes a PostgreSQL advisory lock, checks the applied history against file names and checksums, and commits pending migrations transactionally. Keep applied files intact and add a new numbered migration for changes. Run the migrations separately from HTTP process startup so the process can use a less privileged database account when deployed.

## Implementation sequence

1. Establish the project structure, HTTP server, bilingual shell, and smoke tests.
2. Add PostgreSQL migrations, connection configuration, repositories, and database checks.
3. Build authentication, role and ownership checks, and administrator-managed doctor access.
4. Implement bilingual account forms, doctor discovery, and role-specific views.
5. Add availability, appointment transitions, and transactional capacity enforcement.
6. Add notifications, administrative settings, account management, and reporting.
7. Exercise all roles, mobile and bilingual layouts, persistence, and simultaneous requests against PostgreSQL. Record measured response times and test conditions.
8. Verify free-tier terms with official sources and prepare production configuration for HTTPS and persistent storage. Obtain approval before public deployment.
9. Finish operating documentation and report implemented and verified work in the conversation.
