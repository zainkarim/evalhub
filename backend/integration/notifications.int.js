// #135: in-app notifications. The bell and the Notifications page read
// /notifications/inbox; the workflow writes a message at each milestone.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { startIntegration, USERS } from './harness.js';

let ctx;
let assessmentId;
let options;
before(async () => {
  ctx = await startIntegration();
  // A sign-up for Sofia Alvarez (teacher 3) with two future dates at 06:00,
  // which avoids every seeded class, so teacher 1 (professor.a@) is free.
  const [section] = await ctx.sql(
    `INSERT INTO course_sections (course_id, term_id, section_number, teacher_id)
     SELECT course_id, term_id, 'NT1', 3 FROM course_sections WHERE teacher_id = 3 ORDER BY id LIMIT 1
     RETURNING id, term_id`,
  );
  [{ id: assessmentId }] = await ctx.sql(
    `INSERT INTO assessments (teacher_id, section_id, due_term_id, status)
     VALUES (3, $1, $2, 'candidates_generated') RETURNING id`,
    [section.id, section.term_id],
  );
  options = await ctx.sql(
    `INSERT INTO assessment_time_options (assessment_id, proposed_date, start_time, end_time)
     VALUES ($1, CURRENT_DATE + 5, '06:00', '06:30'), ($1, CURRENT_DATE + 6, '06:00', '06:30')
     RETURNING id`,
    [assessmentId],
  );
});
after(async () => { await ctx?.close(); });

const inbox = async (as) => {
  const res = await ctx.api('GET', '/notifications/inbox', { as });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};

test('the inbox exists and starts empty; an account with no teacher profile gets an empty inbox', async () => {
  assert.deepEqual(await inbox(USERS.profA), { data: [], unread: 0 });
  assert.deepEqual(await inbox(USERS.admin), { data: [], unread: 0 });
});

test('sending a request tells the observer', async () => {
  const res = await ctx.api('POST', `/assessments/${assessmentId}/time-options/send`, {
    as: USERS.faculty,
    body: { teacherIds: [1] },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const { data, unread } = await inbox(USERS.profA);
  assert.equal(unread, 1);
  assert.equal(data[0].type, 'request_sent');
  assert.equal(data[0].link, '/observations');
  assert.equal(data[0].readAt, null);
  assert.equal(data[0].sentBy.name, 'System');
  assert.match(data[0].body, /Section NT1/);
});

test('the observer confirming a date tells both sides, linked to the record', async () => {
  const res = await ctx.api('POST', `/time-options/${options[0].id}/confirm`, { as: USERS.profA });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const observee = await inbox(USERS.faculty);
  const confirmed = observee.data.find((n) => n.type === 'date_confirmed');
  assert.ok(confirmed, JSON.stringify(observee.data));
  assert.ok(confirmed.observationId);
  assert.equal(confirmed.link, `/records/${confirmed.observationId}`);

  const observer = await inbox(USERS.profA);
  assert.ok(observer.data.some((n) => n.type === 'scheduled'));
});

test('only the recipient can mark a message read; read-all clears the rest', async () => {
  const { data } = await inbox(USERS.profA);
  const other = await ctx.api('POST', `/notifications/${data[0].id}/read`, { as: USERS.profD });
  assert.equal(other.status, 404);

  const mine = await ctx.api('POST', `/notifications/${data[0].id}/read`, { as: USERS.profA });
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.ok(mine.body.readAt);
  assert.equal((await inbox(USERS.profA)).unread, data.length - 1);

  const all = await ctx.api('POST', '/notifications/read-all', { as: USERS.profA });
  assert.equal(all.status, 200);
  assert.equal((await inbox(USERS.profA)).unread, 0);
});

test('postponing tells the observee and the observer', async () => {
  const before = (await inbox(USERS.profA)).data.length;
  const res = await ctx.api('POST', `/assessments/${assessmentId}/postpone`, {
    as: USERS.ac,
    body: { reason: 'illness' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const observer = await inbox(USERS.profA);
  assert.equal(observer.data.length, before + 1);
  assert.equal(observer.data[0].type, 'postponed');
  assert.ok((await inbox(USERS.faculty)).data.some((n) => n.type === 'postponed'));
});

test('list reminders are committee-only and need observer selection to have started', async () => {
  const [{ due_term_id: termId }] = await ctx.sql('SELECT due_term_id FROM assessments WHERE id = $1', [assessmentId]);
  const faculty = await ctx.api('POST', '/notifications/list-reminder', { as: USERS.faculty, body: { termId } });
  assert.equal(faculty.status, 403);

  await ctx.sql('UPDATE terms SET selection_started_at = NULL WHERE id = $1', [termId]);
  const early = await ctx.api('POST', '/notifications/list-reminder', { as: USERS.ac, body: { termId } });
  assert.equal(early.status, 409);

  await ctx.sql('UPDATE terms SET selection_started_at = now() WHERE id = $1', [termId]);
  const ok = await ctx.api('POST', '/notifications/list-reminder', { as: USERS.ac, body: { termId } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(typeof ok.body.sent, 'number');
  assert.equal(typeof ok.body.skipped, 'number');
});

test('view-only roles have no notifications', async () => {
  const res = await ctx.api('GET', '/notifications/inbox', { as: USERS.deptHead });
  assert.equal(res.status, 403);
});
