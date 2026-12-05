CREATE TYPE appointment_event_kind AS ENUM (
    'requested', 'approved', 'rejected', 'cancelled', 'completed', 'rescheduled'
);

CREATE TABLE appointment_events (
    university_id bigint NOT NULL,
    id bigint GENERATED ALWAYS AS IDENTITY,
    appointment_id bigint NOT NULL,
    actor_id bigint NOT NULL,
    kind appointment_event_kind NOT NULL,
    previous_slot_id bigint,
    slot_id bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (university_id, id),
    FOREIGN KEY (university_id, appointment_id) REFERENCES appointments,
    FOREIGN KEY (university_id, actor_id) REFERENCES users,
    FOREIGN KEY (university_id, previous_slot_id) REFERENCES slots,
    FOREIGN KEY (university_id, slot_id) REFERENCES slots,
    CHECK (
        (kind = 'rescheduled' AND previous_slot_id IS NOT NULL AND previous_slot_id <> slot_id)
        OR (kind <> 'rescheduled' AND previous_slot_id IS NULL)
    )
);
CREATE INDEX appointment_events_by_appointment
    ON appointment_events (university_id, appointment_id, created_at, id);

CREATE TABLE notifications (
    university_id bigint NOT NULL,
    id bigint GENERATED ALWAYS AS IDENTITY,
    recipient_id bigint NOT NULL,
    event_id bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at timestamptz CHECK (read_at >= created_at),
    PRIMARY KEY (university_id, id),
    UNIQUE (university_id, recipient_id, event_id),
    FOREIGN KEY (university_id, recipient_id) REFERENCES users,
    FOREIGN KEY (university_id, event_id) REFERENCES appointment_events
);
CREATE INDEX notifications_by_recipient
    ON notifications (university_id, recipient_id, created_at DESC, id DESC);
CREATE INDEX notifications_unread
    ON notifications (university_id, recipient_id) WHERE read_at IS NULL;

INSERT INTO universities (slug, name_ar, name_en, time_zone)
VALUES ('kafrelsheikh-fci', 'جامعة كفر الشيخ – كلية الحاسبات والمعلومات',
    'Kafrelsheikh University – Faculty of Computers and Information', 'Africa/Cairo');

INSERT INTO university_settings (university_id)
SELECT id FROM universities WHERE slug = 'kafrelsheikh-fci';
