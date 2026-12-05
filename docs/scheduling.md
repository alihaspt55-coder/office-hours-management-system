# Office hours and appointment booking

## Faculty workflow

Open **Office hours** and add a weekday, start and end time, appointment duration, and capacity. The application creates a slot for each full duration inside the weekly rule. A rule stays within one day. Use midnight as the end time to end the rule at the next day's boundary.

Use the date picker to close or reopen an individual slot. Closing a slot stops new bookings while preserving existing appointments. Editing or retiring a rule preserves referenced slots and their existing appointments. A replacement rule generates slots around retained times. Those retained time ranges remain occupied by their original slots until they pass.

Open **Appointments** to approve or reject requests, cancel or reschedule a future active appointment, and mark an approved appointment complete after it ends. Rescheduling uses another available slot with the same faculty member and preserves the appointment status. Pending requests can still be rejected after their scheduled time.

## Student workflow and rules

Search the **Faculty directory** in Arabic or English and choose **View available times**. Select a date and request a slot. The initial status is **Pending approval**. The request holds a seat while it is pending or approved. The **Appointments** page shows upcoming appointments and history, including cancelled and rejected requests. The app uses the university's local clock and displays both the meeting time and the in-person office location.

The seeded settings allow bookings through the local calendar date 30 days ahead and allow student cancellation until 120 minutes before the appointment starts. The backend checks the deadline again when a cancellation is submitted. A rejected or cancelled appointment releases its seat if the slot is still open.

## API

All routes use the existing session and same-origin protections. IDs are PostgreSQL bigint values represented as strings. Dates use `YYYY-MM-DD`.

| Method and path | Behavior |
| --- | --- |
| `GET /api/doctor/schedule` | List the signed-in doctor's active weekly rules. |
| `POST /api/doctor/schedule` | Create a rule with `weekday` (ISO 1–7), `startMinute`, `endMinute`, `durationMinutes`, and `capacity`. |
| `POST /api/doctor/schedule/{id}/edit` | Replace a rule using the same fields. |
| `POST /api/doctor/schedule/{id}/retire` | Retire the rule. Send an empty object. |
| `GET /api/doctor/slots?date=YYYY-MM-DD` | List the signed-in doctor's concrete future slots for the date. |
| `POST /api/doctor/slots/{id}` | Set a slot's `bookable` flag. |
| `GET /api/student/directory/{id}/availability?date=YYYY-MM-DD` | Return active weekly hours and slots with capacity for the date. |
| `POST /api/student/appointments` | Request a slot using `slotId`. Optionally send a UUID v4 in the `Idempotency-Key` header for safe retries. |
| `GET /api/{student or doctor}/appointments` | List owned appointments with optional `view=upcoming` or `view=history` and `page`. |
| `GET /api/{student or doctor}/appointments/{id}` | Return one owned appointment, including items in history opened from notifications. |
| `POST /api/student/appointments/{id}/cancel` | Cancel an owned appointment within the notice window. Send an empty object. |
| `POST /api/doctor/appointments/{id}/{action}` | Use `approve`, `reject`, `cancel`, `complete`, or `reschedule`. Send an empty object for actions other than reschedule, which takes `slotId`. |

Slots are generated on demand for the selected calendar date. PostgreSQL converts each local time to a timestamp with time zone. The generator skips time changes that cannot preserve the requested local time and duration. [PostgreSQL time zone conversion](https://www.postgresql.org/docs/18/functions-datetime.html#FUNCTIONS-DATETIME-ZONECONVERT)

A repeated booking request with the same key and original slot returns the existing appointment with HTTP 200. The first successful request returns HTTP 201. Reusing the same key for another slot returns HTTP 409. The key is scoped to the student and university, and a retry after cancellation or rescheduling returns that original appointment's current state. The browser automatically reuses the key when retrying a failed booking response.

Appointment changes, activity events, and in-app notifications commit together. Students receive approval, rejection, cancellation, and reschedule notices. Doctors receive new request and student cancellation notices, plus a confirmation when an appointment is rescheduled. Opening a notification shows the appointment's current state. The notification itself keeps the time recorded on the event.
