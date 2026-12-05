CREATE FUNCTION appointment_event_recipients(
    event_kind appointment_event_kind, actor bigint, student bigint, doctor bigint
) RETURNS SETOF bigint LANGUAGE sql IMMUTABLE AS $$
    SELECT student WHERE event_kind IN ('approved', 'rejected', 'cancelled', 'rescheduled')
    UNION ALL
    SELECT doctor WHERE event_kind IN ('requested', 'rescheduled')
        OR (event_kind = 'cancelled' AND actor = student)
$$;

CREATE FUNCTION deliver_appointment_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO notifications (university_id, recipient_id, event_id, created_at)
    SELECT a.university_id, recipient.id, NEW.id, NEW.created_at
    FROM appointments a
    CROSS JOIN LATERAL appointment_event_recipients(NEW.kind, NEW.actor_id, a.student_id, a.doctor_id)
        AS recipient(id)
    WHERE (a.university_id, a.id) = (NEW.university_id, NEW.appointment_id)
    ON CONFLICT (university_id, recipient_id, event_id) DO NOTHING;
    RETURN NEW;
END;
$$;

CREATE TRIGGER appointment_events_deliver AFTER INSERT ON appointment_events
    FOR EACH ROW EXECUTE FUNCTION deliver_appointment_event();

INSERT INTO notifications (university_id, recipient_id, event_id, created_at)
SELECT e.university_id, recipient.id, e.id, e.created_at
FROM appointment_events e
JOIN appointments a ON (a.university_id, a.id) = (e.university_id, e.appointment_id)
CROSS JOIN LATERAL appointment_event_recipients(e.kind, e.actor_id, a.student_id, a.doctor_id) AS recipient(id)
ON CONFLICT (university_id, recipient_id, event_id) DO NOTHING;
