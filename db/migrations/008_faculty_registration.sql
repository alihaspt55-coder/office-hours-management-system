-- Rename the enum label in place to preserve roles, profiles, and relationships.
ALTER TYPE user_role RENAME VALUE 'doctor' TO 'faculty';
ALTER TYPE account_state ADD VALUE 'rejected';

ALTER TABLE doctors
    ADD COLUMN faculty_number text CHECK (length(btrim(faculty_number)) BETWEEN 1 AND 64),
    ADD COLUMN registration_department text CHECK (length(btrim(registration_department)) BETWEEN 1 AND 200),
    ADD CONSTRAINT doctors_faculty_number_unique UNIQUE (university_id, faculty_number);

CREATE OR REPLACE FUNCTION validate_appointment() RETURNS trigger LANGUAGE plpgsql AS $$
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
            AND role = 'faculty' AND state = 'active' FOR SHARE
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
