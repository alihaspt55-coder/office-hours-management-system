CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

CREATE TYPE appointment_status AS ENUM ('pending', 'approved', 'rejected', 'cancelled', 'completed');

CREATE TABLE office_hours (
    university_id bigint NOT NULL,
    id bigint GENERATED ALWAYS AS IDENTITY,
    doctor_id bigint NOT NULL,
    weekday integer NOT NULL CHECK (weekday BETWEEN 1 AND 7),
    start_minute integer NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
    end_minute integer NOT NULL CHECK (end_minute BETWEEN 1 AND 1440),
    duration_minutes integer NOT NULL CHECK (duration_minutes BETWEEN 1 AND 1440),
    capacity integer NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 100),
    enabled boolean NOT NULL DEFAULT true,
    PRIMARY KEY (university_id, id),
    UNIQUE (university_id, id, doctor_id),
    FOREIGN KEY (university_id, doctor_id) REFERENCES doctors,
    CHECK (end_minute - start_minute >= duration_minutes),
    CONSTRAINT office_hours_no_overlap EXCLUDE USING gist (
        university_id WITH =, doctor_id WITH =, weekday WITH =,
        int4range(start_minute, end_minute, '[)') WITH &&
    ) WHERE (enabled)
);

CREATE TABLE slots (
    university_id bigint NOT NULL,
    id bigint GENERATED ALWAYS AS IDENTITY,
    office_hours_id bigint NOT NULL,
    doctor_id bigint NOT NULL,
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 100),
    bookable boolean NOT NULL DEFAULT true,
    office_ar text NOT NULL CHECK (length(btrim(office_ar)) BETWEEN 1 AND 200),
    office_en text NOT NULL CHECK (length(btrim(office_en)) BETWEEN 1 AND 200),
    PRIMARY KEY (university_id, id),
    UNIQUE (university_id, id, doctor_id, starts_at, ends_at, capacity),
    FOREIGN KEY (university_id, office_hours_id, doctor_id)
        REFERENCES office_hours (university_id, id, doctor_id),
    CHECK (isfinite(starts_at) AND isfinite(ends_at) AND ends_at > starts_at),
    CONSTRAINT slots_no_doctor_overlap EXCLUDE USING gist (
        university_id WITH =, doctor_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&
    )
);
CREATE INDEX slots_by_doctor_start ON slots (university_id, doctor_id, starts_at);
CREATE INDEX slots_by_office_hours ON slots (university_id, office_hours_id);

CREATE FUNCTION validate_slot_schedule() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    rule office_hours%ROWTYPE;
    zone text;
    local_start timestamp;
    local_end timestamp;
    offset_minutes numeric;
BEGIN
    IF NOT isfinite(NEW.starts_at) OR NOT isfinite(NEW.ends_at) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'slots_within_office_hours',
            MESSAGE = 'Slot times must be finite';
    END IF;
    SELECT * INTO STRICT rule FROM office_hours
        WHERE university_id = NEW.university_id AND id = NEW.office_hours_id FOR SHARE;
    SELECT time_zone INTO STRICT zone FROM universities WHERE id = NEW.university_id FOR SHARE;
    local_start := NEW.starts_at AT TIME ZONE zone;
    local_end := NEW.ends_at AT TIME ZONE zone;
    offset_minutes := extract(epoch FROM (local_start - date_trunc('day', local_start))) / 60;
    IF NOT rule.enabled OR extract(isodow FROM local_start) <> rule.weekday
        OR offset_minutes < rule.start_minute
        OR mod(offset_minutes - rule.start_minute, rule.duration_minutes) <> 0
        OR local_end <> local_start + make_interval(mins => rule.duration_minutes)
        OR local_end > date_trunc('day', local_start) + make_interval(mins => rule.end_minute)
        OR NEW.ends_at - NEW.starts_at <> make_interval(mins => rule.duration_minutes)
        OR NEW.capacity > rule.capacity THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'slots_within_office_hours',
            MESSAGE = 'Slot must fit its enabled office hours';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER slots_validate_schedule
    BEFORE INSERT OR UPDATE OF university_id, office_hours_id, doctor_id, starts_at, ends_at, capacity
    ON slots FOR EACH ROW EXECUTE FUNCTION validate_slot_schedule();

CREATE FUNCTION preserve_office_hours_schedule() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.weekday, NEW.start_minute, NEW.end_minute, NEW.duration_minutes, NEW.capacity)
        IS DISTINCT FROM
        (OLD.weekday, OLD.start_minute, OLD.end_minute, OLD.duration_minutes, OLD.capacity) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'office_hours_schedule_immutable',
            MESSAGE = 'Retire this rule and create a replacement to change its schedule';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER office_hours_preserve_schedule BEFORE UPDATE ON office_hours
    FOR EACH ROW EXECUTE FUNCTION preserve_office_hours_schedule();

CREATE TABLE appointments (
    university_id bigint NOT NULL,
    id bigint GENERATED ALWAYS AS IDENTITY,
    student_id bigint NOT NULL,
    slot_id bigint NOT NULL,
    doctor_id bigint NOT NULL,
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    slot_capacity integer NOT NULL,
    seat_number integer NOT NULL CHECK (seat_number BETWEEN 1 AND slot_capacity),
    status appointment_status NOT NULL DEFAULT 'pending',
    meeting_mode text NOT NULL DEFAULT 'in_person' CHECK (meeting_mode = 'in_person'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (university_id, id),
    FOREIGN KEY (university_id, student_id) REFERENCES students,
    FOREIGN KEY (university_id, slot_id, doctor_id, starts_at, ends_at, slot_capacity)
        REFERENCES slots (university_id, id, doctor_id, starts_at, ends_at, capacity),
    CONSTRAINT appointments_no_student_overlap EXCLUDE USING gist (
        university_id WITH =, student_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&
    ) WHERE (status IN ('pending', 'approved'))
);
CREATE UNIQUE INDEX appointments_unique_active_booking ON appointments (university_id, student_id, slot_id)
    WHERE status IN ('pending', 'approved');
CREATE UNIQUE INDEX appointments_unique_active_seat ON appointments (university_id, slot_id, seat_number)
    WHERE status IN ('pending', 'approved');
CREATE INDEX appointments_by_slot ON appointments (university_id, slot_id);
CREATE INDEX appointments_by_student ON appointments (university_id, student_id, starts_at DESC);
CREATE INDEX appointments_by_doctor ON appointments (university_id, doctor_id, starts_at DESC);
CREATE INDEX appointments_by_status ON appointments (university_id, status, starts_at);

CREATE FUNCTION validate_appointment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    target slots%ROWTYPE;
    available boolean;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF (NEW.university_id, NEW.id, NEW.student_id, NEW.doctor_id)
            IS DISTINCT FROM (OLD.university_id, OLD.id, OLD.student_id, OLD.doctor_id)
            OR (NEW.status <> OLD.status AND NOT (
                (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'cancelled'))
                OR (OLD.status = 'approved' AND NEW.status IN ('cancelled', 'completed'))
            ))
            OR (NEW.status = 'completed' AND OLD.status <> 'completed' AND OLD.ends_at > clock_timestamp()) THEN
            RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'appointments_valid_transition',
                MESSAGE = 'Invalid appointment change';
        END IF;
        IF NEW.slot_id = OLD.slot_id THEN
            NEW.updated_at := now();
            RETURN NEW;
        END IF;
        IF OLD.status NOT IN ('pending', 'approved') OR NEW.status <> OLD.status THEN
            RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'appointments_valid_transition',
                MESSAGE = 'Only active appointments can be rescheduled without changing status';
        END IF;
    ELSIF NEW.status <> 'pending' THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'appointments_valid_transition',
            MESSAGE = 'New appointments must be pending';
    END IF;
    SELECT * INTO target FROM slots
        WHERE university_id = NEW.university_id AND id = NEW.slot_id FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION USING ERRCODE = '23503', MESSAGE = 'Slot does not exist';
    END IF;
    SELECT enabled INTO available FROM office_hours
        WHERE university_id = target.university_id AND id = target.office_hours_id FOR SHARE;
    IF NOT available OR NOT target.bookable OR target.starts_at <= clock_timestamp()
        OR (TG_OP = 'UPDATE' AND target.doctor_id <> NEW.doctor_id) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'appointments_slot_bookable',
            MESSAGE = 'The selected slot is unavailable';
    END IF;
    IF NOT EXISTS (
        SELECT FROM users WHERE university_id = NEW.university_id AND id = NEW.student_id
            AND role = 'student' AND state = 'active' FOR SHARE
    ) OR NOT EXISTS (
        SELECT FROM users WHERE university_id = target.university_id AND id = target.doctor_id
            AND role = 'doctor' AND state = 'active' FOR SHARE
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'appointments_active_participants',
            MESSAGE = 'Appointments require an active student and doctor';
    END IF;
    NEW.doctor_id := target.doctor_id;
    NEW.starts_at := target.starts_at;
    NEW.ends_at := target.ends_at;
    NEW.slot_capacity := target.capacity;
    NEW.updated_at := now();
    RETURN NEW;
END;
$$;
CREATE TRIGGER appointments_validate BEFORE INSERT OR UPDATE ON appointments
    FOR EACH ROW EXECUTE FUNCTION validate_appointment();
