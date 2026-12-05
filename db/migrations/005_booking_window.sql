CREATE FUNCTION enforce_booking_window() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    booking_limit timestamptz;
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.slot_id = OLD.slot_id THEN
        RETURN NEW;
    END IF;
    SELECT ((clock_timestamp() AT TIME ZONE u.time_zone)::date + settings.booking_days_ahead + 1)
        ::timestamp AT TIME ZONE u.time_zone INTO booking_limit
    FROM universities u JOIN university_settings settings ON settings.university_id = u.id
    WHERE u.id = NEW.university_id;
    IF booking_limit IS NULL OR NEW.starts_at >= booking_limit THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'appointments_booking_window',
            MESSAGE = 'The appointment is outside the booking window';
    END IF;
    RETURN NEW;
END;
$$;

-- PostgreSQL runs same-kind triggers by name. Slot data is filled by appointments_validate.
CREATE TRIGGER appointments_validate_window BEFORE INSERT OR UPDATE ON appointments
    FOR EACH ROW EXECUTE FUNCTION enforce_booking_window();

CREATE INDEX appointment_events_by_slot ON appointment_events (university_id, slot_id);
CREATE INDEX appointment_events_by_previous_slot ON appointment_events (university_id, previous_slot_id)
    WHERE previous_slot_id IS NOT NULL;
