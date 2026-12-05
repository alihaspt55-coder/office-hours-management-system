# Kafrelsheikh University Office Hours

A bilingual system for arranging in-person appointments between students and faculty at the Faculty of Computers and Information.

The browser interface defaults to Arabic with RTL layout and supports English with LTR layout. Students can find faculty and book appointments, faculty can publish office hours and review bookings, and administrators can review faculty registrations and view appointment reports. PostgreSQL stores accounts, schedules, bookings, and in-app notifications.

## Run locally

Use Node.js 24 or newer. To run with the database, use PostgreSQL 17 with the `btree_gist` extension available. Create the databases and configure `.env` as shown below, then run:

```powershell
npm.cmd ci
npm.cmd run db:migrate
npm.cmd start
```

For the bilingual landing page alone, `npm.cmd start` works with the default local address and port.

Open http://127.0.0.1:3000. The `/healthz` endpoint checks the HTTP process. When `DATABASE_URL` is configured, `/readyz` checks database connectivity.

## Database setup

In PostgreSQL, connect as a database administrator and run the following in `psql`. The password command prompts interactively.

```sql
CREATE ROLE office_hours LOGIN;
\password office_hours
CREATE DATABASE office_hours OWNER office_hours;
CREATE DATABASE office_hours_test OWNER office_hours;
```

Create `.env` locally from the template if the file is missing.

```powershell
if (-not (Test-Path -LiteralPath .env)) {
    Copy-Item -LiteralPath .env.example -Destination .env
}
```

Uncomment and set `DATABASE_URL` to your application database URL. Set `TEST_DATABASE_URL` when you want to run database-backed tests or benchmarks. Percent-encode reserved characters in URL passwords. The repository includes `.env.example` with placeholders. Keep actual credentials in the ignored `.env` file.

Run `npm.cmd run db:migrate` to create the application schema and the initial university settings. Running the command again reports an up-to-date database. Migrations require permission to create schema objects and install `btree_gist`. On managed PostgreSQL, an administrator can enable the extension in the `public` schema ahead of time.

Use a dedicated application database and a separate test database. The integration suite creates and removes a randomly named schema in the test database, and may install `btree_gist` in its `public` schema.

Set `NODE_ENV=production` and `DATABASE_TLS=verify` for production connections. Supply the provider CA as PEM in `DATABASE_CA_CERT` when it is outside Node's trust store. Keep PostgreSQL connection URLs server-side. Configure TLS using these variables instead of SSL parameters embedded in the URL.

## Authentication setup

With `DATABASE_URL` configured, apply migrations and create the first administrator from a trusted local shell. The bootstrap command refuses to create a second administrator for the configured university. The password must be at least 15 characters.

```powershell
npm.cmd run db:migrate
$env:BOOTSTRAP_ADMIN_EMAIL = Read-Host 'Administrator email'
$adminSecret = Read-Host 'Administrator password' -AsSecureString
try {
    $env:BOOTSTRAP_ADMIN_PASSWORD = [System.Net.NetworkCredential]::new('', $adminSecret).Password
    npm.cmd run db:bootstrap-admin
} finally {
    Remove-Item Env:BOOTSTRAP_ADMIN_PASSWORD -ErrorAction SilentlyContinue
    $adminSecret.Dispose()
}
```

The default university is `kafrelsheikh-fci`. Configure `UNIVERSITY_SLUG` if operating a different university already present in the database. Set `APP_ORIGIN` to the browser's exact origin, with no trailing slash. The local default is `http://127.0.0.1:3000`. Production requires an HTTPS origin.

Open the home page to register or sign in. The language switch appears in the header and saves the selected language in the browser. Each role has its own navigation.

The registration page offers **Student Registration** and **Faculty Registration**. Students can sign in after registering. Faculty applicants enter bilingual names and office details, their university email, faculty ID, and department. Their account stays pending until an administrator reviews it. The administrator can open **Faculty accounts** from the dashboard alert to approve or reject it. The alert refreshes on navigation and checks once per minute while the page is visible. Applicants provide their own email and department details. Approval is the administrator's review step.

- Students can search active faculty by name, choose a date and available time, track their requests, and cancel eligible appointments.
- Faculty members can edit their profiles, publish weekly hours, open or close individual slots, and manage appointment requests.
- Students and faculty can open appointment notifications from their notification center and manage their read status.
- Administrators can create and approve faculty accounts, activate or deactivate accounts, and view role totals and appointment reports filtered by date and status.

See [the authentication and dashboard API](docs/authentication.md) for request fields and permissions.
See [office hours and booking](docs/scheduling.md) for the booking window, cancellation rules, and scheduling endpoints.

## Tests

```powershell
npm.cmd test
npm.cmd run test:db
npm.cmd run test:browser
npm.cmd run measure
```

The integration suites require `TEST_DATABASE_URL`. The browser suite also requires `BROWSER_EXECUTABLE` pointing to an installed Chromium browser, such as Microsoft Edge or Chrome. It exercises the three dashboards at desktop and mobile viewport sizes using an isolated PostgreSQL schema. Test files run sequentially against the shared test database. Concurrency cases still issue their booking requests simultaneously. On shells that run npm directly, use `npm` in place of `npm.cmd`.

`npm.cmd run measure` uses `TEST_DATABASE_URL` to create and remove an isolated benchmark schema. Run it on its own to avoid interference from other test runners. The [architecture notes](docs/architecture.md#phase-7-measurements) describe the workload, measured results, pool-size comparison, and limits.

See [the architecture and implementation sequence](docs/architecture.md) for the database and application structure.
