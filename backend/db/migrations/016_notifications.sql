-- #135: in-app notifications (MVP). Email delivery is not implemented.
--
-- One row per message to one professor. A notification is only a message:
-- nothing in the workflow waits for one, and they are never required to move
-- a sign-up forward. read_at stays NULL until the professor opens or marks it.
CREATE TABLE notifications (
  id                   SERIAL PRIMARY KEY,
  recipient_teacher_id INT NOT NULL REFERENCES teachers (id) ON DELETE CASCADE,
  type                 TEXT NOT NULL,
  term_id              INT REFERENCES terms (id) ON DELETE SET NULL,
  assessment_id        INT REFERENCES assessments (id) ON DELETE SET NULL,
  observation_id       INT REFERENCES observations (id) ON DELETE SET NULL,
  subject              TEXT NOT NULL,
  body                 TEXT NOT NULL,
  link                 TEXT,
  sent_by_name         TEXT NOT NULL DEFAULT 'System',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at              TIMESTAMPTZ
);

CREATE INDEX notifications_recipient_idx ON notifications (recipient_teacher_id, id DESC);
