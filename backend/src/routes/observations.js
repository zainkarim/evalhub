import { Router } from 'express';
import { z } from 'zod';
import { pool, query } from '../db/pool.js';
import { AC_OR_ADMIN, isViewOnly } from '../middleware/auth.js';
import { HttpError, notFound } from '../middleware/errors.js';
import { idParams, pagination, paged, validate } from '../middleware/validate.js';
import { postponeSignUp } from '../lib/scheduling.js';
import { courseTextFor, notify } from '../lib/notifications.js';

const router = Router();

const toObservation = (r) => ({
  id: r.id,
  assessmentId: r.assessment_id,
  observeeId: r.observee_id,
  observerId: r.observer_id,
  attemptNo: r.attempt_no,
  status: r.status,
  scheduledDate: r.scheduled_date,
  observerSignedOffAt: r.observer_signed_off_at,
  observeeSignedOffAt: r.observee_signed_off_at,
  observeeComment: r.observee_comment ?? null,
});

const toResponse = (r) => ({
  id: r.id,
  observationId: r.observation_id,
  criterionId: r.criterion_id,
  score: r.score,
  updatedAt: r.updated_at,
});

async function loadObservation(id) {
  const { rows } = await query('SELECT * FROM observations WHERE id = $1', [id]);
  return rows[0] ?? null;
}

function requireParty(req, observation) {
  const isObserver = req.user.teacherId === observation.observer_id;
  const isObservee = req.user.teacherId === observation.observee_id;
  const isAcAdmin = AC_OR_ADMIN.includes(req.user.role);
  // Dept Head / Annual Review Committee see completed records only. Anything
  // still in progress is reported as not found, so its existence isn't leaked.
  if (isViewOnly(req.user)) {
    if (observation.status !== 'completed') throw notFound('Observation');
    return { isObserver: false, isObservee: false, isAcAdmin: false, isViewOnly: true };
  }
  if (!isObserver && !isObservee && !isAcAdmin) {
    throw new HttpError(403, 'forbidden', 'You are not part of this observation');
  }
  return { isObserver, isObservee, isAcAdmin, isViewOnly: false };
}

// Retired endpoint: selecting an observer no longer requires AC approval.
// Keep an explicit response so old clients cannot silently use the old workflow.
router.post('/:id/review', validate(idParams, 'params'), async () => {
  throw new HttpError(
    410,
    'ac_review_removed',
    'AC approval is no longer part of the observation workflow. Select an eligible observer, or use AC override when no eligible observers exist.',
  );
});

const OBSERVATION_STATUSES = ['proposed', 'approved', 'rejected', 'completed', 'not_completed', 'postponed'];

const teacherBrief = (r, prefix) => ({
  id: r[`${prefix}_id`],
  firstName: r[`${prefix}_first_name`],
  lastName: r[`${prefix}_last_name`],
  email: r[`${prefix}_email`],
  rank: r[`${prefix}_rank`],
  department: r[`${prefix}_department`],
});

// List rows carry names and course/section/term so a page can show them
// without a request per row. Same shape the frontend mock server returns.
const toObservationListItem = (r) => {
  const courseCode = r.course_subject && r.course_number
    ? `${r.course_subject}${r.course_number}`
    : null;
  return {
    id: r.id,
    assessmentId: r.assessment_id,
    assessmentStatus: r.assessment_status,
    attemptNo: r.attempt_no,
    status: r.status,
    isAcStepin: r.is_ac_stepin,
    sourceListId: r.source_list_id,
    scheduledDate: r.scheduled_date,
    retryAfter: r.retry_after,
    observer: teacherBrief(r, 'observer'),
    observee: teacherBrief(r, 'observee'),
    courseCode,
    sectionCode: courseCode && r.section_number ? `${courseCode}.${r.section_number}` : null,
    section: r.section_id
      ? {
          id: r.section_id,
          sectionNumber: r.section_number,
          meetingDays: r.meeting_days,
          startTime: r.start_time,
          endTime: r.end_time,
          course: r.course_id
            ? { id: r.course_id, subject: r.course_subject, courseNumber: r.course_number, title: r.course_title }
            : null,
          term: r.term_id ? { id: r.term_id, season: r.term_season, year: r.term_year } : null,
        }
      : null,
    observerSignedOffAt: r.observer_signed_off_at,
    observeeSignedOffAt: r.observee_signed_off_at,
    // #95: the observee's optional comment, written when they sign off.
    observeeComment: r.observee_comment ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
};

// Shared by the list and the detail route, so both return the same nested shape.
const OBSERVATION_DETAIL_SQL = `SELECT o.*,
              a.status AS assessment_status,
              a.section_id,
              obs.first_name AS observer_first_name, obs.last_name AS observer_last_name,
              obs.email AS observer_email, obs.rank AS observer_rank, obs.department AS observer_department,
              obe.first_name AS observee_first_name, obe.last_name AS observee_last_name,
              obe.email AS observee_email, obe.rank AS observee_rank, obe.department AS observee_department,
              cs.section_number, cs.meeting_days, cs.start_time, cs.end_time, cs.course_id, cs.term_id,
              c.subject AS course_subject, c.course_number, c.title AS course_title,
              t.season AS term_season, t.year AS term_year
         FROM observations o
         JOIN assessments a ON a.id = o.assessment_id
         JOIN teachers obs ON obs.id = o.observer_id
         JOIN teachers obe ON obe.id = o.observee_id
         LEFT JOIN course_sections cs ON cs.id = a.section_id
         LEFT JOIN courses c ON c.id = cs.course_id
         LEFT JOIN terms t ON t.id = cs.term_id`;

const listQuery = z.object({
  status: z.enum(OBSERVATION_STATUSES).optional(),
  ...pagination,
});

// GET /api/observations?status=&page=&pageSize=
// Faculty get the observations they give or receive; AC/admin get all of them;
// Dept Head / Annual Review Committee get every completed observation.
router.get('/', validate(listQuery, 'query'), async (req, res) => {
  const { status, page, pageSize } = req.valid.query;
  const isAcAdmin = AC_OR_ADMIN.includes(req.user.role);
  const where = [];
  const params = [];

  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replaceAll('?', `$${params.length}`));
  };

  if (isViewOnly(req.user)) {
    add('o.status = ?', 'completed');
  } else if (!isAcAdmin) {
    if (!req.user.teacherId) {
      throw new HttpError(403, 'forbidden', 'This account is not linked to a teacher profile');
    }
    add('(o.observer_id = ? OR o.observee_id = ?)', req.user.teacherId);
  }
  if (status) add('o.status = ?', status);

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const [{ rows }, { rows: count }] = await Promise.all([
    query(
      `${OBSERVATION_DETAIL_SQL}
         ${clause}
        ORDER BY o.id DESC
        LIMIT $${params.length + 1}
       OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize],
    ),
    query(`SELECT count(*)::int AS total FROM observations o ${clause}`, params),
  ]);

  res.json(paged(rows.map(toObservationListItem), count[0].total, page, pageSize));
});

// GET /api/observations/:id   (observer, observee, AC/admin, or view-only once completed)
router.get('/:id', validate(idParams, 'params'), async (req, res) => {
  const { rows } = await query(`${OBSERVATION_DETAIL_SQL} WHERE o.id = $1`, [req.valid.params.id]);
  const observation = rows[0];
  if (!observation) throw notFound('Observation');
  requireParty(req, observation);
  // Nested shape (observer, observee, section with course and term), the same
  // as one list row, plus the flat ids the original response had.
  res.json({
    ...toObservationListItem(observation),
    observeeId: observation.observee_id,
    observerId: observation.observer_id,
  });
});

// ---------------------------------------------------------------------
// #23: submit + view questionnaire responses. Depends on criteria CRUD
// (src/routes/criteria.js) and observation_responses (migration 008).
// ---------------------------------------------------------------------

const submitBody = z.object({
  responses: z.array(z.object({
    criterionId: z.number().int().positive(),
    score: z.number().int().positive(),
  })).min(1).max(50),
  // #95: the observer's written notes for the whole form. Optional: leave it
  // out to keep the saved notes; send "" (or only spaces) to clear them.
  notes: z.string().max(5000).nullable().optional(),
});

// POST /api/observations/:id/responses   (the observer on this observation, only)
// Upsert, not insert-only: the observer can amend an answer right up until
// they sign off (see migration 008's design note on why this isn't
// insert-only). "Cannot edit questions" (the issue's own phrasing) means the
// evaluation_criteria set itself is fixed from here -- criteria.js owns
// that, not this endpoint, which only ever writes scores against criteria
// that already exist (enforced by the FK + the DB-level score-range
// trigger, migration 008).
router.post(
  '/:id/responses',
  validate(idParams, 'params'),
  validate(submitBody),
  async (req, res) => {
    const observation = await loadObservation(req.valid.params.id);
    if (!observation) throw notFound('Observation');

    if (req.user.teacherId !== observation.observer_id) {
      throw new HttpError(403, 'forbidden', 'Only the observer on this observation can submit responses');
    }

    if (observation.observer_signed_off_at) {
      throw new HttpError(409, 'conflict', 'You have already signed off on this observation; responses are final');
    }

    const inserted = [];
    for (const r of req.valid.body.responses) {
      try {
        const { rows } = await query(
          `INSERT INTO observation_responses (observation_id, criterion_id, score)
           VALUES ($1, $2, $3)
           ON CONFLICT (observation_id, criterion_id) DO UPDATE SET score = EXCLUDED.score
           RETURNING *`,
          [observation.id, r.criterionId, r.score],
        );
        inserted.push(rows[0]);
      } catch (err) {
        // The DB trigger (migration 008) rejects a score above that
        // criterion's max_score with a RAISE EXCEPTION, which arrives here
        // as a generic Postgres error (no standard SQLSTATE for a custom
        // RAISE) -- surface it as a validation error naming the criterion,
        // rather than letting errorHandler fall through to a bare 500.
        if (err.message?.includes('exceeds criterion')) {
          throw new HttpError(400, 'validation_error', err.message, { criterionId: r.criterionId });
        }
        throw err;
      }
    }

    // #95: save the notes with the scores. `undefined` = not sent, keep the
    // saved notes; an empty or blank string clears them.
    let notes = observation.observer_notes ?? null;
    if (req.valid.body.notes !== undefined) {
      notes = req.valid.body.notes?.trim() || null;
      try {
        await query('UPDATE observations SET observer_notes = $2 WHERE id = $1', [observation.id, notes]);
      } catch (err) {
        // The observer signed off between the check above and this write
        // (migration 016's trigger): same answer as the check.
        if (err.message?.includes('observer notes are final')) {
          throw new HttpError(409, 'conflict', 'You have already signed off on this observation; responses are final');
        }
        throw err;
      }
    }

    res.status(201).json({ data: inserted.map(toResponse), notes });
  },
);

// GET /api/observations/:id/responses   (AC/admin and the observer: always;
// the observee: only once the OBSERVER has signed off. Professor correction
// on #23: the original "both signed" gate was backwards -- it made the
// observee sign off blind before they were ever allowed to see what they
// were signing. The observer wrote the responses and is the only one who
// can edit them (see POST above), so they can always see their own work;
// the observee's read access unlocks as soon as the observer locks theirs
// in, and the observee signs after reviewing, not before.)
router.get('/:id/responses', validate(idParams, 'params'), async (req, res) => {
  const observation = await loadObservation(req.valid.params.id);
  if (!observation) throw notFound('Observation');

  const { isAcAdmin, isObserver, isViewOnly: viewOnly } = requireParty(req, observation);

  const observerSigned = Boolean(observation.observer_signed_off_at);
  if (!isAcAdmin && !isObserver && !viewOnly && !observerSigned) {
    throw new HttpError(409, 'conflict', 'Responses are not visible to the observee until the observer has signed off');
  }

  const { rows } = await query(
    `SELECT r.*, c.name AS criterion_name, c.max_score
       FROM observation_responses r
       JOIN evaluation_criteria c ON c.id = r.criterion_id
      WHERE r.observation_id = $1
      ORDER BY c.sort_order, c.id`,
    [observation.id],
  );

  res.json({
    data: rows.map((r) => ({ ...toResponse(r), criterionName: r.criterion_name, maxScore: r.max_score })),
    // #95: same visibility as the scores (the gate above).
    notes: observation.observer_notes ?? null,
  });
});

// POST /api/observations/:id/sign-off   { comment? }
// #95: the observee may add a comment ("Your perspective") when they sign; it
// is stored with the record. The observer's written part is `notes` on
// /responses, so a comment from the observer is ignored.
const signOffBody = z.object({ comment: z.string().max(2000).optional() }).optional().default({});

router.post('/:id/sign-off', validate(idParams, 'params'), validate(signOffBody), async (req, res) => {
  const client = await pool.connect();
  let updated;

  try {
    await client.query('BEGIN');

    // Lock the parent assessment before its observation.
    const { rows: assessmentRows } = await client.query(
      `SELECT a.* FROM assessments a
       WHERE a.id = (
         SELECT assessment_id FROM observations WHERE id = $1
       )
       FOR UPDATE OF a`,
      [req.valid.params.id],
    );
    const assessment = assessmentRows[0];
    if (!assessment) throw notFound('Observation');

    const { rows: observationRows } = await client.query(
      `SELECT o.*, o.scheduled_date <= CURRENT_DATE AS date_reached
       FROM observations o
       WHERE o.id = $1 AND o.assessment_id = $2
       FOR UPDATE OF o`,
      [req.valid.params.id, assessment.id],
    );
    const observation = observationRows[0];
    if (!observation) throw notFound('Observation');

    const isObserver = req.user.teacherId === observation.observer_id;
    const isObservee = req.user.teacherId === observation.observee_id;

    if (!isObserver && !isObservee) {
      throw new HttpError(
        403, 'forbidden',
        'Only the observer or observee on this observation can sign off on it',
      );
    }

    // Each participant can sign only once, including after completion.
    if ((isObserver && observation.observer_signed_off_at)
        || (isObservee && observation.observee_signed_off_at)) {
      throw new HttpError(
        409, 'conflict',
        'You have already signed off on this observation',
      );
    }

    if (observation.status !== 'approved' || assessment.status !== 'approved') {
      throw new HttpError(
        409, 'conflict',
        'The observation and assessment must both be active and approved before sign-off',
      );
    }

    if (!observation.scheduled_date) {
      throw new HttpError(
        409, 'conflict',
        'The observation must have a scheduled date before sign-off',
      );
    }
    if (!observation.date_reached) {
      throw new HttpError(
        409, 'conflict',
        'The scheduled observation date has not been reached',
      );
    }

    // Preserve main's requirement: every active criterion needs an answer.
    if (isObserver) {
      const { rows: unanswered } = await client.query(
        `SELECT c.id, c.name
         FROM evaluation_criteria c
         WHERE c.is_active
           AND NOT EXISTS (
             SELECT 1 FROM observation_responses r
             WHERE r.observation_id = $1 AND r.criterion_id = c.id
           )`,
        [observation.id],
      );
      if (unanswered.length > 0) {
        throw new HttpError(
          409, 'conflict',
          'All active criteria must be answered before signing off',
          { missing: unanswered.map((c) => ({ id: c.id, name: c.name })) },
        );
      }
    }

    const { rows: signedRows } = isObserver
      ? await client.query(
        'UPDATE observations SET observer_signed_off_at = now() WHERE id = $1 RETURNING *',
        [observation.id],
      )
      : await client.query(
        `UPDATE observations SET observee_signed_off_at = now(), observee_comment = $2
         WHERE id = $1 RETURNING *`,
        [observation.id, req.valid.body.comment?.trim() || null],
      );
    updated = signedRows[0];

    if (updated.observer_signed_off_at && updated.observee_signed_off_at) {
      const { rows: completedRows } = await client.query(
        `UPDATE observations SET status = 'completed' WHERE id = $1 RETURNING *`,
        [observation.id],
      );
      updated = completedRows[0];

      await client.query(
        `UPDATE assessments
         SET status = 'completed', completed_at = COALESCE(completed_at, now())
         WHERE id = $1`,
        [assessment.id],
      );
    }

    // Tell the other party: "observer uploaded the signed observation" (and
    // the reverse), or that the record is complete once both have signed.
    const course = await courseTextFor(assessment.id, client);
    const done = updated.status === 'completed';
    await notify(client, {
      teacherId: isObserver ? observation.observee_id : observation.observer_id,
      type: done ? 'completed' : 'signed_off',
      assessmentId: assessment.id,
      observationId: observation.id,
      body: done
        ? `Both of you signed the observation for ${course}. The record is complete and can no longer be changed.`
        : isObserver
          ? `Your observer submitted and signed the observation for ${course}. Review it and sign off to confirm it took place.`
          : `The observee signed off on the observation for ${course}. Your sign-off is still needed.`,
    });

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  res.json(toObservation(updated));
});

// POST /api/observations/:id/postpone   (observer, observee, or AC/admin)
// #134: a scheduled observation that can't happen on its date (illness, a
// conflict). The attempt is kept and marked postponed, its date is released,
// and the sign-up can be rescheduled in the same semester. Nothing is deleted.
const postponeBody = z.object({ reason: z.string().trim().min(1).max(2000) });

router.post('/:id/postpone', validate(idParams, 'params'), validate(postponeBody), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM observations WHERE id = $1 FOR UPDATE',
      [req.valid.params.id],
    );
    const observation = rows[0];
    if (!observation) throw notFound('Observation');
    const { isViewOnly: viewOnly } = requireParty(req, observation);
    if (viewOnly) throw new HttpError(403, 'forbidden', 'View-only access');
    if (observation.status !== 'approved') {
      throw new HttpError(409, 'conflict', 'Only a scheduled observation can be postponed');
    }

    const { rows: assessments } = await client.query(
      'SELECT * FROM assessments WHERE id = $1 FOR UPDATE',
      [observation.assessment_id],
    );
    await postponeSignUp(client, assessments[0], {
      userId: req.user.id,
      reason: 'other',
      notes: req.valid.body.reason,
    });

    const { rows: updated } = await client.query('SELECT * FROM observations WHERE id = $1', [observation.id]);
    await client.query('COMMIT');
    res.json(toObservation(updated[0]));
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

export default router;
