import { query } from '../db/pool.js';

// In-app notifications (#135). Same types, subjects and links as the frontend
// mock (frontend/src/lib/mockServer.js), so the bell and the Notifications page
// behave the same against the real API. Email is not implemented.
const SUBJECTS = {
  list_ready: 'Your observer list is ready',
  list_reminder: 'Reminder: choose your observer',
  request_sent: 'New observation request',
  request_withdrawn: 'Observation request withdrawn',
  request_declined: 'Observation request declined',
  date_confirmed: 'Observation date confirmed',
  scheduled: 'Observation scheduled',
  postponed: 'Observation postponed',
  signed_off: 'Observation signed',
  completed: 'Observation completed',
};

// "CS 1337 · Section 001", or "your course" when the sign-up can't be found.
export async function courseTextFor(assessmentId, db = { query }) {
  const { rows } = await db.query(
    `SELECT c.subject, c.course_number, cs.section_number
       FROM assessments a
       JOIN course_sections cs ON cs.id = a.section_id
       JOIN courses c ON c.id = cs.course_id
      WHERE a.id = $1`,
    [assessmentId],
  );
  const r = rows[0];
  return r ? `${r.subject} ${r.course_number} · Section ${r.section_number}` : 'your course';
}

function linkFor({ type, assessmentId, observationId }) {
  if (observationId) return `/records/${observationId}`;
  if (type === 'request_sent' || type === 'request_withdrawn') return '/observations';
  return assessmentId ? `/assessments/${assessmentId}` : '/observations';
}

// Saves one message for one professor. `db` is a transaction client when the
// caller is inside one, so the message is saved with the change it describes
// (and rolled back with it).
export async function notify(db, {
  teacherId, type, assessmentId = null, observationId = null, body, subject, sentBy = 'System',
}) {
  if (!teacherId) return;
  await db.query(
    `INSERT INTO notifications
       (recipient_teacher_id, type, term_id, assessment_id, observation_id, subject, body, link, sent_by_name)
     VALUES ($1, $2, (SELECT due_term_id FROM assessments WHERE id = $3), $3, $4, $5, $6, $7, $8)`,
    [
      teacherId,
      type,
      assessmentId,
      observationId,
      subject ?? SUBJECTS[type] ?? 'Observation update',
      body,
      linkFor({ type, assessmentId, observationId }),
      sentBy,
    ],
  );
}

export const listReadyBody = (course, listSize) =>
  `Your list of ${listSize} possible observer${listSize === 1 ? '' : 's'} for ${course} is ready. `
  + 'Choose one observer, offer 4–8 dates and send the request yourself.';

export const toNotification = (r) => ({
  id: r.id,
  type: r.type,
  termId: r.term_id,
  assessmentId: r.assessment_id,
  observationId: r.observation_id,
  subject: r.subject,
  body: r.body,
  link: r.link,
  createdAt: r.created_at,
  readAt: r.read_at,
  sentBy: { name: r.sent_by_name },
  channel: 'in_app',
});
