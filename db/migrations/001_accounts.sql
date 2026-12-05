CREATE TYPE user_role AS ENUM ('student', 'doctor', 'admin');
CREATE TYPE account_state AS ENUM ('pending', 'active', 'inactive');

CREATE TABLE universities (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    name_ar text NOT NULL CHECK (length(btrim(name_ar)) BETWEEN 1 AND 200),
    name_en text NOT NULL CHECK (length(btrim(name_en)) BETWEEN 1 AND 200),
    time_zone text NOT NULL
);

CREATE FUNCTION validate_university_timezone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_timezone_names WHERE name = NEW.time_zone) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'universities_valid_timezone',
            MESSAGE = 'Unknown PostgreSQL time zone';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER universities_timezone BEFORE INSERT OR UPDATE OF time_zone ON universities
    FOR EACH ROW EXECUTE FUNCTION validate_university_timezone();

CREATE TABLE university_settings (
    university_id bigint PRIMARY KEY REFERENCES universities,
    booking_days_ahead integer NOT NULL DEFAULT 30 CHECK (booking_days_ahead BETWEEN 1 AND 365),
    cancellation_notice_minutes integer NOT NULL DEFAULT 120
        CHECK (cancellation_notice_minutes BETWEEN 0 AND 10080)
);

CREATE TABLE departments (
    university_id bigint NOT NULL REFERENCES universities,
    id bigint GENERATED ALWAYS AS IDENTITY,
    name_ar text NOT NULL CHECK (length(btrim(name_ar)) BETWEEN 1 AND 200),
    name_en text NOT NULL CHECK (length(btrim(name_en)) BETWEEN 1 AND 200),
    PRIMARY KEY (university_id, id),
    UNIQUE (university_id, name_en)
);

CREATE TABLE users (
    university_id bigint NOT NULL REFERENCES universities,
    id bigint GENERATED ALWAYS AS IDENTITY,
    email text NOT NULL CHECK (email = lower(btrim(email)) AND length(email) <= 254
        AND email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
    password_hash text NOT NULL CHECK (length(btrim(password_hash)) > 0),
    role user_role NOT NULL DEFAULT 'student',
    state account_state NOT NULL DEFAULT 'pending',
    preferred_language text NOT NULL DEFAULT 'ar' CHECK (preferred_language IN ('ar', 'en')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (university_id, id),
    UNIQUE (university_id, email),
    UNIQUE (university_id, id, role)
);
CREATE INDEX users_by_role_state ON users (university_id, role, state);

CREATE TABLE students (
    university_id bigint NOT NULL,
    user_id bigint NOT NULL,
    role user_role GENERATED ALWAYS AS ('student'::user_role) STORED,
    university_number text NOT NULL CHECK (length(btrim(university_number)) BETWEEN 1 AND 64),
    full_name text NOT NULL CHECK (length(btrim(full_name)) BETWEEN 1 AND 200),
    department_id bigint,
    PRIMARY KEY (university_id, user_id),
    UNIQUE (university_id, university_number),
    FOREIGN KEY (university_id, user_id, role) REFERENCES users (university_id, id, role),
    FOREIGN KEY (university_id, department_id) REFERENCES departments
);

CREATE TABLE doctors (
    university_id bigint NOT NULL,
    user_id bigint NOT NULL,
    role user_role GENERATED ALWAYS AS ('doctor'::user_role) STORED,
    name_ar text NOT NULL CHECK (length(btrim(name_ar)) BETWEEN 1 AND 200),
    name_en text NOT NULL CHECK (length(btrim(name_en)) BETWEEN 1 AND 200),
    office_ar text NOT NULL CHECK (length(btrim(office_ar)) BETWEEN 1 AND 200),
    office_en text NOT NULL CHECK (length(btrim(office_en)) BETWEEN 1 AND 200),
    department_id bigint,
    PRIMARY KEY (university_id, user_id),
    FOREIGN KEY (university_id, user_id, role) REFERENCES users (university_id, id, role),
    FOREIGN KEY (university_id, department_id) REFERENCES departments
);
CREATE INDEX doctors_by_arabic_name ON doctors (university_id, name_ar);
CREATE INDEX doctors_by_english_name ON doctors (university_id, lower(name_en));

CREATE TABLE sessions (
    token_digest bytea PRIMARY KEY CHECK (octet_length(token_digest) = 32),
    university_id bigint NOT NULL,
    user_id bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
    FOREIGN KEY (university_id, user_id) REFERENCES users ON DELETE CASCADE
);
CREATE INDEX sessions_by_user ON sessions (university_id, user_id);
CREATE INDEX sessions_by_expiry ON sessions (expires_at);
