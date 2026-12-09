import { Router } from 'express';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { pool, query } from '../db/pool.js';
import { findTeacherConflict,  dayCodeFor } from '../lib/availability.js';
import { lockInDate, postponeSignUp } from '../lib/scheduling.js';
import { courseTextFor, notify } from '../lib/notifications.js';
import { AC_OR_ADMIN, requireRole } from '../middleware/auth.js';
import { HttpError, notFound } from '../middleware/errors.js';
import { idParams, pagination, paged, validate } from '../middleware/validate.js';
import { OBSERVER_CAPACITY, observerCommitmentsSql, getObserverCapacity } from '../lib/observerCapacity.js';
import { toCourse } from './courses.js';
import { toSection } from './sections.js';
import { toTerm } from './terms.js';

const router = Router();

const eligibleObserversSql = readFileSync(
  new URL('../../db/queries/eligible_observers.sql', import.meta.url),
  'utf8',
).replace('/* OBSERVER_COMMITMENTS_SQL */', observerCommitmentsSql);

const STATUSES = [
  'signed_up',
  'candidates_generated',
  'pending_ac_approval', // Legacy records only; new selections skip AC review.
  'approved',
  'completed',
  'not_eligible',
  'postponed',
  'cancelled',
];

// courseCode/sectionCode only appear when the query joined courses/course_sections
// in (course_subject, course_number, section_number aliases) — see the queries
// below. Bare numeric sectionId/teacherId were the "confusing IDs" the professor
// flagged; everywhere an assessment is shown to a person, it should carry a
// human-readable course+section identifier (e.g. "CS1337.001") alongside them.
const toAssessment = (r) => {
  const courseCode = r.course_subject && r.course_number
    ? `${r.course_subject}${r.course_number}`
    : null;
  return {
    id: r.id,
    teacherId: r.teacher_id,
    sectionId: r.section_id,
    courseCode,
    sectionCode: courseCode && r.section_number ? `${courseCode}.${r.section_number}` : null,
    dueTermId: r.due_term_id,
    status: r.status,
    signedUpAt: r.signed_up_at,
    completedAt: r.completed_at,
    notes: r.notes,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
};

// Additive nested view the redesigned frontend reads (api-expectations.md,
// AssessmentView): `teacher` (TeacherBrief) and `section` (the section plus its
// nested `course` and `term`). The flat fields above stay exactly as they were.
const toTeacherBrief = (r) => ({
  id: r.id,
  firstName: r.first_name,
  lastName: r.last_name,
  email: r.email,
  rank: r.rank,
  school: r.school,
});

async function withNestedViews(assessments) {
  if (assessments.length === 0) return assessments;

  const teacherIds = [...new Set(assessments.map((a) => a.teacherId))];
  const sectionIds = [...new Set(assessments.map((a) => a.sectionId).filter(Boolean))];

  const [{ rows: teacherRows }, { rows: sectionRows }] = await Promise.all([
    query('SELECT * FROM teachers WHERE id = ANY($1::int[])', [teacherIds]),
    query(
      `SELECT cs.*, c.subject, c.school AS course_school, c.course_number,
              c.title AS course_title, c.course_level, c.source AS course_source,
              c.external_id AS course_external_id
         FROM course_sections cs
         JOIN courses c ON c.id = cs.course_id
        WHERE cs.id = ANY($1::int[])`,
      [sectionIds],
    ),
  ]);
  // Whole term rows through the same toTerm as GET /terms, so the nested term
  // matches it exactly, including columns added later (#121's selection_started_at).
  const termIds = [...new Set(sectionRows.map((r) => r.term_id))];
  const { rows: termRows } = await query('SELECT * FROM terms WHERE id = ANY($1::int[])', [termIds]);
  const terms = new Map(termRows.map((r) => [r.id, toTerm(r)]));

  const teachers = new Map(teacherRows.map((r) => [r.id, toTeacherBrief(r)]));
  const sections = new Map(
    sectionRows.map((r) => [
      r.id,
      {
        ...toSection({ ...r, course_subject: r.subject }),
        course: toCourse({
          id: r.course_id,
          subject: r.subject,
          school: r.course_school,
          course_number: r.course_number,
          title: r.course_title,
          course_level: r.course_level,
          source: r.course_source,
          external_id: r.course_external_id,
        }),
        term: terms.get(r.term_id) ?? null,
      },
    ]),
  );

  return assessments.map((a) => ({
    ...a,
    teacher: teachers.get(a.teacherId) ?? null,
    section: sections.get(a.sectionId) ?? null,
  }));
}

// The rest of AssessmentDetail (api-expectations.md) for GET /assessments/:id.
// Real data where the tables already hold it: the candidate list and its
// candidates, the date options, and the observation attempts. The mock-only
// parts (offers, alert, observer list, attempt log) come back empty so the
// detail page renders; they are filled in once those features exist here.
const OBSERVATION_VIEW_STATUS = { not_completed: 'postponed' };

// The observee's requests, in the frontend's offer shape (OfferView): one
// offer per observer, covering the dates offered to them. The backend keeps
// one time_option_offers row per date and observer, so the rows are grouped.
// Statuses use the frontend's names:
//  - confirmed: one of this observer's dates is the confirmed one;
//  - pending: any row still waiting. 'accepted' counts as pending, since the
//    frontend has no separate step for the observee to finalize an accepted
//    offer (#75);
//  - withdrawn / declined: every row is closed. #129's action log says which;
//    rows closed because another observer's date was confirmed have no action
//    and read as withdrawn, since this observer never declined.
function buildOffers(offerRows, optionRows, people, attemptNo) {
  const options = new Map(optionRows.map((r) => [r.id, r]));
  const byObserver = new Map();
  for (const row of offerRows) {
    if (!byObserver.has(row.teacher_id)) byObserver.set(row.teacher_id, []);
    byObserver.get(row.teacher_id).push(row);
  }

  return [...byObserver.entries()].map(([observerId, rows]) => {
    const offered = rows.map((row) => options.get(row.option_id)).filter(Boolean);
    const latestAction = rows
      .filter((row) => row.action)
      .sort((a, b) => new Date(b.action_at) - new Date(a.action_at))[0];

    let status;
    if (offered.some((o) => o.is_confirmed && o.confirmed_teacher_id === observerId)) status = 'confirmed';
    else if (rows.some((row) => ['pending', 'accepted'].includes(row.status))) status = 'pending';
    else status = latestAction?.action === 'declined' ? 'declined' : 'withdrawn';

    const times = (key) => rows.map((row) => new Date(row[key]).getTime());
    return {
      id: Math.min(...rows.map((row) => row.id)),
      assessmentId: rows[0].assessment_id,
      observerId,
      attemptNo,
      status,
      sentAt: new Date(Math.min(...times('created_at'))).toISOString(),
      expiresAt: null,
      respondedAt: status === 'pending' ? null : new Date(Math.max(...times('updated_at'))).toISOString(),
      reason: latestAction?.reason ?? null,
      observer: people.get(observerId) ?? null,
      options: offered
        .sort((a, b) => String(a.proposed_date).localeCompare(String(b.proposed_date)))
        .map((o) => ({ ...toTimeOption({ ...o, offers: undefined }), attemptNo })),
    };
  });
}

// GET /api/time-options/incoming (routes/timeOptions.js): the requests other
// professors sent to this observer, in the same shape as one entry of an
// assessment's `offers` (buildOffers), plus who asked and for which class.
// Open requests first, then newest first.
export async function incomingRequestsFor(teacherId) {
  const { rows: offerRows } = await query(
    `SELECT f.*, t.assessment_id, h.action, h.reason, h.created_at AS action_at
       FROM time_option_offers f
       JOIN assessment_time_options t ON t.id = f.option_id
       LEFT JOIN LATERAL (
         SELECT action, reason, created_at FROM time_option_offer_actions
          WHERE offer_id = f.id ORDER BY id DESC LIMIT 1
       ) h ON TRUE
      WHERE f.teacher_id = $1
      ORDER BY f.id`,
    [teacherId],
  );
  if (offerRows.length === 0) return [];

  const assessmentIds = [...new Set(offerRows.map((r) => r.assessment_id))];
  const [{ rows: optionRows }, { rows: assessmentRows }, { rows: attemptRows }, { rows: meRows }] = await Promise.all([
    query('SELECT * FROM assessment_time_options WHERE assessment_id = ANY($1::int[])', [assessmentIds]),
    query('SELECT * FROM assessments WHERE id = ANY($1::int[])', [assessmentIds]),
    query(
      `SELECT DISTINCT ON (assessment_id) assessment_id, attempt_no, status
         FROM observations WHERE assessment_id = ANY($1::int[])
        ORDER BY assessment_id, attempt_no DESC, id DESC`,
      [assessmentIds],
    ),
    query('SELECT * FROM teachers WHERE id = $1', [teacherId]),
  ]);
  const views = new Map((await withNestedViews(assessmentRows.map(toAssessment))).map((v) => [v.id, v]));
  const people = new Map(meRows.map((r) => [r.id, toTeacherBrief(r)]));
  // Same rule as the detail view: a scheduled or finished attempt is current,
  // otherwise the next one.
  const attemptOf = (id) => {
    const latest = attemptRows.find((r) => r.assessment_id === id);
    if (!latest) return 1;
    return ['approved', 'completed'].includes(latest.status) ? latest.attempt_no : latest.attempt_no + 1;
  };

  return assessmentIds
    .map((id) => {
      const view = views.get(id);
      const [offer] = buildOffers(
        offerRows.filter((r) => r.assessment_id === id),
        optionRows.filter((r) => r.assessment_id === id),
        people,
        attemptOf(id),
      );
      return { ...offer, observee: view.teacher, section: view.section, assessmentStatus: view.status };
    })
    .sort((a, b) => Number(b.status === 'pending') - Number(a.status === 'pending')
      || b.sentAt.localeCompare(a.sentAt));
}

async function withDetailExtras(view) {
  const [
    { rows: listRows },
    { rows: optionRows },
    { rows: observationRows },
    { rows: offerRows },
  ] = await Promise.all([
    query(
      `SELECT * FROM candidate_lists WHERE assessment_id = $1
        ORDER BY generated_at DESC, id DESC LIMIT 1`,
      [view.id],
    ),
    // Same per-option `offers` as GET /assessments/:id/time-options.
    query(
      `SELECT ato.*,
              COALESCE(
                (SELECT json_agg(json_build_object('id', o.id, 'optionId', o.option_id, 'teacherId', o.teacher_id, 'status', o.status) ORDER BY o.id)
                   FROM time_option_offers o WHERE o.option_id = ato.id),
                '[]'
              ) AS offers
         FROM assessment_time_options ato
        WHERE ato.assessment_id = $1
        ORDER BY ato.proposed_date, ato.id`,
      [view.id],
    ),
    query(
      'SELECT * FROM observations WHERE assessment_id = $1 ORDER BY attempt_no, id',
      [view.id],
    ),
    query(
      `SELECT f.*, t.assessment_id, h.action, h.reason, h.created_at AS action_at
         FROM time_option_offers f
         JOIN assessment_time_options t ON t.id = f.option_id
         LEFT JOIN LATERAL (
           SELECT action, reason, created_at FROM time_option_offer_actions
            WHERE offer_id = f.id ORDER BY id DESC LIMIT 1
         ) h ON TRUE
        WHERE t.assessment_id = $1
        ORDER BY f.id`,
      [view.id],
    ),
  ]);

  const list = listRows[0] ?? null;
  const { rows: candidateRows } = list
    ? await query(
        `SELECT t.*, oc.position
           FROM observer_candidates oc
           JOIN teachers t ON t.id = oc.teacher_id
          WHERE oc.list_id = $1
          ORDER BY oc.position`,
        [list.id],
      )
    : { rows: [] };

  const personIds = [...new Set([
    ...observationRows.flatMap((o) => [o.observer_id, o.observee_id]),
    ...offerRows.map((row) => row.teacher_id),
  ])];
  const { rows: personRows } = personIds.length
    ? await query('SELECT * FROM teachers WHERE id = ANY($1::int[])', [personIds])
    : { rows: [] };
  const people = new Map(personRows.map((r) => [r.id, toTeacherBrief(r)]));

  const observations = observationRows.map((o) => ({
    id: o.id,
    assessmentId: o.assessment_id,
    assessmentStatus: view.status,
    attemptNo: o.attempt_no,
    status: OBSERVATION_VIEW_STATUS[o.status] ?? o.status,
    isAcStepin: o.is_ac_stepin,
    sourceListId: o.source_list_id,
    sourceList: list && o.source_list_id === list.id
      ? { id: list.id, poolSize: list.pool_size, listSize: list.list_size }
      : null,
    scheduledDate: o.scheduled_date,
    observer: people.get(o.observer_id) ?? null,
    observee: people.get(o.observee_id) ?? null,
    section: view.section,
    observerSignedOffAt: o.observer_signed_off_at,
    observeeSignedOffAt: o.observee_signed_off_at,
    observeeComment: o.observee_comment ?? null,
    retryAfter: o.retry_after,
    createdAt: o.created_at,
    updatedAt: o.updated_at,
  }));

  // The attempt that is current / next: a scheduled or finished observation is
  // the current attempt, otherwise the one after the last closed attempt.
  const latest = observations[observations.length - 1];
  const attemptNo = !latest
    ? 1
    : ['approved', 'completed'].includes(latest.status)
      ? latest.attemptNo
      : latest.attemptNo + 1;
  const pairing = observations.find((o) => o.status === 'approved') ?? latest ?? null;
  const offers = buildOffers(offerRows, optionRows, people, attemptNo);

  return {
    ...view,
    signupDeadline: view.section?.term?.signupDeadline ?? null,
    // Set once #121's Start Observer Selection runs for the term; null until then.
    selectionStartedAt: view.section?.term?.selectionStartedAt ?? null,
    alert: null,
    attemptNo,
    pairing,
    candidateSummary: list ? { poolSize: list.pool_size, listSize: list.list_size } : null,
    candidateList: list
      ? {
          id: list.id,
          targetSchool: list.target_school,
          targetLevel: list.target_level,
          poolSize: list.pool_size,
          listSize: list.list_size,
          generatedAt: list.generated_at,
        }
      : null,
    candidates: candidateRows.map((r) => ({ ...toTeacherBrief(r), position: r.position })),
    observerList: [],
    listReadyNotifiedAt: null,
    offer: [...offers].reverse().find((o) => o.status === 'pending') ?? null,
    offers,
    timeOptions: optionRows.map((r) => ({ ...toTimeOption(r), attemptNo })),
    observations,
    attempts: [],
  };
}

// Joined onto `assessments AS a` wherever a human will read the result, so
// courseCode/sectionCode above can be populated.
const ASSESSMENT_COURSE_JOIN = `
  LEFT JOIN course_sections cs ON cs.id = a.section_id
  LEFT JOIN courses c ON c.id = cs.course_id
`;
const ASSESSMENT_COURSE_SELECT = `c.subject AS course_subject, c.course_number, cs.section_number`;

const listQuery = z.object({
  teacherId: z.coerce.number().int().positive().optional(),
  termId: z.coerce.number().int().positive().optional(),
  status: z.enum(STATUSES).optional(),
  ...pagination,
});

// GET /api/assessments?teacherId=&termId=&status=&page=&pageSize=   (AC / admin)
router.get(
  '/',
  requireRole(...AC_OR_ADMIN),
  validate(listQuery, 'query'),
  async (req, res) => {
    const { teacherId, termId, status, page, pageSize } = req.valid.query;
    const where = [];
    const params = [];

    const add = (sql, value) => {
      params.push(value);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };

    if (teacherId) add('a.teacher_id = ?', teacherId);
    if (termId) add('due_term_id = ?', termId);
    if (status) add('status = ?', status);

    // Qualify teacher_id because course_sections also has that column.
    // Both the list and count queries use assessments aliased as a.
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [{ rows }, { rows: count }] = await Promise.all([
      query(
        `SELECT a.*, ${ASSESSMENT_COURSE_SELECT}
           FROM assessments a ${ASSESSMENT_COURSE_JOIN} ${clause}
         ORDER BY signed_up_at DESC
         LIMIT $${params.length + 1}
         OFFSET $${params.length + 2}`,
        [...params, pageSize, (page - 1) * pageSize],
      ),
      query(
        `SELECT count(*)::int AS total
         FROM assessments a ${clause}`,
        params,
      ),
    ]);

    res.json(paged(await withNestedViews(rows.map(toAssessment)), count[0].total, page, pageSize));
  },
);

// GET /api/assessments/mine   (faculty)
router.get('/mine', async (req, res) => {
  if (!req.user.teacherId) {
    throw new HttpError(
      403,
      'forbidden',
      'This account is not linked to a teacher profile',
    );
  }

  const { rows } = await query(
    `SELECT a.*, ${ASSESSMENT_COURSE_SELECT}
       FROM assessments a ${ASSESSMENT_COURSE_JOIN}
      WHERE a.teacher_id = $1 ORDER BY a.signed_up_at DESC`,
    [req.user.teacherId],
  );

  res.json({ data: await withNestedViews(rows.map(toAssessment)) });
});

const alertsQuery = z.object({
  termId: z.coerce.number().int().positive().optional(),
});

// GET /api/assessments/alerts?termId=   (AC / admin) -- the committee's Cycle
// page and nav counter. Registered before GET /:id, which would otherwise read
// "alerts" as an assessment id and answer 400.
//   urgent  = the latest candidate list found nobody eligible (pool 0)
//   limited = the pool is smaller than a full list (candidate_list_size)
// An alert clears once an attempt is scheduled or the sign-up is postponed, so
// only sign-ups still waiting on an observer are considered.
router.get(
  '/alerts',
  requireRole(...AC_OR_ADMIN),
  validate(alertsQuery, 'query'),
  async (req, res) => {
    const { termId } = req.valid.query;

    const { rows: settingRows } = await query(
      `SELECT value FROM app_settings WHERE key = 'candidate_list_size'`,
    );
    const fullListSize = Number(settingRows[0]?.value ?? 5);

    const alertParams = termId ? [fullListSize, termId] : [fullListSize];
    const { rows: alertRows } = await query(
      `SELECT a.*, ${ASSESSMENT_COURSE_SELECT}, cl.pool_size, cl.list_size
         FROM assessments a ${ASSESSMENT_COURSE_JOIN}
         JOIN LATERAL (
           SELECT pool_size, list_size FROM candidate_lists
            WHERE assessment_id = a.id
            ORDER BY generated_at DESC, id DESC LIMIT 1
         ) cl ON TRUE
        WHERE a.status IN ('signed_up', 'candidates_generated')
          AND cl.pool_size < $1
          ${termId ? 'AND a.due_term_id = $2' : ''}
        ORDER BY (cl.pool_size = 0) DESC, a.signed_up_at`,
      alertParams,
    );

    const termParams = termId ? [termId] : [];
    const termClause = termId ? 'AND a.due_term_id = $1' : '';
    const [{ rows: postponedRows }, { rows: signOffRows }] = await Promise.all([
      query(
        `SELECT a.*, ${ASSESSMENT_COURSE_SELECT}
           FROM assessments a ${ASSESSMENT_COURSE_JOIN}
          WHERE a.status = 'postponed' ${termClause}
          ORDER BY a.signed_up_at`,
        termParams,
      ),
      query(
        `SELECT o.*
           FROM observations o JOIN assessments a ON a.id = o.assessment_id
          WHERE o.status = 'approved' ${termClause}
          ORDER BY o.scheduled_date NULLS LAST, o.id`,
        termParams,
      ),
    ]);

    const alerts = await withNestedViews(
      alertRows.map((r) => ({
        ...toAssessment(r),
        alert: r.pool_size === 0 ? 'no_eligible_observers' : 'limited_pool',
        candidateSummary: { poolSize: r.pool_size, listSize: r.list_size },
      })),
    );
    const postponed = await withNestedViews(postponedRows.map(toAssessment));

    // Observations waiting on a sign-off, shown with who and what.
    const parentIds = [...new Set(signOffRows.map((o) => o.assessment_id))];
    const { rows: parentRows } = parentIds.length
      ? await query('SELECT * FROM assessments WHERE id = ANY($1::int[])', [parentIds])
      : { rows: [] };
    const parents = new Map(
      (await withNestedViews(parentRows.map(toAssessment))).map((v) => [v.id, v]),
    );
    const observerIds = [...new Set(signOffRows.map((o) => o.observer_id))];
    const { rows: observerRows } = observerIds.length
      ? await query('SELECT * FROM teachers WHERE id = ANY($1::int[])', [observerIds])
      : { rows: [] };
    const observers = new Map(observerRows.map((r) => [r.id, toTeacherBrief(r)]));

    const awaitingSignOff = signOffRows.map((o) => ({
      id: o.id,
      assessmentId: o.assessment_id,
      attemptNo: o.attempt_no,
      status: o.status,
      scheduledDate: o.scheduled_date,
      observer: observers.get(o.observer_id) ?? null,
      observee: parents.get(o.assessment_id)?.teacher ?? null,
      section: parents.get(o.assessment_id)?.section ?? null,
      observerSignedOffAt: o.observer_signed_off_at,
      observeeSignedOffAt: o.observee_signed_off_at,
    }));

    res.json({
      data: alerts,
      postponed,
      awaitingSignOff,
      counts: {
        urgent: alerts.filter((v) => v.alert === 'no_eligible_observers').length,
        limited: alerts.filter((v) => v.alert === 'limited_pool').length,
        postponed: postponed.length,
        awaitingSignOff: awaitingSignOff.length,
      },
    });
  },
);

// GET /api/assessments/:id
router.get('/:id', validate(idParams, 'params'), async (req, res) => {
  const { rows } = await query(
    `SELECT a.*, ${ASSESSMENT_COURSE_SELECT}
       FROM assessments a ${ASSESSMENT_COURSE_JOIN}
      WHERE a.id = $1`,
    [req.valid.params.id],
  );

  if (!rows[0]) throw notFound('Assessment');

  const isOwner = req.user.teacherId === rows[0].teacher_id;

  if (!isOwner && !AC_OR_ADMIN.includes(req.user.role)) {
    throw new HttpError(
      403,
      'forbidden',
      'You do not have permission to do that',
    );
  }

  const [detail] = await withNestedViews([toAssessment(rows[0])]);
  res.json(await withDetailExtras(detail));
});

const signUpBody = z.object({
  sectionId: z.number().int().positive(),
  // Optional cross-check: if the caller also knows which course this section
  // is supposed to belong to (e.g. the UI resolved "CS1337.001" to a
  // sectionId but still has the courseId on hand), pass it and the server
  // will verify the two actually match before creating the assessment.
  // Catches the case the professor flagged: a bare numeric sectionId gives
  // no guarantee you signed up for the section you meant to (e.g. picking
  // CS1337.002 when you meant CS1337.001) unless something also checks the
  // course side of that relationship.
  courseId: z.number().int().positive().optional(),
  teacherId: z.number().int().positive().optional(),
});

// POST /api/assessments/sign-up
router.post('/sign-up', validate(signUpBody), async (req, res) => {
  const { sectionId, courseId: expectedCourseId, teacherId: requestedTeacherId } = req.valid.body;

  let teacherId = req.user.teacherId;

  if (requestedTeacherId && requestedTeacherId !== teacherId) {
    if (!AC_OR_ADMIN.includes(req.user.role)) {
      throw new HttpError(
        403,
        'forbidden',
        'Only AC/admin can sign up on behalf of another teacher',
      );
    }

    teacherId = requestedTeacherId;
  }

  if (!teacherId) {
    throw new HttpError(
      400,
      'validation_error',
      'No teacher specified and this account has no linked teacher profile',
    );
  }

  const { rows: sectionRows } = await query(
    `SELECT
        cs.id,
        cs.term_id,
        cs.teacher_id AS instructor_id,
        cs.course_id,
        cs.section_number,
        c.school,
        c.subject,
        c.course_number,
        c.course_level
       FROM course_sections cs
       JOIN courses c ON c.id = cs.course_id
      WHERE cs.id = $1`,
    [sectionId],
  );

  const section = sectionRows[0];

  if (!section) throw notFound('Section');

  const courseCode = `${section.subject}${section.course_number}`;

  // The actual "check course with section" fix: a wrong/stale courseId
  // (picked a different section than intended, e.g. .002 instead of .001
  // of the same course, or a totally different course) is rejected here
  // with the readable course code rather than silently signing up for the
  // wrong section.
  if (expectedCourseId !== undefined && expectedCourseId !== section.course_id) {
    throw new HttpError(
      409,
      'conflict',
      `That section belongs to ${courseCode}, not the course you specified`,
      { sectionId, actualCourseId: section.course_id, courseCode },
    );
  }

  if (section.instructor_id !== teacherId) {
    throw new HttpError(
      409,
      'conflict',
      `This teacher is not the instructor of ${courseCode}.${section.section_number}`,
      { courseCode, sectionCode: `${courseCode}.${section.section_number}` },
    );
  }

  let rows;
  try {
    ({ rows } = await query(
      `INSERT INTO assessments (teacher_id, section_id, due_term_id)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [teacherId, sectionId, section.term_id],
    ));
  } catch (err) {
    // 23505 on assessments_section_id_key = this exact section already has an
    // assessment. Previously surfaced as a bare constraint name; naming the
    // actual course+section here is the other half of the professor's
    // "confusing IDs" feedback -- the error itself was one of the opaque
    // numeric-ID responses he flagged.
    if (err.code === '23505' && err.constraint === 'assessments_section_id_key') {
      throw new HttpError(
        409,
        'conflict',
        `${courseCode}.${section.section_number} already has an observation assessment`,
        { sectionId, courseCode, sectionCode: `${courseCode}.${section.section_number}` },
      );
    }
    throw err;
  }

  res.status(201).json(toAssessment({
    ...rows[0],
    course_subject: section.subject,
    course_number: section.course_number,
    section_number: section.section_number,
  }));
});

// reason is now required (was optional) -- the whole point of #11/#12 is
// capturing *why* a cancellation was requested, since the request itself no
// longer does what its name says.
const cancelBody = z.object({
  reason: z.enum(['not_eligible', 'left_department', 'other']),
  notes: z.string().trim().max(2000).optional(),
});

// POST /api/assessments/:id/cancel
// #11 (professor feedback / 9/30 meeting): this used to actually cancel the
// assessment (status -> 'cancelled'). Per the 9/30 decision, a sign-up is
// never deleted or truly cancelled -- what this endpoint does now is log the
// attempt (who, when, why -- cancellation_attempts, migration 007) and move
// the assessment to 'postponed' instead, leaving it active so it can still
// be picked back up (matches TIME_OPTIONS_BLOCKED_STATUSES above already
// treating 'postponed' as reschedulable, not terminal).
router.post(
  '/:id/cancel',
  requireRole(...AC_OR_ADMIN),
  validate(idParams, 'params'),
  validate(cancelBody),
  async (req, res) => {
    const { reason, notes } = req.valid.body;
    res.json(await postponeById(req.valid.params.id, req.user.id, { reason, notes: notes ?? null }));
  },
);

// Runs postponeSignUp in a transaction with the sign-up locked; returns the
// updated assessment.
async function postponeById(assessmentId, userId, { reason, notes }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT * FROM assessments WHERE id = $1 FOR UPDATE',
      [assessmentId],
    );
    if (!rows[0]) throw notFound('Assessment');
    const { assessment } = await postponeSignUp(client, rows[0], { userId, reason, notes });
    await client.query('COMMIT');
    return toAssessment(assessment);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// POST /api/assessments/:id/postpone   (AC/admin)
// What the committee's Postpone button calls (CommitteeActions.jsx). Same as
// /cancel with reason "other"; the free-text reason becomes the notes.
const postponeBody = z.object({ reason: z.string().trim().min(1).max(2000) });

router.post(
  '/:id/postpone',
  requireRole(...AC_OR_ADMIN),
  validate(idParams, 'params'),
  validate(postponeBody),
  async (req, res) => {
    res.json(await postponeById(req.valid.params.id, req.user.id, {
      reason: 'other',
      notes: req.valid.body.reason,
    }));
  },
);

// POST /api/assessments/:id/candidates
router.post(
  '/:id/candidates',
  validate(idParams, 'params'),
  async (req, res) => {
    const assessmentId = req.valid.params.id;

    // 1. Find the assessment
    const { rows: assessmentRows } = await query(
      'SELECT * FROM assessments WHERE id = $1',
      [assessmentId],
    );

    if (!assessmentRows[0]) throw notFound('Assessment');

    const assessment = assessmentRows[0];

    if (['approved', 'completed', 'not_eligible', 'postponed', 'cancelled', 'pending_ac_approval'].includes(assessment.status)) {
      throw new HttpError(409, 'conflict', 'This assessment is not open for observer selection');
    }

    // 2. Only the owner or AC/admin may generate candidates
    const isOwner = req.user.teacherId === assessment.teacher_id;

    if (!isOwner && !AC_OR_ADMIN.includes(req.user.role)) {
      throw new HttpError(
        403,
        'forbidden',
        'You do not have permission to generate candidates for this assessment',
      );
    }

    // 3. Get the section + course information
    const { rows: sectionRows } = await query(
      `SELECT
          cs.id,
          cs.teacher_id AS observee_id,
          c.subject,
          c.course_level
         FROM course_sections cs
         JOIN courses c ON c.id = cs.course_id
        WHERE cs.id = $1`,
      [assessment.section_id],
    );

    if (!sectionRows[0]) throw notFound('Section');

    const section = sectionRows[0];

    // 4. Get configurable matching settings
    const { rows: settingRows } = await query(
      `SELECT key, value
         FROM app_settings
        WHERE key IN ('candidate_list_size', 'observer_lookback_years')`,
    );

    const candidateListSetting = settingRows.find(
      (row) => row.key === 'candidate_list_size',
    );

    const lookbackSetting = settingRows.find(
      (row) => row.key === 'observer_lookback_years',
    );

    const listSize = Number(candidateListSetting?.value ?? 5);
    const lookbackYears = Number(lookbackSetting?.value ?? 2);

    // 5. Run the matching query
    const { rows: candidates } = await query(
      eligibleObserversSql,
      [
        section.observee_id,
        section.subject,
        section.course_level,
        new Date().toISOString().slice(0, 10),
        listSize,
        lookbackYears,
        assessment.due_term_id,
        OBSERVER_CAPACITY,
      ],
    );

    // 6. Determine total eligible pool
    const poolSize = candidates.length > 0
      ? Number(candidates[0].pool_size)
      : 0;

    // 7. If nobody qualifies there is nobody to put on a list, but the empty result
    // is still recorded as a 0/0 list so the unmatched-faculty and list-sufficiency
    // KPIs (and the committee's pool alert) can see it. The assessment status does
    // not move on, and a second click does not add a second empty list.
    if (poolSize === 0) {
      const { rows: latestRows } = await query(
        `SELECT pool_size FROM candidate_lists
          WHERE assessment_id = $1 ORDER BY generated_at DESC, id DESC LIMIT 1`,
        [assessmentId],
      );
      if (!latestRows[0] || latestRows[0].pool_size !== 0) {
        await query(
          `INSERT INTO candidate_lists
            (assessment_id, target_level, target_school, pool_size, list_size, generated_by)
           VALUES ($1, $2, $3, 0, 0, $4)`,
          [assessmentId, section.course_level, section.subject, req.user.id],
        );
      }

      res.json({
        assessment: toAssessment(assessment),
        matchingInputs: {
          observeeId: section.observee_id,
          targetDepartment: section.subject,
          targetLevel: section.course_level,
        },
        poolSize: 0,
        listSize: 0,
        candidates: [],
        acStepIn: true,
      });

      return;
    }

    // 8. Save the generated candidate list.
    // NOTE: candidate_lists.target_school is a pre-10/13 column name kept
    // as-is to avoid another migration; as of the department-matching fix it
    // actually stores the department code (e.g. 'CS'), not a school code.
    // See migration 005_teacher_department.sql / eligible_observers.sql.
    const { rows: listRows } = await query(
      `INSERT INTO candidate_lists
        (assessment_id, target_level, target_school, pool_size, list_size, generated_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        assessmentId,
        section.course_level,
        section.subject,
        poolSize,
        candidates.length,
        req.user.id,
      ],
    );

    const candidateList = listRows[0];

    // 9. Save each candidate in the generated list
    for (let i = 0; i < candidates.length; i += 1) {
      await query(
        `INSERT INTO observer_candidates
          (list_id, teacher_id, position)
         VALUES ($1, $2, $3)`,
        [
          candidateList.id,
          candidates[i].id,
          i + 1,
        ],
      );
    }

    // 10. Mark the assessment as having candidates
    const { rows: updatedAssessmentRows } = await query(
      `UPDATE assessments
          SET status = 'candidates_generated'
        WHERE id = $1
        RETURNING *`,
      [assessmentId],
    );

    const updatedAssessment = updatedAssessmentRows[0];

    // 11. Return the generated list
    res.json({
      assessment: toAssessment(updatedAssessment),
      candidateList: {
        id: candidateList.id,
        targetDepartment: candidateList.target_school,
        targetLevel: candidateList.target_level,
        poolSize: candidateList.pool_size,
        listSize: candidateList.list_size,
      },
      candidates: candidates.map((candidate, index) => ({
        id: candidate.id,
        firstName: candidate.first_name,
        lastName: candidate.last_name,
        email: candidate.email,
        position: index + 1,
      })),
    });
  },
);

const observationBody = z.object({
  observerId: z.number().int().positive(),
  candidateListId: z.number().int().positive().optional(),
});

// POST /api/assessments/:id/observations
router.post(
  '/:id/observations',
  validate(idParams, 'params'),
  validate(observationBody),
  async (req, res) => {
    const assessmentId = req.valid.params.id;
    const { observerId, candidateListId } = req.valid.body;

    // 1. Find the assessment
    const { rows: assessmentRows } = await query(
      'SELECT * FROM assessments WHERE id = $1',
      [assessmentId],
    );

    if (!assessmentRows[0]) throw notFound('Assessment');

    const assessment = assessmentRows[0];

    if (['approved', 'completed', 'not_eligible', 'postponed', 'cancelled', 'pending_ac_approval'].includes(assessment.status)) {
      throw new HttpError(409, 'conflict', 'This assessment is not open for observer selection');
    }

    // 2. Only the owner or AC/admin may choose an observer
    const isOwner = req.user.teacherId === assessment.teacher_id;

    if (!isOwner && !AC_OR_ADMIN.includes(req.user.role)) {
      throw new HttpError(
        403,
        'forbidden',
        'You do not have permission to select an observer for this assessment',
      );
    }

    // 3. Normal flow: candidateListId must be supplied and observer
    //    must actually belong to that candidate list.
    if (candidateListId) {
      const { rows: candidateRows } = await query(
        `SELECT oc.teacher_id
           FROM observer_candidates oc
           JOIN candidate_lists cl ON cl.id = oc.list_id
          WHERE cl.id = $1
            AND cl.assessment_id = $2
            AND oc.teacher_id = $3`,
        [candidateListId, assessmentId, observerId],
      );

      if (!candidateRows[0]) {
        throw new HttpError(
          409,
          'conflict',
          'The selected observer is not on the candidate list for this assessment',
        );
      }
    } else {
      // AC/admin may override matching only when the current eligible pool is empty.
      if (!AC_OR_ADMIN.includes(req.user.role)) {
        throw new HttpError(
          403,
          'forbidden',
          'A candidate list is required unless an AC/admin is stepping in',
        );
      }

      const { rows: sectionRows } = await query(
        `SELECT cs.teacher_id AS observee_id, c.subject, c.course_level
           FROM course_sections cs
           JOIN courses c ON c.id = cs.course_id
          WHERE cs.id = $1`,
        [assessment.section_id],
      );

      if (!sectionRows[0]) throw notFound('Section');

      const section = sectionRows[0];

      const { rows: settings } = await query(
        "SELECT value FROM app_settings WHERE key = 'observer_lookback_years'",
      );

      const lookbackYears = Number(settings[0]?.value ?? 2);

      if (!Number.isFinite(lookbackYears) || lookbackYears < 0) {
        throw new HttpError(
          500,
          'configuration_error',
          'Invalid observer lookback setting',
        );
      }

      // A limit of one is sufficient to establish whether anybody qualifies.
      const { rows: eligible } = await query(eligibleObserversSql, [
        section.observee_id,
        section.subject,
        section.course_level,
        new Date().toISOString().slice(0, 10),
        1,
        lookbackYears,
        assessment.due_term_id,
        OBSERVER_CAPACITY,
      ]);

      if (eligible.length > 0) {
        throw new HttpError(
          409,
          'conflict',
          'AC override is only allowed when there are no eligible observers',
        );
      }
    }

    if (observerId === assessment.teacher_id) {
      throw new HttpError(
        409,
        'conflict',
        'A teacher cannot observe themselves',
      );
    }

    const { rows: observerRows } = await query(
      'SELECT id, is_active FROM teachers WHERE id = $1',
      [observerId],
    );

    if (!observerRows[0]) throw notFound('Observer');

    if (!observerRows[0].is_active) {
      throw new HttpError(
        409,
        'conflict',
        'The selected observer is inactive',
      );
    }

    // 4. Determine the next attempt number
    const { rows: attemptRows } = await query(
      `SELECT COALESCE(MAX(attempt_no), 0) + 1 AS next_attempt
         FROM observations
        WHERE assessment_id = $1`,
      [assessmentId],
    );

    const attemptNo = Number(attemptRows[0].next_attempt);

    // 5. Create the observation
    const { rows: observationRows } = await query(
      `INSERT INTO observations
        (
          assessment_id,
          observee_id,
          observer_id,
          attempt_no,
          source_list_id,
          is_ac_stepin,
          status
        )
       VALUES ($1, $2, $3, $4, $5, $6, 'approved')
       RETURNING *`,
      [
        assessmentId,
        assessment.teacher_id,
        observerId,
        attemptNo,
        candidateListId ?? null,
        candidateListId ? false : true,
      ],
    );

    const observation = observationRows[0];

    const course = await courseTextFor(assessmentId);
    await notify({ query }, {
      teacherId: observerId,
      type: 'scheduled',
      assessmentId,
      observationId: observation.id,
      body: `You were selected to observe ${course}.`,
    });

    // 6. Ready to proceed immediately; 'approved' is the existing DB status.
    // No AC review occurs. Rename this status when the SQL schema is updated.
    const { rows: updatedAssessmentRows } = await query(
      `UPDATE assessments
          SET status = 'approved'
        WHERE id = $1
        RETURNING *`,
      [assessmentId],
    );

    res.status(201).json({
      observation: {
        id: observation.id,
        assessmentId: observation.assessment_id,
        observeeId: observation.observee_id,
        observerId: observation.observer_id,
        attemptNo: observation.attempt_no,
        sourceListId: observation.source_list_id,
        isAcStepin: observation.is_ac_stepin,
        status: observation.status,
      },
      assessment: toAssessment(updatedAssessmentRows[0]),
    });
  },
);

// POST /api/assessments/:id/time-options   (the observee who owns this assessment, or AC/admin)
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM (24h)');
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

const toTimeOption = (r) => ({
  id: r.id,
  assessmentId: r.assessment_id,
  proposedDate: r.proposed_date,
  startTime: r.start_time ? r.start_time.slice(0, 5) : null,
  endTime: r.end_time ? r.end_time.slice(0, 5) : null,
  // offeredToTeacherId is the pre-fix-#6 single-observer column, kept only
  // for any already-sent batches from before this migration -- new sends go
  // through time_option_offers instead (see the `offers` array below),
  // which supports more than one observer per option.
  offeredToTeacherId: r.offered_to_teacher_id,
  confirmedTeacherId: r.confirmed_teacher_id,
  isConfirmed: r.is_confirmed,
  releasedAt: r.released_at ?? null,
  offers: r.offers ?? undefined,
});

// Only truly terminal states block new date proposals. 'postponed' is
// deliberately NOT in this list -- requirements.md section 4.3 step 8 says a
// postponed sign-up should be rescheduled within the same semester where
// possible, which means proposing fresh dates on it is the normal path,
// not an error case.
const TIME_OPTIONS_BLOCKED_STATUSES = ['completed', 'cancelled', 'not_eligible'];

const addOptionsBody = z.object({
  options: z.array(z.object({
    proposedDate: isoDate,
    startTime: hhmm,
    endTime: hhmm,
  })).min(1).max(8),
});

router.post(
  '/:id/time-options',
  validate(idParams, 'params'),
  validate(addOptionsBody),
  async (req, res) => {
    const assessmentId = req.valid.params.id;

    const { rows: assessmentRows } = await query(
      'SELECT * FROM assessments WHERE id = $1',
      [assessmentId],
    );

    if (!assessmentRows[0]) throw notFound('Assessment');

    const assessment = assessmentRows[0];

    if (TIME_OPTIONS_BLOCKED_STATUSES.includes(assessment.status)) {
      throw new HttpError(409, 'conflict', 'This assessment is no longer open for scheduling');
    }

    const isOwner = req.user.teacherId === assessment.teacher_id;

    if (!isOwner && !AC_OR_ADMIN.includes(req.user.role)) {
      throw new HttpError(
        403,
        'forbidden',
        'Only the observee (or AC/admin) can propose dates for this assessment',
      );
    }

    // Fix #4 (professor feedback 10/13): proposed dates must reflect when the
    // observee is actually free, not be arbitrary/typed-in dates. Reject the
    // whole batch (rather than silently dropping some) if any proposed slot
    // conflicts with the observee's own teaching schedule or an existing
    // confirmed observation -- the caller picks different times and resubmits.
    const { rows: sectionRows } = await query(
      `SELECT cs.meeting_days, tm.start_date, tm.end_date, tm.observation_deadline
         FROM course_sections cs
         JOIN terms tm ON tm.id = cs.term_id
        WHERE cs.id = $1`,
      [assessment.section_id],
    );
    const section = sectionRows[0];
    const todayStr = new Date().toISOString().slice(0, 10);
    const deadline = section.observation_deadline ?? section.end_date;

    for (const opt of req.valid.body.options) {
      if (opt.proposedDate < todayStr) {
        throw new HttpError(400, 'validation_error', `Proposed date ${opt.proposedDate} is in the past`, { proposedDate: opt.proposedDate });
      }
      if (opt.proposedDate < section.start_date || opt.proposedDate > section.end_date) {
        throw new HttpError(400, 'validation_error', `Proposed date ${opt.proposedDate} falls outside this section's term (${section.start_date} to ${section.end_date})`, { proposedDate: opt.proposedDate });
      }
      if (opt.proposedDate > deadline) {
        throw new HttpError(400, 'validation_error', `Proposed date ${opt.proposedDate} is after the observation-period deadline (${deadline})`, { proposedDate: opt.proposedDate });
      }
      if (!section.meeting_days || !section.meeting_days.includes(dayCodeFor(opt.proposedDate))) {
        throw new HttpError(400, 'validation_error', `${opt.proposedDate} is not a day this section meets (meeting days: ${section.meeting_days ?? 'none scheduled'})`, { proposedDate: opt.proposedDate });
      }
    }

    for (const opt of req.valid.body.options) {
      const conflict = await findTeacherConflict(
        assessment.teacher_id, opt.proposedDate, opt.startTime, opt.endTime, undefined,
        { exceptSectionId: assessment.section_id },
      );
      if (conflict) {
        throw new HttpError(
          409,
          'conflict',
          `Proposed slot ${opt.proposedDate} ${opt.startTime}-${opt.endTime} conflicts with the observee's own schedule: ${conflict.detail}`,
          { proposedDate: opt.proposedDate, startTime: opt.startTime, endTime: opt.endTime, reason: conflict.reason },
        );
      }
    }

    const inserted = [];

    for (const opt of req.valid.body.options) {
      // A date released by a postponement (#134) can be proposed again: the
      // old row is reopened. The postponed attempt keeps the old booking on
      // record. Any other repeat of an existing slot is still a 409.
      const { rows } = await query(
        `INSERT INTO assessment_time_options (assessment_id, proposed_date, start_time, end_time)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (assessment_id, proposed_date, start_time) DO UPDATE
           SET end_time = EXCLUDED.end_time, released_at = NULL, confirmed_teacher_id = NULL
           WHERE assessment_time_options.released_at IS NOT NULL
         RETURNING *`,
        [assessmentId, opt.proposedDate, opt.startTime, opt.endTime],
      );
      if (!rows[0]) {
        throw new HttpError(409, 'conflict', `${opt.proposedDate} ${opt.startTime} is already proposed for this sign-up`);
      }

      inserted.push(rows[0]);
    }

    res.status(201).json({ data: inserted.map(toTimeOption) });
  },
);

// GET /api/assessments/:id/time-options   (owner, the offered observer, or AC/admin)
router.get('/:id/time-options', validate(idParams, 'params'), async (req, res) => {
  const assessmentId = req.valid.params.id;

  const { rows: assessmentRows } = await query(
    'SELECT * FROM assessments WHERE id = $1',
    [assessmentId],
  );

  if (!assessmentRows[0]) throw notFound('Assessment');

  const { rows } = await query(
    `SELECT ato.*,
            COALESCE(
              (SELECT json_agg(json_build_object('id', o.id, 'optionId', o.option_id, 'teacherId', o.teacher_id, 'status', o.status) ORDER BY o.id)
                 FROM time_option_offers o WHERE o.option_id = ato.id),
              '[]'
            ) AS offers
       FROM assessment_time_options ato
      WHERE ato.assessment_id = $1
      ORDER BY ato.proposed_date, ato.start_time`,
    [assessmentId],
  );

  const isOwner = req.user.teacherId === assessmentRows[0].teacher_id;
  const isOfferedObserver = rows.some((r) =>
    r.offered_to_teacher_id === req.user.teacherId
    || r.offers.some((o) => o.teacherId === req.user.teacherId));

  if (!isOwner && !isOfferedObserver && !AC_OR_ADMIN.includes(req.user.role)) {
    throw new HttpError(
      403,
      'forbidden',
      'You do not have permission to view these time options',
    );
  }

  res.json({ data: rows.map(toTimeOption) });
});

// Fix #6 (professor feedback 10/13): flipped from "send every open date to
// ONE observer" to "send to several candidates at once" -- accepts either
// teacherIds (plural, the new multi-observer flow) or the old single
// teacherId for backward compatibility with any existing callers/scripts.
const sendRequestBody = z.object({
  teacherId: z.number().int().positive().optional(),
  teacherIds: z.array(z.number().int().positive()).min(1).max(10).optional(),
}).refine((b) => b.teacherId !== undefined || b.teacherIds !== undefined, {
  message: 'Provide teacherId or teacherIds',
});

const closeTimeOptionsBody = z.object({
  reason: z.string().trim().max(2000).optional(),
}).default({});

for (const operation of ['withdraw', 'decline']) {
  const withdrawing = operation === 'withdraw';

  router.post(
    `/:id/time-options/${operation}`,
    validate(idParams, 'params'),
    validate(closeTimeOptionsBody),
    async (req, res) => {
      const assessmentId = req.valid.params.id;
      const actorTeacherId = req.user.teacherId ?? null;
      const client = await pool.connect();

      try {
        await client.query('BEGIN');

        const { rows: [assessment] } = await client.query(
          'SELECT * FROM assessments WHERE id = $1 FOR UPDATE',
          [assessmentId],
        );
        if (!assessment) throw notFound('Assessment');

        if (withdrawing) {
          const isOwner = actorTeacherId === assessment.teacher_id;
          if (!isOwner && !AC_OR_ADMIN.includes(req.user.role)) {
            throw new HttpError(403, 'forbidden', 'You cannot withdraw this request');
          }
        } else {
          const { rowCount } = await client.query(
            `SELECT 1
               FROM time_option_offers f
               JOIN assessment_time_options t ON t.id = f.option_id
              WHERE t.assessment_id = $1 AND f.teacher_id = $2
              LIMIT 1`,
            [assessmentId, actorTeacherId],
          );
          if (!rowCount) {
            throw new HttpError(403, 'forbidden', 'This request was not sent to you');
          }
        }

        const { rowCount: confirmed } = await client.query(
          `SELECT 1 FROM assessment_time_options
            WHERE assessment_id = $1 AND is_confirmed LIMIT 1`,
          [assessmentId],
        );
        if (confirmed || TIME_OPTIONS_BLOCKED_STATUSES.includes(assessment.status)) {
          throw new HttpError(409, 'conflict', 'This request is no longer open');
        }

        // Who hears about it: on a withdraw, every observer whose open offer
        // is closed; on a decline, the observee.
        const { rows: affected } = await client.query(
          `SELECT DISTINCT f.teacher_id
             FROM time_option_offers f
             JOIN assessment_time_options t ON t.id = f.option_id
            WHERE t.assessment_id = $1
              AND ($2::boolean OR f.teacher_id = $3)
              AND f.status IN ('pending', 'accepted')`,
          [assessmentId, withdrawing, actorTeacherId],
        );

        const { rowCount: offersClosed } = await client.query(
          `WITH closed AS (
             UPDATE time_option_offers f
                SET status = 'declined', updated_at = now()
               FROM assessment_time_options t
              WHERE t.id = f.option_id
                AND t.assessment_id = $1
                AND ($2::boolean OR f.teacher_id = $3)
                AND f.status IN ('pending', 'accepted')
              RETURNING f.id
           )
           INSERT INTO time_option_offer_actions
             (offer_id, actor_user_id, action, reason)
           SELECT id, $4, $5, $6 FROM closed`,
          [
            assessmentId,
            withdrawing,
            actorTeacherId,
            req.user.id,
            withdrawing ? 'withdrawn' : 'declined',
            req.valid.body.reason || null,
          ],
        );
        if (!offersClosed) {
          throw new HttpError(409, 'conflict', 'There is no open request to close');
        }

        const course = await courseTextFor(assessmentId, client);
        if (withdrawing) {
          for (const { teacher_id: observerId } of affected) {
            await notify(client, {
              teacherId: observerId,
              type: 'request_withdrawn',
              assessmentId,
              body: `The observation request for ${course} was withdrawn. No action is needed.`,
            });
          }
        } else {
          await notify(client, {
            teacherId: assessment.teacher_id,
            type: 'request_declined',
            assessmentId,
            body: `Your observation request for ${course} was declined. You can ask another observer.`,
          });
        }

        await client.query('COMMIT');
        res.json({ assessmentId, offersClosed });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );
}

// POST /api/assessments/:id/time-options/send   (owner, or AC/admin)
// Sends the observee's open (unconfirmed) date options to one or more
// observer candidates. Each candidate only gets offered the slots they are
// actually free for (fix #4's availability check) -- a candidate busy for
// every proposed slot is simply skipped, not an error, since the other
// candidates in the batch may still be fine.
router.post(
  '/:id/time-options/send',
  validate(idParams, 'params'),
  validate(sendRequestBody),
  async (req, res) => {
    const assessmentId = req.valid.params.id;
    const teacherIds = [
      ...new Set(req.valid.body.teacherIds ?? [req.valid.body.teacherId]),
    ];
    const client = await pool.connect();
    const results = [];

    try {
      await client.query('BEGIN');

      const { rows: assessmentRows } = await client.query(
        'SELECT * FROM assessments WHERE id = $1 FOR UPDATE',
        [assessmentId],
      );
      const assessment = assessmentRows[0];
      if (!assessment) throw notFound('Assessment');

      const isOwner = req.user.teacherId === assessment.teacher_id;
      if (!isOwner && !AC_OR_ADMIN.includes(req.user.role)) {
        throw new HttpError(
          403, 'forbidden',
          'Only the observee (or AC/admin) can send this request',
        );
      }

      if (TIME_OPTIONS_BLOCKED_STATUSES.includes(assessment.status)) {
        throw new HttpError(
          409, 'conflict',
          'This assessment is no longer open for scheduling',
        );
      }

      const { rows: confirmed } = await client.query(
        `SELECT id FROM assessment_time_options
         WHERE assessment_id = $1 AND is_confirmed`,
        [assessmentId],
      );
      if (confirmed.length) {
        throw new HttpError(
          409, 'conflict',
          'This assessment already has a confirmed date',
        );
      }

      if (teacherIds.includes(assessment.teacher_id)) {
        throw new HttpError(
          400, 'validation_error',
          'An observee cannot be offered as their own observer',
        );
      }

      const { rows: openOptions } = await client.query(
        `SELECT * FROM assessment_time_options
         WHERE assessment_id = $1 AND NOT is_confirmed AND released_at IS NULL`,
        [assessmentId],
      );
      if (!openOptions.length) {
        throw new HttpError(
          400, 'validation_error',
          'No open date options to send -- add some first',
        );
      }

      for (const teacherId of teacherIds) {
        const freeOptionIds = [];

        for (const opt of openOptions) {
          const conflict = await findTeacherConflict(
            teacherId,
            opt.proposed_date,
            opt.start_time.slice(0, 5),
            opt.end_time.slice(0, 5),
            client,
          );
          if (!conflict) freeOptionIds.push(opt.id);
        }

        if (!freeOptionIds.length) {
          results.push({
            teacherId,
            offered: 0,
            reason: 'not free for any proposed slot',
          });
          continue;
        }

        const { rows: offerRows } = await client.query(
          `INSERT INTO time_option_offers (option_id, teacher_id, status)
             SELECT id, $2, 'pending' FROM unnest($1::int[]) AS id
           ON CONFLICT (option_id, teacher_id)
             DO UPDATE SET
               status = CASE
                 WHEN time_option_offers.status = 'accepted'
                   THEN 'accepted'
                 ELSE 'pending'
               END,
               updated_at = CASE
                 WHEN time_option_offers.status = 'accepted'
                   THEN time_option_offers.updated_at
                 ELSE now()
               END
           RETURNING *`,
          [freeOptionIds, teacherId],
        );

        results.push({ teacherId, offered: offerRows.length });
      }

      const course = await courseTextFor(assessmentId, client);
      for (const r of results.filter((item) => item.offered > 0)) {
        await notify(client, {
          teacherId: r.teacherId,
          type: 'request_sent',
          assessmentId,
          body: `New observation request for ${course}. Confirm one of the dates or decline.`,
        });
      }

      if (!results.some(r => r.offered > 0)) {
        throw new HttpError(
          409,
          'conflict',
          'None of the given observers are free at any of the proposed times -- propose different dates or choose other observers',
          { results },
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    res.json({ results });
  },
);

// POST /api/time-options/offers/:id/respond (an observer accepting/declining
// a date) is mounted from timeOptions.js under /api/time-options -- this
// file only owns the pieces that are nested under a specific assessment.

// POST /api/assessments/:id/time-options/:optionId/finalize   (owner, or AC/admin)
// Fix #6's actual "flip": the OBSERVEE now makes the final call, picking one
// accepted offer (a specific observer, for a specific already-proposed
// date/time) out of however many came back, rather than whichever observer
// confirms first/only winning by default. Re-checks both sides' availability
// defensively, same as timeOptions.js's /:id/confirm, since time may have
// passed since the offer was accepted.
router.post(
  '/:id/time-options/:optionId/finalize',
  validate(z.object({
    id: z.coerce.number().int().positive(),
    optionId: z.coerce.number().int().positive(),
  }), 'params'),
  validate(z.object({ teacherId: z.number().int().positive() })),
  async (req, res) => {
    const { id: assessmentId, optionId } = req.valid.params;
    const { teacherId } = req.valid.body;
    const client = await pool.connect();
    let updated;

    try {
      await client.query('BEGIN');

      const { rows: assessments } = await client.query(
        'SELECT * FROM assessments WHERE id = $1 FOR UPDATE',
        [assessmentId],
      );
      const assessment = assessments[0];
      if (!assessment) throw notFound('Assessment');

      const isOwner = req.user.teacherId === assessment.teacher_id;
      if (!isOwner && !AC_OR_ADMIN.includes(req.user.role)) {
        throw new HttpError(
          403, 'forbidden',
          'Only the observee (or AC/admin) can finalize a date',
        );
      }

      if (TIME_OPTIONS_BLOCKED_STATUSES.includes(assessment.status)) {
        throw new HttpError(
          409, 'conflict',
          'This assessment is no longer open for scheduling',
        );
      }

      await client.query(
        'SELECT id FROM teachers WHERE id = $1 FOR UPDATE',
        [teacherId],
      );

      const { rows: options } = await client.query(
        `SELECT * FROM assessment_time_options
         WHERE id = $1 AND assessment_id = $2`,
        [optionId, assessmentId],
      );
      const option = options[0];
      if (!option) throw notFound('Time option');

      const { rows: existing } = await client.query(
        `SELECT id FROM assessment_time_options
         WHERE assessment_id = $1 AND is_confirmed`,
        [assessmentId],
      );
      if (existing.length) {
        throw new HttpError(
          409, 'conflict',
          'This assessment already has a confirmed date',
        );
      }

      const { rows: offers } = await client.query(
        `SELECT * FROM time_option_offers
         WHERE option_id = $1 AND teacher_id = $2`,
        [optionId, teacherId],
      );
      const offer = offers[0];
      if (!offer || offer.status !== 'accepted') {
        throw new HttpError(
          409, 'conflict',
          'That observer has not accepted this date/time',
        );
      }

      const capacity = await getObserverCapacity(
        client, teacherId, assessment.due_term_id, assessmentId,
      );

      // An accepted offer already reserves this assessment's slot.
      // Also reject pre-existing data that puts the observer over the limit.
      if (capacity.used > capacity.limit
          || (!capacity.alreadyReserved && capacity.used >= capacity.limit)) {
        throw new HttpError(
          409,
          'observer_capacity_reached',
          'The observer has reached the limit of 3 observations for this semester',
          { termId: assessment.due_term_id, ...capacity },
        );
      }

      const date = option.proposed_date;
      const start = option.start_time.slice(0, 5);
      const end = option.end_time.slice(0, 5);

      const observerConflict = await findTeacherConflict(
        teacherId, date, start, end, client,
      );
      if (observerConflict) {
        throw new HttpError(
          409, 'conflict',
          `The observer is no longer free at that time: ${observerConflict.detail}`,
        );
      }

      const observeeConflict = await findTeacherConflict(
        assessment.teacher_id, date, start, end, client,
        { exceptSectionId: assessment.section_id },
      );
      if (observeeConflict) {
        throw new HttpError(
          409, 'conflict',
          `You are no longer free at that time: ${observeeConflict.detail}`,
        );
      }

      ({ option: updated } = await lockInDate(client, {
        assessment,
        option,
        observerId: teacherId,
      }));

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    res.json(toTimeOption(updated));
  },
);

export default router;