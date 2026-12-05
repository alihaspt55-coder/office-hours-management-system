# Authentication API

The API is available when `DATABASE_URL` is set. All POST requests require `Content-Type: application/json` and an `Origin` header equal to `APP_ORIGIN`. A same-origin browser fetch supplies the origin and sends the session cookie. Send `{}` to POST endpoints with no fields. Error responses return a stable `error` code and an optional `field` for the bilingual interface to translate.

| Method and path | Permission | Request fields and behavior |
| --- | --- | --- |
| `POST /api/auth/register` | Public | `email`, `password`, `fullName`, `universityNumber`, optional `preferredLanguage` (`ar` or `en`). Creates an active Student account and profile together. Returns 201. |
| `POST /api/auth/register-faculty` | Public | `email`, `password`, `confirmPassword`, `facultyNumber`, `department`, `nameAr`, `nameEn`, `officeAr`, `officeEn`, optional `preferredLanguage`. Creates a pending `faculty` account and profile. Returns 201. |
| `POST /api/auth/login` | Public | `email`, `password`. Returns the account and sets the session cookie for an active account. |
| `POST /api/auth/logout` | Any visitor | Empty object. Deletes the current session if present, clears the cookie, and returns 204. |
| `GET /api/auth/me` | Signed in | Returns the signed-in account from the configured university. |
| `GET /api/student/profile` | Student | Returns the signed-in student's profile. |
| `GET /api/doctor/profile` | Doctor | Returns the signed-in doctor's profile. |
| `POST /api/student/profile/update` | Student | Updates the signed-in student's `fullName`. |
| `POST /api/doctor/profile/update` | Doctor | Updates `nameAr`, `nameEn`, `officeAr`, and `officeEn` on the signed-in doctor's profile. |
| `GET /api/student/directory` | Student | Returns active faculty names and office locations in both languages. |
| `GET /api/admin/summary` | Admin | Returns university account, student, faculty, and appointment totals, including active and pending faculty counts. |
| `GET /api/admin/reports` | Admin | Returns counts by account role and state, appointment counts by status, and a paginated appointment list. |
| `GET /api/admin/students` | Admin | Lists students and their account state. |
| `GET /api/admin/doctors` | Admin | Lists faculty members and their account state. |
| `POST /api/admin/doctors` | Admin | `email`, `password`, `nameAr`, `nameEn`, `officeAr`, `officeEn`, optional `preferredLanguage`. Creates a pending Doctor and profile. Returns 201 and the new account ID. |
| `POST /api/admin/doctors/{id}/approve` | Admin | Empty object. Activates a pending Doctor in the administrator's university. |
| `POST /api/admin/doctors/{id}/reject` | Admin | Empty object. Retains the pending applicant's record with state `rejected` and prevents sign-in. |
| `GET /api/admin/faculty-requests/pending` | Admin | Returns the current count of pending self-registration requests for the dashboard alert. |
| `POST /api/admin/students/{id}/state` | Admin | Sets `state` to `active` or `inactive` for an existing student. |
| `POST /api/admin/doctors/{id}/state` | Admin | Sets `state` to `active` or `inactive` for a previously approved doctor. |
| `GET /api/notifications` | Student or Doctor | Lists the signed-in recipient's notifications. Accepts `filter=all` or `filter=unread` and `page`. |
| `GET /api/notifications/unread` | Student or Doctor | Returns the signed-in recipient's unread count. |
| `POST /api/notifications/{id}/read` | Student or Doctor | Sets the signed-in recipient's notification state using `{ "read": true }` or `{ "read": false }`. |
| `POST /api/notifications/read-all` | Student or Doctor | Marks the signed-in recipient's notifications as read. Send an empty object. |

Account responses contain `id`, `university_id`, `email`, `role`, `state`, and `preferred_language`. PostgreSQL bigint IDs are serialized as strings. The API derives roles and university membership from PostgreSQL on every protected request.

Directory requests accept optional `q` and `page` query parameters. A page contains up to 25 matching entries and the response includes `hasNext`.

The report accepts optional `from` and `to` dates in `YYYY-MM-DD` and an optional appointment `status`. The inclusive dates use the university time zone. Status narrows the appointment table while the breakdown still shows every status in the selected date range. Account counts cover the university's entire current account register.

## Security choices

- Passwords use salted scrypt with versioned hash storage and constant-time digest comparison. New passwords require 15 characters and allow up to 512 UTF-8 bytes, including spaces and Arabic. Public login uses the same invalid-credentials response for incorrect, unknown, pending, and inactive accounts. [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- Cookies hold 256-bit random session tokens. PostgreSQL stores the SHA-256 digest with an eight-hour expiry. Login rotates the presented session. Logout and changes to account state, role, or password hash revoke sessions. Cookies are host-only, HttpOnly, and SameSite Strict. HTTPS adds Secure and the `__Host-` prefix. [OWASP session management guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- Authentication responses use `Cache-Control: no-store`. For POST requests, exact origin checks and required JSON protect against cross-site requests, alongside SameSite cookies. There are no cross-origin allowances. [OWASP CSRF prevention guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- Credential requests are rate-limited per server process and concurrent password hashing is bounded. Registration and login use the direct peer address. Behind a reverse proxy, clients may share one rate bucket. A multi-instance or proxied deployment should configure a trusted rate limiter at the edge or use a shared rate-limit store.

## MVP scope

Self-registration records the supplied university number for students and the supplied faculty ID and department for faculty. IDs are unique within their respective account type and university. Email ownership and university affiliation are unverified. Faculty applicants choose their password at registration. The administrator can also create faculty accounts with an initial password using the existing management form. Only approved faculty can sign in and appear in the student directory. Internally, the role is `faculty`. Existing `/api/doctor/` URLs continue to work. Password reset, password change, and email verification are later work. Expired session records are removed on successful login for that account; deployment-wide cleanup can use the indexed `sessions.expires_at` column.
