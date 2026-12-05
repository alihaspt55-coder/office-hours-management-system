CREATE TABLE materialized_schedule_days (
    university_id bigint NOT NULL,
    doctor_id bigint NOT NULL,
    local_date date NOT NULL,
    time_zone text NOT NULL,
    PRIMARY KEY (university_id, doctor_id, local_date),
    FOREIGN KEY (university_id, doctor_id) REFERENCES doctors ON DELETE CASCADE
);

CREATE FUNCTION invalidate_materialized_schedule_days() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        DELETE FROM materialized_schedule_days WHERE university_id = OLD.university_id AND doctor_id = OLD.doctor_id;
    END IF;
    IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE'
        AND (NEW.university_id, NEW.doctor_id) IS DISTINCT FROM (OLD.university_id, OLD.doctor_id)) THEN
        DELETE FROM materialized_schedule_days WHERE university_id = NEW.university_id AND doctor_id = NEW.doctor_id;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER office_hours_invalidate_days AFTER INSERT OR UPDATE OR DELETE ON office_hours
    FOR EACH ROW EXECUTE FUNCTION invalidate_materialized_schedule_days();

CREATE TABLE booking_requests (
    university_id bigint NOT NULL,
    student_id bigint NOT NULL,
    request_key uuid NOT NULL,
    original_slot_id bigint NOT NULL,
    appointment_id bigint NOT NULL,
    PRIMARY KEY (university_id, student_id, request_key),
    UNIQUE (university_id, appointment_id),
    FOREIGN KEY (university_id, student_id) REFERENCES students,
    FOREIGN KEY (university_id, original_slot_id) REFERENCES slots,
    FOREIGN KEY (university_id, appointment_id) REFERENCES appointments
);
CREATE INDEX booking_requests_by_slot ON booking_requests (university_id, original_slot_id);
