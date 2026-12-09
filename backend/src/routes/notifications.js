import { Router } from 'express';
import { z } from 'zod';
import { pool, query } from '../db/pool.js';
import { latestCandidateList } from '../lib/candidateLists.js';
import { courseTextFor, listReadyBody, notify, toNotification } from '../lib/notifications.js';
import { AC_OR_ADMIN, requireRole } from '../middleware/auth.js';
import { HttpError, notFound } from '../middleware/errors.js';
import { idParams, validate } from '../middleware/validate.js';

// In-app notifications (#135). Same routes and shapes as the frontend mock.
// Email delivery is not implemented.
const router = Router();

// GET /api/notifications/inbox   (any professor)
// Newest first. An account with no teacher profile has no inbox.
router.get('/inbox', async (req, res) => {
  if (!req.user.teacherId) return res.json({ data: [], unread: 0 });
  const { rows } = await query(
    `SELECT * FROM notifications WHERE recipient_teacher_id = $1 ORDER BY id DESC LIMIT 200`,
    [req.user.teacherId],
  );
  const { rows: [{ unread }] } = await query(
    `SELECT count(*)::int AS unread FROM notifications
      WHERE recipient_teacher_id = $1 AND read_at IS NULL`,
    [req.user.teacherId],
  );
  res.json({ data: rows.map(toNotification), unread });
});

// POST /api/notifications/read-all
router.post('/read-all', async (req, res) => {
  if (req.user.teacherId) {
    await query(
      `UPDATE notifications SET read_at = now()
        WHERE recipient_teacher_id = $1 AND read_at IS NULL`,
      [req.user.teacherId],
    );
  }
  res.json({ unread: 0 });
});

// POST /api/notifications/:id/read   (only the recipient)
router.post('/:id/read', validate(idParams, 'params'), async (req, res) => {
  const { rows } = await query(
    `UPDATE notifications SET read_at = COALESCE(read_at, now())
      WHERE id = $1 AND recipient_teacher_id = $2
      RETURNING *`,
    [req.valid.params.id, req.user.teacherId ?? 0],
  );
  if (!rows[0]) throw notFound('Notification');
  res.json(toNotification(rows[0]));
});

// POST /api/notifications/list-reminder   (AC / admin)
// The committee's Remind / Remind all. The first "list is ready" message goes
// out automatically when a list is built; this only nudges sign-ups that are
// still choosing an observer (candidates_generated, non-empty list).
const reminderBody = z.object({
  termId: z.coerce.number().int().positive(),
  assessmentIds: z.array(z.coerce.number().int().positive()).optional(),
});

router.post('/list-reminder', requireRole(...AC_OR_ADMIN), validate(reminderBody), async (req, res) => {
  const { termId, assessmentIds } = req.valid.body;
  const { rows: [term] } = await query('SELECT * FROM terms WHERE id = $1', [termId]);
  if (!term) throw new HttpError(400, 'validation_error', 'Choose a term.');
  if (!term.selection_started_at) {
    throw new HttpError(409, 'conflict', 'Start Observer Selection first; there are no lists to remind anyone about yet.');
  }

  const { rows: targets } = await query(
    `SELECT * FROM assessments
      WHERE due_term_id = $1 AND ($2::int[] IS NULL OR cardinality($2::int[]) = 0 OR id = ANY($2::int[]))`,
    [termId, assessmentIds ?? null],
  );

  const { rows: [sender] } = await query(
    `SELECT t.first_name || ' ' || t.last_name AS name
       FROM users u LEFT JOIN teachers t ON t.id = u.teacher_id
      WHERE u.id = $1`,
    [req.user.id],
  );
  const sentBy = sender?.name ?? 'Assessment Committee';

  let sent = 0;
  let skipped = 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const assessment of targets) {
      const list = await latestCandidateList(assessment.id, client);
      if (assessment.status !== 'candidates_generated' || !list || list.list_size === 0) {
        skipped += 1;
        continue;
      }
      const course = await courseTextFor(assessment.id, client);
      await notify(client, {
        teacherId: assessment.teacher_id,
        type: 'list_reminder',
        assessmentId: assessment.id,
        body: `${listReadyBody(course, list.list_size)} This is a reminder from the committee.`,
        sentBy,
      });
      sent += 1;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  res.json({ sent, skipped });
});

export default router;
