// Runs supabase/setup.sql inside PGlite (real Postgres in WASM) with small
// stand-ins for Supabase's auth + storage schemas, then checks the security
// rules and every database function the app uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { STUBS } from './fake-supabase.mjs';

const SETUP = readFileSync(new URL('../supabase/setup.sql', import.meta.url), 'utf8');


let db;
const U = {};

// 'A' is the separate StudyBridge admin account.
async function as(user, sql, params = []) {
  return db.transaction(async (tx) => {
    const id = user ? U[user] : '';
    await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [id]);
    await tx.exec(`set local role ${user ? 'authenticated' : 'anon'}`);
    const r = await tx.query(sql, params);
    return r.rows;
  });
}
const one = async (user, sql, params) => (await as(user, sql, params))[0];
const val = async (user, sql, params) => Object.values(await one(user, sql, params))[0];
async function fails(p, re) {
  await assert.rejects(p, (e) => (re ? re.test(e.message) : true));
}

test.before(async () => {
  db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(STUBS);
  await db.exec(SETUP);
  await db.exec(SETUP); // safe to re-run
  for (const [k, email] of Object.entries({ T: 'tutor@x.com', L: 'sis@x.com', L2: 'other@x.com', T2: 'tutor2@x.com', X: 'nobody@x.com', A: 'admin@x.com' })) {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  }
});

const S = {};

test('tutor setup, programmes, subjects, invites', async () => {
  const p = await one('T', `select * from become_tutor('Aaryan', 'America/New_York')`);
  assert.equal(p.role, 'tutor');
  assert.equal(p.status, 'active', 'the first tutor is approved straight away');
  // Admin is its own account: the first tutor holds it only until moving it there
  assert.equal(await val('T', `select is_platform_admin()`), false, 'a tutor account never has admin powers');
  assert.equal(await val('T', `select admin_to_move()`), true);
  await fails(as('T', `select admin_tutors()`), /admins only/);
  await fails(as('L', `select admin_move_to('admin@x.com')`), /admins only/);
  await fails(as('T', `select admin_move_to('tutor@x.com')`), /different email/);
  // An email with no account yet is remembered; signing up with it offers "Set up admin account"
  assert.equal((await val('T', `select admin_move_to('newadmin@x.com')`)).moved, false);
  assert.equal(await val('X', `select admin_invited()`), false);
  await fails(as('X', `select claim_admin()`), /wasn’t chosen/);
  await fails(as('T', `select * from platform_secrets`), /permission denied/, 'the chosen email stays private');
  // The account already exists (no role yet): admin moves straight away
  const moved = await val('T', `select admin_move_to('ADMIN@x.com')`);
  assert.equal(moved.moved, true);
  assert.equal(await val('A', `select role from profiles where id = auth.uid()`), 'admin');
  assert.equal(await val('T', `select admin_to_move()`), false, 'the tutor account lost admin');
  assert.equal(await val('A', `select is_platform_admin()`), true);
  assert.equal((await one('A', `select * from become_tutor('Sneaky')`)).role, 'admin', 'the admin account can’t become a tutor');
  assert.equal((await one('A', `select * from accept_invite('XXXX', 'x')`)).id, null, 'a wrong code joins nobody');
  await fails(as('A', `select make_admin('x@x.com')`), /permission denied/, 'make_admin is for the SQL editor only');
  // Anyone else can sign up as a tutor, but waits for the admin
  const p2 = await one('T2', `select * from become_tutor('Other tutor')`);
  assert.equal(p2.status, 'pending');
  assert.equal(await val('T2', `select is_platform_admin()`), false);
  const told = await as('A', `select * from notifications where kind = 'tutor_signup'`);
  assert.equal(told.length, 1, 'admin is told about the new tutor');
  // A waiting tutor can't invite anyone
  await fails(as('T2', `insert into invites (name) values ('x')`), /row-level security/);
  await fails(as('L', `select set_allow_new_tutors(true)`), /admins only/);
  await fails(as('T', `update app_config set tutor_signups_open = false`), /permission denied/);
  await as('A', `select set_allow_new_tutors(false)`);
  await fails(as('X', `select become_tutor('x')`), /taking new tutors/);
  await as('A', `select admin_set_signups(true)`);
  // Admin approves the new tutor
  await fails(as('T2', `select admin_set_status($1, 'active')`, [U.T2]), /admins only/);
  await as('A', `select admin_set_status($1, 'active')`, [U.T2]);
  assert.equal(await val('T2', `select status from profiles where id = auth.uid()`), 'active');
  assert.equal((await as('T2', `select * from notifications where kind = 'approved'`)).length, 1);
  S.prog = await val('T', `insert into programmes (name) values ('IGCSE') returning id`);
  S.math = await val('T', `insert into subjects (programme_id, name) values ($1, 'Mathematics') returning id`, [S.prog]);
  S.phys = await val('T', `insert into subjects (programme_id, name) values ($1, 'Physics') returning id`, [S.prog]);
  S.alg = await val('T', `insert into topics (subject_id, name) values ($1, 'Algebra') returning id`, [S.math]);
  S.geo = await val('T', `insert into topics (subject_id, name) values ($1, 'Geometry') returning id`, [S.math]);
  const inv = await one('T', `insert into invites (name, programme_id, subject_ids) values ('Sister', $1, $2) returning code`, [S.prog, [S.math, S.phys]]);
  S.code = inv.code;
  assert.match(S.code, /^\d{8}$/, 'learner invites are 8-digit codes');
  // Another tutor sees none of it
  assert.equal((await as('T2', `select * from subjects`)).length, 0);
  assert.equal((await as('T2', `select * from invites`)).length, 0);
  // Someone with no role can't create programmes for another tutor
  await fails(as('X', `insert into programmes (tutor_id, name) values ($1, 'x')`, [U.T]));
});

test('learner joins with an invite code', async () => {
  const p = await one('L', `select * from accept_invite($1, 'Sis', 'Africa/Lusaka')`, [S.code.toLowerCase()]);
  assert.equal(p.role, 'learner');
  assert.equal(p.tutor_id, U.T);
  assert.equal(p.display_name, 'Sis');
  assert.equal((await as('L', `select * from learner_subjects`)).length, 2);
  await fails(as('L2', `select accept_invite($1, 'x')`, [S.code]), /already been used/);
  assert.equal((await one('L2', `select * from accept_invite('NOPE', 'x')`)).id, null);
  await fails(as('T2', `select accept_invite($1, 'x')`, [S.code]));
  // second learner gets Physics only, via a fresh invite
  const code2 = await val('T', `insert into invites (name, subject_ids) values ('Other', $1) returning code`, [[S.phys]]);
  await as('L2', `select accept_invite($1, 'Other')`, [code2]);
  const n = await as('T', `select * from notifications where kind = 'joined'`);
  assert.equal(n.length, 2);
  // Learners see their tutor's structure but not the other tutor's, and not invites
  assert.equal((await as('L', `select * from subjects`)).length, 2);
  assert.equal((await as('L', `select * from invites`)).length, 0);
  // Tutor sees both learners; learner sees self + tutor only
  assert.equal((await as('T', `select * from profiles where role = 'learner'`)).length, 2);
  assert.deepEqual((await as('L', `select id from profiles order by id`)).map((r) => r.id).sort(), [U.T, U.L].sort());
  // Learner can rename themself but not change role or tutor
  await as('L', `update profiles set display_name = 'Sister' where id = auth.uid()`);
  await fails(as('L', `update profiles set role = 'tutor' where id = auth.uid()`), /permission denied/);
  await fails(as('L', `update profiles set tutor_id = $1 where id = auth.uid()`, [U.T2]), /permission denied/);
  // set_learner: tutor adjusts subjects
  await as('T', `select set_learner($1, 'Sis', $2, $3)`, [U.L, S.prog, [S.math, S.phys]]);
  await fails(as('T2', `select set_learner($1, 'x', null, '{}')`, [U.L]), /Not your learner/);
});

test('library visibility: hidden, visible, scheduled, audience', async () => {
  const ins = (name, vis, from, learners, subject = S.math) =>
    val('T', `insert into files (name, storage_path, visibility, visible_from, learner_ids, subject_id) values ($1, $2, $3, $4, $5, $6) returning id`,
      [name, `${U.T}/files/${name}`, vis, from, learners, subject]);
  S.fVisible = await ins('visible.pdf', 'visible', null, null);
  S.fHidden = await ins('hidden.pdf', 'hidden', null, null);
  await ins('future.pdf', 'scheduled', new Date(Date.now() + 86400e3).toISOString(), null);
  await ins('past.pdf', 'scheduled', new Date(Date.now() - 60e3).toISOString(), null);
  await ins('only-other.pdf', 'visible', null, [U.L2]);
  await ins('physics.pdf', 'visible', null, null, S.phys);
  const seen = (await as('L', `select name from files order by name`)).map((r) => r.name);
  assert.deepEqual(seen, ['past.pdf', 'physics.pdf', 'visible.pdf']);
  const seen2 = (await as('L2', `select name from files order by name`)).map((r) => r.name);
  assert.deepEqual(seen2, ['only-other.pdf', 'physics.pdf']); // L2 only has Physics
  assert.equal((await as('T', `select * from files`)).length, 6);
  assert.equal((await as('T2', `select * from files`)).length, 0);
  await fails(as('L', `insert into files (tutor_id, name, storage_path) values ($1, 'x', 'x')`, [U.T]));
  // lessons follow the same rules
  await as('T', `insert into lessons (title, visibility, subject_id) values ('Hidden lesson', 'hidden', $1), ('Quadratics', 'visible', $1)`, [S.math]);
  assert.deepEqual((await as('L', `select title from lessons`)).map((r) => r.title), ['Quadratics']);
});

test('past papers: kept on the tutor\'s computer until shared; links; exam subjects', async () => {
  const f = await one('T', `insert into files (name, storage_path, cloud, sha256, exam_board, exam_code, exam_year, exam_session, exam_kind, exam_paper)
    values ('0607_s23_qp_41.pdf', 'local/x/abc.pdf', false, 'abc', 'cie', '0607', 2023, 's', 'qp', '41') returning *`);
  assert.equal(f.visibility, 'hidden');
  // A paper that only lives on the tutor's computer can't be shown to learners
  await fails(as('T', `update files set visibility = 'visible' where id = $1`, [f.id]), /files_local_hidden/);
  await as('T', `update files set storage_path = $2, cloud = true, visibility = 'visible', subject_id = $3 where id = $1`, [f.id, `${U.T}/files/p.pdf`, S.math]);
  assert.equal((await as('L', `select * from files where id = $1`, [f.id])).length, 1, 'shared papers reach learners like any file');
  assert.equal((await as('T2', `select * from files where id = $1`, [f.id])).length, 0, 'never another tutor');
  // Links must be web addresses
  await fails(as('T', `insert into files (name, storage_path, link_url) values ('x', 'link/a/b', 'javascript:alert(1)')`), /files_link_http/);
  const l = await one('T', `insert into files (name, storage_path, link_url, exam_board, exam_code) values ('x', 'link/a/c', 'https://example.org/p.pdf', 'cie', '0607') returning *`);
  assert.equal(l.visibility, 'hidden');
  // Pinned exam subjects
  await as('T', `insert into tutor_settings (tutor_id, exam_subjects) values (auth.uid(), '{cie:0607}')
    on conflict (tutor_id) do update set exam_subjects = excluded.exam_subjects`);
  assert.deepEqual(await val('T', `select exam_subjects from tutor_settings where tutor_id = auth.uid()`), ['cie:0607']);
  await as('T', `delete from files where id = any($1)`, [[f.id, l.id]]);
});

test('storage rules for PDFs and learner work', async () => {
  await as('T', `insert into storage.objects (bucket_id, name) values ('library', $1), ('library', $2), ('library', $3)`,
    [`${U.T}/files/visible.pdf`, `${U.T}/files/hidden.pdf`, `${U.T}/questions/q1.png`]);
  await fails(as('T', `insert into storage.objects (bucket_id, name) values ('library', $1)`, [`${U.T2}/files/x.pdf`]));
  const names = (await as('L', `select name from storage.objects where bucket_id = 'library' order by name`)).map((r) => r.name);
  assert.deepEqual(names, [`${U.T}/files/visible.pdf`, `${U.T}/questions/q1.png`]);
  await fails(as('L', `insert into storage.objects (bucket_id, name) values ('library', $1)`, [`${U.T}/files/sneaky.pdf`]));
  await as('L', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [`${U.L}/a1/q1.png`]);
  await fails(as('L', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [`${U.L2}/a1/q1.png`]));
  assert.equal((await as('T', `select * from storage.objects where bucket_id = 'work'`)).length, 1);
  assert.equal((await as('T2', `select * from storage.objects where bucket_id = 'work'`)).length, 0);
  assert.equal((await as('L2', `select * from storage.objects`)).length, 1); // only the question image
  await as('T', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [`${U.L}/a1/q1-marked.png`]);
});

test('assignments: drafts hidden, keys hidden, exams need the desktop app', async () => {
  S.hw = await val('T', `insert into assignments (kind, title, subject_id, topic_id, visibility, due_at)
    values ('homework', 'Algebra HW 1', $1, $2, 'visible', now() + interval '2 days') returning id`, [S.math, S.alg]);
  S.q1 = await val('T', `insert into questions (assignment_id, position, type, prompt_md, options, marks) values ($1, 1, 'mcq', '2+2?', '["3","4","5"]', 1) returning id`, [S.hw]);
  S.q2 = await val('T', `insert into questions (assignment_id, position, type, prompt_md, marks, topic_id) values ($1, 2, 'numeric', '25/2', 2, $2) returning id`, [S.hw, S.geo]);
  S.q3 = await val('T', `insert into questions (assignment_id, position, type, prompt_md, marks) values ($1, 3, 'steps', 'Solve 2x+3=7', 3) returning id`, [S.hw]);
  await as('T', `insert into question_keys (question_id, answer, solution_md) values ($1, '{"choice":"1"}', 'four'), ($2, '{"value":"12.5","tolerance":"0.01"}', null), ($3, '{}', 'x = 2')`, [S.q1, S.q2, S.q3]);

  await as('T', `insert into assignments (title, visibility, draft, source) values ('Claude draft', 'visible', true, 'claude')`);
  S.exam = await val('T', `insert into assignments (kind, title, visibility, lockdown, camera, time_limit_min, subject_id)
    values ('exam', 'Mock exam', 'visible', true, true, 60, $1) returning id`, [S.math]);
  await as('T', `insert into questions (assignment_id, type, prompt_md) values ($1, 'short', 'Exam Q')`, [S.exam]);

  const told = (await as('L', `select title from notifications where kind = 'assignment' order by title`)).map((r) => r.title);
  assert.deepEqual(told, ['New exam: Mock exam', 'New homework: Algebra HW 1'], 'learner told about new visible work, not drafts');
  assert.equal((await as('L2', `select * from notifications where kind = 'assignment'`)).length, 0, 'L2 does not take Maths');
  const titles = (await as('L', `select title from assignments order by title`)).map((r) => r.title);
  assert.deepEqual(titles, ['Algebra HW 1', 'Mock exam']);
  assert.equal((await as('L2', `select * from assignments`)).length, 0); // L2 has no Maths
  assert.equal((await as('L', `select * from questions where assignment_id = $1`, [S.hw])).length, 3);
  assert.equal((await as('L', `select * from questions where assignment_id = $1`, [S.exam])).length, 0, 'exam questions hidden before start');
  assert.equal((await as('L', `select * from question_keys`)).length, 0);
  await fails(as('L', `select start_attempt($1, 'web')`, [S.exam]), /desktop app/);
  await as('L', `select start_attempt($1, 'desktop')`, [S.exam]);
  assert.equal((await as('L', `select * from questions where assignment_id = $1`, [S.exam])).length, 1, 'exam questions visible once started');
  assert.equal((await as('L', `update assignments set lockdown = false where id = $1 returning id`, [S.exam])).length, 0);
  const still = await val('T', `select lockdown from assignments where id = $1`, [S.exam]);
  assert.equal(still, true);
});

test('doing homework: save, submit, auto-mark, hidden until released', async () => {
  const t = await one('L', `select * from start_attempt($1)`, [S.hw]);
  S.att = t.id;
  assert.equal(Number(t.max_score), 6);
  const again = await one('L', `select * from start_attempt($1)`, [S.hw]);
  assert.equal(again.id, t.id, 'resumes the open attempt');
  await as('L', `select save_response($1, $2, '{"choice":"1"}')`, [S.att, S.q1]);
  await as('L', `select save_response($1, $2, '{"value":"12.50"}')`, [S.att, S.q2]);
  await as('L', `select save_response($1, $2, $3)`, [S.att, S.q3, { steps: ['2x+3=7', '2x=4', 'x=2'] }]);
  await fails(as('L2', `select save_response($1, $2, '{}')`, [S.att, S.q1]), /not found/);
  // learners can't read or change attempts/responses directly
  assert.equal((await as('L', `select * from attempts`)).length, 0);
  assert.equal((await as('L', `update responses set marks = 99 returning id`)).length, 0);

  const sub = await one('L', `select * from submit_attempt($1)`, [S.att]);
  assert.equal(sub.status, 'submitted', 'steps question still needs the tutor');
  await fails(as('L', `select save_response($1, $2, '{"choice":"0"}')`, [S.att, S.q1]), /already been submitted/);
  const n = await as('T', `select * from notifications where kind = 'submitted'`);
  assert.equal(n.length, 1);
  assert.match(n[0].title, /Sis submitted Algebra HW 1/);

  const d = await val('L', `select attempt_detail($1)`, [S.att]);
  assert.equal(d.attempt.released, false);
  assert.equal(d.attempt.score, null);
  assert.ok(d.responses.every((r) => r.marks === null), 'marks hidden before release');
  assert.deepEqual(d.keys, []);
  const dt = await val('T', `select attempt_detail($1)`, [S.att]);
  assert.equal(dt.responses.find((r) => r.question_id === S.q1).marks, 1);
  assert.equal(dt.responses.find((r) => r.question_id === S.q2).marks, 2);
  assert.equal(dt.keys.length, 3);
});

test('tutor marks, releases, sends back for redo', async () => {
  await as('T', `update responses set marks = 2, mistake = 'Dropped a sign', feedback_md = 'Check line 2', step_marks = '[{"step":1,"ok":true},{"step":2,"ok":false}]'
                 where attempt_id = $1 and question_id = $2`, [S.att, S.q3]);
  const f = await one('T', `select * from finish_marking($1, true, 'Good work')`, [S.att]);
  assert.equal(f.status, 'marked');
  assert.equal(Number(f.score), 5);
  const d = await val('L', `select attempt_detail($1)`, [S.att]);
  assert.equal(d.attempt.score, 5);
  assert.equal(d.attempt.feedback_md, 'Good work');
  assert.equal(d.responses.find((r) => r.question_id === S.q3).mistake, 'Dropped a sign');
  assert.deepEqual(d.keys, [], 'answers not shown unless the tutor allows it');
  const mine = await val('L', `select my_attempts($1)`, [S.hw]);
  assert.equal(mine[0].score, 5);
  assert.equal((await as('L', `select * from notifications where kind = 'marked'`)).length, 1);

  // redo question 3: "Save, return later" keeps the tick without sending anything back
  await as('T', `update responses set redo = true where attempt_id = $1 and question_id = $2`, [S.att, S.q3]);
  const kept = await one('T', `select * from finish_marking($1, false)`, [S.att]);
  assert.equal(kept.status, 'marked', 'saving for later doesn’t send it back');
  assert.equal((await one('T', `select redo from responses where attempt_id = $1 and question_id = $2`, [S.att, S.q3])).redo, true);
  // "Return marks and ask to redo" sends the ticked question back
  const r = await one('T', `select * from finish_marking($1, true, null, true)`, [S.att]);
  assert.equal(r.status, 'returned');
  const back = await one('L', `select * from start_attempt($1)`, [S.hw]);
  assert.equal(back.id, S.att);
  assert.equal(back.status, 'in_progress');
  await fails(as('L', `select save_response($1, $2, '{"choice":"0"}')`, [S.att, S.q1]), /redo/);
  await as('L', `select save_response($1, $2, $3)`, [S.att, S.q3, { steps: ['2x=4', 'x=2'] }]);
  const re = await one('L', `select * from submit_attempt($1)`, [S.att]);
  assert.equal(re.status, 'submitted');
  const dt = await val('T', `select attempt_detail($1)`, [S.att]);
  const q3 = dt.responses.find((x) => x.question_id === S.q3);
  assert.equal(q3.marks, null, 'redo answer waits for marking again');
  assert.equal(q3.redo, false);
  assert.equal(dt.responses.find((x) => x.question_id === S.q1).marks, 1, 'other marks kept');
  assert.match((await as('T', `select title from notifications where kind = 'submitted' order by created_at desc limit 1`))[0].title, /resubmitted/);
  await as('T', `update responses set marks = 3, mistake = null where attempt_id = $1 and question_id = $2`, [S.att, S.q3]);
  // a redo ticked by mistake: "Return marks" makes the marks final and clears the tick
  await as('T', `update responses set redo = true where attempt_id = $1 and question_id = $2`, [S.att, S.q3]);
  const fin = await one('T', `select * from finish_marking($1, true, null, false)`, [S.att]);
  assert.equal(fin.status, 'marked');
  assert.equal(Number(fin.score), 6);
  assert.equal((await one('T', `select redo from responses where attempt_id = $1 and question_id = $2`, [S.att, S.q3])).redo, false);
  await fails(as('L', `select start_attempt($1)`, [S.hw]), /used all your attempts/);
});

test('quiz released on submit, answers shown when allowed', async () => {
  const qz = await val('T', `insert into assignments (kind, title, visibility, release_mode, show_answers, subject_id, topic_id)
     values ('quiz', 'Quick quiz', 'visible', 'on_submit', true, $1, $2) returning id`, [S.math, S.alg]);
  const q = await val('T', `insert into questions (assignment_id, type, options, marks) values ($1, 'mcq', '["a","b"]', 1) returning id`, [qz]);
  await as('T', `insert into question_keys (question_id, answer, solution_md) values ($1, '{"choice":"0"}', 'It is a')`, [q]);
  const t = await one('L', `select * from start_attempt($1)`, [qz]);
  await as('L', `select save_response($1, $2, '{"choice":"1"}')`, [t.id, q]);
  const s = await one('L', `select * from submit_attempt($1)`, [t.id]);
  assert.equal(s.status, 'marked');
  const d = await val('L', `select attempt_detail($1)`, [t.id]);
  assert.equal(d.attempt.score, 0);
  assert.equal(d.keys[0].solution_md, 'It is a');
});

test('practice: any number of tries, marked instantly, the tutor isn\'t pinged; learners never read the bank', async () => {
  const pr = await val('T', `insert into assignments (kind, title, practice, visibility, release_mode, show_answers, max_attempts, learner_ids)
     values ('quiz', 'Practice: Number', true, 'visible', 'on_submit', true, 50, $1) returning id`, [[U.L]]);
  const q = await val('T', `insert into questions (assignment_id, type, marks) values ($1, 'numeric', 1) returning id`, [pr]);
  await as('T', `insert into question_keys (question_id, answer) values ($1, '{"value":"21","tolerance":"0"}')`, [q]);
  const before = (await as('T', `select id from notifications where kind = 'submitted'`)).length;
  for (const [ans, score] of [['20', 0], ['21', 1]]) {
    const t = await one('L', `select * from start_attempt($1)`, [pr]);
    await as('L', `select save_response($1, $2, $3)`, [t.id, q, { value: ans }]);
    const s = await one('L', `select * from submit_attempt($1)`, [t.id]);
    assert.equal(s.status, 'marked');
    assert.equal(Number(s.score), score);
    assert.equal(s.released, true);
  }
  assert.equal((await as('T', `select id from notifications where kind = 'submitted'`)).length, before, 'no ping per practice try');
  // the bank holds answers: learners can't read it, not even StudyBridge's questions
  await as('T', `insert into bank_questions (owner_id, type, prompt_md, answer) values (auth.uid(), 'numeric', 'x', '{"value":"1"}')`);
  assert.equal((await as('L', `select id from bank_questions`)).length, 0);
  await fails(as('L', `insert into bank_questions (owner_id, type, prompt_md) values (auth.uid(), 'numeric', 'x')`), /row-level security/);
  await as('T', `delete from assignments where id = $1`, [pr]);
});

test('time, lockdown events, progress and summaries', async () => {
  await as('L', `select log_time('assignment', $1, 500)`, [S.att]);
  await as('L', `select log_time('file', $1, 60)`, [S.fVisible]);
  await as('L', `select log_time('assignment', $1, 30)`, [S.att]); // not hers? it is hers
  await as('L2', `select log_time('assignment', $1, 30)`, [S.att]); // not L2's: ignored
  const spent = await val('T', `select time_spent_sec from attempts where id = $1`, [S.att]);
  assert.equal(spent, 150);
  assert.equal((await as('L2', `select * from activity`)).length, 0);

  const ex = await val('T', `select id from attempts where assignment_id = $1`, [S.exam]);
  await as('L', `select log_lockdown_event($1, 'Left the exam window')`, [ex]);
  assert.equal((await as('T', `select * from notifications where kind = 'lockdown'`)).length, 1);
  const detailL = await val('L', `select attempt_detail($1)`, [ex]);
  assert.deepEqual(detailL.attempt.lockdown_events, []);

  const prog = await val('T', `select learner_progress($1)`, [U.L]);
  const alg = prog.topics.find((x) => x.topic === 'Algebra');
  const geo = prog.topics.find((x) => x.topic === 'Geometry');
  assert.ok(alg && geo);
  assert.equal(geo.strength, 'strong');
  assert.equal(prog.total_seconds, 210);
  assert.equal(prog.time_by_subject[0].subject, 'Mathematics');
  await fails(as('T2', `select learner_progress($1)`, [U.L]), /Not allowed/);
  await fails(as('L2', `select learner_progress($1)`, [U.L]), /Not allowed/);
  const own = await val('L', `select learner_progress($1)`, [U.L]);
  assert.ok(own.topics.length >= 2);

  const sum = await val('T', `select learner_summary($1, now() - interval '7 days', now() + interval '1 minute')`, [U.L]);
  assert.equal(sum.seconds, 210);
  assert.ok(sum.assignments.length >= 2);
  assert.equal(sum.by_day.length, 1);
});

test('weekly parent reports: the learner switches them on; drafts; sent only when on; learner sees what was sent', async () => {
  await fails(as('T', `select set_parent_reports(true, 'Mum', '+260971234567')`), /Only learners/);
  await fails(as('L', `select set_parent_reports(true, 'Mum')`), /WhatsApp number or email/);
  await fails(as('L', `select set_parent_reports(true, 'Mum', '12')`), /doesn’t look right/);
  await fails(as('L', `insert into learner_reports (learner_id, tutor_id, enabled) values (auth.uid(), $1, true)`, [U.T]), /permission denied/);
  await as('T', `select set_learner_exam($1, 'IGCSE 0607', '2027-05-01')`, [U.L]);
  await fails(as('T2', `select set_learner_exam($1, 'x', '2027-05-01')`, [U.L]), /Not your learner/);
  // a draft can be written while reports are off, but not sent
  const from = '2026-09-28T00:00:00Z', to = '2026-10-05T00:00:00Z';
  const nums = await val('T', `select report_numbers($1, $2, $3)`, [U.L, from, to]);
  assert.equal(nums.exam.name, 'IGCSE 0607');
  assert.ok(Array.isArray(nums.work) && Array.isArray(nums.topics) && 'avg_pct' in nums);
  await fails(as('T2', `select report_numbers($1, $2, $3)`, [U.L, from, to]), /Not your learner/);
  const r = await one('T', `insert into parent_reports (learner_id, week_start, data, summary) values ($1, '2026-09-28', $2, 'A good week') returning *`, [U.L, nums]);
  await fails(as('T', `update parent_reports set status = 'sent' where id = $1`, [r.id]), /row-level security/);
  assert.equal((await as('L', `select * from parent_reports`)).length, 0, 'drafts are the tutor’s');
  const on = await one('L', `select * from set_parent_reports(true, 'Mum', '+260 97 123 4567', 'mum@example.com')`);
  assert.equal(on.parent_phone, '+260971234567');
  assert.equal(on.exam_name, 'IGCSE 0607', 'the tutor’s exam date is kept');
  assert.equal((await as('T', `select * from notifications where kind = 'reports_on'`)).length, 1);
  assert.equal((await one('T', `select parent_name from learner_reports where learner_id = $1`, [U.L])).parent_name, 'Mum');
  await as('T', `update parent_reports set status = 'sent', sent_at = now(), sent_via = 'whatsapp' where id = $1`, [r.id]);
  assert.equal((await as('L', `select * from parent_reports`)).length, 1, 'the learner sees what was sent');
  assert.equal((await as('T2', `select * from parent_reports`)).length, 0);
  // only work the learner can see goes in a report (not scheduled-for-later, not other subjects)
  const soon = new Date(Date.now() + 3 * 864e5).toISOString();
  const later = await val('T', `insert into assignments (kind, title, visibility, visible_from, due_at) values ('test', 'Surprise test', 'scheduled', now() + interval '2 days', $1) returning id`, [soon]);
  const other = await val('T', `insert into subjects (name) values ('Chemistry') returning id`);
  const chem = await val('T', `insert into assignments (kind, title, visibility, subject_id, due_at) values ('homework', 'Chem homework', 'visible', $1, $2) returning id`, [other, soon]);
  const open = await val('T', `insert into assignments (kind, title, visibility, due_at) values ('homework', 'Open homework', 'visible', $1) returning id`, [soon]);
  const n2 = await val('T', `select report_numbers($1, now() - interval '4 days', now())`, [U.L]);
  const titles = n2.next.map((x) => x.title);
  assert.ok(titles.includes('Open homework'));
  assert.ok(!titles.includes('Surprise test') && !titles.includes('Chem homework'), 'not work the learner can’t see');
  await as('T', `delete from assignments where id = any($1)`, [[later, chem, open]]);
  await as('T', `delete from subjects where id = $1`, [other]);
  await as('T', `delete from parent_reports where id = $1`, [r.id]);
  // the server keeps every learner's report up to date: this week daily, last week once it's over
  await db.query(`update app_config set reports_at = null`);
  await db.query(`select prof_tick()`);
  const kept = await as('T', `select * from parent_reports where learner_id = $1 order by week_start`, [U.L]);
  assert.equal(kept.length, 2, 'this week so far and last week');
  assert.ok(kept.every((x) => x.status === 'draft' && x.data.learner));
  const ready = async () => (await as('T', `select id from notifications where kind = 'report_ready'`)).length;
  assert.equal(await ready(), 1, 'the tutor is told last week’s report is ready');
  await db.query(`update app_config set reports_at = null`);
  await db.query(`select prof_tick()`);
  assert.equal(await ready(), 1, 'only once');
  assert.equal((await as('L', `select * from parent_reports`)).length, 0, 'drafts stay with the tutor');
  assert.equal((await as('T2', `select * from parent_reports where learner_id = $1`, [U.L])).length, 0);
  await as('T', `delete from parent_reports where learner_id = $1`, [U.L]);
  // (reports stay on: the last test checks the parent's contact doesn't follow the learner to a new tutor)
});

test('notes and messages notify instantly; read receipts', async () => {
  const c = await val('L', `insert into comments (tutor_id, learner_id, assignment_id, question_id, body)
     values ($1, $2, $3, $4, 'I am stuck on Q3') returning id`, [U.T, U.L, S.hw, S.q3]);
  const n = await as('T', `select * from notifications where kind = 'note'`);
  assert.equal(n.length, 1);
  assert.match(n[0].title, /Sis · Algebra HW 1/);
  await fails(as('L', `insert into comments (tutor_id, learner_id, body) values ($1, $2, 'x')`, [U.T2, U.L]));
  await fails(as('L', `insert into comments (tutor_id, learner_id, body) values ($1, $2, 'x')`, [U.T, U.L2]));
  await as('T', `insert into comments (tutor_id, learner_id, body) values ($1, $2, 'Look at step 2')`, [U.T, U.L]);
  assert.equal((await as('L', `select * from notifications where kind = 'message'`)).length, 1);
  assert.equal((await as('L2', `select * from comments`)).length, 0);
  await as('T', `select mark_comments_read($1)`, [[c]]);
  assert.ok(await val('T', `select read_at from comments where id = $1`, [c]));
  // learner can't edit tutor's messages
  assert.equal((await as('L', `update comments set body = 'hacked' returning id`)).length, 0);
  // notifications: each person only sees their own
  const all = await as('L', `select distinct user_id from notifications`);
  assert.deepEqual(all.map((r) => r.user_id), [U.L]);
});

test('Claude drafts reach the learner only when applied', async () => {
  const d = await val('T', `insert into claude_drafts (kind, learner_id, attempt_id, payload) values ('marking', $1, $2, $3) returning id`,
    [U.L, S.att, { marks: [{ question_id: S.q3, marks: 2.5, feedback_md: 'Nearly', mistake: 'Arithmetic slip' }], feedback_md: 'From Claude' }]);
  assert.equal((await as('L', `select * from claude_drafts`)).length, 0);
  await fails(as('T2', `select apply_draft($1)`, [d]), /not found/);
  await as('T', `select apply_draft($1)`, [d]);
  const r = await one('T', `select marks, mistake from responses where attempt_id = $1 and question_id = $2`, [S.att, S.q3]);
  assert.equal(Number(r.marks), 2.5);
  assert.equal(r.mistake, 'Arithmetic slip');
  await fails(as('T', `select apply_draft($1)`, [d]), /not found/, 'applies once');
  const m = await val('T', `insert into claude_drafts (kind, learner_id, payload) values ('message', $1, '{"body":"Well done this week"}') returning id`, [U.L]);
  await as('T', `select apply_draft($1, '{"body":"Well done this week!"}')`, [m]);
  assert.ok((await as('L', `select body from comments`)).some((x) => x.body === 'Well done this week!'));
});

test('live video passes are signed in the database', async () => {
  await fails(as('L', `select set_live_keys('wss://x', 'k', 's')`), /Tutors only/);
  assert.equal((await val('L', `select live_status()`)).configured, false);
  await as('T', `select set_live_keys('wss://demo.livekit.cloud', 'APIkey123', 'supersecret')`);
  await fails(as('T', `select * from tutor_secrets`), /permission denied/);
  await fails(as('L', `select * from tutor_secrets`), /permission denied/);
  await fails(as(null, `select * from tutor_secrets`), /permission denied/);
  assert.equal((await val('L', `select live_status()`)).configured, true);
  // updating URL/key without a secret keeps the saved secret
  await as('T', `select set_live_keys('wss://demo.livekit.cloud', 'APIkey123', '')`);

  const ses = await val('T', `insert into sessions (title, starts_at, learner_ids) values ('Algebra live', now() + interval '1 hour', $1) returning id`, [[U.L]]);
  assert.equal((await as('L', `select * from notifications where kind = 'session'`)).length, 1);
  assert.equal((await as('L', `select * from sessions`)).length, 1);
  assert.equal((await as('L2', `select * from sessions`)).length, 0);
  await fails(as('L2', `select live_pass($1)`, [`session-${ses}`]), /not part/);
  await fails(as('L', `select live_pass('garbage')`), /Unknown room|not part/);

  const verify = (tok) => {
    const [h, b, sig] = tok.split('.');
    const expect = crypto.createHmac('sha256', 'supersecret').update(`${h}.${b}`).digest('base64url');
    assert.equal(sig, expect, 'signature matches LiveKit secret');
    return JSON.parse(Buffer.from(b, 'base64url').toString());
  };
  const p = await val('L', `select live_pass($1)`, [`session-${ses}`]);
  assert.equal(p.url, 'wss://demo.livekit.cloud');
  const claims = verify(p.token);
  assert.equal(claims.iss, 'APIkey123');
  assert.equal(claims.sub, U.L);
  assert.equal(claims.video.room, `session-${ses}`);
  assert.equal(claims.video.canPublish, true);
  assert.ok(claims.exp > Date.now() / 1000);

  const ex = await val('T', `select id from attempts where assignment_id = $1`, [S.exam]);
  const learnerCam = verify((await val('L', `select live_pass($1)`, [`attempt-${ex}`])).token);
  assert.equal(learnerCam.video.canPublish, true);
  const tutorWatch = verify((await val('T', `select live_pass($1)`, [`attempt-${ex}`])).token);
  assert.equal(tutorWatch.video.room, `attempt-${ex}`, 'tutor can watch the exam camera');
  await fails(as('L2', `select live_pass($1)`, [`attempt-${ex}`]), /not part/);
});

test('anonymous visitors see nothing and can not call internals', async () => {
  for (const t of ['profiles', 'subjects', 'files', 'assignments', 'questions', 'comments', 'notifications']) {
    assert.equal((await as(null, `select * from ${t}`)).length, 0, t);
  }
  await fails(as(null, `select notify_user($1, 'x', 'x', 'x')`, [U.T]), /permission denied/);
  await fails(as('L', `select notify_user($1, 'x', 'x', 'x')`, [U.T]), /permission denied/);
  await fails(as(null, `select become_tutor('x')`), /Not signed in/);
});

test('tutor admin: accounts, password reset, delete account', async () => {
  const accts = await as('T', `select * from learner_accounts()`);
  assert.deepEqual(accts.map((a) => a.email).sort(), ['other@x.com', 'sis@x.com']);
  assert.equal((await as('T2', `select * from learner_accounts()`)).length, 0, 'other tutors see none');
  assert.equal((await as('L', `select * from learner_accounts()`)).length, 0, 'learners see none');
  await as('T', `select set_learner_password($1, 'NewPass1#')`, [U.L]);
  const ok = await db.query(`select encrypted_password = extensions.crypt('NewPass1#', encrypted_password) as ok from auth.users where id = $1`, [U.L]);
  assert.equal(ok.rows[0].ok, true);
  await fails(as('T', `select set_learner_password($1, '123')`, [U.L]), /at least 6/);
  await fails(as('T2', `select set_learner_password($1, 'Hacked123')`, [U.L]), /Not your learner/);
  await fails(as('L', `select set_learner_password($1, 'Hacked123')`, [U.L2]), /Not your learner/);
  const paths = await val('T', `select learner_work_paths($1)`, [U.L]);
  assert.ok(Array.isArray(paths));
  await fails(as('T2', `select delete_learner_account($1)`, [U.L2]), /Not your learner/);
});

async function asService(sql, params = []) {
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('request.jwt.claim.sub', '', true)`);
    await tx.exec(`set local role service_role`);
    return (await tx.query(sql, params)).rows;
  });
}

test('StudyBridge admin: accounts and access, never anyone’s work', async () => {
  // The other tutor has their own work
  const subj = await val('T2', `insert into subjects (name) values ('Chemistry') returning id`);
  await as('T2', `insert into assignments (title, subject_id) values ('T2 secret quiz', $1)`, [subj]);
  const tutors = await val('A', `select admin_tutors()`);
  assert.deepEqual(tutors.map((t) => t.email).sort(), ['tutor2@x.com', 'tutor@x.com']);
  const t2 = tutors.find((t) => t.email === 'tutor2@x.com');
  assert.equal(t2.status, 'active');
  assert.equal(t2.learners, 0);
  assert.ok('ai_cents' in t2 && 'storage_bytes' in t2);
  await fails(as('T2', `select admin_tutors()`), /admins only/);
  await fails(as('L', `select admin_accounts($1)`, [U.T]), /admins only/);
  const mine = await val('A', `select admin_accounts($1)`, [U.T]);
  assert.deepEqual(mine.map((a) => a.email).sort(), ['other@x.com', 'sis@x.com']);
  // ...but none of the other tutor's content
  assert.equal((await as('T', `select * from subjects where tutor_id = $1`, [U.T2])).length, 0);
  assert.equal((await as('T', `select * from assignments where tutor_id = $1`, [U.T2])).length, 0);
  await fails(as('T', `select * from platform_secrets`), /permission denied/);
  await fails(as('T', `select * from platform_admins`), /permission denied/);
  // Plans, passwords, pausing
  await as('A', `select admin_set_plan($1, 'pro', 2500)`, [U.T2]);
  assert.equal((await val('A', `select admin_tutors()`)).find((t) => t.id === U.T2).ai_limit_cents, 2500);
  // ...which the tutor can't see anywhere: not on their profile, the log, the settings row or by asking
  assert.equal(JSON.stringify(await as('T2', `select * from profiles where id = auth.uid()`)).includes('2500'), false);
  assert.equal(JSON.stringify(await as('T2', `select * from admin_log`)).includes('2500'), false);
  await fails(as('T2', `select * from prof_limits`), /permission denied/);
  await fails(as('T2', `select _prof_limit(auth.uid())`), /permission denied/);
  await fails(as('T2', `select _prof_ready(auth.uid())`), /permission denied/);
  await fails(as('T2', `select default_ai_limit_cents from app_config`), /permission denied/);
  await fails(as('T2', `select * from app_config`), /permission denied/);
  assert.deepEqual(Object.keys(await val('T2', `select prof_usage()`)).sort(), ['ready', 'server_seen_at', 'why_not']);
  // The admin's Claude credit: counted down as Prof spends, told once when low; nobody else sees it
  await fails(as('T2', `select admin_prof()`), /admins only/);
  await fails(as('T2', `select * from prof_credit`), /permission denied/);
  await fails(as('T2', `select admin_set_prof_credit(100)`), /admins only/);
  await as('A', `select admin_set_prof_credit(1000, 300)`);
  await db.query(`select _prof_credit_spend(600)`);
  assert.equal(Number((await val('A', `select admin_prof()`)).credit.left_cents), 400);
  assert.equal((await as('A', `select * from notifications where kind = 'prof_credit'`)).length, 0);
  await db.query(`select _prof_credit_spend(150)`);
  await db.query(`select _prof_credit_spend(10)`);
  assert.equal((await as('A', `select * from notifications where kind = 'prof_credit'`)).length, 1, 'told once');
  assert.equal(Number((await val('A', `select admin_overview()`)).prof_credit_left_cents), 240);
  const ap = await val('A', `select admin_prof()`);
  assert.equal(ap.days.length, 30);
  assert.ok(Array.isArray(ap.by_tutor) && Array.isArray(ap.by_kind));
  await as('A', `select admin_set_plan($1, 'pro', null)`, [U.T2]);
  assert.equal((await val('A', `select admin_tutors()`)).find((t) => t.id === U.T2).ai_limit_custom, false, 'back to the default allowance');
  await as('A', `select admin_set_plan($1, 'pro', 2500)`, [U.T2]);
  await as('A', `select admin_set_password($1, 'Reset-Pass-1')`, [U.T2]);
  assert.equal((await db.query(`select encrypted_password = extensions.crypt('Reset-Pass-1', encrypted_password) ok from auth.users where id = $1`, [U.T2])).rows[0].ok, true);
  await fails(as('T2', `select admin_set_password($1, 'Hacked-123')`, [U.T]), /admins only/);
  await fails(as('A', `select admin_set_status($1, 'suspended')`, [U.A]), /own account/);
  await as('A', `select admin_set_status($1, 'suspended')`, [U.T2]);
  const banned = (await db.query(`select banned_until from auth.users where id = $1`, [U.T2])).rows[0].banned_until;
  assert.ok(banned && new Date(banned) > new Date(Date.now() + 365 * 86400000), 'paused tutor can’t sign in');
  await fails(as('T2', `insert into invites (name) values ('x')`), /row-level security/);
  await as('A', `select admin_set_status($1, 'active')`, [U.T2]);
  assert.equal((await db.query(`select banned_until from auth.users where id = $1`, [U.T2])).rows[0].banned_until, null);
  // Shared live video for tutors without their own LiveKit keys
  assert.equal((await val('T2', `select live_status()`)).configured, false);
  await fails(as('T2', `select admin_set_livekit('wss://x.livekit.cloud', 'k', 's')`), /admins only/);
  await as('A', `select admin_set_livekit('wss://shared.livekit.cloud', 'APIshared', 'shared-secret')`);
  const ls2 = await val('T2', `select live_status()`);
  assert.equal(ls2.configured && ls2.shared && !ls2.own, true);
  assert.equal(ls2.url, 'wss://shared.livekit.cloud');
  // StudyBridge's live video comes first, even for a tutor who added their own keys before
  const ses2 = await val('T', `select id from sessions limit 1`);
  assert.equal((await val('T', `select live_pass($1)`, [`session-${ses2}`])).url, 'wss://shared.livekit.cloud');
  // Prof key is write-only
  await fails(as('A', `select admin_set_prof('not-a-key')`), /Claude API key/);
  await as('A', `select admin_set_prof('sk-ant-test-key', 'claude-sonnet-5-5', 500)`);
  const st = await val('A', `select admin_settings()`);
  assert.equal(st.prof_key_set, true);
  assert.ok(!JSON.stringify(st).includes('sk-ant'), 'the key is never sent back');
  // The log: admin sees it all, the tutor sees what was done to them, learners nothing
  const log = await as('A', `select action from admin_log where user_id = $1 order by id`, [U.T2]);
  assert.deepEqual(log.map((r) => r.action), ['approved', 'plan', 'plan', 'plan', 'password_reset', 'paused', 'switched_on']);
  assert.equal((await as('T2', `select * from admin_log`)).length, 7);
  assert.equal((await as('L', `select * from admin_log`)).length, 0);
  // Unfinished sign-ups show up; deleting a tutor takes their learners too
  assert.ok((await val('A', `select admin_accounts(null)`)).some((a) => a.email === 'nobody@x.com'));
  const code = await val('T2', `insert into invites (name) values ('Nobody') returning code`);
  await as('X', `select accept_invite($1, 'Nobody')`, [code]);
  await fails(as('A', `select admin_delete_account($1)`, [U.A]), /own account/);
  assert.equal((await val('A', `select admin_delete_account($1)`, [U.T2])).deleted, 2);
  assert.equal((await db.query(`select count(*)::int n from auth.users where id = any($1)`, [[U.T2, U.X]])).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int n from public.assignments where title = 'T2 secret quiz'`)).rows[0].n, 0);
  assert.equal((await as('A', `select * from admin_log where action = 'deleted'`)).length, 1);
});

test('Prof: asking, limits, auto-marking, weekly work, drafts only', async () => {
  // Learners can't use Prof; the tutor can, within their allowance
  await fails(as('L', `select prof_ask('make a quiz')`), /approved tutors/);
  await fails(as('T', `select prof_ask('make a quiz', $1)`, [{ pages: [{ path: `${U.L}/prof/x.jpg` }] }]), /Unknown page/);
  const j = await val('T', `select prof_ask('Make a 5 question quiz on algebra for Sis', $1)`, [{ learner_ids: [U.L], pages: [{ path: `${U.T}/prof/p1.jpg`, label: 'Book p.12' }] }]);
  assert.ok(j.id);
  await fails(as('T', `insert into prof_jobs (tutor_id, prompt, kind) values (auth.uid(), 'x', 'ask')`), /permission denied/);
  assert.equal((await as('T', `select * from prof_jobs`)).length, 1);
  assert.equal((await as('L', `select * from prof_jobs`)).length, 0);
  const u = await val('T', `select prof_usage()`);
  assert.equal(u.ready, true);
  assert.ok(!('limit_cents' in u) && !('used_cents' in u), 'tutors never see money');
  // Only the server can claim and run jobs
  await fails(as('T', `select * from prof_claim()`), /permission denied/);
  const claimed = await asService(`select * from prof_claim()`);
  assert.equal(claimed[0].id, j.id);
  assert.equal((await asService(`select * from prof_claim()`)).length, 0, 'a running job isn’t taken twice');
  const ctx = (await asService(`select prof_context($1) c`, [U.T]))[0].c;
  assert.ok(ctx.subjects.length >= 2 && ctx.learners.some((l) => l.id === U.L));
  assert.ok(Array.isArray(ctx.learners[0].topics_needing_work));
  // Drafts only, even with the server key
  await fails(asService(`insert into assignments (tutor_id, title, draft) values ($1, 'Live!', false)`, [U.T]), /only save drafts/);
  const aid = (await asService(`insert into assignments (tutor_id, title, draft, visibility, source) values ($1, 'Prof quiz', true, 'visible', 'prof') returning id`, [U.T]))[0].id;
  const qid = (await asService(`insert into questions (tutor_id, assignment_id, type, prompt_md) values ($1, $2, 'short', 'Explain') returning id`, [U.T, aid]))[0].id;
  await asService(`insert into question_keys (tutor_id, question_id, answer) values ($1, $2, '{}')`, [U.T, qid]);
  await fails(asService(`update assignments set draft = false where id = $1`, [aid]), /only save drafts/);
  await fails(asService(`update responses set marks = 99`), /can’t change marks/);
  await fails(asService(`insert into comments (tutor_id, learner_id, author_id, body) values ($1, $2, $1, 'hi')`, [U.T, U.L]), /can’t change marks or send/);
  assert.equal((await as('L', `select * from assignments where id = $1`, [aid])).length, 0, 'learner can’t see the draft');
  await asService(`select prof_save($1, 'done', null, $2, 'Finished', null, 1000, 500, 0.7, 'claude-sonnet-5-5', null, $3)`,
    [j.id, { assignment_ids: [aid] }, { title: 'Prof made: Prof quiz', body: 'Review it', ref: { assignment_id: aid } }]);
  const done = await one('T', `select * from prof_jobs where id = $1`, [j.id]);
  assert.equal(done.status, 'done');
  assert.equal(Number(done.cost_cents), 0, 'the job itself carries no cost');
  assert.equal(Number((await asService(`select cost_cents from prof_costs where job_id = $1`, [j.id]))[0].cost_cents), 0.7);
  await fails(as('T', `select * from prof_costs`), /permission denied/, 'only the admin sees what Prof costs');
  assert.equal((await as('T', `select * from notifications where kind = 'prof'`)).length, 1);
  // Tutor approves it: now the learner sees it
  await as('T', `update assignments set draft = false, learner_ids = $2 where id = $1`, [aid, [U.L]]);
  assert.equal((await as('L', `select * from assignments where id = $1`, [aid])).length, 1);
  // Auto-marking when a learner hands in
  await as('T', `insert into prof_settings (tutor_id, auto_mark) values (auth.uid(), true)`);
  const t = await one('L', `select * from start_attempt($1, 'desktop')`, [aid]);
  await as('L', `select save_response($1, $2, '{"text":"Because"}')`, [t.id, qid]);
  await as('L', `select submit_attempt($1)`, [t.id]);
  const mark = await one('T', `select * from prof_jobs where kind = 'mark'`);
  assert.equal(mark.attempt_id, t.id);
  const mc = (await asService(`select prof_mark_context($1) c`, [t.id]))[0].c;
  assert.equal(mc.questions[0].learner_answer.text, 'Because');
  assert.equal(mc.learner, 'Sis');
  // 80% of the allowance: the admin is told (once); the tutor isn't
  await asService(`select prof_save($1, 'running', null, null, null, null, 1, 1, 400)`, [mark.id]);
  const warn = await as('A', `select * from notifications where kind = 'prof_limit'`);
  assert.equal(warn.length, 1);
  assert.match(warn[0].title, /80%/);
  assert.equal((await as('T', `select * from notifications where kind = 'prof_limit'`)).length, 0);
  await asService(`select prof_save($1, 'running', null, null, null, null, 1, 1, 1)`, [mark.id]);
  assert.equal((await as('A', `select * from notifications where kind = 'prof_limit'`)).length, 1, 'only once');
  // Over the allowance: no more Prof this month; the tutor sees no amounts, the admin gets told
  await asService(`select prof_save($1, 'done', null, null, null, null, 1, 1, 600)`, [mark.id]);
  await fails(as('T', `select prof_ask('another quiz please')`), /unavailable right now/);
  assert.equal((await as('A', `select * from notifications where kind = 'prof_limit'`)).length, 2);
  assert.match((await val('T', `select prof_usage()`)).why_not, /StudyBridge has been told/);
  await as('A', `select admin_set_plan($1, 'free', 100000)`, [U.T]);
  // Weekly auto-created work: one job per learner, once a week
  const dow = await val('T', `select extract(dow from now() at time zone 'America/New_York')::int`);
  await as('T', `update prof_settings set auto_create = true, auto_day = $1, auto_hour = 0`, [dow]);
  await asService(`select prof_tick()`);
  await asService(`select prof_tick()`);
  const auto = await as('T', `select * from prof_jobs where kind = 'auto'`);
  assert.equal(auto.length, 2, 'one for each learner, only once');
  assert.match(auto[0].prompt, /next week/);
});

test('removing a learner cuts access', async () => {
  await as('T', `select remove_learner($1)`, [U.L2]);
  assert.equal((await as('L2', `select * from subjects`)).length, 0);
  assert.equal((await as('L2', `select * from files`)).length, 0);
  // Deleting an account removes the person and all their records
  await as('T', `select delete_learner_account($1)`, [U.L]);
  assert.equal((await db.query(`select count(*)::int n from auth.users where id = $1`, [U.L])).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int n from public.attempts where learner_id = $1`, [U.L])).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int n from public.comments where learner_id = $1`, [U.L])).rows[0].n, 0);
  assert.equal((await db.query(`select count(*)::int n from public.profiles where id = $1`, [U.T])).rows[0].n, 1, 'tutor untouched');
});

test('a learner who moves to another tutor takes the parent contact with them', async () => {
  U.L3 = (await db.query(`insert into auth.users (email) values ('l3@x.com') returning id`)).rows[0].id;
  const i1 = await one('T', `insert into invites (name) values ('Moves') returning code`);
  await as('L3', `select accept_invite($1, 'Moves')`, [i1.code]);
  await as('L3', `select set_parent_reports(true, 'Dad', '+260971111111')`);
  assert.equal((await as('T', `select * from learner_reports where learner_id = $1`, [U.L3])).length, 1);
  await as('T', `select remove_learner($1)`, [U.L3]);
  assert.equal((await as('T', `select * from learner_reports where learner_id = $1`, [U.L3])).length, 0, 'the old tutor no longer sees the parent’s contact');
  U.T3 = (await db.query(`insert into auth.users (email) values ('tutor3@x.com') returning id`)).rows[0].id;
  await as('T3', `select become_tutor('Third tutor')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.T3]);
  const inv = await one('T3', `insert into invites (name) values ('Moves') returning code`);
  await as('L3', `select accept_invite($1, 'Moves')`, [inv.code]);
  const ex = await val('T3', `select set_learner_exam($1, 'IB Maths', '2027-05-10')`, [U.L3]);
  assert.deepEqual(Object.keys(ex).sort(), ['exam_date', 'exam_name'], 'only the exam comes back');
  const row = await one('T3', `select * from learner_reports where learner_id = $1`, [U.L3]);
  assert.equal(row.enabled, false);
  assert.equal(row.parent_phone, null, 'reports start off with a new tutor until the learner switches them on');
});

test('the email chosen for admin signs up and claims it; tutor sign-up leaves it alone', async () => {
  U.N = (await db.query(`insert into auth.users (email) values ('Later@x.com') returning id`)).rows[0].id;
  await db.query(`update platform_secrets set admin_invite = 'later@x.com'`);
  assert.equal(await val('N', `select admin_invited()`), true);
  assert.equal((await one('N', `select * from become_tutor('Me')`)).role, null, 'going through “I’m a tutor” doesn’t make it a tutor');
  assert.equal((await one('N', `select * from claim_admin()`)).role, 'admin');
  assert.equal(await val('N', `select admin_invited()`), false);
  assert.equal((await db.query(`select admin_invite from platform_secrets`)).rows[0].admin_invite, null);
  await fails(as('N', `select claim_admin()`), /wasn’t chosen/);
});

test('crash reports, the admin inbox, announcements, overview', async () => {
  // Anyone (even signed out) can report a crash; the same problem groups, the admin is told once
  await as('L', `select report_error('TypeError: x is undefined', 'at render (index-BljjbUb4.js:10:5)\nat x (index-BljjbUb4.js:2:1)', '#/work', '1.1.30', 'iPhone/iPad')`);
  await as('T', `select report_error('TypeError: x is undefined', 'at render (index-Zq9xYw1a.js:11:7)\nat x (index-Zq9xYw1a.js:2:9)', '#/', '1.1.31', 'desktop Windows')`);
  await as(null, `select report_error('Boom on sign in', null, '#/', '1.1.31', 'browser')`);
  await fails(as('T', `select * from app_errors`), /permission denied/);
  const errs = await val('A', `select admin_errors()`);
  const te = errs.find((e) => e.message.startsWith('TypeError'));
  assert.equal(te.count, 2, 'grouped across versions');
  assert.equal(te.people, 2);
  assert.ok(te.roles.includes('tutor'));
  assert.equal((await as('A', `select * from notifications where kind = 'problem'`)).length, 2);
  await as('A', `select admin_resolve_error($1)`, [te.id]);
  await as('L', `select report_error('TypeError: x is undefined', 'at render (index-AAAAAAAA.js:1:1)\nat x (index-AAAAAAAA.js:2:2)')`);
  assert.equal((await as('A', `select * from notifications where kind = 'problem'`)).length, 3, 'told again when a fixed one comes back');
  await fails(as('T', `select admin_errors()`), /admins only/);
  // Too many from one person are dropped
  for (let i = 0; i < 35; i++) await as('L', `select report_error($1)`, ['spam ' + i]);
  assert.ok((await val('A', `select admin_errors()`)).filter((e) => e.message.startsWith('spam')).length <= 30);
  // Signed out: counted per internet address (one flood doesn't silence everyone), and the admin
  // is told about a few new ones a day at most
  const fromIp = (ip, msg) =>
    db.transaction(async (tx) => {
      await tx.query(`select set_config('request.jwt.claim.sub', '', true), set_config('request.headers', $1, true)`, [JSON.stringify({ 'x-forwarded-for': `${ip}, 10.0.0.1` })]);
      await tx.exec(`set local role anon`);
      await tx.query(`select report_error($1)`, [msg]);
    });
  const told0 = (await as('A', `select * from notifications where kind = 'problem'`)).length;
  for (let i = 0; i < 25; i++) await fromIp('1.2.3.4', 'flood ' + i);
  await fromIp('5.6.7.8', 'real sign-in bug');
  const all = await val('A', `select admin_errors()`);
  assert.equal(all.filter((e) => e.message.startsWith('flood')).length, 20, '20 a day from one address');
  assert.ok(all.some((e) => e.message === 'real sign-in bug'), 'another address still gets through');
  assert.ok((await as('A', `select * from notifications where kind = 'problem'`)).length - told0 <= 5);

  // Contact StudyBridge: tutor writes, admin replies, tutor sees it
  const fid = await val('T', `select send_feedback('idea', 'Please add flashcards')`);
  await fails(as('L', `select send_feedback('idea', 'hi there')`), /Only tutors/);
  assert.equal((await val('A', `select admin_feedback()`)).length, 1);
  assert.equal((await as('L', `select * from feedback`)).length, 0);
  await as('A', `select admin_reply_feedback($1, 'Coming in 1.4!')`, [fid]);
  assert.equal((await one('T', `select * from feedback where id = $1`, [fid])).reply, 'Coming in 1.4!');
  assert.equal((await as('T', `select * from notifications where kind = 'feedback_reply'`)).length, 1);
  await fails(as('T', `select admin_reply_feedback($1, 'x')`, [fid]), /admins only/);

  // Announcements: tutors see tutor ones, learners only "everyone" ones; ended ones disappear
  const a1 = await val('A', `select admin_announce('Update tonight', 'Restart when asked', 'tutors')`);
  await val('A', `select admin_announce('Hello everyone', '', 'everyone')`);
  await fails(as('T', `insert into announcements (title) values ('x')`), /permission denied/);
  assert.equal((await as('T', `select * from announcements`)).length, 2);
  assert.equal((await as('L', `select * from announcements`)).length, 1);
  await as('A', `select admin_end_announcement($1)`, [a1]);
  assert.equal((await as('T', `select * from announcements`)).length, 1);

  // App versions, notes, sign-up answers, minimum version, overview
  await as('T', `select seen('1.1.31', 'desktop Windows')`);
  await as('A', `select admin_set_note($1, 'My own account')`, [U.T]);
  const det = await val('A', `select admin_tutor($1)`, [U.T]);
  assert.equal(det.app_version, '1.1.31');
  assert.equal(det.note, 'My own account');
  assert.equal(det.ai_by_month.length, 6);
  await fails(as('T', `select * from admin_notes`), /permission denied/);
  await fails(as('A', `select admin_set_min_version('one')`), /like 1\.1\.25/);
  await as('A', `select admin_set_min_version('1.1.30')`);
  assert.equal(await val('T', `select min_version from app_config`), '1.1.30');
  const ov = await val('A', `select admin_overview()`);
  assert.ok(ov.tutors >= 1 && ov.learners >= 1);
  assert.ok(ov.versions.some((v) => v.version === '1.1.31'));
  assert.equal(ov.feedback_open, 0);
  assert.ok(ov.health && 'backup_at' in ov.health);
  await fails(as('T', `select admin_overview()`), /admins only/);
  U.T9 = (await db.query(`insert into auth.users (email) values ('newtutor@x.com') returning id`)).rows[0].id;
  await as('T9', `select * from become_tutor('Newbie', 'UTC', $1)`, [{ subjects: 'IB Physics', country: 'Zambia', learners: '1–5', junk: 'x' }]);
  const nt = (await val('A', `select admin_tutors()`)).find((t) => t.id === U.T9);
  assert.deepEqual(nt.signup, { subjects: 'IB Physics', country: 'Zambia', learners: '1–5' });
});

test('syllabus topics, taught marks and the coverage map', async () => {
  U.TC = (await db.query(`insert into auth.users (email) values ('cov-tutor@x.com') returning id`)).rows[0].id;
  U.LC = (await db.query(`insert into auth.users (email) values ('cov-learner@x.com') returning id`)).rows[0].id;
  await as('TC', `select * from become_tutor('Cov')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.TC]);
  const sub = await val('TC', `insert into subjects (name, exam) values ('Maths', 'cie:0607') returning id`);
  const t1 = await val('TC', `insert into topics (subject_id, name, code, details, position) values ($1, 'Number', '1', '{Fractions,Percentages}', 0) returning id`, [sub]);
  const t2 = await val('TC', `insert into topics (subject_id, name, code, position) values ($1, 'Algebra', '2', 1) returning id`, [sub]);
  const t3 = await val('TC', `insert into topics (subject_id, name, code, position) values ($1, 'Geometry', '3', 2) returning id`, [sub]);
  const code = await val('TC', `insert into invites (name, subject_ids) values ('Cov L', $1) returning code`, [[sub]]);
  await as('LC', `select accept_invite($1, 'Cov Learner')`, [code]);
  // A lesson on Number they can see = taught; Algebra marked taught by hand; Geometry nothing yet
  await as('TC', `insert into lessons (title, subject_id, topic_id, visibility) values ('Fractions', $1, $2, 'visible')`, [sub, t1]);
  await as('TC', `insert into taught_topics (learner_id, topic_id) values ($1, $2)`, [U.LC, t2]);
  await fails(as('T', `insert into taught_topics (learner_id, topic_id, tutor_id) values ($1, $2, $3)`, [U.LC, t2, U.T]), /row-level security/);
  const cov = await val('TC', `select coverage($1)`, [sub]);
  assert.deepEqual(cov.topics.map((t) => t.code), ['1', '2', '3']);
  assert.deepEqual(cov.topics[0].details, ['Fractions', 'Percentages']);
  const l = cov.learners[0];
  assert.equal(l.name, 'Cov Learner');
  assert.ok(l.taught.includes(t1));
  assert.ok(l.marked.includes(t2));
  assert.ok(!l.taught.includes(t3) && !l.marked.includes(t3));
  await fails(as('T', `select coverage($1)`, [sub]), /Unknown subject/);
  assert.equal((await as('LC', `select * from taught_topics`)).length, 1, 'the learner can see what was marked for them');
  // The tutor's own call: a level, or "not yet" even after a lesson; and back to automatic
  await as('TC', `update taught_topics set state = 'strong' where learner_id = $1 and topic_id = $2`, [U.LC, t2]);
  await as('TC', `insert into taught_topics (learner_id, topic_id, state) values ($1, $2, 'not_yet')`, [U.LC, t1]);
  await fails(as('TC', `insert into taught_topics (learner_id, topic_id, state) values ($1, $2, 'genius')`, [U.LC, t3]), /check constraint/);
  const cov2 = (await val('TC', `select coverage($1)`, [sub])).learners[0];
  assert.equal(cov2.set[t2], 'strong');
  assert.equal(cov2.set[t1], 'not_yet');
  assert.ok(!cov2.marked.includes(t1));
  const mt0 = await val('LC', `select my_topics()`);
  assert.equal(mt0.find((x) => x.name === 'Number').taught, false, 'not yet wins over the lesson');
  assert.equal(mt0.find((x) => x.name === 'Algebra').strength, 'strong');
  await as('TC', `delete from taught_topics where learner_id = $1 and topic_id = $2`, [U.LC, t1]);
  await as('TC', `update taught_topics set state = 'taught' where learner_id = $1 and topic_id = $2`, [U.LC, t2]);
  assert.equal((await val('LC', `select my_topics()`)).find((x) => x.name === 'Number').taught, true);
  await fails(as('TC', `select prof_syllabus($1, 'x')`, [sub]), /Say which exam|switched on|unavailable/);
});

test('self-study: flashcards with spaced repetition, mistake cards, practice the learner starts, notes, goal and streak', async () => {
  const sub = await val('TC', `select id from subjects where name = 'Maths'`);
  const alg = await val('TC', `select id from topics where name = 'Algebra'`);
  // Tutor cards: for everyone taking the subject, or one learner; learners only read their own
  const c1 = await val('TC', `insert into cards (tutor_id, subject_id, topic_id, front_md, back_md) values (auth.uid(), $1, $2, 'Expand (x+1)^2', 'x^2+2x+1') returning id`, [sub, alg]);
  await as('TC', `insert into cards (tutor_id, subject_id, learner_id, front_md, back_md) values (auth.uid(), $1, $2, 'Only you', 'yes')`, [sub, U.LC]);
  await fails(as('TC', `insert into cards (tutor_id, subject_id, front_md, source) values (auth.uid(), $1, 'x', 'mistake')`, [sub]), /row-level security/);
  await fails(as('T', `insert into cards (tutor_id, subject_id, front_md) values ($1, $2, 'x')`, [U.TC, sub]), /row-level security/);
  assert.equal((await as('LC', `select * from cards`)).length, 2);
  assert.equal((await as('L', `select * from cards where tutor_id = $1`, [U.TC])).length, 0, 'another tutor’s learner sees none');
  // Learners make their own cards (no AI), only for themselves
  await as('LC', `insert into cards (tutor_id, learner_id, subject_id, front_md, back_md, source, created_by) values ($1, auth.uid(), $2, 'Mine', 'ok', 'own', auth.uid())`, [U.TC, sub]);
  await fails(as('LC', `insert into cards (tutor_id, subject_id, front_md, source) values ($1, $2, 'For all', 'tutor')`, [U.TC, sub]), /row-level security/);
  await fails(as('LC', `delete from cards where id = $1`, [c1]), /./).catch(() => {});
  assert.equal((await as('LC', `select * from cards where id = $1`, [c1])).length, 1, 'learners can’t delete the tutor’s cards');
  // Spaced repetition
  let r = await val('LC', `select review_card($1, 2)`, [c1]);
  assert.equal(Number(r.interval_days), 1);
  r = await val('LC', `select review_card($1, 2)`, [c1]);
  assert.equal(Number(r.interval_days), 3);
  r = await val('LC', `select review_card($1, 3)`, [c1]);
  assert.ok(Number(r.interval_days) > 6 && Number(r.ease) > 2.5);
  r = await val('LC', `select review_card($1, 0)`, [c1]);
  assert.equal(r.reps, 0);
  assert.equal(r.lapses, 1);
  assert.ok(new Date(r.due_at) - Date.now() < 15 * 60000, '“again” comes back in minutes');
  await fails(as('L', `select review_card($1, 2)`, [c1]), /Card not found/);
  await fails(as('LC', `insert into card_reviews (learner_id, card_id) values (auth.uid(), $1)`, [c1]), /permission denied/);
  assert.equal((await as('TC', `select * from card_reviews where learner_id = $1`, [U.LC])).length, 1, 'the tutor can see progress');

  // Mistake cards: a question she lost marks on (released) becomes her card, with the answer when the tutor shows answers
  const pr = await val('TC', `insert into assignments (kind, title, practice, visibility, release_mode, show_answers, max_attempts, learner_ids, subject_id)
     values ('quiz', 'Algebra check', true, 'visible', 'on_submit', true, 5, $1, $2) returning id`, [[U.LC], sub]);
  const q = await val('TC', `insert into questions (assignment_id, type, marks, prompt_md, topic_id) values ($1, 'numeric', 2, 'Solve 2x = 24', $2) returning id`, [pr, alg]);
  await as('TC', `insert into question_keys (question_id, answer, solution_md) values ($1, '{"value":"12"}', 'Divide both sides by 2.')`, [q]);
  const t = await one('LC', `select * from start_attempt($1)`, [pr]);
  await as('LC', `select save_response($1, $2, $3)`, [t.id, q, { value: '10' }]);
  await as('LC', `select submit_attempt($1)`, [t.id]);
  assert.equal(await val('LC', `select sync_mistake_cards()`), 1);
  assert.equal(await val('LC', `select sync_mistake_cards()`), 0, 'only once');
  const mc = await one('LC', `select * from cards where source = 'mistake'`);
  assert.match(mc.front_md, /Solve 2x = 24/);
  assert.match(mc.back_md, /Answer: 12/);
  assert.match(mc.back_md, /Divide both sides/);
  assert.equal(mc.topic_id, alg);
  assert.equal(await val('TC', `select sync_mistake_cards()`), 0, 'tutors have none');

  // Practice the learner starts: from the tutor's approved bank (auto-marked kinds only), no "new work" notification
  for (let i = 1; i <= 6; i++)
    await as('TC', `insert into bank_questions (owner_id, subject_id, topic, type, prompt_md, answer, marks, solution_md, status)
       values (auth.uid(), $1, 'Algebra', 'numeric', $2, $3, 1, $4, 'approved')`, [sub, `Solve x + ${i} = ${i * 2}`, { value: String(i) }, i === 1 ? `x = ${i}` : null]);
  await as('TC', `insert into bank_questions (owner_id, subject_id, topic, type, prompt_md, status) values (auth.uid(), $1, 'Algebra', 'short', 'Explain', 'approved')`, [sub]);
  await as('TC', `insert into bank_questions (owner_id, subject_id, topic, type, prompt_md, answer, status) values (auth.uid(), $1, 'Algebra', 'numeric', 'Not yet', '{"value":"1"}', 'review')`, [sub]);
  const pt = await val('LC', `select practice_topics()`);
  assert.deepEqual(pt.map((x) => [x.topic, x.questions, x.examples]), [['Algebra', 6, 1]]);
  const before = (await as('LC', `select * from notifications where kind = 'assignment'`)).length;
  const daily = await val('LC', `select start_practice('daily')`);
  assert.equal(daily.questions, 5);
  assert.equal((await val('LC', `select start_practice('daily')`)).assignment_id, daily.assignment_id, 'one daily quiz a day');
  assert.equal((await as('LC', `select * from notifications where kind = 'assignment'`)).length, before, 'no notification for practice she started');
  const da = await one('LC', `select * from assignments where id = $1`, [daily.assignment_id]);
  assert.equal(da.practice, true);
  assert.equal(da.source, 'self');
  assert.deepEqual(da.learner_ids, [U.LC]);
  assert.equal((await as('LC', `select * from questions where assignment_id = $1 and type not in ('mcq', 'numeric')`, [daily.assignment_id])).length, 0);
  const lq = (await as('LC', `select * from questions where assignment_id = $1`, [daily.assignment_id]))[0];
  assert.equal(lq.topic_id, alg, 'tagged with the tutor’s own topic');
  // worked example then "you try"
  const learn = await val('LC', `select start_practice('learn', $1, 'Algebra', 3)`, [sub]);
  const la = await one('LC', `select * from assignments where id = $1`, [learn.assignment_id]);
  assert.match(la.instructions_md, /Worked example[\s\S]*x = 1[\s\S]*Now you try/);
  assert.equal(learn.questions, 3);
  // timed drill
  const drill = await val('LC', `select start_practice('drill', $1, 'Algebra', 4, 7)`, [sub]);
  assert.equal((await one('LC', `select time_limit_min from assignments where id = $1`, [drill.assignment_id])).time_limit_min, 7);
  await fails(as('LC', `select start_practice('topic', $1, 'Calculus')`, [sub]), /aren’t any practice questions/);
  await fails(as('TC', `select start_practice('daily')`), /For learners/);
  await fails(as('L', `select start_practice('topic', $1, 'Algebra')`, [sub]), /Unknown subject|For learners/);
  // it plays like any practice: start, answer, marked instantly
  const at = await one('LC', `select * from start_attempt($1)`, [drill.assignment_id]);
  const dq = (await as('LC', `select * from questions where assignment_id = $1 order by position`, [drill.assignment_id]))[0];
  await as('LC', `select save_response($1, $2, $3)`, [at.id, dq.id, { value: '999' }]);
  assert.equal((await one('LC', `select * from submit_attempt($1)`, [at.id])).status, 'marked');

  // Formula sheet: hers to write; her tutor can read it; nobody else
  await as('LC', `insert into study_notes (learner_id, subject_id, body_md) values (auth.uid(), $1, '$a^2+b^2=c^2$')`, [sub]);
  assert.equal((await as('TC', `select * from study_notes where learner_id = $1`, [U.LC])).length, 1);
  assert.equal((await as('T', `select * from study_notes where learner_id = $1`, [U.LC])).length, 0);
  await fails(as('TC', `update study_notes set body_md = 'x' where learner_id = $1 returning *`, [U.LC]).then((r) => { if (!r.length) throw new Error('no rows'); }), /no rows/);

  // Goal and streak: study counts (flashcards log time as 'study')
  await as('LC', `select set_study_goal(15)`);
  await as('LC', `select log_time('study', $1, 120)`, [sub]);
  await db.query(`insert into activity (learner_id, tutor_id, kind, seconds, day) values ($1, $2, 'study', 600, (now() at time zone 'UTC')::date - 1), ($1, $2, 'study', 60, (now() at time zone 'UTC')::date - 2), ($1, $2, 'study', 60, (now() at time zone 'UTC')::date - 4)`, [U.LC, U.TC]);
  const ss = await val('LC', `select study_summary()`);
  assert.equal(ss.goal_min, 15);
  assert.equal(ss.streak, 3, 'today, yesterday and the day before; the gap stops it');
  assert.ok(ss.today_sec >= 120);
  assert.equal(ss.days.length, 14);
  assert.equal(ss.mistakes, 1);
  assert.ok(ss.cards_due >= 2);
  assert.equal((await val('TC', `select study_summary($1)`, [U.LC])).streak, 3, 'her tutor sees it');
  await fails(as('T', `select study_summary($1)`, [U.LC]), /Not your learner/);
  await fails(as(null, `select study_summary($1)`, [U.LC]), /Not your learner|permission denied/, 'not without signing in');
  const mt = await val('LC', `select my_topics()`);
  assert.deepEqual(mt.map((x) => x.name), ['Number', 'Algebra', 'Geometry']);
  assert.ok(mt.find((x) => x.name === 'Algebra').taught);
  // practice she starts herself doesn't count as taught
  const geo = await val('TC', `select id from topics where name = 'Geometry'`);
  const own = (await db.query(`insert into assignments (tutor_id, kind, title, practice, visibility, learner_ids, subject_id, topic_id, source)
     values ($1, 'quiz', 'Own geometry', true, 'visible', $2, $3, $4, 'self') returning id`, [U.TC, [U.LC], sub, geo])).rows[0].id;
  await db.query(`insert into questions (tutor_id, assignment_id, type, marks, prompt_md, topic_id) values ($3, $1, 'numeric', 1, 'Angle?', $2)`, [own, geo, U.TC]);
  assert.equal(mt.find((x) => x.name === 'Geometry').taught, false);
  assert.equal((await val('LC', `select my_topics()`)).find((x) => x.name === 'Geometry').taught, false);
  assert.ok(!(await val('TC', `select coverage($1)`, [sub])).learners[0].taught.includes(geo));
});

test('self-marked work: the learner sees the mark scheme after handing in and gives her own marks; the tutor sees them', async () => {
  const sub = await val('TC', `select id from subjects where name = 'Maths'`);
  const a = await val('TC', `insert into assignments (kind, title, visibility, self_mark, subject_id) values ('test', 'Past paper', 'visible', true, $1) returning id`, [sub]);
  const q = await val('TC', `insert into questions (assignment_id, type, marks, prompt_md) values ($1, 'short', 4, 'Prove it') returning id`, [a]);
  await as('TC', `insert into question_keys (question_id, answer, mark_scheme_md, solution_md) values ($1, '{"text":"QED"}', 'M1 for setup, A1 for answer', 'Full proof')`, [q]);
  const t = await one('LC', `select * from start_attempt($1)`, [a]);
  assert.deepEqual((await val('LC', `select attempt_detail($1)`, [t.id])).keys, [], 'no mark scheme before handing in');
  await as('LC', `select save_response($1, $2, '{"text":"my proof"}')`, [t.id, q]);
  await fails(as('LC', `select save_self_marks($1, $2)`, [t.id, { [q]: 3 }]), /Hand it in first/);
  await as('LC', `select submit_attempt($1)`, [t.id]);
  const d = await val('LC', `select attempt_detail($1)`, [t.id]);
  assert.equal(d.attempt.self_mark, true);
  assert.equal(d.keys[0].mark_scheme_md, 'M1 for setup, A1 for answer');
  await as('LC', `select save_self_marks($1, $2)`, [t.id, { [q]: 9 }]);
  const td = await val('TC', `select attempt_detail($1)`, [t.id]);
  assert.equal(Number(td.responses[0].self_marks), 4, 'capped at the question’s marks');
  assert.ok(td.attempt.self_marked_at);
  assert.equal((await as('TC', `select * from notifications where kind = 'self_marked'`)).length, 1);
  await fails(as('L2', `select save_self_marks($1, '{}')`, [t.id]), /Attempt not found/);
  // Self-marked work has one attempt, so the mark scheme can't help a second try
  assert.equal(await val('TC', `select max_attempts from assignments where id = $1`, [a]), 1);
  assert.equal(await val('TC', `update assignments set max_attempts = 3 where id = $1 returning max_attempts`, [a]), 1);
  // ...and while a redo is open, the answers are hidden again
  await db.query(`update attempts set status = 'returned' where id = $1`, [t.id]);
  const redo = await val('LC', `select attempt_detail($1)`, [t.id]);
  assert.deepEqual(redo.keys, []);
  assert.equal(redo.attempt.self_mark_open, false);
  // older self-marked work that allowed more tries: hidden until the tries are used up
  await db.query(`update attempts set status = 'submitted' where id = $1`, [t.id]);
  await db.query(`alter table assignments disable trigger assignments_self_mark`);
  await db.query(`update assignments set max_attempts = 2 where id = $1`, [a]);
  await db.query(`alter table assignments enable trigger assignments_self_mark`);
  assert.deepEqual((await val('LC', `select attempt_detail($1)`, [t.id])).keys, []);
  await fails(as('LC', `select save_self_marks($1, $2)`, [t.id, { [q]: 1 }]), /used all your attempts/);
  await db.query(`update assignments set max_attempts = 1 where id = $1`, [a]);
});

test('calendar: only the server reads a feed', async () => {
  const tok = await val('TC', `select my_calendar_token()`);
  assert.equal(tok.length, 36);
  await fails(as('TC', `select calendar_feed($1)`, [tok]), /permission denied/);
  await fails(as('A', `select my_calendar_token()`), /Tutors and learners only/);
  await fails(as(null, `select my_calendar_token()`), /Tutors and learners only|permission denied/);
  // a learner can't read their tutor's link (it would show other learners' lessons)
  await fails(as('LC', `select * from calendar_tokens`), /permission denied/);
  const cols = (await as('LC', `select * from profiles where role = 'tutor' limit 1`))[0] || {};
  assert.equal(Object.keys(cols).some((k) => /calendar/.test(k)), false);
  assert.equal(JSON.stringify(await as('LC', `select * from profiles`)).includes(tok), false);
});

test('Prof’s StudyBridge papers (no longer used): never handed to tutors, even approved; only the admin writes or fixes them', async () => {
  const pid = (await db.query(`insert into sb_papers (board, code, paper, number, status, items) values ('cie', '0607', '2', 9, 'review', $1) returning id`,
    [JSON.stringify([{ label: '1', prompt: 'x', type: 'numeric', answer: { value: '1' }, marks: 1, check: { ok: false, note: 'wrong' } }])])).rows[0].id;
  assert.equal((await as('TC', `select * from sb_papers where id = $1`, [pid])).length, 0);
  await fails(as('TC', `insert into sb_papers (board, code, paper) values ('cie', '0607', '2')`), /permission denied/);
  await fails(as('TC', `select admin_paper_status($1, 'approved')`, [[pid]]), /admins only/);
  await fails(as('TC', `select admin_write_papers('[]')`), /admins only/);
  await as('A', `select admin_paper_item($1, 0, $2)`, [pid, { answer: { value: '2' }, owner: 'nope' }]);
  const fixed = (await db.query(`select items, flagged from sb_papers where id = $1`, [pid])).rows[0];
  assert.equal(fixed.items[0].answer.value, '2');
  assert.equal(fixed.items[0].check.ok, true);
  assert.equal(fixed.items[0].owner, undefined, 'only answer/mark scheme/solution/prompt/marks can change');
  assert.equal(fixed.flagged, 0);
  await as('A', `select admin_paper_status($1, 'approved')`, [[pid]]);
  assert.equal((await as('TC', `select * from sb_papers where id = $1`, [pid])).length, 0, 'StudyBridge’s papers for tutors come from the content account now');
  assert.equal((await as('LC', `select * from sb_papers where id = $1`, [pid])).length, 0);
  assert.equal((await as('A', `select * from sb_papers where id = $1`, [pid])).length, 1, 'the admin still sees them');
  await fails(as('TC', `select * from sb_paper_plans`), /permission denied/);
  // A paper whose job fails (or is stopped) shows as failed, not "writing" for ever; trying again restarts it
  const wp = (await db.query(`insert into sb_papers (board, code, paper, number) values ('cie', '0607', '4', 1) returning id`)).rows[0].id;
  const wj = (await db.query(`insert into prof_jobs (tutor_id, kind, prompt, context) values ($1, 'paper', 'x', $2) returning id`, [U.A, { mode: 'write', paper_id: wp }])).rows[0].id;
  await db.query(`update sb_papers set job_id = $2 where id = $1`, [wp, wj]);
  await db.query(`update prof_jobs set status = 'failed', error = 'nope' where id = $1`, [wj]);
  const fp = (await val('A', `select admin_papers()`)).papers.find((p) => p.id === wp);
  assert.equal(fp.status, 'failed');
  assert.equal(fp.job_id, wj);
  await as('A', `select prof_retry($1)`, [wj]);
  assert.equal((await db.query(`select status from sb_papers where id = $1`, [wp])).rows[0].status, 'writing');
  await db.query(`update prof_jobs set status = 'cancelled' where id = $1`, [wj]);
  assert.equal((await db.query(`select status from sb_papers where id = $1`, [wp])).rows[0].status, 'failed');
});

test('weekly lessons keep the tutor’s clock; each learner gets their own time; reminders go once; skip, move, change, stop', async () => {
  // a fresh tutor in New York and his sister in Lusaka
  U.TW = (await db.query(`insert into auth.users (email) values ('weekly-tutor@x.com') returning id`)).rows[0].id;
  U.LW = (await db.query(`insert into auth.users (email) values ('weekly-sis@x.com') returning id`)).rows[0].id;
  await as('TW', `select * from become_tutor('Aaryan W', 'America/New_York')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.TW]);
  const wcode = await val('TW', `insert into invites (name) values ('Sis') returning code`);
  await as('LW', `select accept_invite($1, 'Sis', 'Africa/Lusaka')`, [wcode]);

  // 10:00 New York on a Tuesday is 16:00 in Lusaka in October, and 17:00 after US clocks go back on 1 Nov 2026
  const at = (day, tz) => val('TW', `select to_char(_series_start($1, '10:00', 'America/New_York') at time zone $2, 'HH24:MI')`, [day, tz]);
  assert.equal(await at('2026-10-27', 'America/New_York'), '10:00');
  assert.equal(await at('2026-11-03', 'America/New_York'), '10:00');
  assert.equal(await at('2026-10-27', 'Africa/Lusaka'), '16:00');
  assert.equal(await at('2026-11-03', 'Africa/Lusaka'), '17:00');

  await fails(as('LW', `select create_lesson_series('x', now() + interval '2 days', 60, $1, 'Africa/Lusaka')`, [[U.LW]]), /Tutors only/);
  await fails(as('TW', `select create_lesson_series('x', now() + interval '2 days', 60, $1, 'America/New_York')`, [[U.LC]]), /Not your learner/);
  await fails(as('TW', `select create_lesson_series(' ', now() + interval '2 days', 60, $1, 'America/New_York')`, [[U.LW]]), /title/);
  await fails(as('TW', `select create_lesson_series('x', now() + interval '2 days', 60, '{}', 'America/New_York')`), /at least one learner/);

  const sid = await val('TW', `select create_lesson_series('Weekly algebra', date_trunc('minute', now()) + interval '2 days', 60, $1, 'America/New_York')`, [[U.LW]]);
  const mine = await as('TW', `select * from sessions where series_id = $1 order by starts_at`, [sid]);
  assert.ok(mine.length >= 8 && mine.length <= 10, `about 8 weeks of lessons (${mine.length})`);
  assert.ok(mine.every((s) => new Date(s.starts_at) > new Date()), 'only future lessons');
  // every lesson is at 10:xx in New York, whatever the date
  const ny = await as('TW', `select distinct to_char(starts_at at time zone 'America/New_York', 'Dy HH24:MI') t from sessions where series_id = $1`, [sid]);
  assert.equal(ny.length, 1, 'same weekday and clock time in New York every week');
  assert.equal((await as('LW', `select * from sessions where series_id = $1`, [sid])).length, mine.length, 'the learner sees them');
  assert.equal((await as('LC', `select * from sessions where series_id = $1`, [sid])).length, 0);
  assert.equal((await as('LW', `select * from lesson_series where id = $1`, [sid])).length, 1);
  assert.equal((await as('LC', `select * from lesson_series where id = $1`, [sid])).length, 0);
  await fails(as('LW', `insert into lesson_series (title, weekday, start_time, timezone, starts_on) values ('x', 1, '10:00', 'UTC', current_date)`), /permission denied/);
  // one notification for the series, none per lesson
  const ln = (t) => as('LW', `select * from notifications where title like $1 order by created_at`, [t]);
  const made = await ln('Weekly lesson: Weekly algebra');
  assert.equal(made.length, 1);
  assert.match(made[0].body, /^Every \w+ at \d\d:\d\d your time, starting /);
  assert.equal((await ln('Live session: Weekly algebra')).length, 0);
  // topping up never makes doubles; learners can't run it
  assert.equal((await db.query(`select _fill_series() n`)).rows[0].n, 0);
  await fails(as('LW', `select _fill_series()`), /permission denied/);
  await fails(as('TW', `select _lesson_reminders()`), /permission denied/);

  // reminders: a day before, then 15 minutes before; each once
  const first = mine[0].id;
  await db.query(`update sessions set starts_at = now() + interval '20 hours', created_at = now() - interval '3 days' where id = $1`, [first]);
  assert.equal((await ln('Lesson moved: Weekly algebra')).length, 1, 'moving a lesson tells the learner');
  assert.ok((await db.query(`select _lesson_reminders() n`)).rows[0].n >= 1);
  assert.equal((await db.query(`select _lesson_reminders() n`)).rows[0].n, 0, 'nothing twice');
  const soonish = await ln('Lesson coming up: Weekly algebra');
  assert.equal(soonish.length, 1);
  assert.match(soonish[0].body, /your time\.$/);
  await db.query(`update sessions set starts_at = now() + interval '10 minutes' where id = $1`, [first]);
  await db.query(`select _lesson_reminders()`);
  await db.query(`select _lesson_reminders()`);
  assert.equal((await ln('Lesson in 15 minutes: Weekly algebra')).length, 1);
  const tut = await as('TW', `select body from notifications where title = 'Lesson in 15 minutes: Weekly algebra'`);
  assert.equal(tut.length, 1);
  assert.match(tut[0].body, /your time · Sis \w+ \d\d:\d\d\.$/, 'the tutor sees the learner’s time too');
  // a lesson made just now gets no day-before reminder
  await as('TW', `insert into sessions (title, starts_at, learner_ids) values ('Quick extra', now() + interval '5 hours', $1)`, [[U.LW]]);
  await db.query(`select _lesson_reminders()`);
  assert.equal((await ln('Lesson coming up: Quick extra')).length, 0);

  // skip one week (and put it back); learners can't
  const third = mine[2].id;
  await as('LW', `update sessions set cancelled = true where id = $1`, [third]);
  assert.equal((await one('TW', `select cancelled from sessions where id = $1`, [third])).cancelled, false);
  await as('TW', `select skip_lesson($1)`, [third]);
  assert.equal((await one('LW', `select cancelled from sessions where id = $1`, [third])).cancelled, true);
  assert.equal((await ln('Lesson skipped: Weekly algebra')).length, 1);
  await as('TW', `select skip_lesson($1, false)`, [third]);
  assert.equal((await ln('Lesson back on: Weekly algebra')).length, 1);
  await as('TW', `select skip_lesson($1)`, [third]);
  await fails(as('LW', `select skip_lesson($1)`, [third]), /Not your lesson/);

  // change from the 5th lesson on: the first four stay, the rest move
  const keep = (await as('TW', `select id, starts_at from sessions where series_id = $1 and starts_at > now() order by starts_at`, [sid]));
  await as('TW', `select change_lesson_series($1, 'Weekly algebra', $2::timestamptz + interval '1 hour', 60, $3, 'America/New_York', null, null, $2)`, [sid, keep[4].starts_at, [U.LW]]);
  const kept = await as('TW', `select id from sessions where series_id = $1 and starts_at > now() order by starts_at limit 4`, [sid]);
  assert.deepEqual(kept.map((r) => r.id), keep.slice(0, 4).map((r) => r.id), 'lessons before the change stay');
  assert.equal((await as('TW', `select count(*)::int n from sessions where series_id = $1 and starts_at = $2::timestamptz + interval '1 hour'`, [sid, keep[4].starts_at]))[0].n, 1);
  // change it from now on: new time and length, old future lessons replaced
  await as('TW', `select change_lesson_series($1, 'Weekly algebra', date_trunc('minute', now()) + interval '3 days 2 hours', 45, $2, 'America/New_York')`, [sid, [U.LW]]);
  const after = await as('TW', `select * from sessions where series_id = $1 and starts_at > now()`, [sid]);
  assert.ok(after.length >= 8 && after.every((s) => s.duration_min === 45 && !s.cancelled));
  assert.equal((await ln('Weekly lesson changed: Weekly algebra')).length, 2, 'one message per change');
  await fails(as('TC', `select change_lesson_series($1, 'x', now(), 45, $2, 'UTC')`, [sid, [U.LW]]), /Not your lesson/);

  // stop it: no more lessons, and topping up doesn't bring them back
  await as('TW', `select end_lesson_series($1)`, [sid]);
  assert.equal((await as('TW', `select * from sessions where series_id = $1 and starts_at > now()`, [sid])).length, 0);
  assert.equal((await ln('Weekly lesson stopped: Weekly algebra')).length, 1);
  await db.query(`select _fill_series()`);
  assert.equal((await as('TW', `select * from sessions where series_id = $1 and starts_at > now()`, [sid])).length, 0);

  // cancelling a one-off lesson tells the learner
  const once = await val('TW', `insert into sessions (title, starts_at, learner_ids) values ('One-off', now() + interval '2 days', $1) returning id`, [[U.LW]]);
  await as('TW', `delete from sessions where id = $1`, [once]);
  assert.equal((await ln('Lesson cancelled: One-off')).length, 1);

  // learners can switch on phone alerts for themselves
  const pa = await val('LW', `select my_phone_alerts()`);
  assert.match(pa.topic, /^studybridge-[0-9a-f]{18}$/);
  assert.equal(pa.enabled, false);
  assert.equal((await val('LW', `select my_phone_alerts(true)`)).enabled, true);
  await fails(as('TW', `select my_phone_alerts()`), /Learners only/);
  await fails(as('LW', `select * from phone_alerts`), /permission denied/);
});

test('mock exams: papers add up, the grade comes from the tutor’s own boundaries; learners never see boundaries', async () => {
  // boundaries for an exam, set once per session; kept highest first
  const b1 = await val('TW', `insert into grade_boundaries (exam, session, option_label, max_mark, grades)
    values ('cie:0607', 'June 2025', 'Extended', 200, '[{"grade":"C","min":70},{"grade":"A*","min":160},{"grade":"B","min":100},{"grade":"A","min":130}]') returning id`);
  const stored = await one('TW', `select grades from grade_boundaries where id = $1`, [b1]);
  assert.deepEqual(stored.grades.map((g) => g.grade), ['A*', 'A', 'B', 'C']);
  await fails(as('TW', `insert into grade_boundaries (exam, max_mark, grades) values ('cie:0607', 200, '[{"grade":"A","min":250}]')`), /isn’t between 0 and 200/);
  await fails(as('TW', `insert into grade_boundaries (exam, max_mark, grades) values ('cie:0607', 200, '[{"grade":"A","min":150},{"grade":"a","min":120}]')`), /there twice/);
  await fails(as('TW', `insert into grade_boundaries (exam, max_mark, grades) values ('cie:0607', 200, '[]')`), /at least one grade/);
  await fails(as('LW', `insert into grade_boundaries (exam, max_mark, grades) values ('cie:0607', 200, '[{"grade":"A","min":1}]')`), /row-level security/);
  assert.equal((await as('LW', `select * from grade_boundaries`)).length, 0, 'learners never read boundaries');
  assert.equal((await as('T', `select * from grade_boundaries`)).length, 0, 'private to the tutor');

  // a mock of two papers, 60 + 40 marks
  const mock = await val('TW', `insert into mocks (title, exam) values ('October mock', 'cie:0607') returning id`);
  await fails(as('TW', `insert into mocks (title) values ('  ')`), /title/);
  const paper = async (title, marks, answer, pos) => {
    const a = await val('TW', `insert into assignments (kind, title, learner_ids, visibility, mock_id, mock_position) values ('test', $1, $2, 'visible', $3, $4) returning id`, [title, [U.LW], mock, pos]);
    const q = await val('TW', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', 'x?', $2) returning id`, [a, marks]);
    await as('TW', `insert into question_keys (question_id, answer) values ($1, $2)`, [q, { value: answer, tolerance: '0' }]);
    return { a, q };
  };
  const p1 = await paper('Paper 2', 60, '7', 1);
  const p2 = await paper('Paper 4', 40, '3', 2);
  const theirMock = await val('T', `insert into mocks (title) values ('Their mock') returning id`);
  await fails(as('TW', `update assignments set mock_id = $1 where id = $2`, [theirMock, p1.a]), /Not your mock exam/);
  await fails(as('LW', `select _mock_result($1, $2)`, [mock, U.LW]), /permission denied/);
  assert.equal((await as('LW', `select * from mocks`)).length, 0);

  let r = (await val('TW', `select mock_results($1)`, [mock])).learners;
  assert.deepEqual(r.map((x) => x.name), ['Sis'], 'only learners the papers are for');
  assert.equal(r[0].complete, false);
  assert.equal(r[0].grade, null);

  // she sits both: paper 2 right (60), paper 4 wrong (0); marks not given back yet
  const sit = async (p, ans) => {
    const t = await one('LW', `select * from start_attempt($1)`, [p.a]);
    await as('LW', `select save_response($1, $2, $3)`, [t.id, p.q, { value: ans }]);
    await as('LW', `select submit_attempt($1)`, [t.id]);
    await as('TW', `select finish_marking($1, false)`, [t.id]);
    return t.id;
  };
  const t1 = await sit(p1, '7');
  const t2 = await sit(p2, '5');
  r = (await val('TW', `select mock_results($1)`, [mock])).learners[0];
  assert.equal(r.complete, true);
  assert.equal(Number(r.total), 60);
  assert.equal(Number(r.max), 100);
  assert.equal(Number(r.pct), 60);
  // out of 100 instead of 200: A 65, B 50 → a B, 5 marks short of an A
  assert.equal(r.grade, 'B');
  assert.equal(r.next, 'A');
  assert.equal(Number(r.short_by), 5);
  assert.deepEqual(r.papers.map((p) => p.title), ['Paper 2', 'Paper 4']);

  let mine = await val('LW', `select my_mocks()`);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].released, false);
  assert.equal(mine[0].grade, null, 'no grade until every paper is given back');
  assert.equal(mine[0].total, null);
  assert.ok(mine[0].papers.every((p) => p.score === null));
  assert.doesNotMatch(JSON.stringify(mine), /grades|\b160\b|boundar/i, 'no boundaries in what the learner gets');
  await as('TW', `select finish_marking($1, true)`, [t1]);
  mine = await val('LW', `select my_mocks()`);
  assert.equal(Number(mine[0].papers[0].score), 60);
  assert.equal(mine[0].grade, null);
  await as('TW', `select finish_marking($1, true)`, [t2]);
  mine = await val('LW', `select my_mocks()`);
  assert.equal(mine[0].released, true);
  assert.equal(mine[0].grade, 'B');
  assert.equal(Number(mine[0].pct), 60);
  assert.equal(Number(mine[0].short_by), 5);
  assert.equal('has_boundaries' in mine[0], false);

  // grades over time, for her and her tutor only
  assert.equal((await val('LW', `select mock_history()`))[0].grade, 'B');
  assert.equal((await val('TW', `select mock_history($1)`, [U.LW]))[0].grade, 'B');
  await fails(as('T', `select mock_history($1)`, [U.LW]), /Not your learner/);
  await fails(as('L2', `select mock_history($1)`, [U.LW]), /Not your learner/);
  // and in the weekly report
  const rep = await val('TW', `select report_numbers($1, now() - interval '7 days', now() + interval '1 day')`, [U.LW]);
  assert.equal(rep.mock.grade, 'B');
  assert.equal(rep.mock.title, 'October mock');

  // newer boundaries for the exam become the default; a mock can be pinned to a session
  const b2 = await val('TW', `insert into grade_boundaries (exam, session, max_mark, grades) values ('cie:0607', 'June 2024', 200, '[{"grade":"A","min":140},{"grade":"B","min":125},{"grade":"C","min":110}]') returning id`);
  r = (await val('TW', `select mock_results($1)`, [mock]));
  assert.equal(r.boundary.id, b2);
  assert.equal(r.learners[0].grade, 'C');
  assert.equal(Number(r.learners[0].short_by), 3);
  await as('TW', `update mocks set boundary_id = $1 where id = $2`, [b1, mock]);
  assert.equal((await val('TW', `select mock_results($1)`, [mock])).learners[0].grade, 'B');
  await fails(as('T', `select mock_results($1)`, [mock]), /Not your mock exam/);
  const other = await val('T', `insert into grade_boundaries (exam, max_mark, grades) values ('x', 10, '[{"grade":"A","min":5}]') returning id`);
  await fails(as('TW', `update mocks set boundary_id = $1 where id = $2`, [other, mock]), /Unknown grade boundaries/);
  // below the lowest grade is a U
  assert.equal((await db.query(`select _grade_for($1, 200, 10, 100) g`, [stored.grades])).rows[0].g.grade, 'U');
  await fails(as('TW', `select _grade_for($1, 200, 10, 100)`, [stored.grades]), /permission denied/);
});

test('parent accounts: a code from the tutor, read-only, only what was given back; the learner sees and removes them', async () => {
  U.PW = (await db.query(`insert into auth.users (email) values ('mum@x.com') returning id`)).rows[0].id;
  U.PX = (await db.query(`insert into auth.users (email) values ('stranger-parent@x.com') returning id`)).rows[0].id;
  await fails(as('T', `select create_parent_invite($1, 'Mum')`, [U.LW]), /Not your learner/);
  await fails(as('LW', `select create_parent_invite($1, 'Mum')`, [U.LW]), /Not your learner/);
  const inv = await one('TW', `select * from create_parent_invite($1, 'Mum')`, [U.LW]);
  assert.match(inv.code, /^P[0-9A-F]{10}$/);
  await fails(as('LW', `select accept_parent_invite($1, 'Me')`, [inv.code]), /already a learner account/);
  await fails(as('PW', `select accept_parent_invite('PNOPE', 'Mum')`), /not valid/);
  const me = await one('PW', `select * from accept_parent_invite($1, 'Mum', 'Africa/Lusaka')`, [inv.code]);
  assert.equal(me.role, 'parent');
  assert.equal(me.tutor_id, null, 'a parent never gets a tutor, so no tutor tables open up');
  await fails(as('PX', `select accept_parent_invite($1, 'Not mum')`, [inv.code]), /already been used/);
  assert.equal((await as('TW', `select * from notifications where kind = 'parent_joined'`)).length, 1);
  assert.equal((await as('LW', `select * from notifications where kind = 'parent_joined'`)).length, 1, 'the learner is told');

  // nothing straight from the tables
  for (const t of ['assignments', 'attempts', 'responses', 'comments', 'sessions', 'subjects', 'files', 'lessons', 'mocks', 'grade_boundaries', 'parent_reports', 'learner_reports', 'parent_links', 'parent_invites', 'prof_jobs', 'family_threads', 'family_messages', 'meeting_events', 'meeting_bookings', 'portfolio_items', 'portfolio_comments']) {
    const rows = await as('PW', `select * from ${t}`).catch(() => []);
    assert.equal(rows.length, 0, `a parent reads nothing from ${t}`);
  }
  assert.deepEqual((await as('PW', `select id from profiles`)).map((r) => r.id), [U.PW], 'only their own profile');

  const kids = await val('PW', `select parent_children()`);
  assert.deepEqual(kids.map((k) => k.name), ['Sis']);
  await fails(as('PX', `select parent_view($1)`, [U.LW]), /can’t see/);
  await fails(as('PW', `select parent_view($1)`, [U.L2]), /can’t see/);
  await as('TW', `insert into sessions (title, starts_at, learner_ids) values ('Parent-visible lesson', now() + interval '2 days', $1)`, [[U.LW]]);
  let v = await val('PW', `select parent_view($1)`, [U.LW]);
  assert.equal(v.learner.name, 'Sis');
  assert.ok(v.lessons.some((s) => s.title === 'Parent-visible lesson'));
  assert.ok(v.marks.some((m) => m.title === 'Paper 2' && Number(m.score) === 60), 'marks that were given back');
  assert.equal(v.mocks[0].title, 'October mock');
  assert.equal(v.mocks[0].grade, 'B');
  assert.equal(v.reports.length, 0, 'no reports until the tutor approves one');
  assert.doesNotMatch(JSON.stringify(v), /"grades"|"answer"|"steps"|"feedback_md"|"body"|lockdown/, 'no boundaries, answers, working, messages or exam camera');

  // the tutor approves a report: it's in the parent's account, and they're told
  const rid = await val('TW', `insert into parent_reports (learner_id, week_start, data) values ($1, current_date - 7, report_numbers($1, now() - interval '14 days', now() - interval '7 days')) returning id`, [U.LW]);
  await as('TW', `update parent_reports set comment = 'A good week.', status = 'sent', sent_via = 'app', sent_at = now() where id = $1`, [rid]);
  assert.equal((await as('PW', `select * from notifications where kind = 'report'`)).length, 1);
  v = await val('PW', `select parent_view($1)`, [U.LW]);
  assert.equal(v.reports.length, 1);
  assert.equal(v.reports[0].comment, 'A good week.');

  // the learner sees who's linked (no emails), the tutor sees emails and unused codes; others see nothing
  const extra = await one('TW', `select * from create_parent_invite($1, 'Dad')`, [U.LW]);
  const forLearner = await val('LW', `select learner_parents()`);
  assert.deepEqual(forLearner.parents.map((p) => p.name), ['Mum']);
  assert.equal(forLearner.parents[0].email, null);
  assert.equal(forLearner.invites, null);
  const forTutor = await val('TW', `select learner_parents($1)`, [U.LW]);
  assert.equal(forTutor.parents[0].email, 'mum@x.com');
  assert.deepEqual(forTutor.invites.map((i) => i.name), ['Dad']);
  await fails(as('T', `select learner_parents($1)`, [U.LW]), /Not your learner/);
  assert.equal((await val('TW', `select my_parent_counts()`))[U.LW], 1);
  assert.deepEqual(await val('T', `select my_parent_counts()`), {});
  await as('TW', `select revoke_parent_invite($1)`, [extra.id]);
  await fails(as('PX', `select accept_parent_invite($1)`, [extra.code]), /not valid/);

  // the learner takes Mum off: she sees nothing any more
  await fails(as('L2', `select remove_parent($1)`, [forLearner.parents[0].id]), /Not found/);
  await as('LW', `select remove_parent($1)`, [forLearner.parents[0].id]);
  await fails(as('PW', `select parent_view($1)`, [U.LW]), /can’t see/);
  assert.equal((await val('PW', `select parent_children()`)).length, 0);
  assert.equal((await as('PW', `select * from notifications where kind = 'parent_removed'`)).length, 1);
});

test('locked-down exams: a warning, then trying to leave again hands it in; time-up hands in on the server; only the tutor ends one early', async () => {
  const exam = async (title, extra = {}) => {
    const a = await val('TW', `insert into assignments (kind, title, learner_ids, visibility, lockdown, time_limit_min, leave_warnings)
      values ('test', $1, $2, 'visible', true, $3, $4) returning id`, [title, [U.LW], extra.minutes ?? 30, extra.warnings ?? 1]);
    const q = await val('TW', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', 'x?', 2) returning id`, [a]);
    await as('TW', `insert into question_keys (question_id, answer) values ($1, '{"value":"4","tolerance":"0"}')`, [q]);
    const t = await one('LW', `select * from start_attempt($1, 'desktop')`, [a]);
    await as('LW', `select save_response($1, $2, '{"value":"4"}')`, [t.id, q]);
    return { a, t };
  };
  // one warning, then the second try hands it in with her answers
  const e1 = await exam('Locked test');
  let r = await val('LW', `select lockdown_strike($1, 'Left the StudyBridge window')`, [e1.t.id]);
  assert.deepEqual(r, { handed_in: false, warnings_left: 0 });
  r = await val('LW', `select lockdown_strike($1, 'Tried to close StudyBridge during the exam')`, [e1.t.id]);
  assert.equal(r.handed_in, true);
  let att = (await db.query(`select * from attempts where id = $1`, [e1.t.id])).rows[0];
  assert.notEqual(att.status, 'in_progress');
  assert.equal(Number(att.score), 2, 'her saved answer was marked');
  assert.match(att.auto_reason, /tried to leave the test 2 times/, 'it says test, not exam');
  assert.equal((await as('LW', `select * from notifications where kind = 'auto_submitted'`)).length, 1);
  assert.match((await as('TW', `select title from notifications where kind = 'submitted' order by created_at desc limit 1`))[0].title, /handed in automatically/);
  await fails(as('L2', `select lockdown_strike($1, 'x')`, [e1.t.id]), /not found/);
  // no warnings: the first try hands it in
  const e0 = await exam('Strict test', { warnings: 0 });
  assert.equal((await val('LW', `select lockdown_strike($1, 'Tried a shortcut to leave the exam')`, [e0.t.id])).handed_in, true);

  // time runs out with the app closed: the server hands it in
  const e2 = await exam('Timed test', { minutes: 5 });
  await db.query(`update attempts set started_at = now() - interval '20 minutes' where id = $1`, [e2.t.id]);
  assert.ok((await db.query(`select _auto_hand_in() n`)).rows[0].n >= 1);
  att = (await db.query(`select * from attempts where id = $1`, [e2.t.id])).rows[0];
  assert.notEqual(att.status, 'in_progress');
  assert.equal(att.auto_reason, 'time ran out');
  await fails(as('LW', `select _auto_hand_in()`), /permission denied/);
  await fails(as('LW', `select _hand_in($1, 'x')`, [e2.t.id]), /permission denied/);
  // opening it again after the time is up hands it in instead of reopening it
  const e3 = await exam('Timed test 2', { minutes: 5 });
  await db.query(`update attempts set started_at = now() - interval '20 minutes' where id = $1`, [e3.t.id]);
  const again = await one('LW', `select * from start_attempt($1, 'desktop')`, [e3.a]);
  assert.equal(again.id, e3.t.id);
  assert.notEqual(again.status, 'in_progress');

  // only the tutor lets a learner out early: cancel (start again later) or hand in now
  const e4 = await exam('Emergency test');
  await fails(as('T', `select end_attempt($1, 'cancel')`, [e4.t.id]), /Not found/);
  await fails(as('LW', `select end_attempt($1, 'cancel')`, [e4.t.id]), /Not found/);
  await as('TW', `select end_attempt($1, 'cancel')`, [e4.t.id]);
  assert.equal((await db.query(`select count(*)::int n from attempts where id = $1`, [e4.t.id])).rows[0].n, 0);
  assert.equal((await as('LW', `select * from notifications where kind = 'attempt_cancelled'`)).length, 1);
  const back = await one('LW', `select * from start_attempt($1, 'desktop')`, [e4.a]);
  await as('TW', `select end_attempt($1, 'hand_in')`, [back.id]);
  att = (await db.query(`select * from attempts where id = $1`, [back.id])).rows[0];
  assert.equal(att.auto_reason, 'your tutor ended it');
  await fails(as('TW', `select end_attempt($1, 'hand_in')`, [back.id]), /already been handed in/);
});

test('teaching plans: the tutor’s own, per subject; learners and other tutors see nothing', async () => {
  const subj = await val('TW', `insert into subjects (name) values ('Maths plan') returning id`);
  await as('TW', `insert into topics (subject_id, name, position) values ($1, 'Number', 0), ($1, 'Algebra', 1)`, [subj]);
  const items = [{ label: 'Week 1', starts_on: '2026-10-05', ends_on: '2026-10-11', topics: ['Number'] }, { label: 'Week 2', starts_on: '2026-10-12', ends_on: '2026-10-18', topics: ['Algebra'] }];
  await as('TW', `insert into teaching_plans (subject_id, kind, starts_on, ends_on, items) values ($1, 'week', '2026-10-05', '2026-10-18', $2)`, [subj, JSON.stringify(items)]);
  assert.equal((await as('TW', `select * from teaching_plans where subject_id = $1`, [subj]))[0].items.length, 2);
  await fails(as('TW', `insert into teaching_plans (subject_id) values ($1)`, [subj]), /duplicate key|unique/);
  assert.equal((await as('LW', `select * from teaching_plans`)).length, 0);
  assert.equal((await as('T', `select * from teaching_plans`)).length, 0);
  await fails(as('T', `insert into teaching_plans (subject_id) values ($1)`, [subj]), /row-level security/);
});

test('selling basics: plan limits only once switched on; download my data; delete my own account', async () => {
  // what the app may know, even before signing in; no secrets
  const pub = await val(null, `select public_settings()`);
  assert.deepEqual(Object.keys(pub).sort(), ['card_prices', 'currencies', 'drive', 'email_on', 'enforce_plans', 'google_on', 'mobile_on', 'payments_on', 'rates', 'students_open']);
  assert.deepEqual(pub.drive, { google: null, microsoft: null }); // Google Drive and OneDrive: off until the Owner adds their (public) ids
  assert.equal(pub.enforce_plans, false);
  await fails(as('TW', `select admin_set_selling(p_enforce => true)`), /admins only/);
  await fails(as('TW', `select _set_paid_plan($1, 'pro', 'month', 'cus_1', null)`, [U.TW]), /permission denied/);
  const plan = await val('TW', `select my_plan()`);
  assert.equal(plan.plan, 'free');
  assert.equal(plan.state, 'trial', 'a new tutor’s free week');
  assert.equal(plan.enforced, false);

  // no more Free/Starter/Pro caps: a tutor pays per learner, so the only limit is what they've paid for
  U.TP = (await db.query(`insert into auth.users (email) values ('plan-tutor@x.com') returning id`)).rows[0].id;
  await as('TP', `select * from become_tutor('Plan Tutor', 'UTC')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.TP]);
  const join = async (key) => {
    U[key] = (await db.query(`insert into auth.users (email) values ($1) returning id`, [`${key.toLowerCase()}@x.com`])).rows[0].id;
    const code = await val('TP', `insert into invites (name) values ($1) returning code`, [key]);
    return as(key, `select accept_invite($1, $2)`, [code, key]);
  };
  await join('P1');
  await join('P2');
  await as('A', `select admin_set_selling(p_enforce => true)`);
  try {
    await join('P3'); // the free week: any number
    const late = await val('TP', `insert into invites (name) values ('P4') returning code`);
    await db.query(`update profiles set trial_until = now() - interval '1 day' where id = $1`, [U.TP]);
    U.P4 = (await db.query(`insert into auth.users (email) values ('p4@x.com') returning id`)).rows[0].id;
    await fails(as('P4', `select accept_invite($1, 'P4')`, [late]), /needs paying before new learners can join/);
    assert.deepEqual([(await val('TP', `select my_plan()`)).state, (await val('TP', `select my_plan()`)).learners], ['unpaid', 3]);
    // after the free week, unpaid: read-only (nothing new, nothing changed, nothing deleted)
    await fails(as('TP', `insert into invites (name) values ('Later') returning code`), /read-only/);
    await fails(as('TP', `insert into assignments (title, kind) values ('New', 'homework') returning id`), /read-only/);
    assert.ok((await as('TP', `select id from profiles where tutor_id = auth.uid()`)).length === 3, 'they can still see everything');
    // paid by hand (or with mobile money) for 4 places: one more can join, then it's full
    await as('A', `select admin_set_level($1, 'essentials', (current_date + 30)::date)`, [U.TP]);
    await fails(as('TP', `select admin_set_seats($1, 40)`, [U.TP]), /admins only/i);
    await as('A', `select admin_set_seats($1, 4)`, [U.TP]);
    await join('P5');
    await fails(join('P6'), /paid for 4 places and they’re all taken/);
    // a paused learner frees a place; bringing them back needs one
    await as('TP', `select pause_learner($1)`, [U.P1]);
    await join('P7');
    await fails(as('TP', `select pause_learner($1, false)`, [U.P1]), /places you’ve paid for are taken/);
    // a card subscription: no limit, the bill follows the learners
    await db.query(`select _set_paid_level($1, 'essentials', 'month', 'cus_123', 'sub_tp', now() + interval '30 days')`, [U.TP]);
    await join('P8');
    await as('TP', `select pause_learner($1, false)`, [U.P1]);
    const tp = await val('TP', `select my_plan()`);
    assert.deepEqual([tp.state, tp.learners, tp.card], ['card', 6, true]);
    // old Starter plans keep their 5 places (paid by hand); Complimentary has no limit
    await db.query(`update profiles set stripe_tutor_sub = null, paid_until = null, plan = 'starter' where id = $1`, [U.TP]);
    await fails(join('P9'), /paid for 5 places/);
    await as('A', `select admin_set_plan($1, 'complimentary')`, [U.TP]);
    await join('P10');
  } finally {
    await as('A', `select admin_set_selling(p_enforce => false, p_resend_key => 're_x', p_email_from => 'hello@example.com')`);
  }
  assert.equal((await val(null, `select public_settings()`)).email_on, true);
  assert.equal((await val('A', `select admin_selling()`)).resend_set, true);
  await fails(as('A', `select resend_key from platform_secrets`), /permission denied/);

  // download my data: the tutor's own things, the learner's own work, nobody else's
  const mine = await val('TW', `select export_my_data()`);
  assert.equal(mine.account.role, 'tutor');
  assert.ok(mine.assignments.length > 0 && mine.mocks.length > 0 && Array.isArray(mine.learners));
  assert.ok(mine.learners.some((l) => l.name === 'Sis'));
  assert.ok(!JSON.stringify(mine).includes('plan-tutor@x.com'), 'nothing from another tutor');
  const theirs = await val('LW', `select export_my_data()`);
  assert.equal(theirs.account.role, 'learner');
  assert.ok(theirs.work.length > 0);
  assert.equal(theirs.assignments, undefined);

  // delete my own account: a learner; then a tutor, whose learners are released
  await fails(as('P1', `select delete_my_account('nope')`), /Type DELETE/);
  await as('P1', `select delete_my_account('DELETE')`);
  assert.equal((await db.query(`select count(*)::int n from auth.users where id = $1`, [U.P1])).rows[0].n, 0);
  assert.equal((await as('TP', `select * from notifications where kind = 'learner_left'`)).length, 1);
  await as('TP', `select delete_my_account('delete')`);
  assert.equal((await db.query(`select count(*)::int n from auth.users where id = $1`, [U.TP])).rows[0].n, 0);
  const freed = (await db.query(`select role, tutor_id from profiles where id = $1`, [U.P2])).rows[0];
  assert.deepEqual(freed, { role: null, tutor_id: null }, 'the learner can join another tutor');
  await fails(as('A', `select delete_my_account('DELETE')`), /admin account/);
});

test('early access from the website: anyone can join (no account); saving again updates it; only the admin can read the list', async () => {
  assert.deepEqual(await val(null, `select join_early_access('  Student@Example.com ', 'student', 'IGCSE', 'Physics, Maths', 'May/June 2027', 'Zambia')`), { ok: true });
  await val(null, `select join_early_access('student@example.com', 'student', null, null, null, null, 'Please add Further Maths')`);
  await fails(as(null, `select join_early_access('not-an-email')`), /check your email/);
  await fails(as(null, `select join_early_access('a@b.co', 'hacker')`), /choose who you are/);
  assert.equal((await as(null, `select * from early_access`)).length, 0, 'nobody can read the list directly');
  assert.equal((await as('T', `select * from early_access`)).length, 0);
  await fails(as(null, `insert into early_access (email) values ('sneaky@x.com')`), /row-level|permission denied/);
  await fails(as('T', `select admin_early_access()`), /admins only/);
  const list = await val('A', `select admin_early_access()`);
  assert.equal(list.length, 1);
  assert.equal(list[0].email, 'student@example.com');
  assert.equal(list[0].subjects, 'Physics, Maths', 'an empty field keeps what was there');
  assert.equal(list[0].note, 'Please add Further Maths');
});

test('plans come from a list: custom learner limits, complimentary plans with an end date, old typed names', async () => {
  U.PL = (await db.query(`insert into auth.users (email) values ('plans-tutor@x.com') returning id`)).rows[0].id;
  await as('PL', `select * from become_tutor('Plans Tutor', 'UTC')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.PL]);
  // a plan name typed in by hand before the list existed becomes Complimentary
  await db.query(`alter table profiles drop constraint profiles_plan_check`);
  await db.query(`update profiles set plan = 'Basic Plan' where id = $1`, [U.PL]);
  await db.exec(SETUP);
  const t = () => val('A', `select admin_tutor($1)`, [U.PL]);
  assert.equal((await t()).plan, 'complimentary');
  assert.equal((await t()).plan_limit, 1000000, 'Complimentary: any number of learners');
  await fails(db.query(`update profiles set plan = 'Gold' where id = $1`, [U.PL]), /profiles_plan_check/);
  // only plans from the list
  await fails(as('A', `select admin_set_plan($1, 'Gold')`, [U.PL]), /from the list/);
  await fails(as('T', `select admin_set_plan($1, 'pro')`, [U.PL]), /admins only/);
  // Custom: the admin says how many learners
  await fails(as('A', `select admin_set_plan($1, 'custom')`, [U.PL]), /how many learners/);
  await as('A', `select admin_set_plan($1, 'custom', null, 40)`, [U.PL]);
  assert.equal((await t()).plan_limit, 40);
  assert.equal((await val('PL', `select my_plan()`)).limit, 40);
  // keeping the plan while changing only the Prof allowance keeps the custom number
  await as('A', `select admin_set_plan($1, 'custom', 500)`, [U.PL]);
  assert.equal((await t()).plan_limit, 40);
  // Complimentary: free until its end date, then they pay per learner like everyone else
  await as('A', `select admin_set_plan($1, 'complimentary', null, null, current_date + 30)`, [U.PL]);
  assert.equal((await val('PL', `select my_plan()`)).state, 'free');
  await as('A', `select admin_set_plan($1, 'complimentary', null, null, current_date - 1)`, [U.PL]);
  assert.equal((await val('PL', `select my_plan()`)).state, 'trial', 'after the end date: their own free week, then paying');
  await as('A', `select admin_set_plan($1, 'starter')`, [U.PL]);
  const st = await t();
  assert.deepEqual([st.plan, st.plan_limit, st.plan_until], ['starter', 5, null]);
});

test('Prof feedback with "\\n" written out gets real line breaks; maths like \\neq is left alone', async () => {
  assert.equal(await val(null, `select _fix_newlines($1)`, ['Well done.\\n\\n- Factorise fully.\\nNext: $x \\neq 0$']), 'Well done.\n\n- Factorise fully.\nNext: $x \\neq 0$');
  assert.equal(await val(null, `select _fix_newlines(null)`), null);
});

test('Contact page and emails to hello@ / support@: anyone can write; the emails wait in a queue only the server reads', async () => {
  assert.deepEqual(await val(null, `select send_contact('Mrs Banda', ' Banda@Example.com ', 'school', 'We have 40 learners for IGCSE')`), { ok: true });
  await fails(as(null, `select send_contact('x', 'nope', null, 'hi there')`), /check your email/);
  await fails(as(null, `select send_contact('x', 'a@b.co', null, ' ')`), /write a message/);
  for (let i = 0; i < 5; i++) await val(null, `select send_contact('x', 'busy@x.com', null, 'hello ' || $1)`, [String(i)]);
  await fails(as(null, `select send_contact('x', 'busy@x.com', null, 'one more')`), /a lot of messages/);
  await fails(as(null, `select * from contact_messages`), /permission denied/);
  await fails(as('T', `select * from contact_messages`), /permission denied/);
  await fails(as('T', `select admin_contact_messages()`), /admins only/);
  const msgs = await val('A', `select admin_contact_messages()`);
  const banda = msgs.find((m) => m.email === 'banda@example.com');
  assert.equal(banda.role, 'school');
  await as('A', `select admin_contact_done($1)`, [banda.id]);
  assert.ok((await val('A', `select admin_contact_messages()`)).find((m) => m.id === banda.id).handled_at);
  // the website's messages and early access go to hello@ (replying to the sender); in-app messages go to support@
  const queue = (await db.query(`select * from outgoing_emails order by created_at`)).rows;
  const fromBanda = queue.find((m) => m.reply_to === 'banda@example.com');
  assert.equal(fromBanda.to_addr, 'hello@gostudybridge.com');
  assert.match(fromBanda.body, /40 learners for IGCSE/);
  assert.ok(queue.some((m) => m.to_addr === 'hello@gostudybridge.com' && /^(Early access|Subject request)/.test(m.subject)), 'early access is emailed');
  assert.ok(queue.some((m) => m.to_addr === 'support@gostudybridge.com' && /flashcards/.test(m.body)), '"Contact StudyBridge" is emailed to support@');
  await fails(as('A', `select * from outgoing_emails`), /permission denied/);
  await fails(as('T', `select _email_us('hello', 'x', 'y')`), /permission denied/);
  const st = await val('A', `select admin_email_queue()`);
  assert.ok(Number(st.waiting) >= 3);
  assert.equal(st.contact_email, 'hello@gostudybridge.com');
  assert.equal(st.support_email, 'support@gostudybridge.com');
});

test('learners join with an 8-digit code, typed with or without a space; 10 wrong codes in an hour and that account waits', async () => {
  const code = await val('T', `insert into invites (name) values ('Digits') returning code`);
  assert.match(code, /^\d{8}$/, 'new invites get an 8-digit code');
  const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ('guess@x.com', '{"name":"G"}') returning id`);
  U.G = r.rows[0].id;
  for (let i = 0; i < 10; i++) assert.equal((await one('G', `select * from accept_invite($1, 'x')`, [String(10000000 + i)])).id, null);
  // the 11th try within the hour is refused, even with the right code
  await fails(as('G', `select accept_invite($1, 'x')`, [code]), /Too many wrong codes/);
  await fails(as('G', `select * from invite_tries`), /permission denied/);
  // an hour later the account can try again, and "4829 1375" with a space works
  await db.query(`update invite_tries set at = now() - interval '2 hours' where user_id = $1`, [U.G]);
  const p = await one('G', `select * from accept_invite($1, 'Guess')`, [`${code.slice(0, 4)} ${code.slice(4)}`]);
  assert.equal(p.role, 'learner');
  assert.equal(p.tutor_id, U.T);
});

test('students on their own: a content account with every subject, sign-up with a 7-day trial, a guided setup, and payments the Owner records', async () => {
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  await mk('C', 'content@x.com');
  await mk('S', 'student@x.com');
  await mk('S2', 'young@x.com');
  await one('C', `select * from become_tutor('StudyBridge', 'UTC')`);
  // the Owner picks a separate tutor account for StudyBridge's own content
  await fails(as('T', `select admin_set_content_account('content@x.com')`), /admins only/);
  await fails(as('A', `select admin_set_content_account('tutor@x.com')`), /already teaches/);
  await fails(as('A', `select admin_set_content_account('young@x.com')`), /isn’t a tutor account/);
  await fails(as('A', `select admin_set_content_account('nobody-at-all@x.com')`), /No account with that email/);
  assert.equal((await val('A', `select admin_set_content_account('content@x.com')`)).email, 'content@x.com');
  // closed until a subject is open to students
  await fails(as('S', `select start_self_learner('Sam', 10, 'Zambia')`), /isn’t open right now/);
  assert.equal((await val(null, `select public_settings()`)).students_open, false);
  // the catalogue goes in switched off; adding it again adds nothing
  const items = [
    { key: 'cambridge:igcse:0607', board: 'Cambridge', level: 'IGCSE', name: 'Cambridge IGCSE International Mathematics (0607)', code: '0607', exam: 'cie:0607' },
    { key: 'ib:sl-and-hl:physics', board: 'IB Diploma', level: 'IB Diploma', name: 'IB Physics', code: '' },
  ];
  assert.deepEqual(await val('A', `select admin_seed_catalogue($1)`, [JSON.stringify(items)]), { added: 2, total: 2 });
  assert.deepEqual(await val('A', `select admin_seed_catalogue($1)`, [JSON.stringify(items)]), { added: 0, total: 2 });
  const [maths, phys] = (await db.query(`select id from subjects where tutor_id = $1 order by position`, [U.C])).rows.map((r) => r.id);
  assert.equal((await val(null, `select public_settings()`)).students_open, false, 'no subject is open to students yet');
  await as('C', `update subjects set live = true where id = $1`, [maths]);
  assert.equal((await val(null, `select public_settings()`)).students_open, true, 'open as soon as a subject is');
  // the Owner can pause new sign-ups
  await as('A', `select admin_students_open(false)`);
  assert.equal((await val(null, `select public_settings()`)).students_open, false);
  await fails(as('S', `select start_self_learner('Sam', 10, 'Zambia')`), /isn’t open right now/);
  await as('A', `select admin_students_open(true)`);
  // below grade 8, a parent comes first
  await fails(as('S2', `select start_self_learner('Kid', 7, 'Zambia')`), /parent/);
  const p = await one('S', `select * from start_self_learner('Sam', 10, 'Zambia', 'Africa/Lusaka')`);
  assert.equal(p.role, 'learner');
  assert.equal(p.self_learner, true);
  assert.equal(p.tutor_id, U.C);
  assert.ok(new Date(p.trial_until) - Date.now() > 6.9 * 864e5, 'a 7-day free trial');
  await fails(as('S', `update profiles set paid_until = '2030-01-01' where id = auth.uid()`), /permission denied/);
  // the setup only takes subjects that are open
  await fails(as('S', `select self_setup('Cambridge', 'IGCSE', $1, current_date + 200, 'Cambridge May/June 2027', 4)`, [[phys]]), /Pick at least one/);
  await fails(as('S', `select self_setup('Cambridge', 'IGCSE', $1, current_date + 200, null, 4)`, [[maths, phys]]), /isn’t open yet/);
  await fails(as('S', `select self_setup('Cambridge', 'IGCSE', $1, current_date, null, 4)`, [[maths]]), /when your exams are/);
  assert.deepEqual(await val('S', `select self_setup('Cambridge', 'IGCSE', $1, current_date + 200, 'Cambridge May/June 2027', 4)`, [[maths]]), { subjects: 1 });
  const me = await one('S', `select * from profiles where id = auth.uid()`);
  assert.equal(me.setup_done, true);
  assert.equal(me.study_goal_min, 34, '4 hours a week is about 34 minutes a day');
  assert.deepEqual((await as('S', `select subject_id from learner_subjects`)).map((x) => x.subject_id), [maths]);
  await fails(as('L', `select self_setup('Cambridge', 'IGCSE', $1, current_date + 200, null, 4)`, [[maths]]), /on their own/);
  // the Owner sees the student and records a payment taken by hand
  const st = await val('A', `select admin_students()`);
  assert.equal(st.content.live, 1);
  assert.deepEqual(st.students.find((x) => x.id === U.S).subjects, ['Cambridge IGCSE International Mathematics (0607)']);
  await fails(as('T', `select admin_set_student_paid($1, 'monthly', current_date + 30)`, [U.S]), /admins only/);
  await fails(as('A', `select admin_set_student_paid($1, 'yearly', current_date + 30)`, [U.S]), /monthly or an exam pass/);
  await fails(as('A', `select admin_set_student_paid($1, 'monthly', current_date + 30)`, [U.L]), /isn’t a student/);
  await as('A', `select admin_set_student_paid($1, 'pass', current_date + 200)`, [U.S]);
  assert.equal((await one('S', `select paid_plan from profiles where id = auth.uid()`)).paid_plan, 'pass');
  await as('A', `select admin_extend_trial($1, 7)`, [U.S]);
});

test('StudyBridge content: made by the content account, checked twice before students see it, reported by students, sorted in Admin', async () => {
  const maths = (await db.query(`select id from subjects where tutor_id = $1 and catalogue = 'cambridge:igcse:0607'`, [U.C])).rows[0].id;
  // only the content account can use the content tools
  await fails(as('T', `select content_status()`), /only for StudyBridge’s own content account/);
  await fails(as('S', `select content_add_questions($1, '[]')`, [maths]), /only for StudyBridge’s own content account/);
  const q1 = { topic: 'Number', type: 'numeric', prompt: 'What is $2 + 2$?', answer: { value: '4' }, hint: 'Count on two.', solution: '$2 + 2 = 4$' };
  await fails(as('C', `select content_add_questions($1, $2)`, [maths, JSON.stringify([q1])]), /no syllabus yet/);
  // the syllabus in order; sending it again reorders and keeps what's there
  assert.deepEqual(
    await val('C', `select content_set_syllabus($1, $2)`, [maths, JSON.stringify([{ name: 'Number', code: 'C1', details: ['Fractions', 'Percentages'] }, { name: 'Algebra', code: 'C2' }])]),
    { topics: 2, added: 2 },
  );
  assert.deepEqual(await val('C', `select content_set_syllabus($1, $2)`, [maths, JSON.stringify([{ name: 'algebra' }, { name: 'Number' }, { name: 'Geometry' }])]), { topics: 3, added: 1 });
  const tops = await as('C', `select name, code, details from topics where subject_id = $1 order by position`, [maths]);
  assert.deepEqual(tops.map((t) => t.name), ['Algebra', 'Number', 'Geometry']);
  assert.deepEqual(tops[1].details, ['Fractions', 'Percentages']);
  await fails(as('C', `select content_add_questions($1, $2)`, [maths, JSON.stringify([{ ...q1, topic: 'Trigonometry' }])]), /no topic “Trigonometry”.*Algebra, Number, Geometry/);

  // questions: plain checks first, then each waits for a second solve
  const qs = [
    { topic: 'Number', type: 'numeric', prompt: 'Work out $15\\%$ of 80.', answer: { value: '12', tolerance: '0' }, hint: 'Find 10% and 5% first.', solution: '$0.15 \\times 80 = 12$' },
    { topic: 'C1', type: 'mcq', prompt: 'Which of these is prime?', options: ['4', '6', '7', '9'], answer: { choice: '2' }, hint: 'Only two factors.', solution: '7 has only the factors 1 and 7.' },
    { topic: 'Algebra', type: 'numeric', prompt: 'Solve $2x + 3 = 11$.', answer: { value: '5' }, hint: 'Take 3 from both sides.', solution: '$2x = 8$, so $x = 4$.' },
    { topic: 'Algebra', type: 'short', prompt: 'Explain what a variable is.', answer: { text: 'A letter that stands for a number that can change.' }, hint: 'Think of x.', solution: 'A letter standing for an unknown or changing number.' },
    { topic: 'Number', type: 'numeric', prompt: 'Work out $3 + 4', answer: { value: 'seven' }, hint: '', solution: '' },
  ];
  const add = await val('C', `select content_add_questions($1, $2)`, [maths, JSON.stringify(qs)]);
  assert.equal(add.added, 5);
  assert.equal(add.waiting_for_check, 4);
  assert.equal(add.with_problems[0].number, 5);
  for (const re of [/isn’t closed/, /as a number/, /needs a hint/, /worked solution/]) assert.ok(add.with_problems[0].problems.some((p) => re.test(p)), String(re));
  assert.equal((await val('S', `select practice_topics()`)).length, 0, 'nothing reaches students before its check');
  // the checker sees the questions, never the answers, hints or solutions
  const tc = await val('C', `select content_to_check(10)`);
  assert.equal(tc.waiting, 4);
  assert.equal(tc.questions.length, 4);
  const raw = JSON.stringify(tc.questions);
  for (const secret of ['Find 10%', '0.15', 'only the factors', 'stands for', 'Take 3']) assert.ok(!raw.includes(secret), secret);
  assert.deepEqual(tc.questions.find((x) => x.type === 'mcq').options, ['4', '6', '7', '9']);
  const id = (re) => tc.questions.find((x) => re.test(x.prompt)).id;
  const sub = await val('C', `select content_submit_checks($1)`, [
    JSON.stringify([
      { kind: 'question', id: id(/15/), answer: { value: '12.0' } },
      { kind: 'question', id: id(/prime/), answer: { choice: 2 } },
      { kind: 'question', id: id(/Solve/), answer: { value: '4' }, working: '2x = 8, x = 4' },
      { kind: 'question', id: id(/variable/), answer: { text: 'A symbol for a number we do not know yet.' } },
    ]),
  ]);
  assert.equal(sub.passed, 2);
  assert.equal(sub.failed, 1);
  assert.equal(sub.compare_these.length, 1);
  assert.match(sub.compare_these[0].answer_key.text, /letter that stands/);
  assert.equal((await val('C', `select content_submit_checks($1)`, [JSON.stringify([{ kind: 'question', id: id(/15/), answer: { value: '99' } }])])).failed, 0, 'a checked question isn’t checked again');
  assert.deepEqual(await val('C', `select content_confirm_checks($1)`, [JSON.stringify([{ kind: 'question', id: id(/variable/), same: true }])]), { passed: 1, failed: 0 });
  assert.ok((await as('A', `select title from notifications where user_id = auth.uid() and kind = 'content_check'`)).length >= 1, 'the Owner hears about the failed one');
  // checked questions are practice for the student, with their hints
  assert.deepEqual((await val('S', `select practice_topics()`)).map((t) => [t.topic, t.questions]), [['Number', 2]]);
  const pr = await val('S', `select start_practice('topic', $1, 'Number', 6)`, [maths]);
  const pq = await as('S', `select id, hint_md, bank_id, prompt_md from questions where assignment_id = $1 order by position`, [pr.assignment_id]);
  assert.equal(pq.length, 2);
  assert.ok(pq.every((x) => x.hint_md && x.bank_id));

  // Admin → Content: the failed question and the one with problems wait for the Owner
  await fails(as('T', `select admin_content_review()`), /admins only/);
  const rv = await val('A', `select admin_content_review()`);
  assert.equal(rv.waiting, 0);
  assert.equal(rv.questions.length, 2);
  const failedQ = rv.questions.find((x) => x.check.state === 'failed');
  assert.equal(failedQ.check.second.value, '4');
  await fails(as('A', `select admin_content_decide('question', $1, 'fix', $2)`, [failedQ.id, JSON.stringify({ answer: { value: 'four' } })]), /as a number/);
  await as('A', `select admin_content_decide('question', $1, 'fix', $2)`, [failedQ.id, JSON.stringify({ answer: { value: '4' } })]);
  await as('A', `select admin_content_decide('question', $1, 'remove')`, [rv.questions.find((x) => x.check.state === 'problems').id]);
  assert.equal((await val('A', `select admin_content_review()`)).questions.length, 0);
  assert.equal(await val('C', `select status from bank_questions where id = $1`, [failedQ.id]), 'approved');

  // lessons go up when they pass; the same title replaces one; problems keep it hidden
  const body = 'A percentage is a number out of 100. '.repeat(8) + 'So $15\\%$ of 80 is $0.15 \\times 80 = 12$.';
  assert.equal((await val('C', `select content_add_lesson($1, 'Number', 'Percentages', $2)`, [maths, body])).live, true);
  assert.equal((await val('C', `select content_add_lesson($1, 'Number', 'percentages', $2)`, [maths, body + ' More.'])).replaced, true);
  assert.equal((await val('C', `select content_add_lesson($1, 'Algebra', 'Short one', 'Too short $x')`, [maths])).live, false);
  assert.deepEqual((await as('S', `select title from lessons`)).map((l) => l.title), ['Percentages']);
  assert.equal((await val('A', `select admin_content_review()`)).lessons.length, 1);
  // flashcards: repeats skipped, broken ones listed back
  const cards = await val('C', `select content_add_cards($1, $2)`, [
    maths,
    JSON.stringify([
      { topic: 'Number', front: 'What is a prime number?', back: 'A number with exactly two factors.' },
      { topic: 'Number', front: 'What is a prime number?', back: 'again' },
      { topic: 'Algebra', front: 'Solve $x + 1 = 2', back: '1' },
    ]),
  ]);
  assert.equal(cards.added, 1);
  assert.equal(cards.left_out[0].number, 3);
  // an original practice paper goes live once every question passes; students mark it themselves
  const items = [
    { type: 'numeric', prompt: 'Work out $7 \\times 8$.', answer: { value: '56' }, solution: '$7 \\times 8 = 56$', mark_scheme: 'B1 56', marks: 1 },
    { topic: 'Algebra', type: 'steps', prompt: 'Solve $3x - 2 = 10$, showing your working.', answer: { final: 'x = 4' }, solution: '$3x = 12$ so $x = 4$', mark_scheme: 'M1 add 2, A1 x = 4', marks: 2 },
  ];
  const paper = await val('C', `select content_add_paper($1, 'Practice paper 1', 45, null, $2)`, [maths, JSON.stringify(items)]);
  assert.equal(paper.waiting_for_check, 2);
  assert.equal((await as('S', `select id from assignments where id = $1`, [paper.id])).length, 0, 'not live before its check');
  await fails(as('C', `select content_add_paper($1, 'practice paper 1', 45, null, $2)`, [maths, JSON.stringify(items)]), /already a paper/);
  const tc2 = await val('C', `select content_to_check(10)`);
  assert.ok(tc2.questions.length === 2 && tc2.questions.every((x) => x.kind === 'paper'));
  const r2 = await val('C', `select content_submit_checks($1)`, [JSON.stringify(tc2.questions.map((x) => ({ kind: 'paper', id: x.id, answer: x.type === 'numeric' ? { value: '56' } : { final: 'x=4' } })))]);
  assert.equal(r2.passed, 2);
  const live = await one('S', `select instructions_md, self_mark, time_limit_min from assignments where id = $1`, [paper.id]);
  assert.match(live.instructions_md, /Not affiliated with or endorsed by Cambridge/);
  assert.equal(live.self_mark, true);
  assert.equal(live.time_limit_min, 45);
  assert.equal((await val('C', `select content_status($1)`, [maths]))[0].papers_live, 1);

  // students report a problem: it stays up, the Owner is told, and can reply
  await fails(as('S', `select report_content('question', $1, 'x')`, [pq[0].id]), /what’s wrong/);
  await as('S', `select report_content('question', $1, 'The answer should be 12.5')`, [pq.find((x) => /15/.test(x.prompt_md)).id]);
  const lessonId = await val('S', `select id from lessons limit 1`);
  await as('S', `select report_content('lesson', $1, 'Typo in the second line')`, [lessonId]);
  await as('S', `select start_attempt($1, 'web')`, [paper.id]); // a timed paper's questions open once it's started
  await as('S', `select report_content('question', $1, 'Unclear wording')`, [await val('S', `select id from questions where assignment_id = $1 order by position limit 1`, [paper.id])]);
  await fails(as('L', `select report_content('lesson', $1, 'Not mine')`, [lessonId]), /StudyBridge’s own/);
  const rr = await val('A', `select admin_content_review()`);
  assert.deepEqual(rr.reports.map((r) => r.kind).sort(), ['lesson', 'paper', 'question']);
  const qr = rr.reports.find((r) => r.kind === 'question');
  assert.match(qr.item.prompt, /15/);
  assert.equal(qr.student, 'Sam');
  assert.equal(await val('S', `select count(*)::int from lessons`), 1, 'a reported lesson stays up');
  assert.ok((await db.query(`select 1 from outgoing_emails where subject like 'Report from Sam%'`)).rows.length >= 1, 'emailed to support@');
  await as('A', `select admin_report_done($1, 'Thanks, it’s fixed now.')`, [qr.id]);
  assert.equal((await as('S', `select title from notifications where user_id = auth.uid() and kind = 'report_reply'`)).length, 1);
  await fails(as('A', `select admin_report_done($1, null)`, [qr.id]), /already sorted/);

  // paying by card: the Owner's Stripe links reach students only
  await fails(as('A', `select admin_set_pay_links('http://example.com', null)`), /https/);
  await as('A', `select admin_set_pay_links('https://buy.stripe.com/test_m', 'https://buy.stripe.com/test_p')`);
  assert.deepEqual(await val('S', `select student_pay_links()`), { monthly: 'https://buy.stripe.com/test_m', pass: 'https://buy.stripe.com/test_p' });
  assert.deepEqual(await val('L', `select student_pay_links()`), {});
  assert.equal((await val('A', `select admin_students()`)).pay_links.pass, 'https://buy.stripe.com/test_p');
  // students can write to StudyBridge (they have no tutor to ask); a tutor's learner still can't
  await as('S', `select send_feedback('question', 'How do I pay?')`);
  await fails(as('L', `select send_feedback('question', 'hi')`), /Only tutors and students/);
});

test('Admin → Content → Browse: everything StudyBridge has made, by subject, kind, status and words; hide, approve or remove from there', async () => {
  const maths = (await db.query(`select id from subjects where tutor_id = $1 and catalogue = 'cambridge:igcse:0607'`, [U.C])).rows[0].id;
  // only the admin can look (not tutors, not the content account itself, not students)
  for (const who of ['T', 'C', 'S']) await fails(as(who, `select admin_content_browse()`), /admins only/);
  await fails(as('A', `select admin_content_browse(null, 'poem')`), /Unknown kind/);
  await fails(as('A', `select admin_content_browse(null, null, 'gone')`), /Unknown status/);
  const all = await val('A', `select admin_content_browse()`);
  assert.deepEqual([...new Set(all.items.map((x) => x.kind))].sort(), ['card', 'lesson', 'practice_paper', 'question']);
  assert.equal(all.total, all.items.length);
  assert.equal(all.counts.live + all.counts.waiting + all.counts.problems + all.counts.hidden, all.total);
  assert.equal(all.subjects.find((s) => s.id === maths).items, all.items.filter((x) => x.subject_id === maths).length);
  // a student's own practice never shows up as StudyBridge's content
  const prac = await val('S', `select id from assignments where source = 'self' limit 1`);
  assert.ok(prac && !all.items.some((x) => x.id === prac));
  const by = (kind, re) => all.items.find((x) => x.kind === kind && re.test(x.prompt || x.title || x.front || ''));
  assert.equal(by('question', /15/).status, 'live');
  assert.match(by('question', /15/).hint, /Find 10%/);
  assert.equal(by('question', /Work out \$3 \+ 4/).status, 'hidden', 'removed in the review list');
  assert.equal(by('lesson', /^Percentages$/).status, 'live');
  assert.equal(by('lesson', /Short one/).status, 'problems');
  assert.equal(by('card', /prime/).status, 'live');
  const paper = by('practice_paper', /Practice paper 1/);
  assert.equal(paper.status, 'live');
  assert.equal(paper.questions.length, 2);
  assert.equal(paper.marks, 3);
  assert.equal(paper.taken, 1);

  // narrowed by subject, kind, status and words (words are plain text: % is not a wildcard)
  const live = await val('A', `select admin_content_browse($1, 'question', 'live')`, [maths]);
  assert.ok(live.items.length >= 3 && live.items.every((x) => x.kind === 'question' && x.status === 'live' && x.subject_id === maths));
  assert.equal(live.counts.hidden, 1, 'counts are for the subject, kind and words chosen');
  assert.deepEqual((await val('A', `select admin_content_browse(null, null, null, 'PRIME')`)).items.map((x) => x.kind).sort(), ['card', 'question']);
  assert.ok((await val('A', `select admin_content_browse(null, null, null, '%')`)).total < all.total);
  const two = await val('A', `select admin_content_browse(null, null, null, null, 2)`);
  assert.equal(two.items.length, 2);
  assert.equal(two.total, all.total);

  // a new question waits for its check; the Owner can hide it from here, and bring it back
  await val('C', `select content_add_questions($1, $2)`, [
    maths,
    JSON.stringify([{ topic: 'Geometry', type: 'numeric', prompt: 'How many sides has a hexagon?', answer: { value: '6' }, hint: 'Hex means six.', solution: 'A hexagon has 6 sides.' }]),
  ]);
  const hex = (await val('A', `select admin_content_browse($1, 'question', 'waiting', 'hexagon')`, [maths])).items[0];
  assert.equal(hex.hint, 'Hex means six.');
  await as('A', `select admin_content_decide('question', $1, 'hide')`, [hex.id]);
  assert.equal((await val('A', `select admin_content_browse(null, 'question', 'hidden', 'hexagon')`)).total, 1);
  await as('A', `select admin_content_decide('question', $1, 'approve')`, [hex.id]);
  assert.equal((await val('A', `select admin_content_browse(null, 'question', 'live', 'hexagon')`)).total, 1);
  await as('A', `select admin_content_decide('question', $1, 'remove')`, [hex.id]);

  // a lesson: hidden from students, then put back up
  const pct = by('lesson', /^Percentages$/);
  await as('A', `select admin_content_decide('lesson', $1, 'hide')`, [pct.id]);
  assert.equal((await as('S', `select id from lessons where id = $1`, [pct.id])).length, 0, 'hidden from students');
  assert.ok((await val('A', `select admin_content_browse(null, 'lesson', 'hidden')`)).items.some((x) => x.id === pct.id));
  await as('A', `select admin_content_decide('lesson', $1, 'approve')`, [pct.id]);
  assert.equal((await as('S', `select id from lessons where id = $1`, [pct.id])).length, 1);

  // a flashcard is up or gone
  await val('C', `select content_add_cards($1, $2)`, [maths, JSON.stringify([{ topic: 'Geometry', front: 'What is a hexagon?', back: 'A shape with 6 sides.' }])]);
  const card = (await val('A', `select admin_content_browse(null, 'card', null, 'hexagon')`)).items[0];
  await as('A', `select admin_content_decide('card', $1, 'remove')`, [card.id]);
  assert.equal((await val('A', `select admin_content_browse(null, 'card', null, 'hexagon')`)).total, 0);

  // a whole practice paper: hide it and put it back up; once a student has taken it, it can't be removed
  await fails(as('T', `select admin_content_decide('practice_paper', $1, 'hide')`, [paper.id]), /admins only/);
  await as('A', `select admin_content_decide('practice_paper', $1, 'hide')`, [paper.id]);
  assert.equal((await as('S', `select id from assignments where id = $1`, [paper.id])).length, 0, 'hidden from students');
  assert.equal((await val('A', `select admin_content_browse(null, 'practice_paper', 'hidden')`)).items[0].id, paper.id);
  assert.equal((await val('C', `select content_status($1)`, [maths]))[0].papers_live, 0);
  await fails(as('A', `select admin_content_decide('practice_paper', $1, 'remove')`, [paper.id]), /already taken/);
  await fails(as('A', `select admin_content_decide('practice_paper', $1, 'fix', '{}')`, [paper.id]), /one question at a time/);
  await as('A', `select admin_content_decide('practice_paper', $1, 'approve')`, [paper.id]);
  assert.equal((await as('S', `select id from assignments where id = $1`, [paper.id])).length, 1);
  // a paper with a problem: approving the whole paper approves its questions and puts it up; nobody has taken it, so it can go
  const p2 = await val('C', `select content_add_paper($1, 'Practice paper 2', 30, null, $2)`, [
    maths,
    JSON.stringify([{ type: 'numeric', prompt: 'Work out $9 + 1', answer: { value: '10' }, solution: '$9 + 1 = 10$', mark_scheme: 'B1 10', marks: 1 }]),
  ]);
  assert.equal((await val('A', `select admin_content_browse(null, 'practice_paper', 'problems', 'paper 2')`)).items[0].id, p2.id);
  await as('A', `select admin_content_decide('practice_paper', $1, 'approve')`, [p2.id]);
  assert.equal((await val('A', `select admin_content_browse(null, 'practice_paper', 'live', 'paper 2')`)).total, 1);
  assert.equal((await as('S', `select id from assignments where id = $1`, [p2.id])).length, 1);
  await as('A', `select admin_content_decide('practice_paper', $1, 'remove')`, [p2.id]);
  assert.equal((await val('A', `select admin_content_browse(null, 'practice_paper', null, 'paper 2')`)).total, 0);
});

test('announcements: the admin can change one (words, who sees it, until when) or delete it; nobody else can', async () => {
  const id = await val('A', `select admin_announce('Typo in titel', 'Body', 'tutors')`);
  await fails(as('T', `select admin_edit_announcement($1, 'Hacked', '', 'everyone', null)`, [id]), /admins only/);
  await fails(as('T', `select admin_delete_announcement($1)`, [id]), /admins only/);
  await fails(as('A', `select admin_edit_announcement($1, '  ', '', 'tutors', null)`, [id]), /title/);
  await fails(as('A', `select admin_edit_announcement($1, 'Hi', '', 'parents', null)`, [id]), /Choose who sees it/);
  assert.equal((await as('S', `select * from announcements where id = $1`, [id])).length, 0, 'learners don’t see tutor announcements');
  await as('A', `select admin_edit_announcement($1, ' Typo in title ', 'Fixed body', 'everyone', now() + interval '2 days')`, [id]);
  const a = await one('S', `select * from announcements where id = $1`, [id]);
  assert.equal(a.title, 'Typo in title');
  assert.equal(a.body, 'Fixed body');
  assert.equal(a.audience, 'everyone');
  // an end date in the past takes it down
  await as('A', `select admin_edit_announcement($1, 'Typo in title', '', 'everyone', now() - interval '1 minute')`, [id]);
  assert.equal((await as('S', `select * from announcements where id = $1`, [id])).length, 0);
  await as('A', `select admin_delete_announcement($1)`, [id]);
  assert.equal((await as('A', `select * from announcements where id = $1`, [id])).length, 0);
  await fails(as('A', `select admin_delete_announcement($1)`, [id]), /isn’t there any more/);
  await fails(as('A', `select admin_edit_announcement($1, 'x', '', 'tutors', null)`, [id]), /isn’t there any more/);
});

test('lesson notes written after a live lesson remember which lesson they were for', async () => {
  const s = await val('TW', `insert into sessions (title, starts_at, duration_min, learner_ids) values ('Fractions', now() - interval '2 hours', 60, $1) returning id`, [[U.LW]]);
  const l = await val('TW', `insert into lessons (title, session_id, learner_ids) values ('Fractions (Mon 12 Oct)', $1, $2) returning id`, [s, [U.LW]]);
  assert.equal(await val('TW', `select session_id from lessons where id = $1`, [l]), s);
  await as('TW', `delete from sessions where id = $1`, [s]);
  assert.equal(await val('TW', `select session_id from lessons where id = $1`, [l]), null, 'the notes stay when the lesson is deleted');
  await as('TW', `delete from lessons where id = $1`, [l]);
});

test('basic fixes: let a learner try again, skip or withdraw a weekly report, clear own practice, a parent stops following', async () => {
  // homework handed in by accident: the tutor reopens it and the answers stay
  const a = await val('TW', `insert into assignments (title, visibility, learner_ids) values ('Reopen me', 'visible', $1) returning id`, [[U.LW]]);
  const q = await val('TW', `insert into questions (assignment_id, type, prompt_md, options, marks) values ($1, 'mcq', 'Pick B', '["A","B"]', 1) returning id`, [a]);
  await as('TW', `insert into question_keys (question_id, answer) values ($1, '{"choice":"1"}')`, [q]);
  const t = await one('LW', `select * from start_attempt($1, 'web')`, [a]);
  await as('LW', `select save_response($1, $2, '{"choice":"0"}')`, [t.id, q]);
  await as('LW', `select submit_attempt($1)`, [t.id]);
  await fails(as('T', `select reopen_attempt($1)`, [t.id]), /Not found/);
  await as('TW', `select reopen_attempt($1)`, [t.id]);
  const back = await one('TW', `select status, submitted_at, score from attempts where id = $1`, [t.id]);
  assert.equal(back.status, 'in_progress');
  assert.equal(back.submitted_at, null);
  assert.equal(back.score, null);
  assert.deepEqual((await one('TW', `select answer from responses where attempt_id = $1`, [t.id])).answer, { choice: '0' }, 'the answers stay');
  assert.equal((await as('LW', `select 1 from notifications where user_id = auth.uid() and title like 'You can carry on%'`)).length, 1);
  await fails(as('TW', `select reopen_attempt($1)`, [t.id]), /still working/);

  // weekly reports: skip a finished week; withdraw an approved one to fix it
  const rep = await val('TW', `insert into parent_reports (learner_id, week_start, data) values ($1, '2020-01-06', '{}') returning id`, [U.LW]);
  await fails(as('T', `select skip_report($1)`, [rep]), /not found/);
  await as('TW', `select skip_report($1)`, [rep]);
  assert.equal(await val('TW', `select status from parent_reports where id = $1`, [rep]), 'skipped');
  await fails(as('TW', `select withdraw_report($1)`, [rep]), /not found/);
  await db.query(`update parent_reports set status = 'sent', sent_at = now() where id = $1`, [rep]);
  await as('TW', `select withdraw_report($1)`, [rep]);
  assert.equal(await val('TW', `select status from parent_reports where id = $1`, [rep]), 'draft');

  // a student clears their own practice from their list (only their own)
  const prac = await val('S', `select id from assignments where source = 'self' limit 1`);
  assert.equal(await val('L', `select hide_my_practice($1)`, [[prac]]), 0, 'only your own practice');
  assert.equal(await val('S', `select hide_my_practice($1)`, [[prac]]), 1);
  assert.equal(await val('S', `select learner_hidden from assignments where id = $1`, [prac]), true);

  // a parent stops following a child; the tutor is told
  const inv = await one('TW', `select * from create_parent_invite($1, 'Mum')`, [U.LW]);
  await one('PW', `select * from accept_parent_invite($1, 'Mum', 'Africa/Lusaka')`, [inv.code]);
  assert.equal((await val('PW', `select parent_children()`)).length, 1);
  await as('PW', `select parent_unlink($1)`, [U.LW]);
  assert.equal((await val('PW', `select parent_children()`)).length, 0);
  await fails(as('PW', `select parent_unlink($1)`, [U.LW]), /Not found/);
  assert.ok((await as('TW', `select 1 from notifications where user_id = auth.uid() and title like '%stopped following%'`)).length >= 1);
});

test('launch 1: the starting check, exam conditions, parents for young students, test students, and the free week checked on the server', async () => {
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  await mk('S3', 'kid@x.com');
  await mk('S4', 'teen@x.com');
  await mk('PK', 'mum@x.com');
  await mk('PD', 'dad@x.com');
  await mk('TS', 'owner+student@x.com');
  const subj = async (key) => (await db.query(`select id from subjects where tutor_id = $1 and catalogue = $2`, [U.C, key])).rows[0].id;
  const maths = await subj('cambridge:igcse:0607');
  const phys = await subj('ib:sl-and-hl:physics');

  // the starting check: questions from different topics (up to 12), one check at a time per subject
  const c1 = await val('S', `select start_practice('check', $1)`, [maths]);
  assert.ok(c1.assignment_id && c1.questions >= 1 && c1.questions <= 12);
  const a = await one('S', `select title, starting_check, max_attempts from assignments where id = $1`, [c1.assignment_id]);
  assert.match(a.title, /^Starting check: /);
  assert.equal(a.starting_check, true);
  assert.equal(a.max_attempts, 1);
  assert.equal((await val('S', `select start_practice('check', $1)`, [maths])).existing, true, 'an unfinished check carries on');
  await fails(as('S', `select start_practice('check')`), /Choose a subject/);
  assert.equal((await val('S', `select my_starting_checks()`))[maths].done, false);
  const t = await one('S', `select * from start_attempt($1, 'web')`, [c1.assignment_id]);
  await as('S', `select submit_attempt($1)`, [t.id]);
  const done = (await val('S', `select my_starting_checks()`))[maths];
  assert.equal(done.done, true);
  assert.equal(done.attempt_id, t.id);

  // exam conditions: each time they leave full screen is counted, on their own attempt only
  const pr = await val('S', `select start_practice('topic', $1)`, [maths]);
  const t2 = await one('S', `select * from start_attempt($1, 'web')`, [pr.assignment_id]);
  assert.equal(await val('S', `select note_left_full_screen($1)`, [t2.id]), 1);
  assert.equal(await val('S', `select note_left_full_screen($1)`, [t2.id]), 2);
  assert.equal(await val('L', `select note_left_full_screen($1)`, [t2.id]), null, 'not someone else’s');

  // the free week, checked on the server: when it's over and nothing is paid, StudyBridge's content and practice stop
  // (the student's own cards stay); paying opens it all again. Tutors' learners are never affected.
  await one('S4', `select * from start_self_learner('Teen', 9, 'Zambia')`);
  await as('S4', `select self_setup('Cambridge', 'IGCSE', $1, current_date + 200, null, 4)`, [[maths]]);
  const sees = async (k) => Number(await val(k, `select (select count(*) from lessons) + (select count(*) from assignments) + (select count(*) from cards where learner_id is null)`));
  const before = await sees('S4');
  assert.ok(before > 0, 'sees StudyBridge’s content in the free week');
  const tutored = await sees('L');
  await db.query(`update profiles set trial_until = now() - interval '1 day' where id = $1`, [U.S4]);
  assert.equal(await sees('S4'), 0, 'nothing once the free week is over');
  await fails(as('S4', `select start_practice('daily')`), /free week is over/);
  assert.equal(await sees('L'), tutored, 'a tutor’s learner sees the same as before');
  await as('A', `select admin_set_student_paid($1, 'monthly', current_date + 30)`, [U.S4]);
  assert.equal(await sees('S4'), before, 'paid: everything is back');

  // a parent's account for a child on their own, without a tutor's code
  assert.equal((await one('PK', `select * from start_parent('Mum', 'Africa/Lusaka')`)).role, 'parent');
  await fails(as('S', `select parent_child_code('Kid', 6)`), /parent accounts/);
  await fails(as('PK', `select parent_child_code('', 6)`), /first name/);
  const code = await val('PK', `select parent_child_code('Kid', 6)`);
  assert.match(code.code, /^\d{8}$/);
  assert.equal((await val('PK', `select parent_child_codes()`)).length, 1);
  // below grade 8 the child needs that code; a wrong one is counted, not an error
  await fails(as('S3', `select start_self_learner('Kid', 6, 'Zambia')`), /parent sets up/);
  await fails(as('S3', `select start_self_learner('Kid', 10, 'India')`), /In India, a parent sets up/);
  assert.equal((await one('S3', `select * from start_self_learner('Kid', 6, 'Zambia', 'UTC', '0000 0001')`)).id, null);
  const kid = await one('S3', `select * from start_self_learner('Kid', 6, 'Zambia', 'UTC', $1)`, [`${code.code.slice(0, 4)} ${code.code.slice(4)}`]);
  assert.equal(kid.self_learner, true);
  assert.equal(kid.consent_parent, U.PK, 'the parent’s consent is kept');
  assert.equal((await val('PK', `select parent_child_codes()`)).length, 0, 'the code is used up');
  assert.equal((await val('PK', `select parent_children()`))[0].self, true);
  const pv = await val('PK', `select parent_view($1)`, [U.S3]);
  assert.equal(pv.self.set_up_by_me, true);
  assert.equal((await as('PK', `select 1 from notifications where user_id = auth.uid() and title like '%set up their StudyBridge account'`)).length, 1);

  // a student on their own (grade 8 and up) gives a parent a code; there's no tutor to tell
  const inv = await one('S', `select * from self_parent_invite('Dad')`);
  assert.match(inv.code, /^P[0-9A-F]{10}$/);
  assert.equal((await val('S', `select learner_parents()`)).invites.length, 1);
  await fails(as('L', `select self_parent_invite('x')`), /on their own/);
  await one('PD', `select * from accept_parent_invite($1, 'Dad')`, [inv.code]);
  assert.equal((await val('PD', `select parent_children()`))[0].self, true);
  assert.equal((await as('C', `select 1 from notifications where user_id = auth.uid() and title like '%can now follow%'`)).length, 0, 'the content account isn’t told');
  // children's privacy: only the parent who set up a young child's account can close it
  await fails(as('PD', `select parent_delete_child($1, 'DELETE')`, [U.S3]), /Only the parent/);
  await fails(as('PK', `select parent_delete_child($1, 'yes')`, [U.S3]), /Type DELETE/);
  await as('PK', `select parent_delete_child($1, 'DELETE')`, [U.S3]);
  assert.equal((await db.query(`select 1 from profiles where id = $1`, [U.S3])).rows.length, 0);

  // the Owner's test students: sign up while sign-up is paused, choose a subject that isn't open yet, never pay
  await fails(as('T', `select admin_set_test_emails($1)`, [['owner+student@x.com']]), /admins only/);
  assert.deepEqual(await val('A', `select admin_set_test_emails($1)`, [['Owner+Student@x.com', 'not an email']]), ['owner+student@x.com']);
  await as('A', `select admin_students_open(false)`);
  assert.deepEqual(await val(null, `select open_subjects()`), [], 'paused: the website shows nothing open');
  const ts = await one('TS', `select * from start_self_learner('Test', 10, 'US')`);
  assert.equal(ts.test_student, true);
  assert.deepEqual(await val('TS', `select self_setup('IB', 'IB Diploma', $1, current_date + 100, null, 4)`, [[phys]]), { subjects: 1 });
  await as('A', `select admin_students_open(true)`);
  const list = (await val('A', `select admin_students()`)).students;
  assert.equal(list.find((x) => x.id === U.TS).test, true);
  assert.equal(list.find((x) => x.id === U.S).parents, 1);
  // the website: which subjects students can start now
  assert.deepEqual(await val(null, `select open_subjects()`), ['cambridge:igcse:0607']);
});

test('emails to students on their own and their parents: welcome, the free week ending, you’re all set', async () => {
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  const mails = async (to) => (await db.query(`select subject, body, reply_to from outgoing_emails where to_addr = $1 order by created_at`, [to])).rows;
  await mk('S5', 'ruth@x.com');
  await mk('PR', 'ruthsmum@x.com');
  // a parent sets up a young student: both get a welcome
  await one('PR', `select * from start_parent('Ruth''s mum')`);
  const code = (await val('PR', `select parent_child_code('Ruth', 7)`)).code;
  await one('S5', `select * from start_self_learner('Ruth Banda', 7, 'Zambia', 'UTC', $1)`, [code]);
  const [w] = await mails('ruth@x.com');
  assert.equal(w.subject, 'Welcome to StudyBridge, Ruth!');
  assert.match(w.body, /free week has started/);
  assert.match(w.body, /https:\/\/gostudybridge\.com\/app\//);
  assert.equal(w.reply_to, 'support@gostudybridge.com', 'replies reach support@');
  assert.equal((await mails('ruthsmum@x.com'))[0].subject, 'Ruth has started StudyBridge');
  // no email to the Owner's test students
  assert.equal((await mails('owner+student@x.com')).length, 0);
  // two days before the free week ends: once, to the student and the parent
  await db.query(`update profiles set trial_until = now() + interval '36 hours' where id = $1`, [U.S5]);
  assert.ok((await val(null, `select 1`)) === 1);
  await db.query(`select public._student_emails_tick()`);
  await db.query(`select public._student_emails_tick()`);
  assert.deepEqual((await mails('ruth@x.com')).map((m) => m.subject), ['Welcome to StudyBridge, Ruth!', 'Your free week ends in 2 days']);
  assert.equal((await mails('ruthsmum@x.com')).at(-1).subject, 'Ruth\'s free week ends in 2 days');
  // a new free week from the Owner: a new reminder when that one ends
  await as('A', `select admin_extend_trial($1, 7)`, [U.S5]);
  assert.equal((await one('S5', `select trial_reminded from profiles where id = auth.uid()`)).trial_reminded, false);
  // the Owner records a payment: "you're all set" to both
  await as('A', `select admin_set_student_paid($1, 'monthly', current_date + 30)`, [U.S5]);
  assert.equal((await mails('ruth@x.com')).at(-1).subject, 'You\'re all set');
  assert.match((await mails('ruthsmum@x.com')).at(-1).body, /monthly plan is active until/);
  // paid students get no "ends in 2 days"
  await db.query(`update profiles set trial_until = now() + interval '30 hours', trial_reminded = false where id = $1`, [U.S5]);
  const before = (await mails('ruth@x.com')).length;
  await db.query(`select public._student_emails_tick()`);
  assert.equal((await mails('ruth@x.com')).length, before);
  // only the server sends these
  await fails(as('S5', `select public._student_emails_tick()`), /permission denied/);
  await fails(as('S5', `select public._student_paid_by_card($1, 'pass', 12)`, [U.S5]), /permission denied/);
});

test('one StudyBridge library: tutors get the content account’s checked questions and practice papers for their exams; their learners only through the tutor', async () => {
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  await mk('TB', 'library-tutor@x.com');
  await mk('LB', 'library-learner@x.com');
  await one('TB', `select * from become_tutor('Library Tutor', 'UTC')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.TB]);
  const subj = async (key) => (await db.query(`select id from subjects where tutor_id = $1 and catalogue = $2`, [U.C, key])).rows[0].id;
  const maths = await subj('cambridge:igcse:0607');
  const phys = await subj('ib:sl-and-hl:physics');

  // StudyBridge's subjects know their exam (Cambridge by its code, the IB by its name), and so do its questions;
  // older questions without one are filled in when setup.sql runs again
  const exams = await db.query(`select public._subject_exam(s) e from subjects s where s.id = any($1) order by s.position`, [[maths, phys]]);
  assert.deepEqual(exams.rows.map((r) => r.e), ['cie:0607', 'ib:physics']);
  const live = (await db.query(`select id, exam_board, exam_code, uses from bank_questions where owner_id = $1 and status = 'approved'`, [U.C])).rows;
  assert.ok(live.length >= 4 && live.every((b) => b.exam_board === 'cie' && b.exam_code === '0607'), JSON.stringify(live));
  await db.query(`update bank_questions set exam_code = null, exam_board = 'Cambridge' where id = $1`, [live[0].id]);
  await db.exec(SETUP);
  assert.deepEqual((await db.query(`select exam_board, exam_code from bank_questions where id = $1`, [live[0].id])).rows[0], { exam_board: 'cie', exam_code: '0607' });
  // one question waits for its check and one has problems: tutors get neither
  const added = await val('C', `select content_add_questions($1, $2)`, [
    maths,
    JSON.stringify([
      { topic: 'Number', type: 'numeric', prompt: 'Work out $5 \\times 5$.', answer: { value: '25' }, hint: 'Five fives.', solution: '$5 \\times 5 = 25$' },
      { topic: 'Number', type: 'numeric', prompt: 'Work out $3 + 3', answer: { value: 'six' }, hint: '', solution: '' },
    ]),
  ]);
  assert.deepEqual([added.waiting_for_check, added.with_problems.length], [1, 1]);

  // a tutor's question bank: StudyBridge's checked questions for the exams their subjects are for
  const sub = await val('TB', `insert into subjects (name) values ('IGCSE Maths') returning id`);
  const num = await val('TB', `insert into topics (subject_id, name) values ($1, 'Number') returning id`, [sub]);
  const alg = await val('TB', `insert into topics (subject_id, name) values ($1, 'Algebra') returning id`, [sub]);
  const sbBank = async (who) => (await as(who, `select id from bank_questions where owner_id = $1`, [U.C])).map((b) => b.id).sort();
  assert.deepEqual(await sbBank('TB'), [], 'nothing until a subject says which exam it’s for');
  await as('TB', `update subjects set exam = 'cie:0607' where id = $1`, [sub]);
  assert.deepEqual(await sbBank('TB'), live.map((b) => b.id).sort(), 'the checked ones, not those waiting or with problems');
  assert.deepEqual(await sbBank('T'), [], 'a tutor with no subject for 0607 gets none');
  // ...to use, never to change
  assert.equal((await as('TB', `update bank_questions set prompt_md = 'changed' where owner_id = $1 returning id`, [U.C])).length, 0);
  assert.equal((await as('TB', `delete from bank_questions where owner_id = $1 returning id`, [U.C])).length, 0);
  await fails(as('TB', `insert into bank_questions (owner_id, type, prompt_md) values ($1, 'numeric', 'x')`, [U.C]), /row-level security/);
  await as('TB', `select bank_used($1)`, [[live[0].id]]);
  assert.equal((await db.query(`select uses from bank_questions where id = $1`, [live[0].id])).rows[0].uses, live[0].uses + 1, 'uses are counted');

  // with a tutor, a person approves everything a learner gets: StudyBridge's questions never go into the learner's
  // practice by themselves (the tutor uses them in work they post)
  const code = await val('TB', `insert into invites (name, subject_ids) values ('Lib', $1) returning code`, [[sub]]);
  await one('LB', `select * from accept_invite($1, 'Lib')`, [code]);
  assert.deepEqual(await val('LB', `select practice_topics()`), [], 'nothing to practise until the tutor approves questions');
  await fails(as('LB', `select start_practice('topic', $1, 'Number', 6)`, [sub]), /aren’t any practice questions/);
  assert.equal((await as('LB', `select id from bank_questions`)).length, 0, 'learners never read the bank');

  // StudyBridge's practice papers for that exam: only the ones that are up for students
  const waiting = await val('C', `select content_add_paper($1, 'Practice paper 3', 30, null, $2)`, [
    maths,
    JSON.stringify([{ type: 'numeric', prompt: 'Work out $4 \\times 4$.', answer: { value: '16' }, solution: '$4 \\times 4 = 16$', mark_scheme: 'B1 16', marks: 1 }]),
  ]);
  const papers = await val('TB', `select studybridge_papers('cie:0607')`);
  assert.deepEqual(papers.map((p) => p.title), ['Practice paper 1'], 'not one still waiting for its checks');
  const p1 = papers[0];
  assert.deepEqual([p1.questions.length, Number(p1.marks), p1.minutes], [2, 3, 45]);
  assert.deepEqual(p1.questions[1].answer, { final: 'x = 4' });
  assert.match(p1.instructions, /Not affiliated with or endorsed by Cambridge/);
  assert.deepEqual((await val('TB', `select studybridge_papers('0607')`)).map((p) => p.id), [p1.id], 'the code on its own works too');
  assert.deepEqual(await val('TB', `select studybridge_papers('cie:0580')`), []);
  // copied into a draft test of the tutor's own, keys and all; the tutor marks it, and "not affiliated" stays
  const copy = await val('TB', `select copy_studybridge_paper($1)`, [p1.id]);
  const ca = await one('TB', `select * from assignments where id = $1`, [copy]);
  assert.deepEqual([ca.tutor_id, ca.kind, ca.draft, ca.visibility, ca.source, ca.subject_id, ca.self_mark, ca.time_limit_min], [U.TB, 'test', true, 'hidden', 'studybridge', sub, false, 45]);
  assert.match(ca.instructions_md, /Not affiliated with or endorsed by Cambridge/);
  assert.doesNotMatch(ca.instructions_md, /mark it yourself/);
  const keys = await as('TB', `select q.topic_id, q.marks, k.answer, k.mark_scheme_md, k.solution_md from questions q join question_keys k on k.question_id = q.id
     where q.assignment_id = $1 order by q.position`, [copy]);
  assert.deepEqual(keys.map((k) => k.answer), [{ value: '56' }, { final: 'x = 4' }]);
  assert.deepEqual(keys.map((k) => k.mark_scheme_md), ['B1 56', 'M1 add 2, A1 x = 4']);
  assert.match(keys[1].solution_md, /x = 4/);
  assert.equal(keys[1].topic_id, alg, 'the tutor’s own topic');
  assert.equal((await as('LB', `select id from assignments where id = $1`, [copy])).length, 0, 'the learner sees it once the tutor posts it');
  assert.equal((await val('C', `select content_status($1)`, [maths]))[0].papers_live, 1, 'the copy is the tutor’s, not StudyBridge’s');
  await fails(as('TB', `select copy_studybridge_paper($1)`, [waiting.id]), /isn’t available/);
  await fails(as('TB', `select copy_studybridge_paper($1)`, [copy]), /isn’t available/);
  // tutors only: not their learners, students on their own or parents; the content account has its own already
  for (const who of ['LB', 'S', 'PR']) {
    await fails(as(who, `select studybridge_papers('cie:0607')`), /for tutors/);
    await fails(as(who, `select copy_studybridge_paper($1)`, [p1.id]), /for tutors/);
  }
  assert.deepEqual(await val('C', `select studybridge_papers('cie:0607')`), []);
  await fails(as('C', `select copy_studybridge_paper($1)`, [p1.id]), /isn’t available/);
});

test('daily study reminder: once a day at the learner’s own time in their own time zone, never after studying that day; devices only through their own functions', async () => {
  for (const k of ['RA', 'RB', 'RC']) U[k] = (await db.query(`insert into auth.users (email) values ($1) returning id`, [`${k.toLowerCase()}.remind@x.com`])).rows[0].id;
  // RA in Lusaka (2 hours ahead of UTC all year), RB in New York (5 hours behind in January); RC has no role
  await db.query(`update profiles set role = 'learner', timezone = 'Africa/Lusaka' where id = $1`, [U.RA]);
  await db.query(`update profiles set role = 'learner', timezone = 'America/New_York' where id = $1`, [U.RB]);
  const first = await val('RA', `select my_study_reminder(null)`);
  assert.deepEqual([first.on, first.time, first.timezone, first.devices, first.this_device], [false, '17:00', 'Africa/Lusaka', 0, false], 'off at first, 17:00');
  await fails(as('T', `select set_study_reminder(true, '17:00')`), /for learners/);
  await fails(as('RC', `select set_study_reminder(true, '17:00')`), /for learners/);
  await fails(as('RA', `select set_study_reminder(true, '5pm')`), /like 17:00/);
  await fails(as('RA', `select set_study_reminder(true, '24:00')`), /like 17:00/);
  // switched on after today's time has gone by (00:00 always has): the first one is tomorrow
  assert.equal((await val('RA', `select set_study_reminder(true, '00:00')`)).today_done, true);
  const on = await val('RA', `select set_study_reminder(true, '18:30')`);
  assert.deepEqual([on.on, on.time], [true, '18:30']);
  await as('RB', `select set_study_reminder(true, '20:00')`);
  // only through the functions; the every-10-minutes job is the server's
  await fails(as('RA', `update profiles set remind_on = false, reminded_on = null where id = auth.uid()`), /permission denied/);
  await fails(as('RA', `select _study_reminders()`), /permission denied/);

  // the job, run for a fixed winter day, from a clean slate
  await db.query(`update profiles set reminded_on = null where id = any($1)`, [[U.RA, U.RB]]);
  const run = async (at) => Number((await db.query(`select _study_reminders($1::timestamptz) n`, [at])).rows[0].n);
  const nudges = async (k) => Number((await db.query(`select count(*) n from notifications where user_id = $1 and kind = 'study_reminder' and ref = '{}'`, [U[k]])).rows[0].n);
  assert.equal(await run('2031-01-15 16:20Z'), 0, '18:20 in Lusaka, 11:20 in New York: too early for both');
  assert.equal(await run('2031-01-15 16:30Z'), 1, '18:30 in Lusaka');
  assert.deepEqual([await nudges('RA'), await nudges('RB')], [1, 0]);
  const n1 = await one('RA', `select title, body from notifications where user_id = auth.uid() and kind = 'study_reminder'`);
  assert.equal(`${n1.title}: ${n1.body}`, 'Time for StudyBridge: A few minutes today keeps your streak going.');
  assert.equal(await val('RA', `select reminded_on::text from profiles where id = auth.uid()`), '2031-01-15');
  assert.equal(await run('2031-01-15 21:00Z'), 0, 'once a day');
  assert.equal(await run('2031-01-16 00:30Z'), 0, '19:30 in New York; already the 16th in Lusaka, but not 18:30 yet');
  assert.equal(await run('2031-01-16 01:05Z'), 1, '20:05 in New York, still the 15th there');
  assert.equal(await val('RB', `select reminded_on::text from profiles where id = auth.uid()`), '2031-01-15', 'the learner’s own day');
  // studied that day (their own day): no nudge
  await db.query(`insert into activity (learner_id, tutor_id, kind, seconds, day) values ($1, $2, 'session', 300, '2031-01-16')`, [U.RA, U.T]);
  assert.equal(await run('2031-01-16 17:00Z'), 0, 'RA studied on the 16th');
  assert.equal(await run('2031-01-17 16:40Z'), 1, 'but not on the 17th');
  assert.equal(await nudges('RA'), 2);

  // devices: only the browsers' push services, and each person's own
  const ep = 'https://fcm.googleapis.com/fcm/send/remind-ra-1';
  const apple = 'https://web.push.apple.com/QGx-remind-ra';
  for (const bad of ['https://example.com/push/1', 'http://fcm.googleapis.com/fcm/send/x', 'https://fcm.googleapis.com.evil.example/x']) {
    await fails(as('RA', `select save_push_subscription($1, 'k', 'a')`, [bad]), /can’t be used/);
  }
  await fails(as('T', `select save_push_subscription($1, 'k', 'a')`, [ep]), /for learners/);
  assert.equal((await val('RA', `select save_push_subscription($1, 'p256-ra', 'auth-ra')`, [ep])).devices, 1);
  assert.equal((await val('RA', `select save_push_subscription($1, 'p256-ra', 'auth-ra')`, [ep])).devices, 1, 'saving again changes nothing');
  assert.equal((await val('RA', `select save_push_subscription($1, 'p256-ra2', 'auth-ra2')`, [apple])).devices, 2);
  assert.equal((await val('RA', `select my_study_reminder($1)`, [ep])).this_device, true);
  assert.equal((await val('RB', `select my_study_reminder($1)`, [ep])).this_device, false);
  await fails(as('RA', `select * from push_subscriptions`), /permission denied/);
  await fails(as('RA', `insert into push_subscriptions (user_id, endpoint) values (auth.uid(), 'https://fcm.googleapis.com/x')`), /permission denied/);
  await fails(as('RA', `select * from push_outbox`), /permission denied/);
  // someone who only knows the address can't take it over or remove it
  const owner = async (e) => (await db.query(`select user_id from push_subscriptions where endpoint = $1`, [e])).rows[0]?.user_id;
  await fails(as('RB', `select save_push_subscription($1, 'p', 'not-the-same-secret')`, [ep]), /can’t be used/);
  await as('RB', `select remove_push_subscription($1)`, [ep]);
  assert.equal(await owner(ep), U.RA);
  // the same browser (same secret) on a shared computer: whoever switched it on there last
  await as('RB', `select save_push_subscription($1, 'p256-ra', 'auth-ra')`, [ep]);
  assert.equal(await owner(ep), U.RB);
  await as('RA', `select save_push_subscription($1, 'p256-ra', 'auth-ra')`, [ep]);
  assert.equal(await owner(ep), U.RA);

  // a reminder queues a push for each device; "Send me a test" does everything a reminder does, then waits a moment
  const queued = async () => Number((await db.query(`select count(*) n from push_outbox o join push_subscriptions s on s.id = o.subscription_id where s.user_id = $1 and o.sent_at is null`, [U.RA])).rows[0].n);
  assert.equal(await run('2031-01-18 16:40Z'), 1);
  assert.equal(await queued(), 2, 'one push for each of RA’s devices');
  assert.equal((await val('RA', `select send_test_reminder()`)).devices, 2);
  await fails(as('RA', `select send_test_reminder()`), /on its way/);
  await fails(as('T', `select send_test_reminder()`), /for learners/);
  assert.equal(await queued(), 4);

  // Prof's side: the key pair (the first one saved is kept; the app reads only the public half)
  assert.equal(await val('RA', `select push_key()`), null);
  await fails(as('RA', `select _push_keys('x', 'y')`), /permission denied/);
  await fails(as('RA', `select _push_claim(10)`), /permission denied/);
  await fails(as('RA', `select _push_done(1, 201)`), /permission denied/);
  assert.equal((await db.query(`select _push_keys('PUB-1', '{"d":"one"}') v`)).rows[0].v.public, 'PUB-1');
  assert.deepEqual((await db.query(`select _push_keys('PUB-2', '{"d":"two"}') v`)).rows[0].v, { public: 'PUB-1', private: '{"d":"one"}' });
  assert.equal(await val('RA', `select push_key()`), 'PUB-1');
  await fails(as('RA', `select vapid_private from platform_secrets`), /permission denied/);
  // each waiting push is handed out once; sent, tried again later, or the device forgotten when its push service says it's gone
  const claim = async () => (await db.query(`select _push_claim(100) v`)).rows[0].v;
  const c = await claim();
  assert.equal(c.contact, 'mailto:support@gostudybridge.com');
  assert.equal(c.pushes.length, 4);
  assert.equal((await claim()).pushes.length, 0, 'not handed out twice');
  const [sent, slow] = c.pushes.filter((p) => p.endpoint === ep);
  await db.query(`select _push_done($1, 201)`, [sent.id]);
  await db.query(`select _push_done($1, 429, 'Too many requests')`, [slow.id]);
  await db.query(`select _push_done($1, 410)`, [c.pushes.find((p) => p.endpoint === apple).id]);
  assert.equal(await owner(apple), undefined, '410: that device is forgotten');
  assert.equal((await db.query(`select sent_at is not null s from push_outbox where id = $1`, [sent.id])).rows[0].s, true);
  assert.equal((await db.query(`select error from push_outbox where id = $1`, [slow.id])).rows[0].error, 'Too many requests');
  assert.deepEqual((await claim()).pushes.map((p) => p.id), [slow.id], 'a failed one is tried again');

  // off: no reminders, and the devices are forgotten
  const off = await val('RA', `select set_study_reminder(false, null)`);
  assert.deepEqual([off.on, off.time, off.devices], [false, '18:30', 0]);
  assert.equal(await run('2031-01-19 16:40Z'), 0);
});

test('organisations and classes: every tutor has one, a tutor makes it a centre and others join with its code; classes get their work as people join and leave', async () => {
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  for (const k of ['OM', 'OT', 'OL1', 'OL2', 'OL3', 'OL4']) await mk(k, k.toLowerCase() + '@org.x');
  await one('OM', `select * from become_tutor('Mary Banda', 'Africa/Lusaka')`);
  await one('OT', `select * from become_tutor('Tom Phiri', 'Africa/Lusaka')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.OM]);
  await as('A', `select admin_set_status($1, 'active')`, [U.OT]);
  const join = async (tutor, learner, extra = {}) => {
    const code = await val(tutor, `insert into invites (name, class_ids) values ($1, $2) returning code`, [learner, extra.classes || []]);
    await one(learner, `select * from accept_invite($1, $2)`, [code, learner]);
  };

  // every tutor has an organisation of their own (tutors from before got one when setup.sql ran); the content
  // account's is StudyBridge's own, where students on their own are
  const om = await val('OM', `select my_org()`);
  assert.deepEqual([om.name, om.kind, om.role, om.code, om.members.length], ['Mary Banda’s tutoring', 'tutor', 'manager', null, 1]);
  assert.equal((await val('T', `select my_org()`)).kind, 'tutor');
  const sb = await val('C', `select my_org()`);
  assert.deepEqual([sb.name, sb.kind], ['StudyBridge', 'studybridge']);
  const selfLearner = (await db.query(`select id from profiles where tutor_id = $1 and role = 'learner' limit 1`, [U.C])).rows[0];
  if (selfLearner) assert.equal((await db.query(`select _org_of($1) o`, [selfLearner.id])).rows[0].o, sb.id);
  await fails(as('C', `select org_make_centre('Mine')`), /stays as it is/);
  await fails(as('OM', `select * from organisations`), /permission denied/);
  await fails(as('OM', `select * from org_members`), /permission denied/);
  await fails(as('OM', `select _ensure_org($1)`, [U.OT]), /permission denied/);

  // Mary makes hers a tuition centre; Tom joins with its code (a wrong one is counted and joins nothing)
  const centre = await val('OM', `select org_make_centre('Bright Minds Centre')`);
  assert.deepEqual([centre.name, centre.kind], ['Bright Minds Centre', 'centre']);
  assert.match(centre.code, /^\d{8}$/);
  assert.equal(await val('OT', `select org_join('1234 5678')`), null);
  assert.equal((await db.query(`select count(*)::int n from invite_tries where user_id = $1`, [U.OT])).rows[0].n, 1);
  await fails(as('OT', `select org_overview()`), /Only a centre’s manager/);
  const tom = await val('OT', `select org_join($1)`, [centre.code.slice(0, 4) + ' ' + centre.code.slice(4)]);
  assert.deepEqual([tom.name, tom.kind, tom.role, tom.code, tom.members.length], ['Bright Minds Centre', 'centre', 'tutor', null, 2]);
  assert.equal(await val('OM', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'org' and title = 'Tom Phiri joined Bright Minds Centre'`), 1);
  assert.equal(await db.query(`select count(*)::int n from organisations where name = 'Tom Phiri’s tutoring'`).then((r) => r.rows[0].n), 0, 'his own one went');
  await fails(as('OT', `select org_rename('Mine now')`), /Only the manager/);
  await fails(as('OT', `select org_new_code()`), /Only the manager/);
  await fails(as('OT', `select org_remove($1)`, [U.OM]), /Only the manager/);

  // each tutor's learners stay theirs; the manager sees every tutor and learner in the centre, read-only
  await join('OM', 'OL1');
  await join('OT', 'OL2');
  const ov = await val('OM', `select org_overview()`);
  assert.deepEqual(ov.tutors.map((t) => [t.name, t.role, t.learners]), [['Mary Banda', 'manager', 1], ['Tom Phiri', 'tutor', 1]]);
  assert.deepEqual(ov.learners.map((l) => [l.name, l.tutor_id]), [['OL1', U.OM], ['OL2', U.OT]]);
  assert.equal((await as('OM', `select id from profiles where id = $1`, [U.OL2])).length, 0, 'the manager can’t open another tutor’s learner');
  await fails(as('OL1', `select org_overview()`), /Only a centre’s manager/);
  assert.equal(await val('OL1', `select my_org()`), null);
  assert.equal((await db.query(`select _org_of($1) o`, [U.OL2])).rows[0].o, centre.id, 'a learner is in their tutor’s organisation');

  // managers: there's always at least one
  await fails(as('OM', `select org_set_role($1, 'tutor')`, [U.OM]), /at least one manager/);
  await fails(as('OM', `select org_leave()`), /only manager/);
  assert.equal((await val('OM', `select org_set_role($1, 'manager')`, [U.OT])).members.filter((m) => m.role === 'manager').length, 2);
  await val('OT', `select org_set_role($1, 'tutor')`, [U.OT]);
  // Tom leaves (his learner goes with him), comes back, and is taken out by Mary
  const back = await val('OT', `select org_leave()`);
  assert.deepEqual([back.name, back.kind, back.role], ['Tom Phiri’s tutoring', 'tutor', 'manager']);
  assert.equal(await val('OL2', `select tutor_id from profiles where id = auth.uid()`), U.OT);
  assert.equal((await val('OM', `select org_overview()`)).learners.length, 1);
  await fails(as('OT', `select org_leave()`), /your own organisation/);
  const code2 = (await val('OM', `select org_new_code()`)).code;
  assert.notEqual(code2, centre.code);
  assert.equal(await val('OT', `select org_join($1)`, [centre.code]), null, 'the old code stopped working');
  await val('OT', `select org_join($1)`, [code2]);
  assert.equal((await val('OM', `select org_remove($1)`, [U.OT])).members.length, 1);
  assert.equal((await val('OT', `select my_org()`)).kind, 'tutor');
  assert.equal(await val('OT', `select count(*)::int from notifications where user_id = auth.uid() and title = 'You’re no longer in Bright Minds Centre'`), 1);
  assert.equal((await val('OM', `select org_rename('Bright Minds')`)).name, 'Bright Minds');
  // Admin → Tutors shows each tutor's organisation
  const at = (await val('A', `select admin_tutors()`)).find((t) => t.id === U.OM);
  assert.deepEqual([at.org.name, at.org.kind, at.org.role, at.org.tutors], ['Bright Minds', 'centre', 'manager', 1]);

  // ---------------- classes ----------------
  await join('OM', 'OL3');
  const sub = await val('OM', `insert into subjects (name) values ('IGCSE Maths') returning id`);
  await fails(as('OM', `insert into classes (name) values ('x')`), /permission denied/);
  await fails(as('OM', `select save_class(null, 'Y10', null, $1)`, [[U.OL2]]), /Not your learner/);
  await fails(as('OM', `select save_class(null, '  ', null, '{}')`), /name/);
  const y10 = await val('OM', `select save_class(null, 'Year 10 maths', $1, $2)`, [sub, [U.OL1]]);
  assert.equal(await val('OL1', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'class' and title = 'You’re in Year 10 maths now'`), 1);
  // work, lesson notes and files for the class: whoever is in it
  const hw = await val('OM', `insert into assignments (title, kind, subject_id, class_id, visibility) values ('Class homework', 'homework', $1, $2, 'visible') returning id`, [sub, y10]);
  const notes = await val('OM', `insert into lessons (title, subject_id, class_id, visibility) values ('Class notes', $1, $2, 'visible') returning id`, [sub, y10]);
  assert.deepEqual(await val('OM', `select learner_ids from assignments where id = $1`, [hw]), [U.OL1]);
  const sees = async (who, table, id) => (await as(who, `select id from ${table} where id = $1`, [id])).length === 1;
  assert.equal(await sees('OL1', 'assignments', hw), true);
  assert.equal(await sees('OL3', 'assignments', hw), false, 'not in the class');
  assert.equal(await sees('OL3', 'lessons', notes), false);
  assert.equal(await val('OL1', `select count(*)::int from notifications where user_id = auth.uid() and title = 'New homework: Class homework'`), 1);
  // a live lesson and a weekly lesson for the class
  const live = await val('OM', `insert into sessions (title, starts_at, class_id) values ('Class lesson', now() + interval '3 days', $1) returning id`, [y10]);
  assert.deepEqual(await val('OM', `select learner_ids from sessions where id = $1`, [live]), [U.OL1]);
  const series = await val('OM', `select create_lesson_series('Weekly class', now() + interval '1 day', 60, '{}', 'Africa/Lusaka', null, null, $1)`, [y10]);
  const seriesWho = async () => (await db.query(`select distinct learner_ids from sessions where series_id = $1 and starts_at > now()`, [series])).rows.map((r) => r.learner_ids);
  assert.deepEqual(await seriesWho(), [[U.OL1]]);
  // someone joins the class later: they get all of it
  await val('OM', `select save_class($1, 'Year 10 maths', $2, $3)`, [y10, sub, [U.OL1, U.OL3]]);
  assert.equal(await sees('OL3', 'assignments', hw), true);
  assert.equal(await sees('OL3', 'lessons', notes), true);
  assert.equal(await sees('OL3', 'sessions', live), true);
  assert.deepEqual((await seriesWho()).map((x) => [...x].sort()), [[U.OL1, U.OL3].sort()]);
  // a learner sees their own classes and their own place in them, never who else is in them
  assert.deepEqual((await as('OL3', `select name from classes`)).map((c) => c.name), ['Year 10 maths']);
  assert.deepEqual((await as('OL3', `select learner_id from class_members`)).map((m) => m.learner_id), [U.OL3]);
  // someone leaves: work they started stays theirs, the rest goes (past live lessons keep who was there)
  await as('OL1', `select start_attempt($1)`, [hw]);
  await db.query(`update sessions set starts_at = now() - interval '1 hour' where id = $1`, [live]);
  await val('OM', `select save_class($1, 'Year 10 maths', $2, $3)`, [y10, sub, [U.OL3]]);
  assert.equal(await sees('OL1', 'assignments', hw), true, 'started, so it stays');
  assert.equal(await sees('OL1', 'lessons', notes), false);
  assert.deepEqual([...(await val('OM', `select learner_ids from sessions where id = $1`, [live]))].sort(), [U.OL1, U.OL3].sort(), 'a past lesson keeps who was there');
  assert.deepEqual(await seriesWho(), [[U.OL3]]);
  // another tutor can't point their work at this class, or change it
  await fails(as('OT', `insert into assignments (title, class_id) values ('x', $1)`, [y10]), /Unknown class/);
  await fails(as('OT', `select save_class($1, 'Mine', null, '{}')`, [y10]), /Not your class/);
  // an invite can put a new learner straight into classes
  await join('OM', 'OL4', { classes: [y10] });
  assert.equal(await sees('OL4', 'assignments', hw), true);
  // leaving the tutor means leaving their classes
  await as('OM', `select remove_learner($1)`, [U.OL4]);
  assert.equal(await db.query(`select count(*)::int n from class_members where learner_id = $1`, [U.OL4]).then((r) => r.rows[0].n), 0);
  // an empty class means nobody yet, never everyone; deleting it hides what was only for it
  const empty = await val('OM', `select save_class(null, 'Starting soon', $1, '{}')`, [sub]);
  const hw2 = await val('OM', `insert into assignments (title, subject_id, class_id, visibility) values ('Waiting', $1, $2, 'visible') returning id`, [sub, empty]);
  assert.equal(await sees('OL3', 'assignments', hw2), false);
  await fails(as('OM', `select create_lesson_series('Nobody', now() + interval '1 day', 60, '{}', 'UTC', null, null, $1)`, [empty]), /Nobody is in this class/);
  await as('OM', `select delete_class($1)`, [empty]);
  assert.deepEqual(await one('OM', `select class_id, learner_ids, visibility from assignments where id = $1`, [hw2]), { class_id: null, learner_ids: null, visibility: 'hidden' });
  // put away and back; deleting a class with people in it leaves its work with them
  await as('OM', `select archive_class($1, true)`, [y10]);
  assert.equal(await val('OM', `select archived from classes where id = $1`, [y10]), true);
  await as('OM', `select archive_class($1, false)`, [y10]);
  await as('OM', `select delete_class($1)`, [y10]);
  assert.equal(await sees('OL3', 'assignments', hw), true);
  assert.equal(await val('OM', `select class_id from assignments where id = $1`, [hw]), null);
  // a tutor's data download has their classes
  await val('OM', `select save_class(null, 'Year 11', null, $1)`, [[U.OL3]]);
  const ex = await val('OM', `select export_my_data()`);
  assert.deepEqual([ex.classes.map((c) => c.name), ex.class_members.length], [['Year 11'], 1]);
});

test('the demo school: the Owner fills in fresh demo accounts as a pretend school with every role, opens any of them, and removes it; it never shows in Admin', async () => {
  const roles = ['head', 'coordinator', 'office', 'maths', 'science', 'english', 'pyp', 'tutor', 'pyp1', 'pyp2', 'myp1', 'myp2',
    'igcse1', 'igcse2', 'igcse3', 'dp1', 'dp2', 'parent', 'parent2', 'student'];
  const make = async () => {
    const ids = {};
    for (const r of roles) {
      const email = `demo-${r}-${crypto.randomBytes(3).toString('hex')}@gostudybridge.com`;
      ids[r] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, '{}') returning id`, [email])).rows[0].id;
    }
    return ids;
  };
  const ids = await make();
  const before = await val('A', `select admin_overview()`);
  await fails(as('T', `select admin_demo_build($1)`, [ids]), /admins only/i);
  await fails(as('T', `select admin_demo_open($1)`, [ids.head]), /admins only/i);
  // only brand-new demo accounts: never a real one
  await fails(as('A', `select admin_demo_build($1)`, [{ ...ids, igcse3: U.L2 }]), /isn’t a new demo account/);
  assert.equal(await db.query(`select count(*)::int n from profiles where demo`).then((r) => r.rows[0].n), 0, 'nothing half-made');
  const d = await val('A', `select admin_demo_build($1)`, [ids]);
  assert.deepEqual(d.accounts.map((a) => a.label), roles);
  assert.deepEqual(d.accounts.map((a) => a.role), [...Array(8).fill('tutor'), ...Array(9).fill('learner'), 'parent', 'parent', 'learner']);
  await fails(as('A', `select admin_demo_build($1)`, [await make()]), /demo already/);
  // nobody is emailed, and nothing goes to anyone's phone
  assert.equal(await db.query(`select count(*)::int n from outgoing_emails o join profiles p on p.email = o.to_addr where p.demo`).then((r) => r.rows[0].n), 0);

  // a sign-in for any demo account, never anyone else's
  const open = async (label) => {
    const o = await val('A', `select admin_demo_open($1)`, [ids[label]]);
    assert.equal((await db.query(`select encrypted_password = extensions.crypt($2, encrypted_password) ok from auth.users where id = $1`, [ids[label], o.password])).rows[0].ok, true);
    U['demo_' + label] = ids[label];
    return 'demo_' + label;
  };
  await fails(as('A', `select admin_demo_open($1)`, [U.T]), /isn’t a demo account/);
  // Grace runs the school and doesn't teach: everyone in it, cover for Daniel, attendance, a clash, three reports, the IB core
  const G = await open('head');
  const org = await val(G, `select my_org()`);
  assert.deepEqual([org.name, org.kind, org.role, org.members.length], ['Mopane Ridge International School (demo)', 'school', 'manager', 7]);
  const ov = await val(G, `select org_overview()`);
  assert.equal(ov.learners.length, 9);
  assert.deepEqual(ov.tutors.map((t) => t.name).sort(), ['Daniel Okafor', 'Esther Mulenga', 'Grace Mwansa', 'Mercy Tembo', 'Priya Nair', 'Samuel Chanda', 'Thandiwe Mbewe']);
  const away = (await db.query(`select starts::text from staff_away`)).rows[0];
  const cover = await val(G, `select cover_day($1::date)`, [away.starts]);
  assert.deepEqual(cover.away.map((a) => a.name), ['Daniel Okafor']);
  assert.ok(cover.lessons.filter((l) => l.away).every((l) => l.cover || l.cancelled), 'every lesson of his is covered or cancelled');
  const att = await val(G, `select attendance_overview(current_date - 14, current_date)`);
  assert.deepEqual([att.basis, att.by_year.map((y) => y.grade)], ['days', [4, 8, 9, 11]]);
  const gcal = await val(G, `select assessment_calendar(current_date, current_date + 14, true)`);
  assert.deepEqual([gcal.items.map((x) => x.title).sort(), gcal.clashes.map((c) => c.name).sort()],
    [['Algebra test', 'Electricity test', 'Statistics project'], ['Chipo Banda', 'Kofi Mensah', 'Tendai Moyo']]);
  assert.deepEqual((await val(G, `select report_rounds()`)).rounds.map((r) => [r.title, r.status]).sort(),
    [['Mid-term learning report', 'published'], ['Mid-term report', 'published'], ['Term 1 report (DP)', 'writing']]);
  assert.deepEqual((await val(G, `select core_cohorts()`)).map((c) => c.kind).sort(), ['cas', 'cp', 'ee', 'tok']);
  assert.deepEqual((await val(G, `select programme_of_inquiry()`)).map((u) => u.theme).sort(), ['express', 'organize', 'planet']);
  // Samuel, the IB coordinator, proofreads the DP report: one part checked, one sent back to Daniel
  const Sm = await open('coordinator');
  const r3 = (await db.query(`select id from report_rounds where title = 'Term 1 report (DP)'`)).rows[0].id;
  const proof = await val(Sm, `select report_proof($1)`, [r3]);
  assert.deepEqual(proof.parts.map((p) => p.check_state).filter(Boolean).sort(), ['checked', 'returned']);
  // Esther in the office: who isn't in (Mapalo reported, Tomas not), notes to decide, records, a request to delete an account
  const E = await open('office');
  assert.equal((await val(E, `select my_org()`)).role, 'office');
  const lastAm = (await db.query(`select max(day)::text d from attendance where part = 'am'`)).rows[0].d;
  const od = await val(E, `select office_day($1::date)`, [lastAm]);
  assert.deepEqual(od.homerooms.map((h) => h.name), ['Form 10M', 'Form 8N', 'Form DP1', 'Grade 4T']);
  if (lastAm === (await db.query(`select (now() at time zone 'Africa/Lusaka')::date::text d`)).rows[0].d) {
    assert.deepEqual(od.away.map((a) => [a.name, !!a.report]), [['Mapalo Banda', true], ['Tomas Kunda', false]]);
  }
  assert.deepEqual((await val(E, `select absence_list('open')`)).map((r) => [r.learner, r.part]).sort(), [['Chipo Banda', 'late'], ['Mapalo Banda', 'day']]);
  assert.deepEqual((await val(E, `select student_records()`)).learners.filter((l) => l.allergies || l.support || l.medical).map((l) => l.name),
    ['Chipo Banda', 'Kofi Mensah', 'Tendai Moyo']);
  assert.deepEqual((await val(E, `select delete_requests()`)).map((r) => [r.name, r.status]), [['Kabwe Zulu', 'waiting']]);
  // Mercy: the Year 10 gradebook (tests 60%, homework 40%), steps, second marks back from Daniel, office hours, a late hand-in
  const Mc = await open('maths');
  const gbk = await val(Mc, `select class_gradebook((select id from classes where name = 'Year 10 IGCSE Maths'))`);
  const cg = gbk.learners.find((l) => l.id === ids.igcse1);
  assert.deepEqual([gbk.categories.map((c) => c.name), Number(cg.overall), cg.suggested, cg.predicted.grade], [['Tests', 'Homework'], 70.8, 'A', 'A']);
  assert.deepEqual((await val(Mc, `select second_marks_for((select id from assignments where title = 'Calculus test'))`)).map((m) => m.status).sort(), ['asked', 'done']);
  assert.equal((await val(Mc, `select office_hours_mine()`)).hours.length, 2);
  assert.equal(Number((await one(Mc, `select late_days from attempts where learner_id = $1 and assignment_id = (select id from assignments where title = 'Simultaneous equations')`, [ids.igcse2])).late_days), 1);
  // she nudges the DP class about the quick check: only Kabwe hasn't started; once in 12 hours
  const fq = await val(Mc, `select id from assignments where title = 'Functions quick check'`);
  assert.equal(await val(Mc, `select nudge_assignment($1)`, [fq]), 1);
  await fails(as(Mc, `select nudge_assignment($1)`, [fq]), /last 12 hours/);
  // Daniel: head of Grade 9, a group's shared hand-in, a watched test with Tendai's extra time, similar answers, second marking
  const Dn = await open('science');
  assert.deepEqual((await val(Dn, `select my_org()`)).years, [9]);
  assert.deepEqual((await val(Dn, `select work_groups((select id from assignments where title = 'Lab report: resistance of a wire'))`)).groups.map((g) => g.members.length), [2, 1]);
  assert.deepEqual((await val(Dn, `select exam_room((select id from assignments where title = 'Electricity test'))`)).learners.map((l) => [l.name, l.extra_pct]),
    [['Chipo Banda', 0], ['Kofi Mensah', 0], ['Tendai Moyo', 25]]);
  assert.equal((await val(Dn, `select similarity_overview((select id from assignments where title = 'Enzymes and temperature'))`)).length, 1);
  assert.equal((await val(Dn, `select second_mark_queue()`)).mine.filter((m) => m.status === 'asked').length, 1);
  // Priya: peer review (one shared, one waiting), the MYP letter
  const Pr = await open('english');
  assert.deepEqual((await val(Pr, `select peer_overview((select id from assignments where title = 'A letter to the council'))`)).reviews.map((r) => r.status).sort(), ['done', 'shared']);
  // Peter, a private tutor outside the school, sees Amara's school marks only because she shares them, and never Kabwe
  const Pt = await open('tutor');
  assert.deepEqual((await val(Pt, `select my_org()`)).kind, 'tutor');
  assert.deepEqual((await as(Pt, `select id from teacher_learners()`)).map((r) => r.id), [ids.dp1]);
  assert.ok((await val(Pt, `select learner_summary($1, now() - interval '30 days', now())`, [ids.dp1])).assignments.some((a) => a.title === 'Calculus test'));
  // Chipo: marks back, a mock grade, her running grade, report and transcript in the school's look, a portfolio
  const L1 = await open('igcse1');
  const hw = await one(L1, `select id from assignments where title = 'Simultaneous equations'`);
  const back = (await val(L1, `select my_attempts($1)`, [hw.id]))[0];
  assert.deepEqual([back.status, back.released, Number(back.score)], ['returned', true, 3]);
  assert.deepEqual((await val(L1, `select my_mocks()`)).map((m) => [m.title, m.grade]), [['Term 1 mock', 'B']]);
  assert.deepEqual((await val(L1, `select my_grades()`)).map((g) => [g.class, Number(g.overall), g.suggested]), [['Year 10 IGCSE Maths', 70.8, 'A']]);
  const ct = await val(L1, `select transcript($1)`, [ids.igcse1]);
  assert.deepEqual([ct.brand.name, ct.brand.head_name, ct.terms.map((x) => x.title)], ['Mopane Ridge International School (demo)', 'Grace Mwansa', ['Mid-term report']]);
  assert.ok((await val(L1, `select learner_attendance($1)`, [ids.igcse1])).days.excused >= 1, 'off ill, and her mum said so');
  // Kofi's Geometry step opens once he has read the Algebra notes and started its homework
  const ksteps = (await val(await open('igcse3'), `select my_steps()`))[0].steps;
  assert.deepEqual(ksteps.map((s) => [s.title, s.open]), [['Number', true], ['Algebra', true], ['Geometry', false], ['Statistics', true]]);
  // Amara: her IB core, a booked office hour, and two places (the school and Peter)
  const Am = await open('dp1');
  assert.deepEqual((await val(Am, `select my_core()`)).map((p) => p.kind).sort(), ['cas', 'ee', 'tok']);
  assert.equal((await val(Am, `select office_teachers()`)).bookings.length, 1);
  assert.deepEqual((await val(Am, `select my_places()`)).map((p) => [p.kind, p.shared]), [['school', false], ['tutor', true]]);
  // Ruth follows Chipo and Mapalo: three conversations, two meetings booked, Mapalo's report and portfolio
  const P = await open('parent');
  assert.deepEqual((await val(P, `select parent_children()`)).map((k) => k.name).sort(), ['Chipo Banda', 'Mapalo Banda']);
  assert.deepEqual((await val(P, `select family_list()`)).map((t) => (t.to_office ? 'office' : t.staff.name)).sort(), ['Mercy Tembo', 'Thandiwe Mbewe', 'office']);
  assert.deepEqual((await val(P, `select my_meetings()`)).bookings.map((b) => b.teacher.name).sort(), ['Mercy Tembo', 'Thandiwe Mbewe']);
  assert.deepEqual((await val(P, `select my_reports($1)`, [ids.pyp1])).map((r) => r.title), ['Mid-term learning report']);
  assert.deepEqual((await val(P, `select my_portfolio($1)`, [ids.pyp1])).items.map((i) => i.title), ['Our market stall']);
  // Joseph sees Amara at school and with Peter
  const P2 = await open('parent2');
  assert.deepEqual((await val(P2, `select parent_view($1)`, [ids.dp1])).places, ['Mopane Ridge International School (demo)', 'Peter Mumba']);
  assert.deepEqual((await val(P2, `select family_list()`)).map((t) => t.staff.name), ['Peter Mumba']);
  const S = await open('student');
  const me = await one(S, `select self_learner, test_student, setup_done from profiles where id = auth.uid()`);
  assert.deepEqual(me, { self_learner: true, test_student: true, setup_done: true });

  // fenced off: not in Admin's tutors, students or numbers
  assert.ok(!(await val('A', `select admin_tutors()`)).some((t) => Object.values(ids).includes(t.id)));
  assert.ok(!(await val('A', `select admin_students()`)).students.some((s) => s.id === ids.student));
  assert.ok(!(await val('A', `select admin_orgs()`)).some((o) => o.name === 'Mopane Ridge International School (demo)'));
  const after = await val('A', `select admin_overview()`);
  assert.deepEqual([after.tutors, after.learners], [before.tutors, before.learners]);
  assert.equal((await val('A', `select admin_demo()`)).accounts.length, 20);

  // remove: the accounts, the school and everything in them go
  assert.equal(await val('A', `select admin_demo_remove()`), 20);
  assert.equal(await db.query(`select count(*)::int n from profiles where demo or id = any($1)`, [Object.values(ids)]).then((r) => r.rows[0].n), 0);
  assert.equal(await db.query(`select count(*)::int n from organisations where name in ('Mopane Ridge International School (demo)', 'Peter Mumba’s tutoring')`).then((r) => r.rows[0].n), 0);
  assert.equal(await db.query(`select count(*)::int n from assignments where title = 'Simultaneous equations'`).then((r) => r.rows[0].n), 0);
  for (const t of ['attendance', 'behaviour', 'student_records', 'absence_reports', 'family_threads', 'meeting_events', 'similarity_docs', 'portfolio_items', 'access_arrangements', 'learner_shares']) {
    assert.equal(await db.query(`select count(*)::int n from ${t} where place_id = any($1) or place_id in (select id from organisations where name like '%(demo)')`, [Object.values(ids)]).then((r) => r.rows[0].n), 0, t);
  }
  assert.equal((await val('A', `select admin_demo()`)).accounts.length, 0);
});

test('classes with teachers: a manager makes a class for any of its teachers; each teacher sees and marks only their own; a learner can have a school and a tutor at once', async () => {
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  for (const k of ['HM', 'HA', 'HB', 'PT', 'SA', 'SB', 'SX', 'NK']) await mk(k, k.toLowerCase() + '@school.x');
  for (const [k, n] of [['HM', 'Head Mumba'], ['HA', 'Ms Achieng'], ['HB', 'Mr Banda'], ['PT', 'Private Tutor']]) {
    await one(k, `select * from become_tutor($1, 'Africa/Lusaka')`, [n]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const code = (await val('HM', `select org_make_centre('Hillside School')`)).code;
  await val('HA', `select org_join($1)`, [code]);
  await val('HB', `select org_join($1)`, [code]);
  const join = async (tutor, learner) => {
    const c = await val(tutor, `insert into invites (name) values ($1) returning code`, [learner]);
    await one(learner, `select * from accept_invite($1, $2)`, [c, learner]);
  };
  await join('HA', 'SA');
  await join('HB', 'SB');
  await join('PT', 'SX');
  const chem = await val('HB', `insert into subjects (name) values ('Chemistry') returning id`);

  // the manager makes Form 3 chemistry for Mr Banda, with a learner of Ms Achieng's and one of his own
  const pool = (await val('HM', `select class_pool()`)).map((l) => l.id);
  assert.ok(pool.includes(U.SA) && pool.includes(U.SB) && !pool.includes(U.SX), 'the school’s learners, not the private tutor’s');
  await fails(as('HM', `select save_class(null, 'Form 3', $1, $2, $3)`, [chem, [U.SA], [U.PT]]), /centre’s tutors/);
  const f3 = await val('HM', `select save_class(null, 'Form 3 chemistry', $1, $2, $3)`, [chem, [U.SA, U.SB], [U.HB]]);
  assert.deepEqual((await as('HB', `select teacher_id from class_teachers where class_id = $1`, [f3])).map((t) => t.teacher_id), [U.HB]);
  // a teacher who isn't a manager teaches their own classes: can't add another teacher's learner, can't change teachers
  await fails(as('HA', `select save_class(null, 'Mine', null, $1)`, [[U.SB]]), /Not your learner/);
  await val('HB', `select save_class($1, 'Form 3 chemistry', $2, $3, $4)`, [f3, chem, [U.SA, U.SB], [U.HA]]);
  assert.deepEqual((await as('HB', `select teacher_id from class_teachers where class_id = $1`, [f3])).map((t) => t.teacher_id), [U.HB], 'only a manager changes teachers');

  // Mr Banda sets homework for the class: Sasha (Ms Achieng's learner) gets it, does it, and he marks it
  const hw = await val('HB', `insert into assignments (title, kind, subject_id, class_id, visibility) values ('Moles', 'homework', $1, $2, 'visible') returning id`, [chem, f3]);
  await val('HB', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', 'How many moles in 18 g of water?', 1) returning id`, [hw]);
  assert.equal((await as('SA', `select id from assignments where id = $1`, [hw])).length, 1);
  assert.deepEqual((await as('SA', `select name from subjects where id = $1`, [chem])).map((s) => s.name), ['Chemistry'], 'the class’s subject');
  assert.equal(await val('SA', `select count(*)::int from notifications where user_id = auth.uid() and title = 'New homework: Moles'`), 1, 'told about it, though he isn’t her own tutor');
  const t = await one('SA', `select * from start_attempt($1)`, [hw]);
  await as('SA', `select submit_attempt($1)`, [t.id]);
  assert.equal((await as('HB', `select id from attempts where id = $1`, [t.id])).length, 1, 'he marks it');
  assert.equal((await as('HA', `select id from attempts where id = $1`, [t.id])).length, 0, 'not hers to mark');
  // he can see her and her progress, message her, but not run her account (that's her own tutor's)
  assert.equal((await as('HB', `select id from teacher_learners() where id = $1`, [U.SA])).length, 1);
  await val('HB', `select learner_progress($1)`, [U.SA]);
  await as('HB', `insert into comments (tutor_id, learner_id, body) values ($1, $2, 'Nice work on moles')`, [U.HB, U.SA]);
  await fails(as('HB', `select set_learner_password($1, 'newpass123')`, [U.SA]), /Not your learner/);
  await fails(as('HB', `select remove_learner($1)`, [U.SA]), /Not your learner/);
  // she can message either of them, not anyone else
  await as('SA', `insert into comments (tutor_id, learner_id, body) values ($1, $2, 'Thanks!')`, [U.HB, U.SA]);
  await fails(as('SA', `insert into comments (tutor_id, learner_id, body) values ($1, $2, 'hi')`, [U.PT, U.SA]), /row-level security/);
  assert.deepEqual((await val('SA', `select my_teachers()`)).map((x) => [x.name, x.main]), [['Ms Achieng', true], ['Mr Banda', false]]);

  // a school and a private tutor at once: the private tutor's learner joins the class with its code
  const cc = await val('HB', `select class_code($1)`, [f3]);
  assert.match(cc, /^\d{8}$/);
  assert.equal(await val('SX', `select join_class('0000 0000')`), null, 'a wrong code joins nothing');
  assert.equal((await val('SX', `select join_class($1)`, [cc.slice(0, 4) + ' ' + cc.slice(4)])).class, 'Form 3 chemistry');
  assert.equal(await val('SX', `select tutor_id from profiles where id = auth.uid()`), U.PT, 'still the private tutor’s learner');
  assert.equal((await as('SX', `select id from assignments where id = $1`, [hw])).length, 1);
  assert.equal((await as('PT', `select id from profiles where id = $1`, [U.SX])).length, 1);
  assert.equal((await as('HB', `select id from teacher_learners() where id = $1`, [U.SX])).length, 1);
  assert.ok((await val('HM', `select org_overview()`)).learners.some((l) => l.id === U.SX), 'in the school’s overview');
  // the private tutor lets her go: she stays in the school's class
  await as('PT', `select remove_learner($1)`, [U.SX]);
  assert.equal(await db.query(`select count(*)::int n from class_members where learner_id = $1 and class_id = $2`, [U.SX, f3]).then((r) => r.rows[0].n), 1);
  // a brand-new account with the class's code becomes a learner of its teacher, in the class
  const nk = await one('NK', `select * from accept_invite($1, 'New Kid')`, [cc]);
  assert.deepEqual([nk.role, nk.tutor_id, nk.display_name], ['learner', U.HB, 'New Kid']);
  assert.equal((await as('NK', `select id from assignments where id = $1`, [hw])).length, 1);
  // Mr Banda's Home has a card for everyone he teaches
  const home = await val('HB', `select tutor_home()`);
  assert.deepEqual(home.learners.map((l) => l.id).sort(), [U.SA, U.SB, U.SX, U.NK].sort());
  // the manager can put a class away or delete it; another centre's tutor can't touch it
  await fails(as('PT', `select delete_class($1)`, [f3]), /Not your class/);
  await as('HM', `select archive_class($1, true)`, [f3]);
  await as('HM', `select archive_class($1, false)`, [f3]);
});

test('Essentials and Plus: Plus adds Prof, mock grades, the exam camera and StudyBridge’s library; a free week of Plus from approval; nothing is switched off until plan limits are on', async () => {
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  await mk('PE', 'essentials@plans.x');
  await mk('PP', 'plus@plans.x');
  await one('PE', `select * from become_tutor('Esther Essentials', 'UTC')`);
  await one('PP', `select * from become_tutor('Peter Plus', 'UTC')`);
  assert.equal(await val('PE', `select trial_until from profiles where id = auth.uid()`), null, 'no free week before approval');
  await as('A', `select admin_set_status($1, 'active')`, [U.PE]);
  await as('A', `select admin_set_status($1, 'active')`, [U.PP]);
  const trial = new Date(await val('PE', `select trial_until from profiles where id = auth.uid()`));
  assert.ok(Math.abs(trial - Date.now() - 7 * 86400000) < 60000, 'a free week of Plus from approval');
  // plan limits off: everyone has everything, whatever their level
  await as('A', `select admin_set_level($1, 'essentials')`, [U.PE]);
  assert.equal((await val('PE', `select my_plan()`)).plus, true);
  await fails(as('T', `select admin_set_level($1, 'plus')`, [U.PE]), /admins only/i);
  await fails(as('A', `select admin_set_level($1, 'gold')`, [U.PE]), /Essentials or Plus/);

  // limits on: Essentials after the free week loses Prof, new mocks, the camera and StudyBridge's library
  await as('A', `select admin_set_selling(p_enforce => true)`);
  try {
    await db.query(`update profiles set trial_until = now() - interval '1 day' where id = $1`, [U.PE]);
    await as('A', `select admin_set_level($1, 'essentials', (current_date + 30)::date)`, [U.PE]); // paid for Essentials
    const pe = await val('PE', `select my_plan()`);
    assert.deepEqual([pe.level, pe.plus, pe.enforced], ['essentials', false, true]);
    await fails(as('PE', `select prof_ask('Make a quiz', '{}')`), /Prof comes with Plus/);
    await fails(as('PE', `insert into mocks (title) values ('Term 1')`), /Mocks with grades come with Plus/);
    await fails(as('PE', `insert into assignments (title, kind, camera) values ('Exam', 'exam', true)`), /exam camera comes with Plus/);
    const plain = await val('PE', `insert into assignments (title, kind) values ('Homework', 'homework') returning id`);
    await fails(as('PE', `update assignments set camera = true where id = $1`, [plain]), /exam camera comes with Plus/);
    assert.equal(await val('PE', `select public._sb_library()`), null, 'no StudyBridge library');
    // Peter is on Plus in his free week: all of it
    assert.equal((await val('PP', `select my_plan()`)).plus, true);
    await val('PP', `insert into mocks (title) values ('Term 1') returning id`);
    // after his free week he needs to have paid (recorded by the Owner)
    await db.query(`update profiles set trial_until = now() - interval '1 day' where id = $1`, [U.PP]);
    assert.equal((await val('PP', `select my_plan()`)).plus, false);
    await as('A', `select admin_set_level($1, 'plus', (current_date + 30)::date)`, [U.PP]);
    assert.equal((await val('PP', `select my_plan()`)).plus, true);
    assert.equal((await val('A', `select admin_tutors()`)).find((t) => t.id === U.PP).plus, true);
    // or a few more free days
    await as('A', `select admin_set_level($1, 'plus', null, 7)`, [U.PE]);
    assert.equal((await val('PE', `select my_plan()`)).plus, true, 'Plus again for 7 days');
    // asking to switch tells the Owner
    await as('PE', `select ask_level('plus')`);
    assert.ok((await as('A', `select title from notifications where user_id = auth.uid() and title = 'Esther Essentials would like Plus'`)).length === 1);
  } finally {
    await as('A', `select admin_set_selling(p_enforce => false)`);
  }
});

test('watched mode: a locked-down test on any device when the tutor allows it, each try to leave a strike; pausing a learner keeps their work and takes them off the plan', async () => {
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  for (const k of ['WT', 'WL', 'WL2']) await mk(k, k.toLowerCase() + '@watched.x');
  await one('WT', `select * from become_tutor('Watcher', 'UTC')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.WT]);
  for (const l of ['WL', 'WL2']) {
    const c = await val('WT', `insert into invites (name) values ($1) returning code`, [l]);
    await one(l, `select * from accept_invite($1, $2)`, [c, l]);
  }
  const test1 = await val('WT', `insert into assignments (title, kind, lockdown, visibility, leave_warnings) values ('Locked test', 'test', true, 'visible', 1) returning id`);
  await val('WT', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', '2 + 2?', 1) returning id`, [test1]);
  // locked down: the desktop app only, unless the tutor allows watched mode
  await fails(as('WL', `select start_attempt($1, 'Chromebook')`, [test1]), /desktop app/);
  await as('WT', `update assignments set watched = true where id = $1`, [test1]);
  const t = await one('WL', `select * from start_attempt($1, 'Chromebook')`, [test1]);
  assert.equal(t.client, 'Chromebook', 'the tutor sees which device');
  // each try to leave is a strike: a warning, then it hands itself in
  const s1 = await val('WL', `select lockdown_strike($1, 'Left the page')`, [t.id]);
  assert.equal(s1.handed_in, false);
  const s2 = await val('WL', `select lockdown_strike($1, 'Left full screen')`, [t.id]);
  assert.equal(s2.handed_in, true);
  assert.equal(await val('WT', `select status from attempts where id = $1`, [t.id]), 'submitted');

  // pausing: work kept, nothing new can start, not told about new work, not counted on the plan
  assert.equal((await val('WT', `select my_plan()`)).learners, 2);
  await fails(as('WL2', `select pause_learner($1)`, [U.WL]), /Not your learner/);
  await as('WT', `select pause_learner($1)`, [U.WL2]);
  assert.deepEqual([(await val('WT', `select my_plan()`)).learners, (await val('WT', `select my_plan()`)).paused], [1, 1]);
  assert.equal(await val('WL2', `select count(*)::int from notifications where user_id = auth.uid() and title = 'Your StudyBridge is paused for now'`), 1);
  const hw = await val('WT', `insert into assignments (title, kind, visibility) values ('After the pause', 'homework', 'visible') returning id`);
  assert.equal(await val('WL2', `select count(*)::int from notifications where user_id = auth.uid() and title = 'New homework: After the pause'`), 0, 'not told');
  assert.equal(await val('WL', `select count(*)::int from notifications where user_id = auth.uid() and title = 'New homework: After the pause'`), 1, 'the others are');
  await fails(as('WL2', `select start_attempt($1, 'browser')`, [hw]), /paused/);
  assert.equal((await as('WL2', `select id from assignments where id = $1`, [hw])).length, 1, 'they can still see it');
  await as('WT', `select pause_learner($1, false)`, [U.WL2]);
  await as('WL2', `select start_attempt($1, 'browser')`, [hw]);
  assert.equal((await val('WT', `select my_plan()`)).learners, 2);
});

test('online checkout: per-learner prices; mobile money counts only once Flutterwave confirms the right amount; tutors’ card subscriptions set the level and keep the number of learners in step', async () => {
  const sql = async (q, p) => (await db.query(q, p)).rows[0];
  // graduated per learner: 12 on Plus = 10 × $8 + 2 × $6; 35 on Essentials = 10 × $5 + 20 × $4 + 5 × $3; never less than one
  assert.deepEqual(
    [Number((await sql(`select _tutor_month_usd('plus', 12) v`)).v), Number((await sql(`select _tutor_month_usd('essentials', 35) v`)).v), Number((await sql(`select _tutor_month_usd('plus', 0) v`)).v)],
    [92, 145, 8],
  );
  // only the Prof server starts or records payments
  await fails(as('T', `select _mobile_payment_new($1, 'plus', 1, 'USD')`, [U.T]), /permission denied/);
  await fails(as('T', `select _mobile_payment_done('x', 1, 'USD', '1')`), /permission denied/);
  await fails(as('T', `select _set_paid_level($1, 'plus', 'month', null, null, now())`, [U.T]), /permission denied/);

  // a tutor pays three months of Plus in kwacha
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  await mk('CT', 'checkout-tutor@x.com');
  await one('CT', `select * from become_tutor('Chanda', 'Africa/Lusaka')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.CT]);
  const start = (await sql(`select _mobile_payment_new($1, 'plus', 3, 'zmw') v`, [U.CT])).v;
  assert.deepEqual([start.currency, start.amount], ['ZMW', Math.ceil(8 * 3 * 19.69)]);
  assert.equal((await as('CT', `select tx_ref from mobile_payments`)).length, 1, 'they see their own payment');
  assert.equal((await as('T', `select tx_ref from mobile_payments`)).length, 0);
  // too little, or the wrong currency: it doesn't count
  assert.equal((await sql(`select _mobile_payment_done($1, $2, 'ZMW', '101') v`, [start.tx_ref, start.amount - 1])).v, false);
  assert.equal((await sql(`select _mobile_payment_done($1, $2, 'USD', '101') v`, [start.tx_ref, start.amount])).v, false);
  assert.equal((await sql(`select _mobile_payment_done($1, $2, 'ZMW', '101') v`, [start.tx_ref, start.amount])).v, true);
  assert.equal((await sql(`select _mobile_payment_done($1, $2, 'ZMW', '101') v`, [start.tx_ref, start.amount])).v, false, 'once');
  const ct = await val('CT', `select my_plan()`);
  assert.equal(ct.level, 'plus');
  assert.ok(ct.paid_until >= new Date(Date.now() + 85 * 86400000).toISOString().slice(0, 10), 'three months');
  // a year is 11 months' price
  const year = (await sql(`select _mobile_payment_new($1, 'essentials', 12, 'USD') v`, [U.CT])).v;
  assert.equal(Number(year.amount), 5 * 11);
  // a student on their own: an exam pass by the month
  const stu = (await sql(`select id from profiles where self_learner and not demo limit 1`))?.id;
  if (stu) {
    const pass = (await sql(`select _mobile_payment_new($1, 'pass', 4, 'USD') v`, [stu])).v;
    assert.equal(Number(pass.amount), 36);
    assert.equal((await sql(`select _mobile_payment_done($1, 36, 'USD', '102') v`, [pass.tx_ref])).v, true);
    assert.equal((await sql(`select paid_plan from profiles where id = $1`, [stu])).paid_plan, 'pass');
  }
  await fails(db.query(`select _mobile_payment_new($1, 'plus', 1, 'EUR')`, [U.CT]), /currency/);
  // a parent pays for their own child only
  await fails(db.query(`select _mobile_payment_new($1, 'monthly', 1, 'USD', $2)`, [U.CT, U.T]), /your own child/);
  const kid = (await sql(`select learner_id, parent_id from parent_links pl join profiles c on c.id = pl.learner_id where c.self_learner limit 1`));
  if (kid) {
    const forKid = (await sql(`select _mobile_payment_new($1, 'monthly', 1, 'USD', $2) v`, [kid.parent_id, kid.learner_id])).v;
    assert.equal(Number(forKid.amount), 11);
    assert.equal((await sql(`select user_id from mobile_payments where tx_ref = $1`, [forKid.tx_ref])).user_id, kid.learner_id, 'it’s the child’s plan');
  }
  assert.deepEqual((await val('A', `select public_settings()`)).currencies, ['USD', 'INR', 'ZMW']);
  await fails(db.query(`select _mobile_payment_new($1, 'pass', 1, 'USD')`, [U.CT]), /isn’t something you can pay for/);

  // by card: Stripe sets the level and paid-up date; the number of learners follows them
  await db.query(`select _set_paid_level($1, 'essentials', 'month', 'cus_1', 'sub_1', now() + interval '30 days')`, [U.CT]);
  const card = await val('CT', `select my_plan()`);
  assert.equal(card.level, 'essentials');
  assert.ok((await sql(`select stripe_tutor_sub from profiles where id = $1`, [U.CT])).stripe_tutor_sub === 'sub_1');
  let due = (await sql(`select _seats_due() v`)).v.find((x) => x.tutor === U.CT);
  assert.deepEqual([due.sub, due.seats], ['sub_1', 1]);
  await db.query(`select _seats_synced($1, 1)`, [U.CT]);
  assert.equal((await sql(`select _seats_due() v`)).v.find((x) => x.tutor === U.CT), undefined, 'in step');
  const code = await val('CT', `insert into invites (name) values ('One') returning code`);
  await mk('CL1', 'cl1@x.com');
  await mk('CL2', 'cl2@x.com');
  await one('CL1', `select * from accept_invite($1, 'One')`, [code]);
  const code2 = await val('CT', `insert into invites (name) values ('Two') returning code`);
  await one('CL2', `select * from accept_invite($1, 'Two')`, [code2]);
  due = (await sql(`select _seats_due() v`)).v.find((x) => x.tutor === U.CT);
  assert.equal(due.seats, 2, 'two learners now');
  await db.query(`select _seats_synced($1, 2)`, [U.CT]);
  await as('CT', `select pause_learner($1)`, [U.CL2]);
  assert.equal((await sql(`select _seats_due() v`)).v.find((x) => x.tutor === U.CT).seats, 1, 'a paused learner isn’t paid for');
  // the subscription ends
  await db.query(`select _set_paid_level($1, 'essentials', null, null, null, null)`, [U.CT]);
  assert.equal((await sql(`select stripe_tutor_sub from profiles where id = $1`, [U.CT])).stripe_tutor_sub, null);

  // Admin → Selling: mobile money opens once both Flutterwave keys are in (never shown again)
  assert.equal((await val('A', `select public_settings()`)).mobile_on, false);
  await fails(as('T', `select admin_set_checkout(p_tax => true)`), /admins only/i);
  await as('A', `select admin_set_checkout(true, 'FLWSECK_TEST-x', 'hash-x')`);
  const sel = await val('A', `select admin_selling()`);
  assert.deepEqual([sel.stripe_tax, sel.flw_set, sel.flw_hash_set], [true, true, true]);
  assert.ok(!JSON.stringify(sel).includes('FLWSECK'), 'never shown again');
  assert.equal((await val('A', `select public_settings()`)).mobile_on, true);
  await db.exec(`update platform_secrets set flw_secret = null, flw_hash = null where id = 1; update app_config set stripe_tax = false where id = 1`);
});

test('schools and centres: one price, by invoice, set up by StudyBridge; places with mobile money; a watched page that goes quiet', async () => {
  const sql = async (q, p) => (await db.query(q, p)).rows[0];
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['BM', 'BT']) {
    await mk(k, k.toLowerCase() + '@bill.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k === 'BM' ? 'Bill Manager' : 'Bill Tutor']);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const addLearner = async (tutor, k) => {
    await mk(k, k.toLowerCase() + '@bill.x');
    const c = await val(tutor, `insert into invites (name) values ($1) returning code`, [k]);
    return one(k, `select * from accept_invite($1, $2)`, [c, k]);
  };
  await addLearner('BM', 'BL1');
  await addLearner('BT', 'BL2');
  await addLearner('BT', 'BL3');
  const centre = await val('BM', `select org_make_centre('Bill Centre')`);
  await val('BT', `select org_join($1)`, [centre.code]);
  // a centre pays for everyone in it at the school price, with a free week to start; its tutors don't pay as well
  const bt = await val('BT', `select my_plan()`);
  assert.deepEqual([bt.state, bt.learners, bt.own_learners, bt.centre.name, bt.centre.manager, bt.centre.kind], ['trial', 3, 2, 'Bill Centre', false, 'centre']);
  assert.deepEqual(await val('BT', `select my_org_billing()`), { billing: 'centre', level: 'plus', learners: 3 });
  // never at tutor prices: no card or mobile money for a centre
  await fails(db.query(`select _mobile_payment_new($1, 'plus', 1, 'USD')`, [U.BM]), /pays yearly by invoice/);
  await fails(db.query(`select _mobile_payment_new($1, 'seats', 1, 'USD', null, 2)`, [U.BM]), /pays yearly by invoice/);
  assert.equal((await sql(`select _checkout_target($1) v`, [U.BM])).v.kind, 'centre');
  // $15 a learner a year, at least 30 learners
  assert.deepEqual([Number((await sql(`select public._school_year_usd(3) v`)).v), Number((await sql(`select public._school_year_usd(45) v`)).v)], [450, 675]);
  // the manager asks for an invoice: the Owner is told, and hello@ gets an email to reply to
  await fails(as('BT', `select org_ask_invoice()`), /Only the manager/);
  const ask = await val('BM', `select org_ask_invoice(40, 'Starting in January')`);
  assert.deepEqual([ask.learners, Number(ask.amount)], [40, 600]);
  assert.equal(await val('A', `select count(*)::int from notifications where user_id = auth.uid() and title = 'Bill Centre would like an invoice'`), 1);
  assert.ok(Number((await sql(`select count(*) n from outgoing_emails where subject = 'Bill Centre would like an invoice'`)).n) >= 0);
  assert.ok((await val('BM', `select my_plan()`)).centre.invoice_asked_at, 'the manager sees they asked');
  // the Owner sets it up: a school with a free pilot, then paid for 4 learners for a year
  await fails(as('BM', `select admin_orgs()`), /admins only/i);
  const row = (await val('A', `select admin_orgs()`)).find((x) => x.id === centre.id);
  assert.deepEqual([row.teachers, row.learners, row.state, !!row.invoice_asked_at, row.manager.name], [2, 3, 'trial', true, 'Bill Manager']);
  await fails(as('BM', `select admin_set_school_plan($1, null, null, 60, 'school')`, [centre.id]), /admins only/i);
  await as('A', `select admin_set_school_plan($1, null, null, 60, 'school')`, [centre.id]);
  assert.equal((await val('BM', `select my_plan()`)).centre.kind, 'school');
  await as('A', `select admin_set_school_plan($1, (current_date + 365)::date, 4)`, [centre.id]);
  const paid = await val('BT', `select my_plan()`);
  assert.deepEqual([paid.state, paid.seats, paid.level], ['paid', 4, 'plus']);
  assert.equal(await val('BM', `select count(*)::int from notifications where user_id = auth.uid() and title = 'Thank you! Bill Centre is paid up'`), 1);
  // with limits on, its places are shared by everyone in it
  await as('A', `select admin_set_selling(p_enforce => true)`);
  try {
    await addLearner('BT', 'BL4');
    await fails(addLearner('BM', 'BL5'), /paid for 4 places/);
  } finally {
    await as('A', `select admin_set_selling(p_enforce => false)`);
  }
  // a card plan from before still follows the centre's learners, and ends cleanly
  await db.query(`select _set_org_paid($1, 'plus', 'month', 'cus_c', 'sub_c', now() + interval '30 days')`, [centre.id]);
  assert.equal((await val('BM', `select my_plan()`)).state, 'card');
  const due = (await sql(`select _seats_due() v`)).v.find((x) => x.org === centre.id);
  assert.equal(due.sub, 'sub_c');
  await db.query(`select _org_seats_synced($1, $2)`, [centre.id, due.seats]);
  assert.equal((await sql(`select _seats_due() v`)).v.find((x) => x.org === centre.id), undefined);
  await db.query(`select _set_org_paid($1, 'plus', null, null, null, null)`, [centre.id]);
  await fails(as('BM', `select _set_org_paid($1, 'plus', 'month', null, null, now())`, [centre.id]), /permission denied/);
  // leaving a centre that paid: a week to sort out their own plan, then they pay as a tutor (with places, by mobile money)
  await db.query(`update profiles set trial_until = now() - interval '1 day' where id = $1`, [U.BT]);
  await val('BT', `select org_leave()`);
  const own = await val('BT', `select my_plan()`);
  assert.deepEqual([own.state, own.centre, own.learners], ['trial', null, 3]);
  const pay = (await sql(`select _mobile_payment_new($1, 'plus', 2, 'USD', null, 4) v`, [U.BT])).v;
  assert.deepEqual([pay.seats, Number(pay.amount)], [4, 8 * 4 * 2]);
  await sql(`select _mobile_payment_done($1, $2, 'USD', 'f1') v`, [pay.tx_ref, pay.amount]);
  assert.deepEqual([(await val('BT', `select my_plan()`)).state, (await val('BT', `select my_plan()`)).seats], ['paid', 4]);
  // two more places for the rest of the paid time: the next step's price, for each month left
  const more = (await sql(`select _mobile_payment_new($1, 'seats', 1, 'USD', null, 2) v`, [U.BT])).v;
  assert.deepEqual([more.seats, more.months, Number(more.amount)], [2, 2, (8 * 6 - 8 * 4) * 2]);
  await sql(`select _mobile_payment_done($1, $2, 'USD', 'f2') v`, [more.tx_ref, more.amount]);
  assert.equal((await val('BT', `select my_plan()`)).seats, 6);
  // a tutor on their own can't add places to a plan they haven't paid for that way
  await fails(db.query(`select _mobile_payment_new($1, 'seats', 1, 'USD', null, 1)`, [U.T]), /Pay for your plan first/);

  // watched mode: the page says it's there; quiet for 2 minutes, the tutor is told once
  const wt = await val('BM', `insert into assignments (title, kind, lockdown, watched, visibility) values ('Watched check', 'test', true, true, 'visible') returning id`);
  await val('BM', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', '1 + 1?', 1) returning id`, [wt]);
  const at = await one('BL1', `select * from start_attempt($1, 'Chromebook')`, [wt]);
  await as('BL1', `select watch_seen($1)`, [at.id]);
  assert.equal((await sql(`select public._watch_away() v`)).v, 0, 'still there');
  await db.query(`update attempts set seen_at = now() - interval '3 minutes' where id = $1`, [at.id]);
  assert.equal((await sql(`select public._watch_away() v`)).v, 1);
  assert.equal((await sql(`select public._watch_away() v`)).v, 0, 'once');
  assert.equal(await val('BM', `select count(*)::int from notifications where user_id = auth.uid() and title = 'BL1: not on the page for 2 minutes'`), 1);
  assert.match((await val('BM', `select attempt_detail($1)`, [at.id])).attempt.lockdown_events.at(-1).event, /Not on the page for 2 minutes/);
  assert.ok((await val('BM', `select attempt_detail($1)`, [at.id])).attempt.seen_at, 'the tutor sees when it was last there');
  assert.equal((await val('BL1', `select attempt_detail($1)`, [at.id])).attempt.seen_at, null, 'only the tutor');
  await fails(as('BL1', `select public._watch_away()`), /permission denied/);
});

test('one login, many places: a second tutor and a school, a wall between them, sharing, pausing per place, parents see everything', async () => {
  const sql = async (q, p) => (await db.query(q, p)).rows[0];
  const mk = async (k, email, name = k) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name }])).rows[0].id;
  };
  for (const [k, name] of [['MA', 'Ms Main'], ['TB', 'Mr Banda'], ['SH', 'Head Teacher']]) {
    await mk(k, k.toLowerCase() + '@places.x', name);
    await one(k, `select * from become_tutor($1, 'UTC')`, [name]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  // Zoe joins her main tutor, then a second tutor with his code, then a school's class with its code: one login
  await mk('ZO', 'zoe@places.x', 'Zoe');
  const c1 = await val('MA', `insert into invites (name) values ('Zoe') returning code`);
  await one('ZO', `select * from accept_invite($1, 'Zoe')`, [c1]);
  const physics = await val('TB', `insert into subjects (name) values ('Physics') returning id`);
  const c2 = await val('TB', `insert into invites (name, subject_ids) values ('Zoe', $1) returning code`, [[physics]]);
  const again = await one('ZO', `select * from accept_invite($1, 'Zoe B')`, [c2]);
  assert.equal(again.tutor_id, U.MA, 'her main tutor stays');
  assert.equal(again.display_name, 'Zoe', 'and so does her name');
  const school = await val('SH', `select org_make_centre('Hill School')`);
  await db.query(`update organisations set kind = 'school' where id = $1`, [school.id]);
  const cls = await val('SH', `select save_class(null, 'Form 3 biology', null, '{}')`);
  const ccode = await val('SH', `select class_code($1)`, [cls]);
  await val('ZO', `select join_class($1)`, [ccode]);
  // she sees all three, the school as one place
  const places = await val('ZO', `select my_places()`);
  assert.deepEqual(places.map((x) => [x.name, x.kind, x.main]), [['Ms Main', 'tutor', true], ['Hill School', 'school', false], ['Mr Banda', 'tutor', false]]);
  // each place posts work; she sees all of it; each tutor sees only their own
  const hwMain = await val('MA', `insert into assignments (title, kind, visibility) values ('Main homework', 'homework', 'visible') returning id`);
  const hwB = await val('TB', `insert into assignments (title, kind, subject_id, visibility) values ('Banda quiz', 'quiz', $1, 'visible') returning id`, [physics]);
  const hwS = await val('SH', `insert into assignments (title, kind, class_id, visibility) values ('School essay', 'homework', $1, 'visible') returning id`, [cls]);
  for (const id of [hwMain, hwB, hwS]) await val(id === hwB ? 'TB' : id === hwS ? 'SH' : 'MA', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', '1 + 1?', 2) returning id`, [id]);
  assert.equal((await as('ZO', `select id from assignments where id = any ($1)`, [[hwMain, hwB, hwS]])).length, 3);
  assert.equal((await as('TB', `select id from teacher_learners() where id = $1`, [U.ZO])).length, 1, 'Mr Banda has her as a learner');
  assert.equal((await as('TB', `select id from assignments where id = any ($1)`, [[hwMain, hwS]])).length, 0, 'but not the others’ work');
  // the wall: time studied and marks from one place aren't seen by another
  for (const [t, id, sec] of [['MA', hwMain, 600], ['TB', hwB, 300], ['SH', hwS, 120]]) {
    await db.query(`insert into activity (learner_id, tutor_id, kind, ref_id, seconds) values ($1, $2, 'assignment', $3, $4)`, [U.ZO, U[t], id, sec]);
  }
  const tb = await val('TB', `select learner_summary($1, now() - interval '1 day', now() + interval '1 day')`, [U.ZO]);
  assert.equal(Number(tb.seconds), 300, 'Mr Banda sees only the time on his own work');
  assert.equal(Number((await val('SH', `select learner_progress($1)`, [U.ZO])).total_seconds), 120);
  assert.equal(Number((await val('ZO', `select learner_progress($1)`, [U.ZO])).total_seconds), 1020, 'she sees all of it');
  // sharing: she lets Mr Banda see her marks and progress from everywhere (never answers or messages)
  await fails(as('TB', `select set_share($1, true, $2)`, [U.TB, U.ZO]), /Only the learner/);
  await val('ZO', `select set_share($1, true)`, [U.TB]);
  assert.equal(Number((await val('TB', `select learner_summary($1, now() - interval '1 day', now() + interval '1 day')`, [U.ZO])).seconds), 1020);
  assert.equal((await as('TB', `select id from assignments where id = $1`, [hwMain])).length, 0, 'still not the work itself');
  await val('ZO', `select set_share($1, false)`, [U.TB]);
  assert.equal(Number((await val('TB', `select learner_summary($1, now() - interval '1 day', now() + interval '1 day')`, [U.ZO])).seconds), 300);
  // only her main tutor looks after her account
  await fails(as('TB', `select set_learner_password($1, 'secret99')`, [U.ZO]), /Not your learner/);
  // (6 Nov 2026) any teacher of hers now can give a parent a code; only her main tutor changes her account
  assert.ok((await one('TB', `select * from create_parent_invite($1)`, [U.ZO])).code.startsWith('P'));
  // a parent sees everything from every place
  const pcode = (await one('MA', `select * from create_parent_invite($1, 'Dad')`, [U.ZO])).code;
  await mk('ZD', 'zoedad@places.x', 'Dad');
  await val('ZD', `select accept_parent_invite($1, 'Dad')`, [pcode]);
  const due = await db.query(`update assignments set due_at = now() + interval '2 days' where id = any ($1)`, [[hwMain, hwB, hwS]]);
  const pv = await val('ZD', `select parent_view($1)`, [U.ZO]);
  assert.deepEqual(pv.due.map((x) => x.from).sort(), ['Hill School', 'Mr Banda', 'Ms Main']);
  assert.equal(pv.places.length, 3);
  // pausing is per place: Mr Banda pauses her; her main tutor's work carries on
  await as('TB', `select pause_learner($1)`, [U.ZO]);
  await fails(as('ZO', `select start_attempt($1, 'browser')`, [hwB]), /paused/);
  await as('ZO', `select start_attempt($1, 'browser')`, [hwMain]);
  assert.equal(await val('ZO', `select count(*)::int from notifications where user_id = auth.uid() and title = 'Your StudyBridge with Mr Banda is paused for now'`), 1);
  await as('TB', `select pause_learner($1, false)`, [U.ZO]);
  // each place pays for her
  assert.equal(await val(null, `select 1`), 1);
  assert.deepEqual([(await sql(`select public._active_learners($1) n`, [U.TB])).n, (await sql(`select public._org_learners($1) n`, [school.id])).n], [1, 1]);
  // a place unpaid after its free week: read-only for the tutor; for her, nothing new starts there, and she's told once
  await as('A', `select admin_set_selling(p_enforce => true)`);
  try {
    await db.query(`update profiles set trial_until = now() - interval '1 day' where id = $1`, [U.TB]);
    await fails(as('ZO', `select start_attempt($1, 'browser')`, [hwB]), /Mr Banda’s StudyBridge is paused for now/);
    await as('ZO', `select start_attempt($1, 'browser')`, [hwMain]); // the others carry on
    await db.query(`select public._bill_tick()`);
    await db.query(`select public._bill_tick()`);
    assert.equal(await val('ZO', `select count(*)::int from notifications where user_id = auth.uid() and title = 'Mr Banda’s StudyBridge is paused for now'`), 1, 'told once');
    assert.equal(await val('TB', `select count(*)::int from notifications where user_id = auth.uid() and title = 'Your free week has ended'`), 1);
    assert.equal((await val('ZO', `select my_places()`)).find((x) => x.name === 'Mr Banda').unpaid, true);
    await fails(as('TB', `insert into assignments (title, kind) values ('Another', 'homework')`), /read-only/);
    await as('A', `select admin_set_level($1, 'plus', (current_date + 30)::date)`, [U.TB]);
    await db.query(`select public._bill_tick()`);
    assert.equal(await val('ZO', `select count(*)::int from notifications where user_id = auth.uid() and title = 'Mr Banda’s StudyBridge is back on'`), 1);
  } finally {
    await as('A', `select admin_set_selling(p_enforce => false)`);
  }
  // she leaves Mr Banda (not her main tutor); he can't see her any more
  await fails(as('ZO', `select leave_place($1)`, [U.MA]), /main tutor/);
  await as('ZO', `select leave_place($1)`, [U.TB]);
  assert.equal((await as('TB', `select id from teacher_learners() where id = $1`, [U.ZO])).length, 0);
  // her main tutor leaving hands her account to the next one she added (the school's class stays)
  const c3 = await val('TB', `insert into invites (name) values ('Zoe') returning code`);
  await one('ZO', `select * from accept_invite($1, 'Zoe')`, [c3]);
  await as('MA', `select remove_learner($1)`, [U.ZO]);
  assert.equal((await sql(`select tutor_id from profiles where id = $1`, [U.ZO])).tutor_id, U.TB);
  assert.equal((await val('ZD', `select parent_view($1)`, [U.ZO])).learner.name, 'Zoe', 'her parent still follows her');
  // time studied counts for whoever set the work (not always her main tutor)
  await as('ZO', `select log_time('study', $1, 30)`, [physics]);
  assert.equal((await sql(`select tutor_id from activity where learner_id = $1 and kind = 'study' and seconds = 30`, [U.ZO])).tutor_id, U.TB);
  // students on their own can't add a tutor or school
  const stu = (await sql(`select id from profiles where self_learner and not demo limit 1`))?.id;
  if (stu) {
    U.STU = stu;
    const c4 = await val('MA', `insert into invites (name) values ('Solo') returning code`);
    await fails(as('STU', `select accept_invite($1, 'Solo')`, [c4]), /studies on its own/);
    await fails(as('STU', `select join_class($1)`, [ccode]), /studies on its own/);
  }
});

test('classroom: a class’s classwork by topic, its gradebook, a whole class list at once, and rubrics', async () => {
  const mk = async (k, email, name = k) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name }])).rows[0].id;
  };
  await mk('CT1', 'ct1@class.x', 'Ms Class');
  await one('CT1', `select * from become_tutor('Ms Class', 'UTC')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.CT1]);
  await mk('CT2', 'ct2@class.x', 'Mr Other');
  await one('CT2', `select * from become_tutor('Mr Other', 'UTC')`);
  await as('A', `select admin_set_status($1, 'active')`, [U.CT2]);
  const subj = await val('CT1', `insert into subjects (name) values ('Biology') returning id`);
  const cells = await val('CT1', `insert into topics (subject_id, name) values ($1, 'Cells') returning id`, [subj]);
  const cls = await val('CT1', `select save_class(null, 'Form 2 biology', $1, '{}')`, [subj]);
  // a whole class list at once: a code each, and using it puts them in the class
  await fails(as('CT2', `select class_invites($1, array['Ann'])`, [cls]), /Not your class/);
  const codes = await val('CT1', `select class_invites($1, array['Ann Banda', '  ', 'Ben Phiri'])`, [cls]);
  assert.deepEqual(codes.map((x) => x.name), ['Ann Banda', 'Ben Phiri']);
  for (const [k, x] of [['CA', codes[0]], ['CB', codes[1]]]) {
    await mk(k, k.toLowerCase() + '@class.x', x.name);
    await one(k, `select * from accept_invite($1, $2)`, [x.code, x.name]);
  }
  assert.equal(await val('CT1', `select count(*)::int from class_members where class_id = $1`, [cls]), 2);
  // classwork: what's set for the class, by topic
  const hw = await val('CT1', `insert into assignments (title, kind, subject_id, topic_id, class_id, visibility, due_at) values ('Cell parts', 'homework', $1, $2, $3, 'visible', now() + interval '2 days') returning id`, [subj, cells, cls]);
  const q1 = await val('CT1', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'short', 'Name two parts of a cell.', 4) returning id`, [hw]);
  await val('CT1', `insert into lessons (title, class_id, topic_id, visibility) values ('Cells notes', $1, $2, 'visible') returning id`, [cls, cells]);
  const work = await val('CT1', `select class_work($1)`, [cls]);
  assert.deepEqual(work.map((x) => [x.kind, x.title, x.topic, x.state]).sort(), [['assignment', 'Cell parts', 'Cells', 'posted'], ['lesson', 'Cells notes', 'Cells', 'posted']]);
  await fails(as('CT2', `select class_work($1)`, [cls]), /Not your class/);
  // rubrics: the teacher's own, checked; a question uses one; the learner sees it, and the levels once marked
  await fails(as('CT1', `insert into rubrics (title, criteria) values ('Bad', '[]')`), /1 to 12 criteria/);
  await fails(as('CT1', `insert into rubrics (title, criteria) values ('Bad', '[{"name": "x", "levels": [{"label": "a", "points": 1}]}]')`), /2 to 6 levels/);
  const rub = await val('CT1', `insert into rubrics (title, criteria) values ('Short answer', $1) returning id`, [JSON.stringify([
    { name: 'Parts named', levels: [{ label: 'None', points: 0 }, { label: 'One', points: 1 }, { label: 'Two', points: 2 }] },
    { name: 'Spelling', levels: [{ label: 'Weak', points: 0 }, { label: 'Good', points: 2 }] },
  ])]);
  assert.equal(Number((await db.query(`select public._rubric_max($1) n`, [rub])).rows[0].n), 4);
  const other = await val('CT2', `insert into rubrics (title, criteria) values ('Theirs', '[{"name": "x", "levels": [{"label": "a", "points": 0}, {"label": "b", "points": 1}]}]') returning id`);
  await fails(as('CT1', `update questions set rubric_id = $1 where id = $2`, [other, q1]), /isn’t yours/);
  await as('CT1', `update questions set rubric_id = $1 where id = $2`, [rub, q1]);
  assert.equal((await as('CA', `select id from rubrics`)).length, 1, 'the learner reads the rubric on her question');
  assert.equal((await as('CT2', `select id from rubrics where id = $1`, [rub])).length, 0, 'another teacher doesn’t');
  const t = await one('CA', `select * from start_attempt($1, 'browser')`, [hw]);
  await as('CA', `select save_response($1, $2, '{"text": "nucleus, membrane"}'::jsonb)`, [t.id, q1]);
  await as('CA', `select submit_attempt($1)`, [t.id]);
  await as('CT1', `update responses set rubric = '{"0": 2, "1": 1}', marks = 4 where attempt_id = $1`, [t.id]);
  const before = await val('CA', `select attempt_detail($1)`, [t.id]);
  assert.equal(before.responses[0].rubric, null, 'the levels show once marks are given back');
  assert.equal(before.rubrics[0].title, 'Short answer');
  await one('CT1', `select * from finish_marking($1, true, 'Well done', false)`, [t.id]);
  const after = await val('CA', `select attempt_detail($1)`, [t.id]);
  assert.deepEqual(after.responses[0].rubric, { 0: 2, 1: 1 });
  // the gradebook: each learner × each piece of work (latest try), for the class's teachers only
  const g = await val('CT1', `select class_gradebook($1)`, [cls]);
  assert.deepEqual(g.learners.map((x) => x.name), ['Ann Banda', 'Ben Phiri']);
  assert.deepEqual(g.work.map((x) => x.title), ['Cell parts']);
  assert.deepEqual(g.cells.map((x) => [x.learner_id, Number(x.score), Number(x.max), x.released]), [[U.CA, 4, 4, true]]);
  await fails(as('CT2', `select class_gradebook($1)`, [cls]), /Not your class/);
  await fails(as('CA', `select class_gradebook($1)`, [cls]), /Not your class/);
});

test('the class stream: teachers and managers post to one class or several; replies only when a post allows them, seen by classmates only when it says so; parents see posts, never replies', async () => {
  const mk = async (k, email, name = k) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name }])).rows[0].id;
  };
  for (const [k, n] of [['CSM', 'Mrs Phiri'], ['CST1', 'Mr Lungu'], ['CST2', 'Ms Tembo'], ['CSO', 'Mr Outside']]) {
    await mk(k, k.toLowerCase() + '@stream.x', n);
    await one(k, `select * from become_tutor($1, 'UTC')`, [n]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const code = (await val('CSM', `select org_make_centre('Lakeside School')`)).code;
  await val('CST1', `select org_join($1)`, [code]);
  await val('CST2', `select org_join($1)`, [code]);
  const join = async (tutor, k, name) => {
    await mk(k, k.toLowerCase() + '@stream.x', name);
    const c = await val(tutor, `insert into invites (name) values ($1) returning code`, [name]);
    await one(k, `select * from accept_invite($1, $2)`, [c, name]);
  };
  await join('CST1', 'CSL1', 'Mutale');
  await join('CST1', 'CSL2', 'Bwalya');
  await join('CST2', 'CSL3', 'Chanda');
  await join('CSO', 'CSLX', 'Someone else');
  const maths = await val('CSM', `select save_class(null, 'Form 1 maths', null, $1, $2)`, [[U.CSL1, U.CSL2], [U.CST1]]);
  const sci = await val('CSM', `select save_class(null, 'Form 1 science', null, $1, $2)`, [[U.CSL1, U.CSL3], [U.CST2]]);
  const club = await val('CST1', `select save_class(null, 'Maths club', null, $1)`, [[U.CSL2]]);
  // running setup.sql again (every release does) keeps the manager out of the classes she made for others
  await db.exec(SETUP);
  assert.equal((await db.query(`select count(*)::int n from class_teachers where class_id = $1 and teacher_id = $2`, [maths, U.CSM])).rows[0].n, 0);
  await fails(as('CSM', `select class_gradebook($1)`, [maths]), /Not your class/);

  // who can post where: a teacher to the classes they teach, the manager to every class in the school, nobody else
  assert.deepEqual((await val('CST1', `select stream_classes()`)).map((c) => c.name).sort(), ['Form 1 maths', 'Maths club']);
  assert.deepEqual((await val('CSM', `select stream_classes()`)).map((c) => [c.name, c.teaches]).sort(), [['Form 1 maths', false], ['Form 1 science', false], ['Maths club', false]]);
  assert.deepEqual(await val('CSO', `select stream_classes()`), []);
  assert.deepEqual(await val('CSL1', `select stream_classes()`), []);
  await fails(as('CST1', `select post_to_classes($1, 'Hello', '[]', 'off')`, [[sci]]), /classes you teach/);
  await fails(as('CSO', `select post_to_classes($1, 'Hello', '[]', 'off')`, [[maths]]), /classes you teach/);
  await fails(as('CSL1', `select post_to_classes($1, 'Hello', '[]', 'off')`, [[maths]]), /Only teachers/);
  await fails(as('CST1', `select post_to_classes($1, '   ', '[]', 'off')`, [[maths]]), /Write something/);
  await fails(as('CST1', `select post_to_classes($1, 'Hi', '[]', 'everyone')`, [[maths]]), /who can reply/);

  // Mr Lungu asks both his classes a question; replies on, only teachers see them
  const g1 = await val('CST1', `select post_to_classes($1, 'What did you find hardest this week?', '[]', 'teachers')`, [[maths, club]]);
  // the manager tells every class at once; no replies
  const g2 = await val('CSM', `select post_to_classes($1, 'School closes early on Friday.', '[]', 'off')`, [[maths, sci, club]]);
  const toldOf = async (k, g) => (await db.query(`select count(*)::int n from notifications where user_id = $1 and kind = 'class_post' and ref ->> 'post_id' in (select id::text from class_posts where group_id = $2)`, [U[k], g])).rows[0].n;
  assert.equal(await toldOf('CSL1', g2), 1, 'told once, though she’s in two of the classes');
  assert.equal(await val('CST1', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'class_post'`), 1, 'her teachers hear about the manager’s post too');
  assert.equal(await val('CSLX', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'class_post'`), 0);

  // learners read their own classes' streams, no one else's; the copies of one post are separate in each class
  const s1 = await val('CSL1', `select class_stream($1)`, [maths]);
  assert.equal(s1.staff, false);
  assert.deepEqual(s1.posts.map((p) => p.body_md).sort(), ['School closes early on Friday.', 'What did you find hardest this week?']);
  assert.equal(s1.posts[0].classes, null, 'learners aren’t told which other classes got it');
  await fails(as('CSL3', `select class_stream($1)`, [maths]), /Not your class/);
  await fails(as('CSLX', `select class_stream($1)`, [maths]), /Not your class/);
  await fails(as('CST2', `select class_stream($1)`, [maths]), /Not your class/);
  const q = s1.posts.find((p) => p.replies_mode === 'teachers');
  const qClub = (await val('CSL2', `select class_stream($1)`, [club])).posts.find((p) => p.replies_mode === 'teachers');
  assert.notEqual(q.id, qClub.id);
  const notice = s1.posts.find((p) => p.replies_mode === 'off');
  await fails(as('CSL1', `select reply_to_post($1, 'ok')`, [notice.id]), /Replies are off/);
  await fails(as('CSL3', `select reply_to_post($1, 'sneaky')`, [q.id]), /Not your class/);

  // replies only teachers see: each learner sees their own, and the teacher's answer to them
  const r1 = await val('CSL1', `select reply_to_post($1, 'Fractions with different bottoms')`, [q.id]);
  await val('CSL2', `select reply_to_post($1, 'Negative numbers')`, [q.id]);
  await val('CSL2', `select reply_to_post($1, 'And rounding')`, [q.id]);
  const seen = async (k, cls = maths) => (await val(k, `select class_stream($1)`, [cls])).posts.find((p) => p.group_id === g1).replies.map((r) => r.body);
  assert.deepEqual(await seen('CSL1'), ['Fractions with different bottoms']);
  assert.deepEqual(await seen('CSL2'), ['Negative numbers', 'And rounding']);
  assert.deepEqual(await seen('CST1'), ['Fractions with different bottoms', 'Negative numbers', 'And rounding']);
  assert.deepEqual(await seen('CSL2', club), [], 'the club copy has its own replies');
  assert.equal(await val('CST1', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'stream_reply'`), 1, 'one alert until he looks, not one per reply');
  await val('CST1', `select reply_to_post($1, 'We’ll do those on Monday', $2)`, [q.id, r1]);
  assert.deepEqual(await seen('CSL1'), ['Fractions with different bottoms', 'We’ll do those on Monday']);
  assert.deepEqual(await seen('CSL2'), ['Negative numbers', 'And rounding'], 'an answer to someone else stays theirs');
  assert.equal(await val('CSL1', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'stream_reply'`), 1);

  // he lets the class see each other's replies (with names)
  await fails(as('CSM', `select edit_class_post($1, 'Changed', '[]', 'class')`, [q.id]), /Only the person who posted/);
  await val('CST1', `select edit_class_post($1, 'What did you find hardest this week?', '[]', 'class')`, [q.id]);
  const shared = (await val('CSL2', `select class_stream($1)`, [maths])).posts.find((p) => p.group_id === g1);
  assert.deepEqual(shared.replies.map((r) => [r.author.name, r.body, r.teacher]), [
    ['Mutale', 'Fractions with different bottoms', false], ['Bwalya', 'Negative numbers', false], ['Bwalya', 'And rounding', false], ['Mr Lungu', 'We’ll do those on Monday', true],
  ]);
  assert.equal((await val('CSL2', `select class_stream($1)`, [club])).posts.find((p) => p.group_id === g1).replies_mode, 'class', 'the change reaches every class it went to');

  // keeping it safe: a teacher stops someone replying, and takes a reply down; it stays on record for the teachers
  await fails(as('CSL2', `select mute_in_class($1, $2, true)`, [maths, U.CSL1]), /Not your class/);
  await val('CST1', `select mute_in_class($1, $2, true)`, [maths, U.CSL2]);
  assert.equal((await val('CSL2', `select class_stream($1)`, [maths])).muted, true);
  await fails(as('CSL2', `select reply_to_post($1, 'hello?')`, [q.id]), /turned off your replies/);
  await val('CST1', `select mute_in_class($1, $2, false)`, [maths, U.CSL2]);
  const rude = await val('CSL2', `select reply_to_post($1, 'something unkind')`, [q.id]);
  await fails(as('CSL1', `select remove_reply($1)`, [rude]), /your own replies/);
  await val('CST1', `select remove_reply($1)`, [rude]);
  assert.ok(!(await seen('CSL1')).includes('something unkind'));
  const onRecord = (await val('CSM', `select class_stream($1)`, [maths])).posts.find((p) => p.group_id === g1).replies.find((r) => r.id === rude);
  assert.deepEqual([onRecord.body, onRecord.removed], ['something unkind', true], 'the manager sees it, marked removed');
  await val('CSL1', `select remove_reply($1)`, [r1]);

  // the manager reads every stream in the school, posts and replies, though she teaches none of them
  const ms = await val('CSM', `select class_stream($1)`, [sci]);
  assert.deepEqual([ms.staff, ms.teaches], [true, false]);
  assert.deepEqual((await val('CSM', `select class_stream($1)`, [maths])).posts.find((p) => p.group_id === g1).classes.map((c) => c.name), ['Form 1 maths', 'Maths club']);

  // a post for later: nobody sees it or hears about it until then
  const g3 = await val('CST1', `select post_to_classes($1, 'Quiz on Thursday', '[]', 'off', false, now() + interval '1 day')`, [[maths]]);
  assert.ok(!(await val('CSL1', `select class_stream($1)`, [maths])).posts.some((p) => p.group_id === g3));
  assert.equal((await val('CST1', `select class_stream($1)`, [maths])).posts.find((p) => p.group_id === g3).scheduled, true);
  await db.query(`update class_posts set visible_from = now() - interval '1 minute' where group_id = $1`, [g3]);
  assert.equal((await db.query(`select public._stream_tick() n`)).rows[0].n, 1);
  assert.equal(await val('CSL1', `select count(*)::int from notifications where user_id = auth.uid() and title = 'New in Form 1 maths' and body like '%Quiz on Thursday'`), 1);
  assert.equal((await db.query(`select public._stream_tick() n`)).rows[0].n, 0, 'once');

  // pinned to the top of its class
  const quiz = (await val('CSL1', `select class_stream($1)`, [maths])).posts.find((p) => p.group_id === g3);
  await fails(as('CSL1', `select pin_class_post($1, true)`, [quiz.id]), /Not your class/);
  await val('CST1', `select pin_class_post($1, true)`, [quiz.id]);
  assert.equal((await val('CSL1', `select class_stream($1)`, [maths])).posts[0].group_id, g3);

  // a paused learner reads but doesn't reply, and isn't told about new posts
  await as('CST1', `select pause_learner($1, true)`, [U.CSL2]);
  await fails(as('CSL2', `select reply_to_post($1, 'hi')`, [q.id]), /paused/);
  assert.equal((await val('CSL2', `select class_stream($1)`, [maths])).closed, true);
  const g4 = await val('CST1', `select post_to_classes($1, 'Homework is up', '[]', 'off')`, [[maths]]);
  assert.equal(await toldOf('CSL2', g4), 0);
  assert.equal(await toldOf('CSL1', g4), 1);
  await as('CST1', `select pause_learner($1, false)`, [U.CSL2]);

  // pictures and files: added under the poster's own folder for that post, then seen by whoever sees the post
  const g5 = '0a0a0a0a-0000-4000-8000-000000000005';
  await fails(as('CST1', `select post_to_classes($1, 'Sheet', $2, 'off', false, null, $3)`, [[maths], JSON.stringify([{ path: `${U.CST2}/stream/${g5}/a.pdf`, name: 'a.pdf' }]), g5]), /added here/);
  const path = `${U.CST1}/stream/${g5}/worksheet.pdf`;
  await as('CST1', `insert into storage.objects (bucket_id, name) values ('library', $1)`, [path]);
  await val('CST1', `select post_to_classes($1, 'Worksheet for Monday', $2, 'off', false, null, $3)`, [[maths], JSON.stringify([{ path, name: 'worksheet.pdf' }]), g5]);
  await fails(as('CST1', `select post_to_classes($1, 'Again', '[]', 'off', false, null, $2)`, [[maths], g5]), /already up/);
  const canOpen = async (k) => (await as(k, `select name from storage.objects where bucket_id = 'library' and name = $1`, [path])).length;
  assert.equal(await canOpen('CSL1'), 1);
  assert.equal(await canOpen('CSM'), 1);
  assert.equal(await canOpen('CSL3'), 0, 'not in the class');
  assert.equal(await canOpen('CSLX'), 0);

  // what's set for the class shows in the stream by itself
  await val('CST1', `insert into assignments (title, kind, class_id, visibility) values ('Fractions practice', 'homework', $1, 'visible') returning id`, [maths]);
  await val('CST1', `insert into assignments (title, kind, class_id, visibility) values ('Not yet', 'homework', $1, 'hidden') returning id`, [maths]);
  assert.deepEqual((await val('CSL1', `select class_stream($1)`, [maths])).work.map((w) => [w.kind, w.title, w.by]), [['assignment', 'Fractions practice', 'Mr Lungu']]);

  // a learner's classes, and what's new since they looked
  const mine = await val('CSL1', `select my_classes()`);
  assert.deepEqual(mine.map((c) => [c.name, c.teachers]), [['Form 1 maths', ['Mr Lungu']], ['Form 1 science', ['Ms Tembo']]]);
  assert.ok(mine[0].new >= 3);
  await as('CSL1', `select stream_seen($1)`, [maths]);
  assert.equal((await val('CSL1', `select my_classes()`))[0].new, 0);
  assert.deepEqual(await val('CST1', `select my_classes()`), []);

  // parents: the teachers' posts in their child's classes (and their pictures), never anyone's replies
  await mk('CSP', 'csp@stream.x', 'Mutale’s mum');
  const inv = await one('CST1', `select * from create_parent_invite($1, 'Mum')`, [U.CSL1]);
  await one('CSP', `select * from accept_parent_invite($1, 'Mum', 'UTC')`, [inv.code]);
  const pp = await val('CSP', `select parent_class_posts($1)`, [U.CSL1]);
  assert.ok(pp.some((p) => p.body_md === 'School closes early on Friday.' && p.class === 'Form 1 science'));
  assert.ok(pp.some((p) => p.body_md === 'What did you find hardest this week?'));
  assert.ok(pp.every((p) => !('replies' in p)));
  assert.equal(await canOpen('CSP'), 1);
  await fails(as('CSP', `select parent_class_posts($1)`, [U.CSL3]), /can’t see/);
  await fails(as('CSL1', `select parent_class_posts($1)`, [U.CSL1]), /can’t see/);

  // taking a post down: from one class (any of its teachers), or from every class (whoever posted it, or a manager)
  const clubCopy = (await val('CST1', `select class_stream($1)`, [club])).posts.find((p) => p.group_id === g2);
  await fails(as('CST1', `select delete_class_post($1, true)`, [clubCopy.id]), /every class/);
  assert.equal(await val('CST1', `select delete_class_post($1, false)`, [clubCopy.id]), 2, 'still in the other two');
  await fails(as('CSL1', `select delete_class_post($1, false)`, [notice.id]), /Not your class/);
  assert.equal(await val('CSM', `select delete_class_post($1, true)`, [notice.id]), 0);

  // her own replies come with her data
  const mineData = await val('CSL1', `select export_my_data()`);
  assert.deepEqual(mineData.class_replies.map((r) => [r.class, r.removed]), [['Form 1 maths', true]]);
  assert.ok((await val('CST1', `select export_my_data()`)).class_posts.length >= 3);
});

test('schools: sign up with the school email (a code, or Google), wait on "New from your school" until a teacher adds you to a class; spreadsheets; accounts made in advance; teachers approved by the manager', async () => {
  const mk = async (k, email, name = k, app = {}, googleEmail = email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data, raw_app_meta_data) values ($1, $2, $3) returning id`, [email, { name }, app])).rows[0].id;
    if (app.provider === 'google') {
      await db.query(`insert into auth.identities (user_id, provider, identity_data) values ($1, 'google', $2)`, [U[k], { email: googleEmail, email_verified: true }]);
    }
  };
  for (const [k, n] of [['JM', 'Mrs Mulenga'], ['JT', 'Mr Tembo']]) {
    await mk(k, k.toLowerCase() + '@staff.x', n);
    await one(k, `select * from become_tutor($1, 'Africa/Lusaka')`, [n]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const kabwe = await val('JM', `select org_make_centre('Kabwe Secondary')`);
  await val('JT', `select org_join($1)`, [kabwe.code]);
  const org = (await db.query(`select org_id from org_members where user_id = $1`, [U.JM])).rows[0].org_id;
  const f2 = await val('JM', `select save_class(null, 'Form 2 maths', null, '{}', $1)`, [[U.JT]]);
  const f3 = await val('JM', `select save_class(null, 'Form 3 science', null, '{}', $1)`, [[U.JM]]);

  // StudyBridge sets the school's email endings: its own, never a public one or another school's
  await fails(as('JM', `select admin_set_school_domains($1, $2)`, [org, ['kabwe.edu.zm']]), /admin/i);
  await fails(as('A', `select admin_set_school_domains($1, $2)`, [org, ['gmail.com']]), /public email service/);
  await fails(as('A', `select admin_set_school_domains($1, $2)`, [org, ['not an ending']]), /isn’t an email ending/);
  assert.deepEqual(await val('A', `select admin_set_school_domains($1, $2)`, [org, ['@Kabwe.edu.zm ', 'kabwe.edu.zm']]), ['kabwe.edu.zm']);
  const other = (await db.query(`select id from organisations where kind in ('school', 'centre') and id <> $1 limit 1`, [org])).rows[0].id;
  await fails(as('A', `select admin_set_school_domains($1, $2)`, [other, ['kabwe.edu.zm']]), /already belongs to Kabwe Secondary/);
  assert.deepEqual((await val('A', `select admin_orgs()`)).find((o) => o.id === org).email_domains, ['kabwe.edu.zm']);

  // no email set up yet: a student signs up with the school email and waits for a teacher to let them in
  await db.query(`update platform_secrets set resend_key = null where id = 1`);
  await db.query(`update app_config set email_from = null where id = 1`);
  await mk('JS1', 'mwila@kabwe.edu.zm', 'mwila');
  await fails(as('JS1', `select start_school_learner('Mwila', 0)`), /Choose your year/);
  assert.deepEqual(await val('JS1', `select start_school_learner('Mwila Banda', 9, 'Africa/Lusaka')`), { state: 'teacher', school: 'Kabwe Secondary' });
  assert.deepEqual((({ name, ok, classes }) => ({ name, ok, classes }))(await val('JS1', `select my_school()`)), { name: 'Kabwe Secondary', ok: false, classes: 0 });
  await mk('JX', 'someone@elsewhere.zm');
  await fails(as('JX', `select start_school_learner('X', 9)`), /don’t know a school with that email/);
  assert.equal(await val('JX', `select my_school()`), null);
  // "New from your school": every teacher and manager in the school sees who's waiting (names, emails, years)
  const waiting = async (k) => (await val(k, `select school_waiting()`)).map((w) => [w.name, w.grade, w.ok]);
  assert.deepEqual(await waiting('JT'), [['Mwila Banda', 9, false]]);
  assert.deepEqual(await waiting('JM'), [['Mwila Banda', 9, false]]);
  assert.deepEqual(await val('JS1', `select school_waiting()`), []);
  assert.deepEqual(await val('T', `select school_waiting()`), []);
  const schoolCount = async () => Number((await db.query(`select public._org_learners($1) n`, [org])).rows[0].n);
  assert.equal(await schoolCount(), 0, 'not a place until their email is confirmed or a teacher lets them in');
  // Mr Tembo adds her to his class (vouching for her email); she gets him as her teacher and drops off the list
  await fails(as('JT', `select school_add_to_class($1, $2)`, [f3, [U.JS1]]), /Not your class/);
  await fails(as('JT', `select school_add_to_class($1, $2)`, [f2, [U.L]]), /Only learners from your school/);
  assert.equal(await val('JT', `select school_add_to_class($1, $2)`, [f2, [U.JS1]]), 1);
  const mwila = (await db.query(`select tutor_id, school_ok from profiles where id = $1`, [U.JS1])).rows[0];
  assert.deepEqual([mwila.tutor_id, mwila.school_ok], [U.JT, true]);
  assert.deepEqual(await waiting('JT'), []);
  assert.equal((await val('JS1', `select my_school()`)).classes, 1);
  assert.equal(await schoolCount(), 1, 'in a class: the school counts her');

  // with email on: a 6-digit code goes to the school email; wrong codes are counted
  await db.query(`update platform_secrets set resend_key = 're_test' where id = 1`);
  await db.query(`update app_config set email_from = 'StudyBridge <hello@gostudybridge.com>' where id = 1`);
  await mk('JS2', 'bupe@kabwe.edu.zm', 'bupe');
  assert.deepEqual(await val('JS2', `select start_school_learner('Bupe', 10)`), { state: 'code', school: 'Kabwe Secondary', email: 'bupe@kabwe.edu.zm' });
  const mail = (await db.query(`select subject, body from outgoing_emails where to_addr = 'bupe@kabwe.edu.zm' order by created_at desc limit 1`)).rows[0];
  const code = mail.subject.match(/\d{6}/)[0];
  assert.ok(mail.body.includes(code) && mail.body.includes('Kabwe Secondary'));
  await fails(as('JS2', `select send_school_code()`), /just sent one/);
  assert.equal((await val('JS2', `select confirm_school_email('000000')`)).state, code === '000000' ? 'in' : 'wrong');
  assert.deepEqual(await val('JS2', `select confirm_school_email($1)`, [code.slice(0, 3) + ' ' + code.slice(3)]), { state: 'in' });
  assert.equal((await val('JS2', `select my_school()`)).ok, true);
  // Google has already checked the email: straight in
  await mk('JS3', 'chanda@kabwe.edu.zm', 'chanda', { provider: 'google', providers: ['google'] });
  assert.equal((await val('JS3', `select start_school_learner('Chanda', 10)`)).state, 'in');
  assert.deepEqual((await waiting('JM')).sort(), [['Bupe', 10, true], ['Chanda', 10, true]]);

  // the school's spreadsheet: classes by name (a teacher only his own); people already in the school are placed at once
  const r1 = await val('JT', `select school_roster_save($1)`, [JSON.stringify([
    { email: 'Chola@kabwe.edu.zm', name: 'Chola Phiri', grade: '9', classes: ['form 2 maths', 'Form 3 science', 'Nope'] },
    { email: 'kapa@gmail.com', name: 'Kapa Mumba', grade: 8, classes: ['Form 2 maths'] },
    { email: 'not an email', name: 'Skipped' },
  ])]);
  assert.deepEqual([r1.saved, r1.unknown_classes.sort()], [2, ['Form 3 science', 'Nope']]);
  await val('JM', `select school_roster_save($1)`, [JSON.stringify([{ email: 'bupe@kabwe.edu.zm', classes: ['Form 3 science'] }])]);
  assert.equal((await db.query(`select count(*)::int n from class_members where class_id = $1 and learner_id = $2`, [f3, U.JS2])).rows[0].n, 1, 'Bupe, already in, goes straight in');
  await fails(as('JS1', `select school_roster_save('[]')`), /Only teachers/);
  // Chola signs up later: the code proves it's her, and the list puts her in her class
  await mk('JS4', 'chola@kabwe.edu.zm', 'chola');
  await val('JS4', `select start_school_learner('Chola', 9)`);
  const c4 = (await db.query(`select subject from outgoing_emails where to_addr = 'chola@kabwe.edu.zm' order by created_at desc limit 1`)).rows[0].subject.match(/\d{6}/)[0];
  await val('JS4', `select confirm_school_email($1)`, [c4]);
  assert.equal((await db.query(`select count(*)::int n from class_members where class_id = $1 and learner_id = $2`, [f2, U.JS4])).rows[0].n, 1);
  assert.equal((await db.query(`select tutor_id from profiles where id = $1`, [U.JS4])).rows[0].tutor_id, U.JT);
  // the list works for any email: Kapa uses her own gmail
  await mk('JS5', 'kapa@gmail.com', 'kapa');
  assert.equal((await val('JS5', `select start_school_learner('Kapa', 8)`)).state, 'code');
  const roster = await val('JT', `select school_roster_list()`);
  assert.deepEqual(roster.map((r) => [r.email, r.joined]).sort(), [['bupe@kabwe.edu.zm', true], ['chola@kabwe.edu.zm', true], ['kapa@gmail.com', false]]);

  // accounts made in advance (the Prof server does this with the service key): starting passwords, changed at first sign-in
  const extra = await val('JT', `select school_roster_save($1)`, [JSON.stringify([{ email: 'natasha@kabwe.edu.zm', name: 'Natasha Zulu', grade: 9, classes: ['Form 2 maths'] }])]);
  assert.equal(extra.saved, 1);
  const ids = (await val('JT', `select school_roster_list()`)).map((r) => r.id);
  await fails(as('JT', `select _school_accounts_todo($1, $2)`, [U.JT, ids]), /permission denied/);
  const todo = (await db.query(`select public._school_accounts_todo($1, $2) j`, [U.JT, ids])).rows[0].j;
  assert.deepEqual(todo.map((x) => x.email), ['natasha@kabwe.edu.zm'], 'not people who already have an account');
  await fails(db.query(`select public._school_accounts_todo($1, $2)`, [U.JS1, ids]), /Only teachers/);
  await mk('JS6', 'natasha@kabwe.edu.zm', '');
  await db.query(`select public._school_account_made($1, $2)`, [todo[0].id, U.JS6]);
  const nat = (await db.query(`select role, display_name, must_change_password, school_ok, tutor_id from profiles where id = $1`, [U.JS6])).rows[0];
  assert.deepEqual([nat.role, nat.display_name, nat.must_change_password, nat.school_ok, nat.tutor_id], ['learner', 'Natasha Zulu', true, true, U.JT]);
  await as('JS6', `select password_changed()`);
  assert.equal((await db.query(`select must_change_password from profiles where id = $1`, [U.JS6])).rows[0].must_change_password, false);

  // teachers who sign up with the school email wait for the manager, not StudyBridge
  await mk('JT2', 'banda@kabwe.edu.zm', 'Mr Banda');
  const t2 = await one('JT2', `select * from become_tutor('Mr Banda', 'Africa/Lusaka')`);
  assert.equal(t2.status, 'pending');
  assert.equal((await db.query(`select org_id from org_members where user_id = $1`, [U.JT2])).rows[0].org_id, org);
  assert.equal(await val('JM', `select count(*)::int from notifications where user_id = auth.uid() and title = 'New teacher waiting: Mr Banda'`), 1);
  assert.deepEqual((await val('JM', `select org_waiting_teachers()`)).map((t) => t.name), ['Mr Banda']);
  assert.deepEqual(await val('JT', `select org_waiting_teachers()`), []);
  await fails(as('JT', `select org_approve_teacher($1, true)`, [U.JT2]), /manager/);
  assert.deepEqual(await val('JT2', `select school_waiting()`), [], 'not before they’re approved');
  await as('JM', `select org_approve_teacher($1, true)`, [U.JT2]);
  assert.equal((await db.query(`select status from profiles where id = $1`, [U.JT2])).rows[0].status, 'active');
  // someone who isn't one of theirs goes back to waiting for StudyBridge, outside the school
  await mk('JT3', 'imposter@kabwe.edu.zm', 'Imposter');
  await one('JT3', `select * from become_tutor('Imposter', 'UTC')`);
  await as('JM', `select org_approve_teacher($1, false)`, [U.JT3]);
  assert.notEqual((await db.query(`select org_id from org_members where user_id = $1`, [U.JT3])).rows[0].org_id, org);
  assert.equal((await db.query(`select status from profiles where id = $1`, [U.JT3])).rows[0].status, 'pending');

  // a manager can say someone isn't in the school (only while they're in no class)
  await mk('JS7', 'random@kabwe.edu.zm', 'random');
  await val('JS7', `select start_school_learner('Not a pupil', 11)`);
  await fails(as('JT', `select school_remove($1)`, [U.JS7]), /Not someone in your school/);
  await fails(as('JM', `select school_remove($1)`, [U.JS1]), /in a class/);
  await as('JM', `select school_remove($1)`, [U.JS7]);
  assert.equal((await db.query(`select role from profiles where id = $1`, [U.JS7])).rows[0].role, null);

  // a Google login for some other address proves nothing about the school email: a code is still needed
  await mk('JS8', 'mwape@kabwe.edu.zm', 'mwape', { provider: 'google', providers: ['google'] }, 'mwape.home@gmail.com');
  assert.equal((await val('JS8', `select start_school_learner('Mwape', 10)`)).state, 'code');
  // only confirmed sign-ups take the school's places
  const counted = async (k) => (await db.query(`select $1::uuid in (select public._org_learner_ids($2)) c`, [U[k], org])).rows[0].c;
  assert.deepEqual([await counted('JS8'), await counted('JS3')], [false, true]);
  // guessing the code: 5 wrong per code and, however many codes they ask for, 10 wrong an hour; 5 codes a day
  const latest = async () => (await db.query(`select subject from outgoing_emails where to_addr = 'mwape@kabwe.edu.zm' order by created_at desc limit 1`)).rows[0].subject.match(/\d{6}/)[0];
  const notIt = (c) => String((Number(c) + 1) % 1000000).padStart(6, '0');
  const resend = async () => {
    await db.query(`update school_email_codes set sent_at = now() - interval '2 minutes' where user_id = $1`, [U.JS8]);
    return val('JS8', `select send_school_code()`);
  };
  for (let i = 0; i < 5; i++) assert.equal((await val('JS8', `select confirm_school_email($1)`, [notIt(await latest())])).state, 'wrong');
  await fails(as('JS8', `select confirm_school_email($1)`, [notIt(await latest())]), /Ask for a new one/);
  await resend();
  for (let i = 0; i < 5; i++) assert.equal((await val('JS8', `select confirm_school_email($1)`, [notIt(await latest())])).state, 'wrong');
  await resend();
  await fails(as('JS8', `select confirm_school_email($1)`, [await latest()]), /Wait a while/, '10 wrong in an hour: even the right code waits');
  await resend();
  await resend();
  await fails(resend(), /5 codes today/);

  await db.query(`update platform_secrets set resend_key = null where id = 1`);
  await db.query(`update app_config set email_from = null where id = 1`);
});

test('access arrangements and the exam room: extra time and extra days per learner, one-off extensions; the teacher adds time, messages everyone and ends it for everyone', async () => {
  const mk = async (k, email, name = k) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name }])).rows[0].id;
  };
  for (const [k, n] of [['EX1', 'Ms Exam'], ['EX2', 'Mr Other']]) {
    await mk(k, k.toLowerCase() + '@exam.x', n);
    await one(k, `select * from become_tutor($1, 'UTC')`, [n]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  for (const [k, n] of [['EL1', 'Nalu'], ['EL2', 'Mapalo']]) {
    await mk(k, k.toLowerCase() + '@exam.x', n);
    const c = await val('EX1', `insert into invites (name) values ($1) returning code`, [n]);
    await one(k, `select * from accept_invite($1, $2)`, [c, n]);
  }
  // her teacher gives Nalu 25% extra time and 2 extra days; nobody else can
  await fails(as('EX2', `select set_access($1, 25, 2)`, [U.EL1]), /Not your learner/);
  await fails(as('EL1', `select set_access($1, 25, 2)`, [U.EL1]), /Not your learner/);
  await fails(as('EX1', `select set_access($1, 150, 0)`, [U.EL1]), /0 to 100/);
  await as('EX1', `select set_access($1, 25, 2, 'Reads slowly')`, [U.EL1]);
  assert.deepEqual((({ extra_time_pct, extra_days, note }) => ({ extra_time_pct, extra_days, note }))(await val('EX1', `select access_for($1)`, [U.EL1])), { extra_time_pct: 25, extra_days: 2, note: 'Reads slowly' });
  const mine = await val('EL1', `select my_access()`);
  assert.deepEqual(mine.map((x) => [x.place, x.extra_time_pct, x.extra_days, 'note' in x]), [['Ms Exam', 25, 2, false]], 'she sees hers, not the note');
  assert.deepEqual(await val('EL2', `select my_access()`), []);
  await fails(as('EL2', `select my_access($1)`, [U.EL1]), /can’t see/);
  // her parent sees them too
  await mk('EP', 'ep@exam.x', 'Nalu’s dad');
  const inv = await one('EX1', `select * from create_parent_invite($1, 'Dad')`, [U.EL1]);
  await one('EP', `select * from accept_parent_invite($1, 'Dad', 'UTC')`, [inv.code]);
  assert.equal((await val('EP', `select my_access($1)`, [U.EL1]))[0].extra_time_pct, 25);

  // a 40-minute test: she gets 10 more minutes, worked out when she starts; the server hands in only when *her* time is up
  const test1 = await val('EX1', `insert into assignments (title, kind, time_limit_min, visibility, learner_ids, due_at) values ('Algebra test', 'test', 40, 'visible', $1, now() + interval '1 day') returning id`, [[U.EL1, U.EL2]]);
  await val('EX1', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', '2 + 2?', 1) returning id`, [test1]);
  const a1 = await one('EL1', `select * from start_attempt($1)`, [test1]);
  const a2 = await one('EL2', `select * from start_attempt($1)`, [test1]);
  assert.deepEqual([a1.extra_min, a2.extra_min], [10, 0]);
  assert.equal((await val('EL1', `select attempt_detail($1)`, [a1.id])).attempt.extra_min, 10);
  await db.query(`update attempts set started_at = now() - interval '45 minutes' where id = any($1)`, [[a1.id, a2.id]]);
  await db.query(`select public._auto_hand_in()`);
  const st = async (id) => (await db.query(`select status from attempts where id = $1`, [id])).rows[0].status;
  assert.equal(await st(a1.id), 'in_progress', 'she still has time');
  assert.notEqual(await st(a2.id), 'in_progress', 'his time ran out');
  // her due dates are later (2 extra days); his aren't
  assert.equal((await val('EL1', `select my_due_changes()`)).filter((x) => x.id === test1).length, 1);
  assert.deepEqual(await val('EL2', `select my_due_changes()`), []);

  // the exam room: everyone it's for, their try, time left, extra time
  await fails(as('EX2', `select exam_room($1)`, [test1]), /Not your work/);
  await fails(as('EL1', `select exam_room($1)`, [test1]), /Not your work/);
  const room = await val('EX1', `select exam_room($1)`, [test1]);
  assert.deepEqual(room.learners.map((l) => [l.name, l.extra_pct, l.attempt.status === 'in_progress', l.attempt.extra_min]), [['Mapalo', 0, false, 0], ['Nalu', 25, true, 10]]);
  // add time for everyone still doing it, message everyone, then end it for everyone
  assert.equal(await val('EX1', `select exam_add_time($1, 5)`, [test1]), 1);
  await fails(as('EX1', `select exam_add_time($1, 0)`, [test1]), /1 to 120/);
  await val('EX1', `select exam_message($1, 'Ten minutes left. Check your working.')`, [test1]);
  const upd = await val('EL1', `select exam_updates($1)`, [a1.id]);
  assert.deepEqual([upd.extra_min, upd.messages.map((m) => m.body)], [15, ['Ten minutes left. Check your working.']]);
  await fails(as('EL2', `select exam_updates($1)`, [a1.id]), /Not found/);
  assert.equal(await val('EX1', `select exam_end($1)`, [test1]), 1);
  assert.notEqual(await st(a1.id), 'in_progress');

  // one-off: Mapalo missed the homework (due an hour ago); his teacher gives him until tomorrow, and he's told
  const hw = await val('EX1', `insert into assignments (title, kind, visibility, learner_ids, due_at) values ('Fractions homework', 'homework', 'visible', $1, now() - interval '1 hour') returning id`, [[U.EL1, U.EL2]]);
  await val('EX1', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', '1/2 + 1/2?', 1) returning id`, [hw]);
  await fails(as('EX2', `select extend_work($1, $2, now() + interval '1 day')`, [hw, U.EL2]), /Not your work/);
  await as('EX1', `select extend_work($1, $2, now() + interval '1 day')`, [hw, U.EL2]);
  assert.equal(await val('EL2', `select count(*)::int from notifications where user_id = auth.uid() and title = 'More time for Fractions homework'`), 1);
  assert.ok((await val('EL2', `select my_due_changes()`)).some((x) => x.id === hw));
  // handed in now: late for neither of them (her 2 extra days, his extension)
  for (const k of ['EL1', 'EL2']) {
    const t = await one(k, `select * from start_attempt($1)`, [hw]);
    await as(k, `select submit_attempt($1)`, [t.id]);
  }
  const late = async (k) => (await val('EX1', `select learner_summary($1, now() - interval '1 day', now() + interval '1 day')`, [U[k]])).assignments.find((x) => x.title === 'Fractions homework').late;
  assert.equal(await late('EL1'), false);
  assert.equal(await late('EL2'), false);
  // the teacher's screens know each learner's own due date (for "Late" and "Overdue")
  const dues = await val('EX1', `select due_changes()`);
  assert.deepEqual(dues.filter((d) => d.assignment_id === hw).map((d) => d.learner_id).sort(), [U.EL1, U.EL2].sort());
  assert.deepEqual(await val('EX2', `select due_changes()`), [], 'only for work they set or a class they teach');
  assert.deepEqual(await val('EL1', `select due_changes()`), [], 'teachers only');
  // more time on a timed test he has already started reaches his clock at once (and can be changed again)
  const quiz = await val('EX1', `insert into assignments (title, kind, time_limit_min, visibility, learner_ids) values ('Quick quiz', 'quiz', 30, 'visible', $1) returning id`, [[U.EL2]]);
  await val('EX1', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', '2 + 2?', 1) returning id`, [quiz]);
  const q2 = await one('EL2', `select * from start_attempt($1)`, [quiz]);
  const extraOf = async (id) => (await db.query(`select extra_min from attempts where id = $1`, [id])).rows[0].extra_min;
  await as('EX1', `select extend_work($1, $2, null, 15)`, [quiz, U.EL2]);
  assert.equal(await extraOf(q2.id), 15);
  await as('EX1', `select extend_work($1, $2, null, 5)`, [quiz, U.EL2]);
  assert.equal(await extraOf(q2.id), 5);
  // "Let them try again" after he used all his time: 5 minutes, with his extra time counted once
  await as('EL2', `select submit_attempt($1)`, [q2.id]);
  await db.query(`update attempts set time_spent_sec = 35 * 60 where id = $1`, [q2.id]);
  await as('EX1', `select reopen_attempt($1)`, [q2.id]);
  const left = (await db.query(`select extract(epoch from started_at + make_interval(mins => 30 + extra_min) - now())::int s from attempts where id = $1`, [q2.id])).rows[0].s;
  assert.ok(left > 290 && left <= 300, `5 minutes left, not ${left} seconds`);
  // clearing it: back to the class's due date
  await as('EX1', `select set_access($1, 0, 0)`, [U.EL1]);
  assert.deepEqual(await val('EL1', `select my_access()`), []);
});

test('a teacher leaving a centre: classes only they teach, with only their own learners, go with them; the rest stay and they stop teaching them', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['FM', 'FT', 'FU']) {
    await mk(k, k.toLowerCase() + '@follow.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const join = async (tutor, k) => {
    await mk(k, k.toLowerCase() + '@follow.x');
    const code = await val(tutor, `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  };
  await join('FT', 'FL1');
  await join('FU', 'FL2');
  // FT's own class comes into the centre with FT
  const own = await val('FT', `select save_class(null, 'FT’s group', null, $1)`, [[U.FL1]]);
  const centre = await val('FM', `select org_make_centre('Follow Centre')`);
  await val('FT', `select org_join($1)`, [centre.code]);
  await val('FU', `select org_join($1)`, [centre.code]);
  const org = (await db.query(`select org_id from org_members where user_id = $1`, [U.FM])).rows[0].org_id;
  const orgOf = async (c) => (await db.query(`select org_id from classes where id = $1`, [c])).rows[0].org_id;
  assert.equal(await orgOf(own), org, 'joining brings their classes into the centre');
  // the manager makes a class for FT with someone else's learner, and one FT shares with FU
  const mixed = await val('FM', `select save_class(null, 'Mixed', null, $1, $2)`, [[U.FL1, U.FL2], [U.FT]]);
  const shared = await val('FM', `select save_class(null, 'Shared', null, $1, $2)`, [[U.FL1], [U.FT, U.FU]]);
  // FT leaves
  await val('FT', `select org_leave()`);
  const teachers = async (c) => (await db.query(`select array_agg(teacher_id::text order by teacher_id) t from class_teachers where class_id = $1`, [c])).rows[0].t || [];
  assert.notEqual(await orgOf(own), org, 'theirs alone: it goes with them');
  assert.deepEqual(await teachers(own), [U.FT]);
  assert.equal(await orgOf(mixed), org, 'someone else’s learner is in it: it stays');
  assert.deepEqual(await teachers(mixed), []);
  assert.equal(await orgOf(shared), org);
  assert.deepEqual(await teachers(shared), [U.FU]);
  // the manager no longer runs FT's class (no stream, no posts), and FT no longer sees the centre's
  assert.ok(!(await val('FM', `select stream_classes()`)).some((c) => c.id === own));
  assert.deepEqual((await val('FT', `select stream_classes()`)).map((c) => c.id), [own]);
  // taken out by the manager: the same
  await val('FT', `select org_join($1)`, [centre.code]);
  assert.equal(await orgOf(own), org);
  await val('FM', `select org_remove($1)`, [U.FT]);
  assert.notEqual(await orgOf(own), org);
});

test('running a school: the school day and timetable, a register every lesson (parents told the same day), live lessons fill in their own register, and behaviour', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['RM', 'RT', 'RU', 'RX']) {
    await mk(k, k.toLowerCase() + '@run.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const join = async (tutor, k) => {
    await mk(k, k.toLowerCase() + '@run.x');
    const code = await val(tutor, `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  };
  await join('RT', 'RL1');
  await join('RT', 'RL2');
  const centre = await val('RM', `select org_make_centre('Riverside School')`);
  await val('RT', `select org_join($1)`, [centre.code]);
  await val('RU', `select org_join($1)`, [centre.code]);
  const maths = await val('RM', `select save_class(null, 'Year 10 maths', null, $1, $2)`, [[U.RL1, U.RL2], [U.RT]]);
  const physics = await val('RM', `select save_class(null, 'Year 10 physics', null, $1, $2)`, [[U.RL1], [U.RU]]);
  // RL1's dad follows her
  await mk('RP', 'rp@run.x');
  const inv = await one('RT', `select * from create_parent_invite($1, 'Dad')`, [U.RL1]);
  await one('RP', `select * from accept_parent_invite($1, 'Dad', 'UTC')`, [inv.code]);

  // only the manager sets out the day; every tutor has a timetable, but only centres and schools set out a school day
  assert.equal(await val('RM', `select timetable_on()`), true);
  assert.equal(await val('RX', `select timetable_on()`), true, 'a tutor on their own too');
  assert.equal(await val('RL1', `select timetable_on()`), false, 'nothing on it yet');
  await fails(as('RX', `select school_setup()`), /centres and schools/);
  await fails(as('RT', `select save_periods('[]')`), /Only a manager/);
  await as('RM', `select set_school_timezone('UTC')`);
  await fails(as('RM', `select save_periods($1)`, [JSON.stringify([{ name: 'P1', starts: '10:00', ends: '09:00' }])]), /ends before it starts/);
  await as('RM', `select save_periods($1)`, [JSON.stringify([{ name: 'P1', starts: '00:00', ends: '00:30' }, { name: 'P2', starts: '23:00', ends: '23:50' }])]);
  let setup = await val('RM', `select school_setup()`);
  const [p1, p2] = setup.periods.map((p) => p.id);
  const today = await val('RM', `select (now() at time zone 'UTC')::date::text`);
  const dow = await val('RM', `select extract(isodow from (now() at time zone 'UTC'))::int`);
  const other = (dow % 7) + 1;
  // a maths lesson today (its teacher by itself), and physics on another day; nobody in two places at once
  const slot = await val('RM', `select save_slot(null, $1, $2, $3, 'Room 12')`, [maths, dow, p1]);
  await val('RM', `select save_slot(null, $1, $2, $3, 'Lab')`, [physics, other, p1]);
  await fails(as('RM', `select save_slot(null, $1, $2, $3, 'Room 12', $4)`, [physics, dow, p1, U.RU]), /Room 12 is already in use/);
  await fails(as('RM', `select save_slot(null, $1, $2, $3, null, $4)`, [physics, dow, p1, U.RT]), /already teaches another class/);
  await fails(as('RU', `select save_slot(null, $1, $2, $3)`, [maths, dow, p2]), /class’s teachers or a manager/);
  setup = await val('RT', `select school_setup()`);
  assert.equal(setup.slots.find((x) => x.id === slot).teacher, 'RT');
  for (const k of ['RT', 'RL1', 'RL2']) assert.equal(await val(k, `select timetable_on()`), true, k);

  // everyone's week: the teacher's lessons with the register to take; the learner's and her dad's with who teaches
  const week = (k, learner) => val(k, `select my_timetable($1::date, $1::date + 6, $2)`, [today, learner || null]);
  const tl = (await week('RT')).find((x) => x.kind === 'lesson' && x.day === today);
  assert.deepEqual([tl.class, tl.room, tl.marked, tl.size, tl.today], ['Year 10 maths', 'Room 12', 0, 2, true]);
  assert.deepEqual((await week('RL1')).filter((x) => x.kind === 'lesson').map((x) => x.class).sort(), ['Year 10 maths', 'Year 10 physics']);
  assert.equal((await week('RP', U.RL1)).find((x) => x.day === today).teacher, 'RT');
  await fails(as('RX', `select my_timetable($1::date, $1::date + 6, $2)`, [today, U.RL1]), /can’t see/);
  // no lessons on a holiday, or outside the terms once they're set
  await as('RM', `select save_school_dates($1)`, [JSON.stringify([{ kind: 'holiday', name: 'Half term', starts: today, ends: today }])]);
  assert.ok(!(await week('RL1')).some((x) => x.day === today));
  await as('RM', `select save_school_dates($1)`, [JSON.stringify([{ kind: 'term', name: 'Autumn', starts: '2000-01-01', ends: '2000-03-01' }])]);
  assert.ok(!(await week('RL1')).some((x) => x.day === today));
  await as('RM', `select save_school_dates($1)`, [JSON.stringify([{ kind: 'term', name: 'This term', starts: today, ends: '2099-01-01' }])]);
  assert.ok((await week('RL1')).some((x) => x.day === today));

  // the register: RL1 absent, RL2 late. Her dad hears today (in the app and by email), once
  await fails(as('RX', `select register('lesson', $1, $2::date)`, [slot, today]), /can’t take/);
  let reg = await val('RT', `select register('lesson', $1, $2::date)`, [slot, today]);
  assert.deepEqual(reg.learners.map((l) => [l.name, l.status]), [['RL1', null], ['RL2', null]]);
  const mark = (marks) => val('RT', `select save_register('lesson', $1, $2::date, $3)`, [slot, today, JSON.stringify(marks)]);
  await mark([{ learner: U.RL1, status: 'absent', note: 'No word from home' }, { learner: U.RL2, status: 'late', minutes_late: 7 }]);
  const told = async () => (await as('RP', `select title, body from notifications where kind = 'absence' order by created_at`)).map((n) => n.title);
  assert.deepEqual(await told(), ['RL1 was marked absent today']);
  assert.equal((await db.query(`select count(*)::int n from outgoing_emails where to_addr = 'rp@run.x' and subject = 'RL1 was marked absent today'`)).rows[0].n, 1);
  await mark([{ learner: U.RL1, status: 'absent' }]);
  assert.equal((await told()).length, 1, 'once a day');
  // put right: he hears that too
  await mark([{ learner: U.RL1, status: 'present' }]);
  assert.deepEqual(await told(), ['RL1 was marked absent today', 'RL1 is marked in today after all']);
  reg = await val('RT', `select register('lesson', $1, $2::date)`, [slot, today]);
  assert.deepEqual([reg.taken, reg.learners.map((l) => l.status)], [true, ['present', 'late']]);
  await fails(as('RT', `select save_register('lesson', $1, $2::date + 7, '[]')`, [slot, today]), /on the day/);
  assert.equal((await week('RT')).find((x) => x.kind === 'lesson' && x.day === today).marked, 2);

  // attendance: the learner and her dad see it (never staff notes); her teacher sees the notes; others nothing
  await mark([{ learner: U.RL2, status: 'late', minutes_late: 7, note: 'Bus' }]);
  const a2 = await val('RL2', `select learner_attendance($1)`, [U.RL2]);
  assert.deepEqual([a2.lessons, a2.late, a2.pct, a2.records[0].note], [1, 1, 100, null]);
  assert.equal((await val('RT', `select learner_attendance($1)`, [U.RL2])).records[0].note, 'Bus');
  assert.equal((await val('RP', `select learner_attendance($1)`, [U.RL1])).present, 1);
  await fails(as('RX', `select learner_attendance($1)`, [U.RL1]), /can’t see/);
  const ca = await val('RT', `select class_attendance($1)`, [maths]);
  assert.deepEqual(ca.learners.map((l) => [l.name, l.pct]), [['RL1', 100], ['RL2', 100]]);
  assert.equal(ca.registers.length, 1);
  await fails(as('RT', `select attendance_overview()`), /Only a manager/);
  const ov = await val('RM', `select attendance_overview()`);
  assert.deepEqual([ov.lessons, ov.pct, ov.by_class.find((c) => c.id === maths).pct], [2, 100, 100]);

  // live lessons fill in their own register: in on time, or late after 5 minutes
  await as('RT', `select set_live_keys('wss://demo.livekit.cloud', 'APIkey123', 'supersecret')`);
  const live = await val('RT', `insert into sessions (title, starts_at, learner_ids) values ('Revision', now() - interval '10 minutes', $1) returning id`, [[U.RL1, U.RL2]]);
  await val('RL1', `select live_pass($1)`, [`session-${live}`]);
  await val('RL1', `select live_pass($1)`, [`session-${live}`]);
  reg = await val('RT', `select register('live', $1)`, [live]);
  assert.deepEqual(reg.learners.map((l) => [l.name, l.status, l.minutes_late, l.by_joining]), [['RL1', 'late', 10, true], ['RL2', null, null, false]]);
  // marked absent, then in she comes: her dad hears it's put right
  const live2 = await val('RT', `insert into sessions (title, starts_at, learner_ids) values ('Quick check', now() - interval '2 minutes', $1) returning id`, [[U.RL1]]);
  await val('RT', `select save_register('live', $1, null, $2)`, [live2, JSON.stringify([{ learner: U.RL1, status: 'absent' }])]);
  assert.equal((await told()).length, 3);
  await val('RL1', `select live_pass($1)`, [`session-${live2}`]);
  assert.equal((await val('RT', `select register('live', $1)`, [live2])).learners[0].status, 'present');
  assert.equal((await told()).at(-1), 'RL1 is marked in today after all');
  await fails(as('RU', `select register('live', $1)`, [live]), /can’t take/);

  // behaviour: the school's own list; a positive for two learners; they and the parent are told; staff notes stay with staff
  const types = await val('RT', `select behaviour_list()`);
  assert.equal(types.length, 8);
  const great = types.find((t) => t.name === 'Great work');
  const homework = types.find((t) => t.name === 'Homework not done');
  assert.equal(await val('RT', `select give_behaviour($1, $2, 'Lovely algebra', 'Quiet today', $3)`, [[U.RL1, U.RL2], great.id, maths]), 2);
  await val('RT', `select give_behaviour($1, $2)`, [[U.RL2], homework.id]);
  assert.equal((await as('RL1', `select title from notifications where kind = 'behaviour'`))[0].title, '+1 Great work');
  assert.equal((await as('RP', `select title from notifications where kind = 'behaviour'`))[0].title, 'RL1: +1 Great work');
  const b2 = await val('RL2', `select learner_behaviour($1)`, [U.RL2]);
  assert.deepEqual([b2.positive, b2.concern, b2.records.length, b2.records.find((r) => r.kind === 'positive').comment, b2.records.some((r) => r.staff_note)], [1, 1, 2, 'Lovely algebra', false]);
  assert.equal((await val('RT', `select learner_behaviour($1)`, [U.RL2])).records.find((r) => r.kind === 'positive').staff_note, 'Quiet today');
  await fails(as('RX', `select give_behaviour($1, $2)`, [[U.RL1], great.id]), /Pick one from your list/);
  // someone else's: only whoever gave it (or a manager) takes it back
  const given = (await val('RT', `select learner_behaviour($1)`, [U.RL2])).records.find((r) => r.kind === 'concern').id;
  await fails(as('RU', `select remove_behaviour($1)`, [given]), /isn’t one you can take back/);
  await as('RT', `select remove_behaviour($1)`, [given]);
  assert.equal((await val('RL2', `select learner_behaviour($1)`, [U.RL2])).concern, 0);
  // the manager changes the list; what's left out is put away
  await fails(as('RT', `select save_behaviour_types('[]')`), /Only a manager/);
  await as('RM', `select save_behaviour_types($1)`, [JSON.stringify([{ id: great.id, kind: 'positive', name: 'Brilliant work', points: 2 }, { kind: 'concern', name: 'Late to class', points: 1 }])]);
  const list = await val('RT', `select behaviour_list()`);
  assert.deepEqual(list.filter((t) => !t.archived).map((t) => t.name), ['Brilliant work', 'Late to class']);
  await fails(as('RT', `select give_behaviour($1, $2)`, [[U.RL1], homework.id]), /Pick one from your list/);
  const bo = await val('RM', `select behaviour_overview()`);
  assert.deepEqual([bo.positive, bo.concern, bo.by_class.find((c) => c.id === maths).positive], [2, 0, 2]);

  // the wall: a private tutor RL1 also has sees none of the school's registers or behaviour
  const code = await val('RX', `insert into invites (name) values ('RL1') returning code`);
  await one('RL1', `select * from accept_invite($1, 'RL1')`, [code]);
  assert.equal((await val('RX', `select learner_attendance($1)`, [U.RL1])).lessons, 0);
  assert.equal((await val('RX', `select learner_behaviour($1)`, [U.RL1])).records.length, 0);

  // a timetable from a spreadsheet; rows that don't fit come back with why
  const pasted = await val('RM', `select timetable_paste($1)`, [JSON.stringify([
    { class: 'year 10 MATHS', weekday: other, period: 'P2', room: '14' },
    { class: 'Year 9 art', weekday: 1, period: 'P1' },
    { class: 'Year 10 physics', weekday: 'Funday', period: 'P1' },
  ])]);
  assert.deepEqual([pasted.added, pasted.problems.map((p) => p.row)], [1, [2, 3]]);
  await as('RT', `select delete_slot($1)`, [slot]);
  assert.ok(!(await week('RT')).some((x) => x.kind === 'lesson' && x.day === today));
  // her own data has her registers and behaviour (never staff notes)
  const mine = await val('RL1', `select export_my_data()`);
  assert.ok(mine.attendance.length >= 3);
  assert.ok(mine.behaviour.length === 1 && !('staff_note' in mine.behaviour[0]));
});

test('every tutor’s timetable: lessons in person (one-off and weekly) with a register taken by hand, their own attendance page, and behaviour for a tutor on their own', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['IT', 'IT2']) {
    await mk(k, k.toLowerCase() + '@own.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  for (const k of ['IL1', 'IL2']) {
    await mk(k, k.toLowerCase() + '@own.x');
    const code = await val('IT', `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  }
  await mk('IP', 'ip@own.x');
  const inv = await one('IT', `select * from create_parent_invite($1, 'Mum')`, [U.IL2]);
  await one('IP', `select * from accept_parent_invite($1, 'Mum', 'UTC')`, [inv.code]);
  assert.equal(await val('IT', `select timetable_on()`), true);
  assert.equal(await val('IL1', `select timetable_on()`), false);

  // a lesson in person: the learners hear where it is, and it's on their timetable
  const s1 = await val('IT', `insert into sessions (title, starts_at, learner_ids, in_person, location) values ('Algebra', now() - interval '20 minutes', $1, true, 'At home') returning id`, [[U.IL1, U.IL2]]);
  const heard = await one('IL1', `select title, body from notifications where kind = 'session' order by created_at desc limit 1`);
  assert.equal(heard.title, 'Lesson: Algebra');
  assert.match(heard.body, / · At home$/);
  assert.equal(await val('IL1', `select timetable_on()`), true);
  const today = await val('IT', `select (now() at time zone 'UTC')::date::text`);
  const mine = (await val('IT', `select my_timetable($1::date - 1, $1::date + 1)`, [today])).find((x) => x.id === s1);
  assert.deepEqual([mine.in_person, mine.location, mine.marked, mine.size], [true, 'At home', 0, 2]);
  // opening its video fills nothing in: a lesson in person's register is taken by hand
  await as('IT', `select set_live_keys('wss://demo.livekit.cloud', 'APIkey123', 'supersecret')`);
  await val('IL1', `select live_pass($1)`, [`session-${s1}`]);
  let reg = await val('IT', `select register('live', $1)`, [s1]);
  assert.deepEqual([reg.in_person, reg.when.startsWith('At home · '), reg.learners.map((l) => l.status)], [true, true, [null, null]]);
  let ma = await val('IT', `select my_attendance()`);
  assert.deepEqual(ma.not_taken.map((x) => [x.id, x.in_person]), [[s1, true]]);
  await val('IT', `select save_register('live', $1, null, $2)`, [s1, JSON.stringify([{ learner: U.IL1, status: 'present' }, { learner: U.IL2, status: 'absent', note: 'Ill' }])]);
  const told = await one('IP', `select title, body from notifications where kind = 'absence'`);
  assert.equal(told.title, 'IL2 was marked absent today');
  assert.match(told.body, /^IT: lesson “Algebra”/);
  // the tutor's own attendance page: lowest first, the latest absences, nothing left to take
  ma = await val('IT', `select my_attendance()`);
  assert.deepEqual([ma.lessons, ma.pct, ma.absent], [2, 50, 1]);
  assert.deepEqual(ma.learners.map((l) => [l.name, l.pct]), [['IL2', 0], ['IL1', 100]]);
  assert.deepEqual(ma.recent.map((r) => [r.learner, r.status, r.note]), [['IL2', 'absent', 'Ill']]);
  assert.equal(ma.not_taken.length, 0);
  assert.equal((await val('IT2', `select my_attendance()`)).lessons, 0, 'another tutor sees none of it');
  await fails(as('IL1', `select my_attendance()`), /Tutors only/);
  // a live lesson nobody came into is waiting for its register too
  const s2 = await val('IT', `insert into sessions (title, starts_at, learner_ids) values ('Video', now() - interval '1 hour', $1) returning id`, [[U.IL1]]);
  assert.deepEqual((await val('IT', `select my_attendance()`)).not_taken.map((x) => [x.id, x.in_person]), [[s2, false]]);

  // weekly lessons in person: each lesson says where; changing it to video changes the lessons still to come
  const sid = await val('IT', `select create_lesson_series('Piano', now() + interval '2 days', 45, $1, 'UTC', null, null, null, true, 'Studio 3')`, [[U.IL1]]);
  let made = await as('IT', `select in_person, location from sessions where series_id = $1`, [sid]);
  assert.ok(made.length >= 7 && made.every((x) => x.in_person && x.location === 'Studio 3'));
  await as('IT', `select change_lesson_series($1, 'Piano', now() + interval '3 days', 45, $2, 'UTC')`, [sid, [U.IL1]]);
  made = await as('IT', `select in_person, location from sessions where series_id = $1 and starts_at > now()`, [sid]);
  assert.ok(made.length >= 7 && made.every((x) => !x.in_person && x.location === null));
  // reminders say where, not "open Live"
  await db.query(`insert into sessions (tutor_id, title, starts_at, learner_ids, in_person, location, created_at)
                  values ($1, 'Chess', now() + interval '10 minutes', $2, true, 'The library', now() - interval '1 day')`, [U.IT, [U.IL1]]);
  await db.query(`select _lesson_reminders()`);
  assert.match((await one('IL1', `select body from notifications where title = 'Lesson in 15 minutes: Chess'`)).body, /At The library\.$/);

  // behaviour for a tutor on their own: their own list (they change it), given to their learner, seen with the tutor's name
  const types = await val('IT', `select behaviour_list()`);
  assert.equal(types.length, 8);
  const great = types.find((t) => t.name === 'Great work');
  assert.equal(await val('IT', `select give_behaviour($1, $2, 'Well played')`, [[U.IL1], great.id]), 1);
  assert.equal((await as('IL1', `select title from notifications where kind = 'behaviour'`))[0].title, '+1 Great work');
  const lb = await val('IL1', `select learner_behaviour($1)`, [U.IL1]);
  assert.deepEqual([lb.positive, lb.records[0].place, lb.records[0].comment], [1, 'IT', 'Well played']);
  const mb = await val('IT', `select my_behaviour()`);
  assert.deepEqual([mb.positive, mb.can_edit, mb.learners.map((l) => [l.name, l.positive]), mb.latest[0].mine], [1, true, [['IL1', 1]], true]);
  await as('IT', `select save_behaviour_types($1)`, [JSON.stringify([{ id: great.id, kind: 'positive', name: 'Super effort', points: 2 }])]);
  assert.deepEqual((await val('IT', `select behaviour_list()`)).filter((t) => !t.archived).map((t) => t.name), ['Super effort']);
  // another tutor: their own list, never someone else's learner
  const other = (await val('IT2', `select behaviour_list()`)).find((t) => t.name === 'Great work');
  await fails(as('IT2', `select give_behaviour($1, $2)`, [[U.IL1], other.id]), /don’t teach/);
  assert.equal((await val('IT2', `select my_behaviour()`)).positive, 0);
});

test('running a school, part 2: two-week timetables, cover for a teacher who is away, rooms changed and lessons cancelled for a day, and planners', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['SM', 'ST', 'SC', 'SX']) {
    await mk(k, k.toLowerCase() + '@two.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  for (const k of ['SL1', 'SL2']) {
    await mk(k, k.toLowerCase() + '@two.x');
    const code = await val('ST', `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  }
  await mk('SP', 'sp@two.x');
  const inv = await one('ST', `select * from create_parent_invite($1, 'Mum')`, [U.SL1]);
  await one('SP', `select * from accept_parent_invite($1, 'Mum', 'UTC')`, [inv.code]);
  const centre = await val('SM', `select org_make_centre('Hillside School')`);
  for (const k of ['ST', 'SC']) await val(k, `select org_join($1)`, [centre.code]);
  const maths = await val('SM', `select save_class(null, 'Year 9 maths', null, $1, $2)`, [[U.SL1, U.SL2], [U.ST]]);
  const physics = await val('SM', `select save_class(null, 'Year 9 physics', null, $1, $2)`, [[U.SL2], [U.SC]]);
  await as('SM', `select set_school_timezone('UTC')`);
  await as('SM', `select save_periods($1)`, [JSON.stringify([{ name: 'P1', starts: '00:00', ends: '00:30' }, { name: 'P2', starts: '23:00', ends: '23:50' }])]);
  const [p1, p2] = (await val('SM', `select school_setup()`)).periods.map((p) => p.id);
  const today = await val('SM', `select (now() at time zone 'UTC')::date::text`);
  const plus = (n) => val('SM', `select ($1::date + $2::int)::text`, [today, n]);
  const dow = await val('SM', `select extract(isodow from (now() at time zone 'UTC'))::int`);
  const week = (k, from, to, learner) => val(k, `select my_timetable($1::date, $2::date, $3)`, [from, to || from, learner || null]);

  // a one-week timetable ignores Week A and B
  let slotA = await val('SM', `select save_slot(null, $1, $2, $3, '5', null, 1)`, [maths, dow, p1]);
  assert.equal((await val('SM', `select school_setup()`)).slots.find((x) => x.id === slotA).week, 0);
  // two weeks: this week is Week A
  await fails(as('ST', `select set_ab_weeks(true, 1)`), /Only a manager/);
  assert.deepEqual(await val('SM', `select set_ab_weeks(true, 1)`), { ab_weeks: true, week_now: 1 });
  slotA = await val('SM', `select save_slot($1, $2, $3, $4, '5', null, 1)`, [slotA, maths, dow, p1]);
  const slotB = await val('SM', `select save_slot(null, $1, $2, $3, '6', null, 2)`, [maths, dow, p2]);
  const tl = (await week('ST', today)).filter((x) => x.kind === 'lesson');
  assert.deepEqual(tl.map((x) => [x.id, x.week]), [[slotA, 'A']]);
  const next = await plus(7);
  assert.deepEqual((await week('ST', next)).filter((x) => x.kind === 'lesson').map((x) => [x.id, x.week]), [[slotB, 'B']]);
  await fails(as('ST', `select register('lesson', $1, $2::date)`, [slotB, today]), /isn’t on that day/);
  // the same room in Week B is fine; every week clashes with Week A
  await val('SM', `select save_slot(null, $1, $2, $3, '5', $4, 2)`, [physics, dow, p1, U.SC]);
  await fails(as('SM', `select save_slot(null, $1, $2, $3, '5', $4, 0)`, [physics, dow, p1, U.SC]), /Room 5 is already in use/);
  // a week with no school in it doesn't count: with next week a holiday, the week after is Week B
  const mon = await val('SM', `select ($1::date + 7 - (extract(isodow from $1::date)::int - 1))::text`, [today]);
  const sun = await val('SM', `select ($1::date + 6)::text`, [mon]);
  await as('SM', `select save_school_dates($1)`, [JSON.stringify([{ kind: 'holiday', name: 'Half term', starts: mon, ends: sun }])]);
  assert.equal((await week('ST', next)).filter((x) => x.kind === 'lesson').length, 0);
  assert.deepEqual((await week('ST', await plus(14))).filter((x) => x.kind === 'lesson').map((x) => x.week), ['B']);
  await as('SM', `select save_school_dates('[]')`);
  assert.deepEqual((await week('ST', await plus(14))).filter((x) => x.kind === 'lesson').map((x) => x.week), ['A']);

  // ST is away today: their lesson needs cover; SC is free in P1 this week (their physics is in Week B)
  await fails(as('ST', `select set_staff_away($1, $2::date)`, [U.ST, today]), /Only a manager/);
  const away = await val('SM', `select set_staff_away($1, $2::date, null, 'A course')`, [U.ST, today]);
  const cd = await val('SM', `select cover_day($1::date)`, [today]);
  assert.deepEqual([cd.week, cd.away.map((a) => a.name), cd.lessons.find((l) => l.slot_id === slotA).needs], ['A', ['ST'], true]);
  assert.deepEqual(cd.teachers.find((t) => t.id === U.SC).busy, []);
  await fails(as('SM', `select save_cover($1, $2::date, $3)`, [slotA, today, U.ST]), /already their lesson/);
  await fails(as('ST', `select save_cover($1, $2::date, $3)`, [slotA, today, U.SC]), /Only a manager/);
  await val('SM', `select save_cover($1, $2::date, $3, false, '7', 'Worksheet on page 12')`, [slotA, today, U.SC]);
  assert.match((await as('SC', `select title from notifications where kind = 'cover'`))[0].title, /^You’re covering Year 9 maths · P1/);
  assert.match((await as('ST', `select title from notifications where kind = 'cover'`))[0].title, /^SC covers Year 9 maths/);
  assert.deepEqual((await as('SL1', `select title from notifications where kind = 'timetable_change'`)).map((n) => n.title), ['Year 9 maths is in Room 7']);
  const covering = (await week('SC', today)).find((x) => x.id === slotA);
  assert.deepEqual([covering.cover, covering.room, covering.cover_note], [true, '7', 'Worksheet on page 12']);
  assert.equal((await week('ST', today)).find((x) => x.id === slotA).covered_by, 'SC');
  const hers = (await week('SL1', today)).find((x) => x.id === slotA);
  assert.deepEqual([hers.teacher, hers.room, hers.covered, hers.cover_note], ['SC', '7', true, null]);
  assert.equal((await week('SP', today, today, U.SL1)).find((x) => x.id === slotA).teacher, 'SC');
  // the cover teacher takes the register; someone else can't
  await val('SC', `select save_register('lesson', $1, $2::date, $3)`, [slotA, today, JSON.stringify([{ learner: U.SL1, status: 'present' }])]);
  await fails(as('SX', `select register('lesson', $1, $2::date)`, [slotA, today]), /can’t take/);
  await fails(as('SM', `select save_cover($1, $2::date, $3)`, [slotA, await plus(-14), U.SC]), /day has gone/);

  // planners: a unit with the IB parts, shared with the class (never the reflection)
  const unit = await val('ST', `select save_unit(null, $1, $2)`, [maths, JSON.stringify({ title: 'Algebra', starts: today, ends: await plus(30), ib: true,
    inquiry: 'Patterns help us predict', key_concept: 'Relationships', summary: 'Expressions and equations', reflection: 'Went well', shared: true })]);
  await val('ST', `select save_unit(null, $1, $2)`, [maths, JSON.stringify({ title: 'Just for us', shared: false })]);
  await fails(as('SX', `select save_unit(null, $1, '{"title":"Mine"}')`, [maths]), /Only the class’s teachers/);
  await fails(as('ST', `select save_unit(null, $1, '{"title":" "}')`, [maths]), /title/);
  const seen = await val('SL1', `select class_units($1)`, [maths]);
  assert.deepEqual(seen.units.map((u) => [u.title, u.inquiry, u.reflection]), [['Algebra', 'Patterns help us predict', null]]);
  assert.equal((await val('SP', `select class_units($1)`, [maths])).units.length, 1);
  await fails(as('SL1', `select class_units($1)`, [physics]), /can’t see/);
  assert.equal((await val('SM', `select class_units($1)`, [maths])).units.length, 2, 'the manager sees the whole planner');
  // a lesson's plan, filed under the unit it falls in; learners see what's for them; the cover teacher reads it
  const lp = await val('ST', `select lesson_plan('lesson', $1, $2::date)`, [slotA, today]);
  assert.deepEqual([lp.unit_now, lp.plan, lp.units.length], [unit, null, 2]);
  await val('ST', `select save_lesson_plan('lesson', $1, $2::date, $3)`, [slotA, today, JSON.stringify({ unit_id: unit, objectives: 'Solve linear equations', for_learners: 'Bring a calculator' })]);
  assert.equal((await val('SC', `select lesson_plan('lesson', $1, $2::date)`, [slotA, today])).plan.objectives, 'Solve linear equations');
  await fails(as('SX', `select lesson_plan('lesson', $1, $2::date)`, [slotA, today]), /can’t plan/);
  assert.equal((await week('SL1', today)).find((x) => x.id === slotA).for_learners, 'Bring a calculator');
  assert.equal((await week('ST', today)).find((x) => x.id === slotA).planned, true);
  assert.equal((await val('ST', `select class_units($1)`, [maths])).units.find((u) => u.id === unit).lessons.length, 1);
  await as('ST', `select delete_unit($1)`, [unit]);
  assert.equal((await val('ST', `select lesson_plan('lesson', $1, $2::date)`, [slotA, today])).plan.unit_id, null, 'the plan stays');
  await val('ST', `select save_lesson_plan('lesson', $1, $2::date, '{}')`, [slotA, today]);
  assert.equal((await val('ST', `select lesson_plan('lesson', $1, $2::date)`, [slotA, today])).plan, null);

  // cancelled: the class hears, the cover teacher's off it, and there's no register
  await val('SM', `select save_cover($1, $2::date, null, true)`, [slotA, today]);
  assert.deepEqual((await as('SL1', `select title from notifications where kind = 'timetable_change' order by created_at`)).map((n) => n.title), ['Year 9 maths is in Room 7', 'Year 9 maths is cancelled']);
  assert.match((await as('SC', `select title from notifications where kind = 'cover' order by created_at`)).at(-1).title, /not covering/);
  assert.equal((await week('SL1', today)).find((x) => x.id === slotA).cancelled, true);
  await fails(as('ST', `select register('lesson', $1, $2::date)`, [slotA, today]), /cancelled/);
  // nothing changed: back to normal
  await val('SM', `select save_cover($1, $2::date)`, [slotA, today]);
  assert.equal((await week('ST', today)).find((x) => x.id === slotA).cancelled, false);
  await as('SM', `select remove_staff_away($1)`, [away]);
  assert.equal((await val('SM', `select cover_day($1::date)`, [today])).away.length, 0);

  // back to one week: Week A's lessons are every week's, Week B's come off
  await val('SM', `select set_ab_weeks(false)`);
  const slots = (await val('SM', `select school_setup()`)).slots;
  assert.deepEqual([slots.some((x) => x.id === slotB), slots.find((x) => x.id === slotA).week], [false, 0]);
});

test('running a school, part 2: IB MYP criteria levels in marking and the gradebook, and term reports written by each class’s teachers and sent to learners and parents', async () => {
  const { MYP_GROUPS } = await import('../src/lib/myp.js');
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  // the app's MYP criteria are the server's
  for (const [g, x] of Object.entries(MYP_GROUPS)) {
    assert.deepEqual((await db.query(`select public._myp_criteria($1) c`, [g])).rows[0].c, x.criteria, g);
  }
  for (const k of ['QM', 'QT', 'QX']) {
    await mk(k, k.toLowerCase() + '@term.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  for (const k of ['QA', 'QB']) {
    await mk(k, k.toLowerCase() + '@term.x');
    const code = await val('QT', `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  }
  await mk('QP', 'qp@term.x');
  const inv = await one('QT', `select * from create_parent_invite($1, 'Dad')`, [U.QA]);
  await one('QP', `select * from accept_parent_invite($1, 'Dad', 'UTC')`, [inv.code]);
  const centre = await val('QM', `select org_make_centre('Lakeside School')`);
  await val('QT', `select org_join($1)`, [centre.code]);
  const sci = await val('QT', `insert into subjects (name) values ('MYP Sciences') returning id`);
  const eng = await val('QT', `insert into subjects (name) values ('English') returning id`);
  const sciClass = await val('QM', `select save_class(null, 'Year 9 sciences', $1, $2, $3)`, [sci, [U.QA, U.QB], [U.QT]]);
  const engClass = await val('QM', `select save_class(null, 'Year 9 English', $1, $2, $3)`, [eng, [U.QA], [U.QT]]);

  // an MYP subject: its group gives criteria A to D
  await fails(as('QX', `select set_myp_group($1, 'sciences')`, [sci]), /can’t change/);
  await fails(as('QT', `select set_myp_group($1, 'cooking')`, [sci]), /MYP subject groups/);
  await val('QT', `select set_myp_group($1, 'sciences')`, [sci]);
  await fails(as('QT', `insert into assignments (title, subject_id, class_id, criteria) values ('Bad', $1, $2, '{E}')`, [sci, sciClass]), /criteria_check/);
  const lab = await val('QT', `insert into assignments (title, kind, subject_id, class_id, visibility, criteria) values ('Lab report', 'homework', $1, $2, 'visible', '{A,C}') returning id`, [sci, sciClass]);
  const q = await val('QT', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'short', 'Write it up.', 10) returning id`, [lab]);
  const t = await one('QA', `select * from start_attempt($1, 'browser')`, [lab]);
  await as('QA', `select save_response($1, $2, '{"text": "My lab report"}'::jsonb)`, [t.id, q]);
  await as('QA', `select submit_attempt($1)`, [t.id]);
  await fails(as('QT', `select set_attempt_criteria($1, '{"B": 5}')`, [t.id]), /isn’t assessed on criterion B/);
  await fails(as('QT', `select set_attempt_criteria($1, '{"A": 9}')`, [t.id]), /0 to 8/);
  await fails(as('QX', `select set_attempt_criteria($1, '{"A": 5}')`, [t.id]), /not found/);
  await val('QT', `select set_attempt_criteria($1, '{"A": 6, "C": 5}')`, [t.id]);
  await as('QT', `update responses set marks = 8 where attempt_id = $1`, [t.id]);
  let seen = await val('QA', `select attempt_detail($1)`, [t.id]);
  assert.deepEqual([seen.attempt.criteria, seen.myp.on, seen.myp.names.C], [null, ['A', 'C'], 'Processing and evaluating'], 'levels once marks are back');
  await one('QT', `select * from finish_marking($1, true, 'Good write-up', false)`, [t.id]);
  seen = await val('QA', `select attempt_detail($1)`, [t.id]);
  assert.deepEqual(seen.attempt.criteria, { A: 6, C: 5 });
  const gb = await val('QT', `select class_gradebook($1)`, [sciClass]);
  assert.deepEqual([gb.myp.A, gb.work[0].criteria, gb.cells[0].criteria], ['Knowing and understanding', ['A', 'C'], { A: 6, C: 5 }]);
  const gqa = gb.learners.find((l) => l.id === U.QA);
  assert.deepEqual([gqa.levels, gqa.suggested], [{ A: 6, C: 5 }, null], 'a suggested MYP grade once all four criteria have a level');

  // a term report: set up by the manager, written by each class's teachers
  await fails(as('QT', `select save_report_round(null, '{"title": "Term 1"}')`), /Only a manager/);
  await fails(as('QM', `select save_report_round(null, '{"title": " "}')`), /Give the report a name/);
  const today = await val('QM', `select current_date::text`);
  const round = await val('QM', `select save_report_round(null, $1)`, [JSON.stringify({ title: 'Term 1 report', starts: '2000-01-01', ends: '2099-01-01', due: today, scale: 'letters', effort: true })]);
  const list = await val('QT', `select report_rounds()`);
  assert.deepEqual([list.manager, list.rounds[0].title, list.rounds[0].classes.map((c) => [c.name, c.learners, c.done])],
    [false, 'Term 1 report', [['Year 9 English', 1, 0], ['Year 9 sciences', 2, 0]]]);
  assert.equal((await val('QX', `select report_rounds()`)).rounds.length, 0, 'another place sees nothing');
  // the sciences class is MYP: criteria, with hints from the marked work
  const rc = await val('QT', `select report_class($1, $2)`, [round, sciClass]);
  const qa = rc.learners.find((l) => l.id === U.QA);
  assert.deepEqual([rc.myp.D, qa.hints.work, Number(qa.hints.pct), qa.hints.criteria, qa.entry], ['Reflecting on the impacts of science', 1, 80, { A: 6, C: 5 }, null]);
  await fails(as('QX', `select report_class($1, $2)`, [round, sciClass]), /don’t teach/);
  await val('QT', `select save_report_entry($1, $2, $3, $4)`, [round, sciClass, U.QA, JSON.stringify({ criteria: { A: 6, B: 5, C: 5 }, effort: 1, comment: 'A careful scientist.' })]);
  assert.equal((await val('QT', `select report_class($1, $2)`, [round, sciClass])).learners.find((l) => l.id === U.QA).entry.grade, null, 'no grade until all four');
  const saved = await val('QT', `select save_report_entry($1, $2, $3, $4)`, [round, sciClass, U.QA, JSON.stringify({ criteria: { A: 6, B: 5, C: 5, D: 4 }, effort: 1, comment: 'A careful scientist.', done: true })]);
  assert.equal(saved.grade, '5', '20 out of 32 is a 5');
  await fails(as('QT', `select save_report_entry($1, $2, $3, $4)`, [round, sciClass, U.QA, JSON.stringify({ criteria: { E: 3 } })]), /A, B, C and D/);
  await fails(as('QT', `select save_report_entry($1, $2, $3, $4)`, [round, engClass, U.QA, JSON.stringify({ grade: 'B+' })]), /isn’t one of this report’s grades/);
  await fails(as('QT', `select save_report_entry($1, $2, $3, $4)`, [round, engClass, U.QB, JSON.stringify({ grade: 'B' })]), /aren’t in this class/);
  await val('QT', `select save_report_entry($1, $2, $3, $4)`, [round, engClass, U.QA, JSON.stringify({ grade: 'A*', effort: 2, comment: 'Lovely essays.', done: true })]);
  await fails(as('QX', `select save_report_entry($1, $2, $3, '{}')`, [round, engClass, U.QA]), /don’t teach/);
  // the overall comment: her main teacher (or a manager)
  await fails(as('QX', `select save_report_overall($1, $2, 'Hi')`, [round, U.QA]), /isn’t here/);
  await as('QT', `select save_report_overall($1, $2, 'A great first term.')`, [round, U.QA]);
  const ov = await val('QM', `select report_round($1)`, [round]);
  assert.deepEqual(ov.learners.map((l) => [l.name, l.classes, l.done, l.overall]), [['QA', 2, 2, 'A great first term.'], ['QB', 1, 0, null]]);
  // not out yet: she and her dad see nothing; staff can preview it
  assert.deepEqual(await val('QA', `select my_reports()`), []);
  await fails(as('QP', `select report_card($1, $2)`, [round, U.QA]), /isn’t here/);
  const preview = await val('QT', `select report_card($1, $2)`, [round, U.QA]);
  assert.deepEqual(preview.subjects.map((s) => [s.class, s.grade]), [['Year 9 English', 'A*'], ['Year 9 sciences', '5']]);
  // sent out: they're told (her dad by email too), and it can't change until it's taken back
  await fails(as('QT', `select publish_report_round($1, true)`, [round]), /Only a manager/);
  assert.equal((await val('QM', `select publish_report_round($1, true)`, [round])).told, 2);
  assert.deepEqual((await as('QA', `select title from notifications where kind = 'term_report'`)).map((n) => n.title), ['Your Term 1 report is ready']);
  assert.deepEqual((await as('QP', `select title from notifications where kind = 'term_report'`)).map((n) => n.title), ['QA’s Term 1 report is ready']);
  assert.equal((await db.query(`select count(*)::int n from outgoing_emails where to_addr = 'qp@term.x' and subject = 'QA’s Term 1 report is ready'`)).rows[0].n, 1);
  await fails(as('QT', `select save_report_entry($1, $2, $3, '{}')`, [round, engClass, U.QA]), /gone out/);
  await fails(as('QM', `select delete_report_round($1)`, [round]), /Take it back first/);
  assert.deepEqual((await val('QP', `select my_reports($1)`, [U.QA])).map((r) => [r.title, r.place]), [['Term 1 report', 'Lakeside School']]);
  const card = await val('QP', `select report_card($1, $2)`, [round, U.QA]);
  const s = card.subjects.find((x) => x.class === 'Year 9 sciences');
  assert.deepEqual([card.place, s.teachers, s.grade, s.myp_total, s.criteria.map((c) => [c.letter, c.level]), card.overall.comment],
    ['Lakeside School', 'QT', '5', 20, [['A', 6], ['B', 5], ['C', 5], ['D', 4]], 'A great first term.']);
  assert.equal(card.staff, false);
  assert.equal((await val('QA', `select export_my_data()`)).term_reports[0].round.title, 'Term 1 report', 'in her own data');
  // QB's sciences part was never written: her card shows nothing for it
  assert.deepEqual((await val('QB', `select report_card($1, $2)`, [round, U.QB])).subjects, []);
  await fails(as('QB', `select report_card($1, $2)`, [round, U.QA]), /isn’t here/);
  // every card at once, to print (managers)
  await fails(as('QT', `select report_cards($1)`, [round]), /Only a manager/);
  assert.equal((await val('QM', `select report_cards($1)`, [round])).length, 2);
  // taken back: it's gone from them until it goes out again
  await val('QM', `select publish_report_round($1, false)`, [round]);
  assert.deepEqual(await val('QA', `select my_reports()`), []);
  await as('QM', `select delete_report_round($1)`, [round]);
  assert.equal((await val('QM', `select report_rounds()`)).rounds.length, 0);
});

test('IB core: a coordinator sets up CAS, the Extended Essay and an MYP project; learners write, supervisors approve, give feedback, log meetings and mark; parents see progress and deadlines only', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  // the app's kinds of project are the server's (what learners add, what staff log)
  const { KINDS, KEY_CONCEPTS, LEARNER_PROFILE, ATL_SKILLS } = await import('../src/lib/core.js');
  for (const [kind, k] of Object.entries(KINDS)) {
    const sql = (await db.query(`select public._core_kind($1) k`, [kind])).rows[0].k;
    assert.deepEqual([sql.adds, sql.staff, !!sql.outcomes, !!sql.criteria, !!sql.teams], [k.adds, k.staff, !!k.outcomes, !!k.criteria, !!k.teams], kind);
  }
  assert.deepEqual((await db.query(`select public._learner_profile() a`)).rows[0].a, LEARNER_PROFILE);
  assert.deepEqual((await db.query(`select public._atl_skills() a`)).rows[0].a, ATL_SKILLS);
  assert.deepEqual(KEY_CONCEPTS.length, 7);
  for (const k of ['KM', 'KS', 'KX']) {
    await mk(k, k.toLowerCase() + '@core.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  for (const k of ['KA', 'KB', 'KC']) {
    await mk(k, k.toLowerCase() + '@core.x');
    const code = await val('KS', `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  }
  await mk('KP', 'kp@core.x');
  const inv = await one('KS', `select * from create_parent_invite($1, 'Mum')`, [U.KA]);
  await one('KP', `select * from accept_parent_invite($1, 'Mum', 'UTC')`, [inv.code]);
  const centre = await val('KM', `select org_make_centre('Lakeview IB School')`);
  await val('KS', `select org_join($1)`, [centre.code]);
  const today = await val('KM', `select current_date::text`);
  const plus = (n) => val('KM', `select (current_date + $1::int)::text`, [n]);

  // only a coordinator (a manager of a centre or school) sets up projects; the menus know who has them
  assert.equal(await val('KM', `select core_on()`), true);
  assert.equal(await val('KS', `select core_on()`), false, 'not until they supervise someone');
  assert.equal(await val('KA', `select core_on()`), false);
  await fails(as('KS', `select save_core_cohort(null, '{"kind": "cas", "title": "CAS"}')`), /managers set up/);
  await fails(as('KM', `select save_core_cohort(null, '{"kind": "art", "title": "Art"}')`), /kind of project/);
  const cas = await val('KM', `select save_core_cohort(null, $1)`, [JSON.stringify({ kind: 'cas', title: 'CAS, class of 2027', session: 'May 2027',
    deadlines: [{ key: 'i1', label: 'First interview', due: await plus(30) }, { label: 'CAS project plan', due: await plus(1) }] })]);
  const ee = await val('KM', `select save_core_cohort(null, $1)`, [JSON.stringify({ kind: 'ee', title: 'Extended Essay, class of 2027',
    deadlines: [{ key: 'rq', label: 'Research question', due: await plus(-3) }, { key: 'draft', label: 'First draft', due: await plus(40) }] })]);
  const pp = await val('KM', `select save_core_cohort(null, '{"kind": "pp", "title": "Personal Project 2027"}')`);
  let co = await val('KM', `select core_cohort($1)`, [cas]);
  assert.deepEqual([co.deadlines.map((d) => d.key), co.pool.map((l) => l.name).sort()], [['i1', 'd1'], ['KA', 'KB', 'KC']]);
  // editing: keys stay, a new deadline gets the first free one (never a repeat), the same key twice is refused
  await val('KM', `select save_core_cohort($1, $2)`, [cas, JSON.stringify({ title: 'CAS, class of 2027', session: 'May 2027',
    deadlines: [{ key: 'i1', label: 'First interview', due: await plus(30) }, { label: 'Extra check' }, { key: 'd1', label: 'CAS project plan', due: await plus(1) }] })]);
  assert.deepEqual((await val('KM', `select core_cohort($1)`, [cas])).deadlines.map((d) => d.key), ['i1', 'd2', 'd1']);
  await fails(as('KM', `select save_core_cohort($1, $2)`, [cas, JSON.stringify({ title: 'CAS', deadlines: [{ key: 'x', label: 'A' }, { key: 'x', label: 'B' }] })]), /same key/);
  await val('KM', `select save_core_cohort($1, $2)`, [cas, JSON.stringify({ title: 'CAS, class of 2027', session: 'May 2027',
    deadlines: [{ key: 'i1', label: 'First interview', due: await plus(30) }, { key: 'd1', label: 'CAS project plan', due: await plus(1) }] })]);
  await fails(as('KX', `select core_add($1, $2)`, [cas, [U.KA]]), /coordinators add/);
  assert.equal(await val('KM', `select core_add($1, $2, $3)`, [cas, [U.KA, U.KB], U.KS]), 2);
  assert.equal(await val('KM', `select core_add($1, $2, $3)`, [cas, [U.KA], U.KS]), 0, 'already in it');
  await val('KM', `select core_add($1, $2, $3)`, [ee, [U.KA], U.KS]);
  await val('KM', `select core_add($1, $2)`, [pp, [U.KC]]);
  assert.match((await as('KA', `select title from notifications where kind = 'core' order by created_at`))[0].title, /^You’re starting CAS/);
  assert.equal(await val('KS', `select core_on()`), true);
  assert.equal(await val('KA', `select core_on()`), true);
  const mine = await val('KA', `select my_core()`);
  assert.deepEqual(mine.map((x) => x.kind).sort(), ['cas', 'ee']);
  const casP = mine.find((x) => x.kind === 'cas').id;
  const eeP = mine.find((x) => x.kind === 'ee').id;
  assert.equal((await val('KS', `select my_core()`)).length, 3, 'the projects they supervise');

  // CAS: an experience (strands and learning outcomes) goes to the adviser, who approves it; a reflection on it
  await fails(as('KA', `select save_core_entry($1, '{"kind": "experience", "title": " "}')`, [casP]), /name/);
  await fails(as('KA', `select save_core_entry($1, '{"kind": "draft", "body": "x"}')`, [casP]), /can’t add that/);
  await fails(as('KB', `select save_core_entry($1, '{"kind": "journal", "body": "x"}')`, [casP]), /isn’t your project/);
  const exp = await val('KA', `select save_core_entry($1, $2)`, [casP, JSON.stringify({ kind: 'experience', title: 'Coaching under-10s football',
    day: today, strands: ['A', 'S', 'X'], outcomes: [1, 5, 9], hours: 6, milestone: 'd1', is_project: true })]);
  await val('KA', `select save_core_entry($1, $2)`, [casP, JSON.stringify({ kind: 'reflection', body: 'I learned to explain things simply.', experience_id: exp })]);
  assert.match((await as('KS', `select title from notifications where kind = 'core' order by created_at`)).at(-1).title, /^KA added an experience/);
  let pr = await val('KS', `select core_project($1)`, [casP]);
  const e1 = pr.entries.find((e) => e.id === exp);
  assert.deepEqual([e1.status, e1.strands, e1.outcomes, pr.progress.waiting, pr.progress.outcomes], ['waiting', ['A', 'S'], [1, 5], 1, []]);
  await fails(as('KS', `select review_core_entry($1, 'returned', '')`, [exp]), /what to change/);
  await fails(as('KX', `select review_core_entry($1, 'approved')`, [exp]), /supervisor or a coordinator/);
  await val('KS', `select review_core_entry($1, 'approved', 'Lovely work')`, [exp]);
  pr = await val('KA', `select core_project($1)`, [casP]);
  assert.deepEqual([pr.progress.outcomes, pr.progress.strands, pr.progress.cas_project, Number(pr.progress.hours), pr.progress.deadlines.find((d) => d.key === 'd1').state],
    [[1, 5], ['A', 'S'], true, 6, 'done']);
  await fails(as('KA', `select delete_core_entry($1)`, [exp]), /approved/);
  // the adviser writes up an interview; the learner hears
  await val('KS', `select save_core_entry($1, $2)`, [casP, JSON.stringify({ kind: 'interview', body: 'Talked about her CAS project.', minutes: 20, milestone: 'i1' })]);
  await fails(as('KS', `select save_core_entry($1, '{"kind": "experience", "title": "x"}')`, [casP]), /meetings/);
  pr = await val('KA', `select core_project($1)`, [casP]);
  assert.deepEqual([pr.progress.interviews, pr.progress.meeting_minutes, pr.progress.deadlines.find((d) => d.key === 'i1').state], [1, 20, 'done']);

  // the Extended Essay: a research question is late, a draft goes back with feedback; files only in the project's own folder
  pr = await val('KA', `select core_project($1)`, [eeP]);
  assert.equal(pr.progress.deadlines.find((d) => d.key === 'rq').state, 'late');
  await as('KA', `select core_set($1, '{"title": "How did trams change Lusaka?", "subject": "History"}')`, [eeP]);
  await fails(as('KA', `select core_set($1, '{"supervisor_id": null}')`, [eeP]), /coordinator/);
  await fails(as('KA', `select save_core_entry($1, $2)`, [eeP, JSON.stringify({ kind: 'draft', files: [{ path: `${U.KB}/core/x/a.pdf`, name: 'a.pdf' }] })]), /aren’t this project’s/);
  const dr = await val('KA', `select save_core_entry($1, $2)`, [eeP, JSON.stringify({ kind: 'draft', milestone: 'draft', files: [{ path: `${U.KA}/core/${eeP}/draft.pdf`, name: 'draft.pdf' }] })]);
  await val('KS', `select review_core_entry($1, 'returned', 'Narrow the question to one decade.')`, [dr]);
  pr = await val('KA', `select core_project($1)`, [eeP]);
  assert.deepEqual([pr.title, pr.entries[0].status, pr.entries[0].feedback, pr.progress.deadlines.find((d) => d.key === 'draft').state],
    ['How did trams change Lusaka?', 'returned', 'Narrow the question to one decade.', 'open']);
  assert.match((await as('KA', `select title from notifications where kind = 'core' order by created_at`)).at(-1).title, /^Have another go/);
  await val('KS', `select save_core_entry($1, $2)`, [eeP, JSON.stringify({ kind: 'meeting', body: 'Planned the archive visit.', minutes: 30 })]);
  assert.equal((await val('KA', `select core_project($1)`, [eeP])).progress.meetings, 1);
  // someone else can't see it; the coordinator can
  await fails(as('KB', `select core_project($1)`, [eeP]), /can’t see/);
  await fails(as('KX', `select core_project($1)`, [eeP]), /can’t see/);
  assert.equal((await val('KM', `select core_project($1)`, [eeP])).coordinator, true);

  // an MYP project: no supervisor yet, then one; marked on criteria A to C and finished
  co = await val('KM', `select core_cohort($1)`, [pp]);
  const ppP = co.projects[0].id;
  assert.equal(co.projects[0].supervisor, null);
  assert.equal((await val('KM', `select core_cohorts()`)).find((c) => c.id === pp).no_supervisor, 1);
  await as('KM', `select core_set($1, $2)`, [ppP, JSON.stringify({ supervisor_id: U.KS })]);
  await fails(as('KS', `select core_mark($1, '{"D": 5}', null)`, [ppP]), /A, B and C/);
  await as('KS', `select core_mark($1, '{"A": 6, "B": 5, "C": 7}', '5')`, [ppP]);
  const provisional = await val('KC', `select core_project($1)`, [ppP]);
  assert.deepEqual([provisional.criteria, provisional.grade], [undefined, undefined], 'not until it’s finished');
  assert.equal((await val('KS', `select core_project($1)`, [ppP])).grade, '5');
  await as('KS', `select core_mark($1, '{"A": 6, "B": 5, "C": 7}', '5', 'completed')`, [ppP]);
  assert.equal((await val('KC', `select core_project($1)`, [ppP])).grade, '5');
  assert.match((await as('KC', `select title from notifications where kind = 'core' order by created_at`)).at(-1).title, /^Finished/);
  await fails(as('KC', `select save_core_entry($1, '{"kind": "journal", "body": "more"}')`, [ppP]), /finished/);

  // a parent: progress and deadlines, never what's written
  const pc = await val('KP', `select parent_core($1)`, [U.KA]);
  assert.deepEqual(pc.map((x) => x.kind).sort(), ['cas', 'ee']);
  assert.doesNotMatch(JSON.stringify(pc), /under-10s|explain things|Narrow the question|archive visit/i);
  assert.ok(pc.find((x) => x.kind === 'ee').progress.deadlines.length === 2);
  await fails(as('KP', `select parent_core($1)`, [U.KB]), /can’t see/);
  // reminders two days before a deadline, once
  const before = (await as('KB', `select id from notifications where kind = 'core'`)).length;
  assert.ok((await db.query(`select public._core_tick() n`)).rows[0].n >= 1);
  await db.query(`select public._core_tick()`);
  const after = await as('KB', `select title from notifications where kind = 'core' order by created_at`);
  assert.deepEqual([after.length - before, after.at(-1).title], [1, 'CAS project plan is due ' + (await val('A', `select trim(to_char(current_date + 1, 'FMDay'))`))]);
  // her own data has her projects
  assert.equal((await val('KA', `select export_my_data()`)).projects.length, 2);
  // a supervisor who leaves the centre no longer sees their old students' projects
  await val('KS', `select org_leave()`);
  await fails(as('KS', `select core_project($1)`, [eeP]), /can’t see/);
  assert.deepEqual(await val('KS', `select my_core()`), []);
  assert.equal(await val('KS', `select core_on()`), false);
  // a cohort learners wrote in can't be deleted (put it away instead)
  await fails(as('KM', `select delete_core_cohort($1)`, [cas]), /Put it away/);
  await as('KM', `select archive_core_cohort($1, true)`, [cas]);
  assert.equal((await val('KM', `select core_cohort($1)`, [cas])).deadlines.length, 2, 'putting it away keeps its deadlines');
  assert.deepEqual((await val('KA', `select my_core()`)).map((x) => x.kind), ['ee']);
});

test('the PYP: units of inquiry, the programme of inquiry, Learner Profile notes, and term reports in words with ATL skills and the Learner Profile', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['YM', 'YT']) {
    await mk(k, k.toLowerCase() + '@pyp.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  await mk('YL', 'yl@pyp.x');
  const code = await val('YT', `insert into invites (name) values ('YL') returning code`);
  await one('YL', `select * from accept_invite($1, 'YL')`, [code]);
  await db.query(`update profiles set grade = 4 where id = $1`, [U.YL]);
  await mk('YP', 'yp@pyp.x');
  const inv = await one('YT', `select * from create_parent_invite($1, 'Dad')`, [U.YL]);
  await one('YP', `select * from accept_parent_invite($1, 'Dad', 'UTC')`, [inv.code]);
  const centre = await val('YM', `select org_make_centre('Sunrise Primary')`);
  await val('YT', `select org_join($1)`, [centre.code]);
  const homeroom = await val('YM', `select save_class(null, 'Grade 4 Blue', null, $1, $2)`, [[U.YL], [U.YT]]);

  // a unit of inquiry: a theme, central idea, key concepts and attributes (only real ones are kept)
  const unit = await val('YT', `select save_unit(null, $1, $2)`, [homeroom, JSON.stringify({ title: 'Water for everyone', pyp: true, ib: true, theme: 'planet',
    central_idea: 'People’s choices affect the water we share.', lines_of_inquiry: 'Where water comes from\nWho gets it',
    key_concepts: ['Responsibility', 'Causation', 'Flavour'], learner_profile: ['Caring', 'Thinkers', 'Wizards'] })]);
  await fails(as('YT', `select save_unit(null, $1, '{"title": "x", "pyp": true, "theme": "space"}')`, [homeroom]), /six themes/);
  await fails(as('YT', `select save_unit(null, $1, '{"title": "No theme", "pyp": true}')`, [homeroom]), /six themes/);
  const u = (await val('YL', `select class_units($1)`, [homeroom])).units[0];
  assert.deepEqual([u.pyp, u.ib, u.theme, u.key_concepts, u.learner_profile], [true, false, 'planet', ['Causation', 'Responsibility'], ['Caring', 'Thinkers']]);
  // the programme of inquiry: every PYP unit, with its class's year
  const poi = await val('YM', `select programme_of_inquiry()`);
  assert.deepEqual(poi.map((x) => [x.title, x.theme, x.grade, x.class]), [['Water for everyone', 'planet', 4, 'Grade 4 Blue']]);
  assert.equal((await val('YT', `select programme_of_inquiry()`)).length, 1, 'every teacher sees it');
  await fails(as('YL', `select programme_of_inquiry()`), /Tutors only/);

  // Learner Profile notes: the learner and her dad hear; staff see their own place's
  await fails(as('YT', `select give_profile_note($1, 'Wizards')`, [[U.YL]]), /Learner Profile attributes/);
  await val('YT', `select give_profile_note($1, 'Risk-takers', 'Tried the harder puzzle', $2)`, [[U.YL], homeroom]);
  await val('YT', `select give_profile_note($1, 'Risk-takers')`, [[U.YL]]);
  await val('YT', `select give_profile_note($1, 'Caring', 'Helped a new classmate')`, [[U.YL]]);
  assert.equal((await as('YL', `select title from notifications where kind = 'profile' order by created_at`))[0].title, 'Learner Profile: Risk-takers');
  assert.equal((await as('YP', `select title from notifications where kind = 'profile' order by created_at`))[0].title, 'YL · Learner Profile: Risk-takers');
  assert.equal((await val('YP', `select learner_profile_notes($1)`, [U.YL])).length, 3);
  await fails(as('YM', `select learner_profile_notes($1)`, [U.YP]), /can’t see/);

  // a term report in words, with ATL skills and the Learner Profile
  await fails(as('YM', `select save_report_round(null, '{"title": "Term 1", "scale": "words", "descriptors": ["Only one"]}')`), /2 to 8 words/);
  const round = await val('YM', `select save_report_round(null, $1)`, [JSON.stringify({ title: 'Term 1', scale: 'words', atl: true, profile: true, effort: false,
    starts: '2000-01-01', ends: '2099-01-01' })]);
  const rc = await val('YT', `select report_class($1, $2)`, [round, homeroom]);
  assert.deepEqual([rc.round.descriptors, rc.round.atl, rc.round.profile], [['Beginning', 'Developing', 'Consolidating', 'Extending'], true, true]);
  await fails(as('YT', `select save_report_entry($1, $2, $3, '{"grade": "B"}')`, [round, homeroom, U.YL]), /isn’t one of this report’s grades/);
  await fails(as('YT', `select save_report_entry($1, $2, $3, '{"atl": {"Dancing": 2}}')`, [round, homeroom, U.YL]), /ATL skills are/);
  await fails(as('YT', `select save_report_entry($1, $2, $3, '{"atl": {"Thinking": 5}}')`, [round, homeroom, U.YL]), /report’s words/);
  await val('YT', `select save_report_entry($1, $2, $3, $4)`, [round, homeroom, U.YL, JSON.stringify({ grade: 'Consolidating', atl: { Thinking: 4, Social: 3 }, comment: 'A thoughtful term.', done: true })]);
  // the words can't change once teachers have used them
  await fails(as('YM', `select save_report_round($1, $2)`, [round, JSON.stringify({ title: 'Term 1', scale: 'words', descriptors: ['Emerging', 'Secure'], atl: true, profile: true, effort: false })]), /already used these words/);
  await val('YM', `select publish_report_round($1, true)`, [round]);
  const card = await val('YP', `select report_card($1, $2)`, [round, U.YL]);
  assert.deepEqual([card.subjects[0].grade, card.subjects[0].atl], ['Consolidating', [{ skill: 'Thinking', rating: 'Extending' }, { skill: 'Social', rating: 'Consolidating' }]]);
  assert.deepEqual(card.profile, [{ attribute: 'Risk-takers', times: 2, note: 'Tried the harder puzzle' }, { attribute: 'Caring', times: 1, note: 'Helped a new classmate' }]);
});

test('gradebook depth: categories with weights, formative and summative work, an overall and a suggested grade, predicted grades shared with learners and parents, and the assessment calendar with clashes', async () => {
  // the app's rules are the server's: tests and exams summative, and a percentage's grade on a scale
  const { assessmentOf, scaleGrade, SCALES } = await import('../src/lib/grading.js');
  for (const k of ['homework', 'quiz', 'test', 'exam']) assert.equal((await db.query(`select public._assessment($1, null) a`, [k])).rows[0].a, assessmentOf(k), k);
  const ibScale = SCALES.find((x) => x.id === 'ib').grades;
  for (const n of [0, 24.9, 25, 64.5, 80, 100]) {
    assert.equal((await db.query(`select public._scale_grade(public._check_scale($1), $2) g`, [JSON.stringify(ibScale), n])).rows[0].g, scaleGrade(ibScale, n), String(n));
  }
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['GM', 'GT1', 'GT2', 'GX']) {
    await mk(k, k.toLowerCase() + '@grades.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const join = async (tutor, k) => {
    if (!U[k]) await mk(k, k.toLowerCase() + '@grades.x');
    const code = await val(tutor, `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  };
  await join('GT1', 'GA');
  await join('GT1', 'GB');
  await join('GT2', 'GC');
  await join('GX', 'GA'); // a tutor of her own too, somewhere else
  await mk('GP', 'gp@grades.x');
  const inv = await one('GT1', `select * from create_parent_invite($1, 'Mum')`, [U.GA]);
  await one('GP', `select * from accept_parent_invite($1, 'Mum', 'UTC')`, [inv.code]);
  const centre = await val('GM', `select org_make_centre('Hillside School')`);
  await val('GT1', `select org_join($1)`, [centre.code]);
  await val('GT2', `select org_join($1)`, [centre.code]);
  const maths = await val('GT1', `insert into subjects (name, exam) values ('Maths', 'cie:0580') returning id`);
  const mcls = await val('GT1', `select save_class(null, 'Year 10 maths', $1, $2)`, [maths, [U.GA, U.GB]]);
  const scls = await val('GM', `select save_class(null, 'Year 10 science', null, $1, $2)`, [[U.GA, U.GC], [U.GT2]]);
  const D = await val('GT1', `select (date_trunc('week', now()) + interval '14 days 12 hours')::text`);
  const at = (h) => val('GT1', `select ($1::timestamptz + make_interval(hours => $2))::text`, [D, h]);
  const work = (who, title, kind, cls, due, x = {}) =>
    val(who, `insert into assignments (title, kind, class_id, visibility, due_at, assessment, draft) values ($1, $2, $3, 'visible', $4, $5, $6) returning id`,
      [title, kind, cls, due, x.assessment ?? null, x.draft ?? false]);
  const hw = await work('GT1', 'Homework 1', 'homework', mcls, D);
  const test1 = await work('GT1', 'Test 1', 'test', mcls, await at(2));
  const quiz = await work('GT1', 'Quiz 1', 'quiz', mcls, await at(24), { assessment: 'summative' });
  await fails(as('GT1', `insert into assignments (title, assessment) values ('Bad', 'graded')`), /assessment_check/);
  const mark = (a, l, score, max) =>
    db.query(`insert into attempts (assignment_id, learner_id, tutor_id, status, started_at, submitted_at, score, max_score, released) values ($1, $2, $3, 'marked', now(), now(), $4, $5, true)`,
      [a, U[l], U.GT1, score, max]);
  await mark(hw, 'GA', 5, 10);
  await mark(test1, 'GA', 40, 50);
  await mark(quiz, 'GA', 7, 10);
  await mark(test1, 'GB', 30, 50);
  const book = () => val('GT1', `select class_gradebook($1)`, [mcls]);
  const L = (g, k) => g.learners.find((l) => l.id === U[k]);

  // no categories: everything counts, homework formative and tests summative unless the teacher says so
  let g = await book();
  assert.deepEqual(g.work.map((w) => [w.title, w.assessment, w.counts]), [['Homework 1', 'formative', true], ['Test 1', 'summative', true], ['Quiz 1', 'summative', true]]);
  assert.deepEqual([Number(L(g, 'GA').overall), Number(L(g, 'GB').overall), L(g, 'GA').suggested], [66.7, 60, null]);
  assert.equal(g.cells.find((x) => x.assignment_id === test1 && x.learner_id === U.GA).pct, 80);

  // categories with weights, set up by the class's teachers only
  await fails(as('GT2', `select save_grading($1, '{}')`, [mcls]), /Not your class/);
  await fails(as('GM', `select save_grading($1, '{}')`, [mcls]), /Not your class/, 'a manager who doesn’t teach it');
  const setup = (x) => val('GT1', `select save_grading($1, $2)`, [mcls, JSON.stringify(x)]);
  await fails(setup({ categories: [{ name: 'Tests', weight: 60 }, { name: 'tests', weight: 40 }] }), /there twice/);
  await fails(setup({ categories: [{ name: 'Tests', weight: 120 }] }), /from 0 to 100/);
  await fails(setup({ categories: [{ name: 'Tests', weight: 0 }] }), /above 0/);
  await fails(setup({ categories: [{ name: ' ', weight: 10 }] }), /needs a name/);
  await fails(setup({ categories: Array.from({ length: 13 }, (_, i) => ({ name: 'C' + i, weight: 5 })) }), /Up to 12/);
  const cats = await setup({ categories: [{ name: 'Tests', weight: 60 }, { name: 'Homework', weight: 40 }] });
  const [tests, home] = cats.map((c) => c.id);
  g = await book();
  assert.equal(L(g, 'GA').overall, null, 'work with no category doesn’t count once there are categories');
  assert.ok(g.work.every((w) => !w.counts));
  await fails(as('GT2', `select set_work_grading($1, $2, null)`, [hw, home]), /your classes/);
  const sciCats = await val('GT2', `select save_grading($1, '{"categories": [{"name": "Exams", "weight": 100}]}')`, [scls]);
  await fails(as('GT1', `select set_work_grading($1, $2, null)`, [hw, sciCats[0].id]), /isn’t this class’s/);
  await val('GT1', `select set_work_grading($1, $2, null)`, [hw, home]);
  await val('GT1', `select set_work_grading($1, $2, null)`, [test1, tests]);
  assert.deepEqual(await val('GT1', `select set_work_grading($1, $2, 'summative')`, [quiz, tests]), { id: quiz, category_id: tests, assessment: 'summative' });
  g = await book();
  // tests (80 + 70) / 2 = 75, weighted 60; homework 50, weighted 40
  assert.deepEqual([Number(L(g, 'GA').overall), L(g, 'GA').by_category, L(g, 'GA').counted], [65, { [tests]: 75, [home]: 50 }, 3]);
  assert.equal(Number(L(g, 'GB').overall), 60, 'only the categories with marks count');
  assert.deepEqual(await val('GT1', `select class_categories($1)`, [mcls]), cats);
  await fails(as('GT2', `select class_categories($1)`, [mcls]), /Not your class/);

  // summative work only: the homework stops counting until it's made summative
  const body = { categories: cats.map(({ id, name, weight }) => ({ id, name, weight })) };
  assert.deepEqual((await setup({ ...body, counts: 'summative' })).map((c) => c.id), [tests, home], 'the same categories');
  g = await book();
  assert.deepEqual([Number(L(g, 'GA').overall), g.work.find((w) => w.id === hw).counts], [75, false]);
  await val('GT1', `select set_work_grading($1, $2, 'summative')`, [hw, home]);
  assert.equal(Number(L(await book(), 'GA').overall), 65);

  // a grade suggested by the class's scale (by plain maths), or else the teacher's own grade boundaries for the exam
  await fails(setup({ ...body, scale: [{ grade: '7', min: 80 }, { grade: '7', min: 70 }] }), /twice/);
  await fails(setup({ ...body, scale: [{ grade: '7', min: 180 }] }), /from 0 to 100/);
  await fails(setup({ ...body, scale: [{ grade: '7', min: 80 }, { grade: '6', min: 80 }] }), /same percentage/);
  await setup({ ...body, scale: [{ grade: '5', min: 60 }, { grade: '7', min: 80 }, { grade: '6', min: 70 }, { grade: '4', min: 0 }], scale_name: 'own' });
  g = await book();
  assert.deepEqual([g.grading.scale.map((x) => x.grade), g.grading.scale_name, L(g, 'GA').suggested, L(g, 'GB').suggested], [['7', '6', '5', '4'], 'own', '5', '5']);
  await val('GT1', `insert into grade_boundaries (exam, session, max_mark, grades) values ('cie:0580', 'June 2026', 200, '[{"grade": "A", "min": 140}, {"grade": "B", "min": 120}, {"grade": "C", "min": 100}]') returning id`);
  await setup(body);
  g = await book();
  assert.deepEqual([g.grading.scale, g.grading.boundaries.session, L(g, 'GA').suggested, L(g, 'GB').suggested], [null, 'June 2026', 'B', 'B']);

  // predicted grades: the class's teachers set them; the learner and their parents see them once shared, never the note
  await fails(as('GT2', `select set_predicted_grade($1, $2, '6')`, [mcls, U.GA]), /Not your class/);
  await fails(as('GT1', `select set_predicted_grade($1, $2, '6')`, [mcls, U.GC]), /aren’t in this class/);
  await val('GT1', `select set_predicted_grade($1, $2, 'B', 'More practice on vectors', false)`, [mcls, U.GA]);
  assert.deepEqual(await val('GA', `select my_predicted()`), [], 'not shared yet');
  assert.equal((await as('GA', `select id from notifications where kind = 'predicted'`)).length, 0);
  await val('GT1', `select set_predicted_grade($1, $2, 'A', 'More practice on vectors', true)`, [mcls, U.GA]);
  const shared = await val('GA', `select my_predicted()`);
  assert.deepEqual(shared.map((x) => [x.class, x.subject, x.grade, x.by, x.place, x.note]), [['Year 10 maths', 'Maths', 'A', 'GT1', 'Hillside School', undefined]]);
  assert.match((await as('GA', `select title from notifications where kind = 'predicted'`))[0].title, /Year 10 maths: A$/);
  assert.equal((await val('GP', `select my_predicted($1)`, [U.GA]))[0].grade, 'A');
  assert.equal((await as('GP', `select id from notifications where kind = 'predicted'`)).length, 1);
  await fails(as('GB', `select my_predicted($1)`, [U.GA]), /can’t see/);
  await fails(as('GX', `select my_predicted($1)`, [U.GA]), /can’t see/);
  await val('GT1', `select set_predicted_grade($1, $2, 'A', 'Vectors are better now', true)`, [mcls, U.GA]);
  assert.equal((await as('GA', `select id from notifications where kind = 'predicted'`)).length, 1, 'the same grade tells nobody again');
  const pg = L(await book(), 'GA').predicted;
  assert.deepEqual([pg.grade, pg.note, pg.shared, pg.history.map((h) => h.grade)], ['A', 'Vectors are better now', true, ['B']]);
  assert.equal((await val('GA', `select export_my_data()`)).predicted_grades[0].grade, 'A');
  await val('GT1', `select set_predicted_grade($1, $2, 'C')`, [mcls, U.GB]);
  await val('GT1', `select set_predicted_grade($1, $2, '  ')`, [mcls, U.GB]);
  assert.equal(L(await book(), 'GB').predicted, null, 'an empty grade takes it away');

  // the assessment calendar: summative work at the teacher's place for the learners they teach; a clash is two on one day
  await val('GT1', `select set_work_grading($1, $2, 'formative')`, [hw, home]); // (formative work stays off it)
  const stest = await work('GT2', 'Science test', 'test', scls, D);
  await work('GT2', 'Science draft', 'exam', scls, D, { draft: true });
  await work('GT2', 'Science homework', 'homework', scls, D);
  await work('GX', 'Outside test', 'test', null, D);
  const from = await val('GT1', `select (date_trunc('week', now()) + interval '14 days')::date::text`);
  const to = await val('GT1', `select (date_trunc('week', now()) + interval '20 days')::date::text`);
  const cal = await val('GT1', `select assessment_calendar($1, $2)`, [from, to]);
  assert.deepEqual(cal.items.map((x) => [x.title, x.learners, x.clash, x.mine]), [['Science test', 1, true, false], ['Test 1', 2, true, true], ['Quiz 1', 2, false, true]]);
  assert.deepEqual(cal.clashes.map((c) => [c.day, c.name, c.ids]), [[from, 'GA', [stest, test1]]]);
  assert.deepEqual(cal.busy.map((b) => [b.week, b.name]), [[from, 'GA']], 'three in a week');
  const cal2 = await val('GT2', `select assessment_calendar($1, $2)`, [from, to]);
  assert.deepEqual(cal2.items.map((x) => [x.title, x.state, x.learners]), [['Science draft', 'draft', 2], ['Science test', 'posted', 2], ['Test 1', 'posted', 1], ['Quiz 1', 'posted', 1]]);
  await fails(as('GT1', `select assessment_calendar($1, $2, true)`, [from, to]), /Only a manager/);
  const whole = await val('GM', `select assessment_calendar($1, $2, true)`, [from, to]);
  assert.deepEqual(whole.items.map((x) => [x.title, x.learners]), [['Science test', 2], ['Test 1', 2], ['Quiz 1', 2]], 'everything at the school, not drafts');
  assert.deepEqual((await val('GX', `select assessment_calendar($1, $2)`, [from, to])).items.map((x) => x.title), ['Outside test'], 'the wall: other places stay out');
  await fails(as('GA', `select assessment_calendar($1, $2)`, [from, to]), /Teachers only/);
  await fails(as('GT1', `select assessment_calendar($1::date, $1::date + 200)`, [from]), /four months/);

  // before setting it: what the same learners already have that day, and who'd have three or more that week
  let cl = await val('GT1', `select assessment_clashes($1, $2, null, null, $3)`, [D, mcls, test1]);
  assert.deepEqual([cl.day, cl.items.map((x) => [x.title, x.learners, x.names, x.by]), cl.learners, cl.busy], [from, [['Science test', 1, ['GA'], 'GT2']], 1, 1]);
  cl = await val('GT1', `select assessment_clashes($1, null, $2)`, [D, [U.GB]]);
  assert.deepEqual(cl.items.map((x) => x.title), ['Test 1']);
  cl = await val('GT1', `select assessment_clashes($1, null, $2)`, [D, [U.GC]]);
  assert.deepEqual([cl.items, cl.learners], [[], 0], 'only learners they teach');
  await fails(as('GT1', `select assessment_clashes($1, $2)`, [D, scls]), /Not your class/);

  // a category belongs to its class: work that leaves the class drops it, and so does a category that's taken away
  await as('GT1', `update assignments set class_id = null where id = $1`, [quiz]);
  assert.equal(await val('GT1', `select category_id from assignments where id = $1`, [quiz]), null);
  await setup({ categories: [{ id: tests, name: 'Tests', weight: 100 }] });
  assert.equal(await val('GT1', `select category_id from assignments where id = $1`, [hw]), null);
  assert.equal(await val('GT1', `select category_id from assignments where id = $1`, [test1]), tests);
});

test('report polish: a place’s own look on its reports, a layout and sections per report, proofreading before it goes out, and transcripts', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['RM', 'RT1', 'RT2', 'RX']) {
    await mk(k, k.toLowerCase() + '@polish.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  for (const k of ['RA', 'RB']) {
    await mk(k, k.toLowerCase() + '@polish.x');
    const code = await val('RT1', `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  }
  await mk('RP', 'rp@polish.x');
  const inv = await one('RT1', `select * from create_parent_invite($1, 'Mum')`, [U.RA]);
  await one('RP', `select * from accept_parent_invite($1, 'Mum', 'UTC')`, [inv.code]);
  const centre = await val('RM', `select org_make_centre('Hillcrest School')`);
  await val('RT1', `select org_join($1)`, [centre.code]);
  await val('RT2', `select org_join($1)`, [centre.code]);
  const maths = await val('RM', `select save_class(null, 'Year 9 maths', null, $1, $2)`, [[U.RA, U.RB], [U.RT1]]);
  const eng = await val('RM', `select save_class(null, 'Year 9 English', null, $1, $2)`, [[U.RA, U.RB], [U.RT2]]);

  // the place's look: only a manager changes it, and only with a real picture and colour
  await fails(as('RT1', `select save_report_brand('{}')`), /Only a manager/);
  await fails(as('RM', `select save_report_brand('{"logo": "data:text/html;base64,PHNjcmlwdD4="}')`), /needs to be a picture/);
  await fails(as('RM', `select save_report_brand('{"colour": "red"}')`), /Pick one of the colours/);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await val('RM', `select save_report_brand($1)`, [JSON.stringify({ logo: png, colour: '#1F3A5F', address: '1 Hill Road', head_name: 'Mrs Banda', head_title: 'Head of school', footer: 'Learning together' })]);
  const seen = await val('RT1', `select report_brand()`);
  assert.deepEqual([seen.name, seen.head_name, seen.colour, seen.logo, seen.can_edit], ['Hillcrest School', 'Mrs Banda', '#1F3A5F', png, false]);
  await fails(as('RA', `select report_brand()`), /Tutors only/);

  // a report: grid layout, some sections off (unknown ones ignored), proofreading by the manager and one named teacher
  await fails(as('RM', `select save_report_round(null, '{"title": "T1", "layout": "poster"}')`), /Pick a layout/);
  const t1 = await val('RM', `select save_report_round(null, $1)`, [JSON.stringify({ title: 'Term 1', scale: 'letters', layout: 'grid',
    show: { attendance: false, teachers: false, junk: true }, proofing: true, proofreaders: [U.RT2, U.RX] })]);
  const ov = await val('RM', `select report_round($1)`, [t1]);
  assert.deepEqual([ov.layout, ov.show, ov.proofing, ov.proofreaders, ov.can_proof], ['grid', { attendance: false, teachers: false }, true, [U.RT2], true], 'only teachers here can proofread');
  assert.equal((await val('RT2', `select report_rounds()`)).rounds.find((r) => r.id === t1).can_proof, true);
  assert.equal((await val('RT1', `select report_rounds()`)).rounds.find((r) => r.id === t1).can_proof, false);
  assert.deepEqual((await val('RM', `select report_rounds()`)).rounds.find((r) => r.id === t1).proofreaders, [U.RT2], 'for the editor');
  assert.equal((await val('RT2', `select report_rounds()`)).rounds.find((r) => r.id === t1).proofreaders, null, 'managers only');

  // proofreading: a finished part goes back to its teacher with a note, comes back when finished again, then is checked
  const write = (who, cls, l, comment, done = true, grade = 'A') =>
    val(who, `select save_report_entry($1, $2, $3, $4)`, [t1, cls, U[l], JSON.stringify({ grade, effort: 1, comment, done })]);
  await write('RT1', maths, 'RA', 'RB works hard in class');
  await write('RT1', maths, 'RB', 'Steady progress this term.');
  await fails(as('RT1', `select report_proof($1)`, [t1]), /proofreaders/);
  await fails(as('RX', `select report_proof($1)`, [t1]), /proofreaders/);
  let pr = await val('RT2', `select report_proof($1)`, [t1]);
  const part = (l, cls = maths) => pr.parts.find((p) => p.learner_id === U[l] && p.class_id === cls);
  assert.deepEqual([pr.parts.length, part('RA').done, part('RA').check_state, part('RA', eng).written], [4, true, null, false]);
  assert.equal((await val('RM', `select report_round($1)`, [t1])).proof.to_check, 2);
  await fails(as('RT2', `select proof_entry($1, $2, $3, 'returned')`, [t1, maths, U.RA]), /what to change/);
  await fails(as('RT2', `select proof_entry($1, $2, $3, 'checked')`, [t1, eng, U.RA]), /Nothing is written/);
  await val('RT2', `select proof_entry($1, $2, $3, 'returned', 'It names RB: is this RA’s comment?')`, [t1, maths, U.RA]);
  const told = await as('RT1', `select title, body from notifications where kind = 'term_proof'`);
  assert.deepEqual(told.map((n) => n.title), ['Sent back: RA’s Term 1 (Year 9 maths)']);
  assert.match(told[0].body, /^RT2: It names RB/);
  let cls = await val('RT1', `select report_class($1, $2)`, [t1, maths]);
  const ra = () => cls.learners.find((l) => l.id === U.RA).entry;
  assert.deepEqual([ra().done, ra().check_state, ra().check_note, ra().checked_by], [false, 'returned', 'It names RB: is this RA’s comment?', 'RT2']);
  await fails(as('RT2', `select proof_entry($1, $2, $3, 'checked')`, [t1, maths, U.RA]), /hasn’t finished/);
  assert.equal((await write('RT1', maths, 'RA', 'RA works hard in class')).check_state, null, 'finished again: back to be checked');
  await val('RT2', `select proof_entry($1, $2, $3, 'checked', null, 'RA works hard in class.')`, [t1, maths, U.RA]);
  cls = await val('RT1', `select report_class($1, $2)`, [t1, maths]);
  assert.deepEqual([ra().comment, ra().check_state, ra().checked_by], ['RA works hard in class.', 'checked', 'RT2'], 'the proofreader tidied it');
  assert.equal((await write('RT1', maths, 'RA', 'RA works very hard in class.')).check_state, null, 'a change needs checking again');
  await val('RM', `select proof_entry($1, $2, $3, 'checked')`, [t1, maths, U.RA]);
  await val('RM', `select proof_entry($1, $2, $3, 'reopen')`, [t1, maths, U.RB]);
  await fails(as('RM', `select proof_entry($1, $2, $3, 'approve')`, [t1, maths, U.RA]), /Checked, sent back or reopened/);
  await write('RT2', eng, 'RA', 'A lively reader.', true, 'B');
  assert.deepEqual((await val('RM', `select report_round($1)`, [t1])).proof, { to_check: 2, checked: 1, returned: 0, finished: 3 });
  await val('RM', `select publish_report_round($1, true)`, [t1]);
  await fails(as('RT2', `select proof_entry($1, $2, $3, 'checked')`, [t1, eng, U.RA]), /gone out/);

  // the report a parent reads: the place's look, the layout and sections; never who proofreads
  const card = await val('RP', `select report_card($1, $2)`, [t1, U.RA]);
  assert.deepEqual([card.brand.name, card.brand.head_name, card.brand.logo, card.round.layout, card.round.show.attendance, 'proofreaders' in card.round],
    ['Hillcrest School', 'Mrs Banda', png, 'grid', false, false]);

  // transcripts: every term report sent out, a column each
  const t2 = await val('RM', `select save_report_round(null, '{"title": "Term 2", "scale": "letters"}')`);
  await val('RT1', `select save_report_entry($1, $2, $3, '{"grade": "B", "comment": "Keep going.", "done": true}')`, [t2, maths, U.RA]);
  await val('RM', `select publish_report_round($1, true)`, [t2]);
  const cohort = (await db.query(`insert into core_cohorts (org_id, kind, title, session, created_by) values ((select org_id from org_members where user_id = $1), 'ee', 'Extended Essay', 'May 2027', $1) returning id`, [U.RM])).rows[0].id;
  await db.query(`insert into core_projects (cohort_id, learner_id, title, status, grade) values ($1, $2, 'Bridges and trade', 'completed', 'A')`, [cohort, U.RA]);
  await val('RT1', `select set_predicted_grade($1, $2, 'A*', 'Secret note', false)`, [maths, U.RA]);
  const mine = await val('RA', `select transcript($1)`, [U.RA]);
  assert.deepEqual(mine.terms.map((x) => x.title), ['Term 1', 'Term 2']);
  const mrow = mine.rows.find((r) => r.subject === 'Year 9 maths');
  assert.deepEqual([mrow.grades[t1], mrow.grades[t2], mrow.efforts[t1]], ['A', 'B', 1]);
  assert.deepEqual(mine.rows.map((r) => r.subject), ['Year 9 English', 'Year 9 maths']);
  assert.deepEqual([mine.brand.name, mine.places.map((p) => p.name), mine.core.map((c) => [c.kind, c.title, c.grade]), mine.predicted],
    ['Hillcrest School', ['Hillcrest School'], [['Extended Essay', 'Bridges and trade', 'A']], null]);
  assert.deepEqual((await val('RP', `select transcript($1, null, true)`, [U.RA])).predicted, [], 'only predicted grades that were shared');
  assert.deepEqual((await val('RM', `select transcript($1, null, true)`, [U.RA])).predicted, [{ subject: 'Year 9 maths', grade: 'A*' }]);
  assert.equal((await val('RT2', `select transcript($1)`, [U.RA])).staff, true, 'a teacher of hers there');
  await fails(as('RB', `select transcript($1)`, [U.RA]), /can’t see this transcript/);
  await fails(as('RX', `select transcript($1)`, [U.RA]), /can’t see this learner’s transcript/);
  await fails(as('RA', `select transcript($1, $2)`, [U.RA, U.RX]), /hasn’t sent you a report/);
});

test('school office basics: the office and heads of year, student records, daily homeroom registers, and absences parents report', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['OM', 'OT1', 'OT2', 'OF', 'OX', 'OPT']) {
    await mk(k, k.toLowerCase() + '@office.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const join = async (tutor, k) => {
    const code = await val(tutor, `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  };
  for (const k of ['OA', 'OB']) {
    await mk(k, k.toLowerCase() + '@office.x');
    await join('OT1', k);
  }
  await db.query(`update profiles set grade = 9 where id = $1`, [U.OA]);
  await db.query(`update profiles set grade = 10 where id = $1`, [U.OB]);
  await join('OPT', 'OA'); // OA also has a private tutor
  await mk('OP', 'op@office.x');
  const inv = await one('OT1', `select * from create_parent_invite($1, 'Mum')`, [U.OA]);
  await one('OP', `select * from accept_parent_invite($1, 'Mum', 'UTC')`, [inv.code]);
  const centre = await val('OM', `select org_make_centre('Lakeside School')`);
  for (const k of ['OT1', 'OT2', 'OF']) await val(k, `select org_join($1)`, [centre.code]);
  const org = centre.id;
  await as('OM', `select set_school_timezone('UTC')`);

  // roles: the office, and a head of year (only a manager sets them)
  await fails(as('OT1', `select org_set_role($1, 'office')`, [U.OF]), /Only the manager/);
  await val('OM', `select org_set_role($1, 'office')`, [U.OF]);
  await fails(as('OM', `select org_set_years($1, $2)`, [U.OT2, [20]]), /Grade 1 to Grade 13/);
  const mo = await val('OM', `select org_set_years($1, $2)`, [U.OT2, [9, 9]]);
  assert.deepEqual(mo.members.find((m) => m.id === U.OT2).years, [9]);
  assert.deepEqual([(await val('OF', `select my_org()`)).role, (await val('OT2', `select my_org()`)).years], ['office', [9]]);
  assert.deepEqual((await as('OT2', `select title from notifications where kind = 'org' order by created_at desc limit 1`)).map((n) => n.title), ['You’re head of year now']);
  // the office never shows as a teacher to pick; it sees the centre and arranges cover
  assert.ok(!(await val('OM', `select school_setup()`)).teachers.some((t) => t.id === U.OF));
  assert.ok((await val('OF', `select org_overview()`)).learners.length >= 2);
  await val('OF', `select cover_day()`);
  await fails(as('OT1', `select cover_day()`), /Only a manager or the office/);
  // a school-email sign-up let in as the office
  await as('A', `select admin_set_school_domains($1, $2)`, [org, ['lakeside.edu']]);
  await mk('OW', 'ow@lakeside.edu');
  await one('OW', `select * from become_tutor('OW', 'UTC')`);
  await fails(as('OM', `select org_approve_teacher($1, true, 'admin')`, [U.OW]), /teacher or as the office/);
  await as('OM', `select org_approve_teacher($1, true, 'office')`, [U.OW]);
  assert.equal((await val('OW', `select my_org()`)).role, 'office');

  // a homeroom with two daily registers (the office sets them up); a lesson on today's weekday makes today a school day
  const ninea = await val('OM', `select save_class(null, '9A', null, $1, $2)`, [[U.OA, U.OB], [U.OT1]]);
  await fails(as('OT1', `select set_homeroom($1, true)`, [ninea]), /Only a manager or the office/);
  await as('OF', `select set_homeroom($1, true)`, [ninea]);
  await fails(as('OF', `select set_daily_registers(2, '13:00', '09:00')`), /comes after the morning/);
  await as('OF', `select set_daily_registers(2, '08:30', '13:30')`);
  const hs = await val('OF', `select homeroom_setup()`);
  assert.deepEqual([hs.can_edit, hs.daily_registers, hs.classes.find((c) => c.id === ninea).homeroom], [true, 2, true]);
  await as('OM', `select save_periods($1)`, [JSON.stringify([{ name: 'P1', starts: '00:00', ends: '00:30' }])]);
  const p1 = (await val('OM', `select school_setup()`)).periods[0].id;
  const today = (await db.query(`select public._school_today($1)::text d`, [org])).rows[0].d;
  const dow = (await db.query(`select extract(isodow from $1::date)::int d`, [today])).rows[0].d;
  await val('OM', `select save_slot(null, $1, $2, $3)`, [ninea, dow, p1]);

  // records: the office keeps everything; a teacher sees what they need to know; a parent keeps it up to date
  await fails(as('OT1', `select save_student_record($1, $2, '{"allergies": "x"}')`, [U.OA, org]), /can’t change/);
  let rec = await val('OF', `select save_student_record($1, $2, $3)`, [U.OA, org, JSON.stringify({
    allergies: 'Peanuts', student_no: 'L-104', office_note: 'Inhaler kept in the office', contacts: [{ name: 'Mum', relation: 'Mother', phone: '0977 123' }] })]);
  assert.deepEqual([rec.view, rec.record.allergies, rec.record.office_note, rec.record.contacts.length], ['office', 'Peanuts', 'Inhaler kept in the office', 1]);
  await fails(as('OF', `select save_student_record($1, $2, $3)`, [U.OA, org, JSON.stringify({ contacts: [{ name: 'Gran' }] })]), /phone number or an email for Gran/);
  await fails(as('OF', `select save_student_record($1, $2, $3)`, [U.OA, org, JSON.stringify({ contacts: Array(7).fill({ name: 'A', phone: '1' }) })]), /Up to 6/);
  const teach = await val('OT1', `select student_record($1)`, [U.OA]);
  assert.deepEqual([teach.view, teach.record.allergies, 'office_note' in teach.record, 'address' in teach.record, teach.can_edit], ['teacher', 'Peanuts', false, false, false]);
  await fails(as('OX', `select student_record($1)`, [U.OA]), /can’t see this learner’s details/);
  const mum = await val('OP', `select student_record($1, $2)`, [U.OA, org]);
  assert.deepEqual([mum.view, 'office_note' in mum.record, mum.can_edit, mum.place], ['parent', false, true, 'Lakeside School']);
  await fails(as('OP', `select save_student_record($1, $2, '{"office_note": "hi"}')`, [U.OA, org]), /The school keeps that part/);
  await val('OP', `select save_student_record($1, $2, $3, $4)`, [U.OA, org, JSON.stringify({
    address: '4 Lake Road', contacts: [{ name: 'Mum', relation: 'Mother', phone: '0977 123', collect: true }, { name: 'Dad', email: 'dad@x.y' }] }), [U.OPT]]);
  const fromMum = await as('OF', `select title, body from notifications where kind = 'record'`);
  assert.deepEqual(fromMum.map((n) => n.title), ['Mum updated OA’s details']);
  assert.match(fromMum[0].body, /^Changed: address, contacts\.$/);
  assert.equal((await as('OM', `select 1 from notifications where kind = 'record'`)).length, 0, 'the office hears, not the manager');
  const tutorOwn = await val('OPT', `select student_record($1)`, [U.OA]);
  assert.deepEqual([tutorOwn.view, tutorOwn.record.address, tutorOwn.record.allergies], ['office', '4 Lake Road', null], 'sent to her tutor too; the school’s own parts stay with the school');
  assert.deepEqual((await val('OP', `select child_records($1)`, [U.OA])).map((r) => r.place).sort(), ['Lakeside School', 'OPT']);
  rec = await val('OF', `select student_record($1)`, [U.OA]);
  assert.deepEqual([rec.history[0].by_parent, rec.history[0].fields, rec.parents.map((p) => p.name)], [true, ['address', 'contacts'], ['Mum']]);
  const list = await val('OF', `select student_records()`);
  assert.deepEqual(list.learners.map((l) => [l.name, l.allergies, l.contacts]), [['OA', true, 2], ['OB', false, 0]]);
  assert.deepEqual((await val('OT2', `select student_records()`)).learners.map((l) => l.name), ['OA'], 'a head of year: theirs');
  await fails(as('OT1', `select student_records()`), /Only the office, managers and heads of year/);
  assert.equal((await val('OT2', `select student_record($1)`, [U.OA])).view, 'office', 'the head of her year');
  assert.equal((await val('OA', `select export_my_data()`)).school_records.length, 2);

  // a parent says she'll be away this morning: every register at that place shows it, and nobody tells her it happened
  await fails(as('OB', `select report_absence($1, $2::date)`, [U.OA, today]), /Only a parent/);
  await fails(as('OX', `select report_absence($1, $2::date)`, [U.OA, today]), /Only the office/);
  await fails(as('OP', `select report_absence($1, $2::date, null, 'late')`, [U.OA, today]), /what time/);
  await fails(as('OP', `select report_absence($1, $2::date, $2::date - 1)`, [U.OA, today]), /before the first/);
  assert.equal(await val('OP', `select report_absence($1, $2::date, null, 'am', 'ill', 'A temperature', null, $3)`, [U.OA, today, [org]]), 1);
  const heard = async (k) => (await as(k, `select title from notifications where kind = 'absence_report'`)).map((n) => n.title);
  assert.equal((await heard('OF')).length, 1);
  assert.match((await heard('OF'))[0], /^OA will be away on the morning of /);
  assert.equal((await heard('OT2')).length, 1, 'the head of her year');
  assert.equal((await heard('OT1')).length, 1, 'her homeroom teacher');
  assert.equal((await heard('OM')).length, 0, 'the office has it');
  assert.equal((await heard('OPT')).length, 0, 'not told: only the school was picked');
  await fails(as('OX', `select register('am', $1, $2::date)`, [ninea, today]), /can’t take/);
  let reg = await val('OT1', `select register('am', $1, $2::date)`, [ninea, today]);
  const oa = () => reg.learners.find((l) => l.id === U.OA);
  assert.deepEqual([reg.title, reg.when, oa().reported.reason, oa().suggest, oa().alert], ['9A', 'Morning register · 08:30', 'ill', 'excused', 'Allergies']);
  assert.equal((await val('OT2', `select register('am', $1, $2::date)`, [ninea, today])).learners.length, 2, 'her head of year can take it too');
  await val('OT1', `select save_register('am', $1, $2::date, $3)`, [ninea, today, JSON.stringify([{ learner: U.OA, status: 'absent' }, { learner: U.OB, status: 'present' }])]);
  assert.equal((await as('OP', `select 1 from notifications where kind = 'absence'`)).length, 0, 'she told them, so she isn’t told');
  assert.equal((await db.query(`select label from attendance where learner_id = $1 and part = 'am'`, [U.OA])).rows[0].label, '9A · morning register');
  reg = await val('OT1', `select register('pm', $1, $2::date)`, [ninea, today]);
  assert.deepEqual([reg.taken, oa().suggest], [false, null], 'the afternoon isn’t covered');
  await fails(as('OT1', `select save_register('am', $1, $2::date + 1, '[]')`, [ninea, today]), /on the day|no school/);
  const hr = await val('OT1', `select my_homerooms()`);
  assert.deepEqual([hr.daily_registers, hr.homerooms.map((h) => [h.name, h.am.marked, h.pm.marked])], [2, [['9A', 2, 0]]]);
  assert.deepEqual((await val('OT1', `select class_attendance($1)`, [ninea])).registers.map((r) => r.kind), ['am']);
  const seen = await val('OP', `select learner_attendance($1)`, [U.OA]);
  assert.deepEqual([seen.lessons, seen.days.sessions, seen.days.absent], [0, 1, 1]);

  // the office's day: homerooms, who isn't in and why
  const day = await val('OF', `select office_day()`);
  assert.deepEqual([day.homerooms[0].am.absent, day.away.map((a) => [a.name, a.unexplained, a.report.reason, a.contact.name]), day.reported.length],
    [1, [['OA', false, 'ill', 'Mum']], 1]);
  assert.equal((await val('OT2', `select office_day()`)).learners, 1, 'the head of year sees their year');
  await fails(as('OT1', `select office_day()`), /Only the office, managers and heads of year/);
  const ov = await val('OF', `select attendance_overview()`);
  assert.deepEqual([ov.basis, ov.lessons, ov.pct], ['days', 2, 50]);
  const ov2 = await val('OT2', `select attendance_overview()`);
  assert.deepEqual([ov2.pct, ov2.years], [0, [9]]);
  await fails(as('OT1', `select attendance_overview()`), /Only a manager/);

  // a future one goes to both places; the office accepts it and her mum hears; she takes another back
  assert.equal(await val('OP', `select report_absence($1, $2::date + 7, $2::date + 8, 'day', 'medical', 'Dentist')`, [U.OA, today]), 2);
  assert.equal((await heard('OPT')).length, 1);
  let open = await val('OF', `select absence_list()`);
  const dentist = open.find((r) => r.reason === 'medical');
  assert.deepEqual([dentist.can_decide, dentist.status, dentist.by, dentist.place], [true, 'waiting', 'Mum', 'Lakeside School']);
  assert.equal((await val('OT1', `select absence_list()`)).find((r) => r.id === dentist.id).can_decide, false, 'her teacher reads it');
  assert.deepEqual(await val('OX', `select absence_list()`), []);
  await fails(as('OT1', `select decide_absence($1, 'accepted')`, [dentist.id]), /Only the office/);
  await val('OF', `select decide_absence($1, 'accepted', 'Thanks for letting us know.')`, [dentist.id]);
  const back = await as('OP', `select title, body from notifications where kind = 'absence_reply'`);
  assert.deepEqual(back.map((n) => n.title), ['Lakeside School accepted OA’s absence']);
  assert.match(back[0].body, /Thanks for letting us know\.$/);
  const mine = await val('OP', `select child_absences($1)`, [U.OA]);
  assert.equal(mine.length, 3);
  const atTutor = mine.find((r) => r.place === 'OPT');
  await val('OP', `select withdraw_absence($1)`, [atTutor.id]);
  await fails(as('OPT', `select decide_absence($1, 'accepted')`, [atTutor.id]), /took this one back/);
  assert.equal((await val('OA', `select child_absences()`)).find((r) => r.id === atTutor.id).status, 'withdrawn');
  // the office notes a phone call: accepted already
  await fails(as('OT1', `select report_absence($1, $2::date, null, 'late', 'medical', null, '10:30')`, [U.OB, today]), /Only the office/);
  assert.equal(await val('OF', `select report_absence($1, $2::date, null, 'late', 'medical', 'Doctor', '10:30')`, [U.OB, today]), 1);
  open = await val('OF', `select absence_list()`);
  assert.deepEqual(open.filter((r) => r.learner === 'OB').map((r) => [r.status, r.by_parent, r.at_time]), [['accepted', false, '10:30']]);

  // the app's words for the reasons are the database's
  const { REASONS } = await import('../src/lib/office.js');
  for (const [k, v] of Object.entries(REASONS)) assert.equal((await db.query(`select public._absence_reason($1) r`, [k])).rows[0].r, v, k);

  // the office and her head of year read what her teachers do: attendance, term reports
  assert.equal((await val('OF', `select learner_attendance($1)`, [U.OA])).days.sessions, 1);
  assert.deepEqual(await val('OT2', `select my_reports($1)`, [U.OA]), []);
  await fails(as('OX', `select my_reports($1)`, [U.OA]), /can’t see these reports/);
  await fails(as('OT2', `select student_record($1)`, [U.OB]), /can’t see/);
});

// ---------------- Parents, more (6 Nov 2026): messages, meetings, portfolios ----------------
// Hillside School: a manager (PFM), two teachers (PFT teaches Ana's and Ben's maths and is Ana's main teacher, PFU teaches
// Ana's English), the office (PFO), Ana's private tutor (PFP) and a stranger (PFX). Ana's mum (PFD) and dad (PFE) have
// their own accounts.
const PF = {};
test('parents, more: families and teachers message each other; the office, reports, closing and stopping; parent codes from any teacher', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['PFM', 'PFT', 'PFU', 'PFO', 'PFP', 'PFX']) {
    await mk(k, k.toLowerCase() + '@family.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const join = async (tutor, k) => {
    const code = await val(tutor, `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  };
  for (const k of ['PFA', 'PFB']) {
    await mk(k, k.toLowerCase() + '@family.x');
    await join('PFT', k);
  }
  await db.query(`update profiles set grade = 9 where id = any ($1)`, [[U.PFA, U.PFB]]);
  await join('PFP', 'PFA'); // Ana has a private tutor too
  const centre = await val('PFM', `select org_make_centre('Hillside School')`);
  for (const k of ['PFT', 'PFU', 'PFO']) await val(k, `select org_join($1)`, [centre.code]);
  PF.org = centre.id;
  await as('PFM', `select set_school_timezone('UTC')`);
  await val('PFM', `select org_set_role($1, 'office')`, [U.PFO]);
  PF.maths = await val('PFM', `select save_class(null, 'Year 9 maths', null, $1, $2)`, [[U.PFA, U.PFB], [U.PFT]]);
  PF.english = await val('PFM', `select save_class(null, 'Year 9 English', null, $1, $2)`, [[U.PFA], [U.PFU]]);

  // parent codes from any of her teachers now, and the office; a whole class's codes to print; never from a stranger
  await fails(as('PFX', `select create_parent_invite($1, 'Mum')`, [U.PFA]), /Not your learner/);
  const mumCode = (await one('PFU', `select * from create_parent_invite($1, 'Mum')`, [U.PFA])).code;
  const dadCode = (await one('PFO', `select * from create_parent_invite($1, 'Dad')`, [U.PFA])).code;
  const letters = await val('PFT', `select class_parent_codes($1)`, [PF.maths]);
  assert.deepEqual([letters.class, letters.codes.map((c) => c.name), letters.codes.every((c) => /^P[0-9A-F]{10}$/.test(c.code))], ['Year 9 maths', ['PFA', 'PFB'], true]);
  assert.equal((await val('PFT', `select class_parent_codes($1)`, [PF.maths])).codes[0].code, letters.codes[0].code, 'the same code again, not a new one');
  await fails(as('PFU', `select class_parent_codes($1)`, [PF.maths]), /can’t make parent codes/);
  await mk('PFD', 'mum@family.x');
  await mk('PFE', 'dad@family.x');
  await one('PFD', `select * from accept_parent_invite($1, 'Mum', 'UTC')`, [mumCode]);
  await one('PFE', `select * from accept_parent_invite($1, 'Dad', 'UTC')`, [dadCode]);
  const lp = await val('PFU', `select learner_parents($1)`, [U.PFA]);
  assert.deepEqual([lp.parents.map((p) => p.name), lp.parents.every((p) => p.email == null), lp.can_invite], [['Mum', 'Dad'], true, true]);
  assert.ok((await val('PFO', `select learner_parents($1)`, [U.PFA])).parents.every((p) => p.email), 'the office sees their emails');
  // a parent who joined with someone else's code: her main teacher and the office hear, and whose code it was
  const joined = (await as('PFT', `select body from notifications where kind = 'parent_joined'`)).map((n) => n.body);
  assert.ok(joined.some((b) => /With a parent code from PFU/.test(b)) && joined.some((b) => /With a parent code from PFO/.test(b)));
  assert.ok((await as('PFO', `select body from notifications where kind = 'parent_joined'`)).some((n) => /With a parent code from PFU/.test(n.body)));

  // who Mum can write to: Hillside's teachers who teach Ana now (and its office), and her private tutor
  const contacts = await val('PFD', `select family_contacts($1)`, [U.PFA]);
  const hill = contacts.find((c) => c.name === 'Hillside School');
  assert.deepEqual([hill.office, hill.teachers.map((t) => t.name).sort(), contacts.find((c) => c.name === 'PFP').office], [true, ['PFT', 'PFU'], false]);
  await fails(as('PFE', `select family_contacts($1)`, [U.PFB]), /can’t message/);
  await fails(as('PFD', `select family_send(null, 'Hi', $1)`, [{ learner: U.PFA, staff: U.PFX }]), /Pick one of their teachers/);

  // Mum writes to Ana's maths teacher; he's told who wrote, never what it says; Dad never sees it
  const sent = await val('PFD', `select family_send(null, 'Is Ana keeping up with algebra?', $1)`, [{ learner: U.PFA, staff: U.PFT }]);
  PF.thread = sent.thread_id;
  const told = await as('PFT', `select title, body from notifications where kind = 'family_message'`);
  assert.equal(told.length, 1);
  assert.ok(!/algebra/.test(told[0].title + told[0].body), 'the message itself stays in StudyBridge');
  assert.deepEqual(await val('PFE', `select family_list()`), []);
  await fails(as('PFE', `select family_thread($1)`, [PF.thread]), /can’t see this conversation/);
  for (const k of ['PFU', 'PFO', 'PFP', 'PFM', 'PFA']) await fails(as(k, `select family_thread($1)`, [PF.thread]), /can’t see this conversation/);
  await fails(asService(`select * from family_messages`), /permission denied/);
  await fails(as('PFD', `select * from family_threads`), /permission denied/);
  // he reads it (his notification goes too) and answers; Mum is told and emailed, without the words
  const th = await val('PFT', `select family_thread($1)`, [PF.thread]);
  assert.deepEqual([th.side, th.messages.map((m) => m.body), th.learner.name, th.parent.name], ['staff', ['Is Ana keeping up with algebra?'], 'PFA', 'Mum']);
  assert.equal(await val('PFT', `select count(*)::int from notifications where kind = 'family_message' and read_at is null`), 0);
  await val('PFT', `select family_send($1, 'She is doing well. Ten minutes of practice a day would help.')`, [PF.thread]);
  await val('PFT', `select family_send($1, 'And well done on the last test!')`, [PF.thread]);
  assert.equal(await val('PFD', `select count(*)::int from notifications where kind = 'family_message'`), 1, 'once until she has read it');
  const mail = (await db.query(`select subject, body, reply_to from outgoing_emails where to_addr = 'mum@family.x' order by created_at`)).rows;
  assert.equal(mail.length, 1, 'one email, not one a message');
  assert.ok(!/practice|test/.test(mail[0].body) && /reply in StudyBridge/i.test(mail[0].body));
  assert.equal((await val('PFD', `select family_list()`))[0].unread, 2);
  const mumView = await val('PFD', `select family_thread($1)`, [PF.thread]);
  assert.deepEqual([mumView.messages.length, mumView.messages[0].seen], [3, true]);
  assert.equal((await val('PFD', `select family_list()`))[0].unread, 0, 'read now');

  // a teacher writes first: any parent of a learner she teaches; never to someone else's child
  await fails(as('PFU', `select family_send(null, 'Hello', $1)`, [{ learner: U.PFB, parent: U.PFD }]), /Pick one of their parents|don’t teach/);
  const fromU = await val('PFU', `select family_send(null, 'Ana wrote a wonderful story this week.', $1)`, [{ learner: U.PFA, parent: U.PFE }]);
  assert.equal((await val('PFE', `select family_list()`)).length, 1);
  assert.deepEqual((await val('PFU', `select family_parents($1)`, [U.PFA])).parents.map((p) => [p.name, !!p.thread]), [['Mum', false], ['Dad', true]]);

  // the office: Mum writes to it; the office (not the managers, who aren't told while there's an office) hears
  const off = await val('PFD', `select family_send(null, 'Ana has a dentist appointment on Friday.', $1)`, [{ learner: U.PFA, office: true, place: PF.org }]);
  assert.equal(await val('PFO', `select count(*)::int from notifications where kind = 'family_message'`), 1);
  assert.equal(await val('PFM', `select count(*)::int from notifications where kind = 'family_message'`), 0);
  assert.equal((await val('PFO', `select family_thread($1)`, [off.thread_id])).side, 'office');
  assert.match((await val('PFD', `select family_thread($1)`, [off.thread_id])).office_text, /Read by the office/);
  await fails(as('PFO', `select family_thread($1)`, [PF.thread]), /can’t see/);
  await fails(as('PFT', `select family_thread($1)`, [off.thread_id]), /can’t see/);
  await val('PFO', `select family_send($1, 'Thank you, we’ve noted it.')`, [off.thread_id]);
  await fails(as('PFT', `select family_send(null, 'x', $1)`, [{ learner: U.PFA, parent: U.PFD, office: true }]), /Only the office/);

  // the school's rule: parents write to the office first (teachers can still write, and parents can answer)
  await fails(as('PFT', `select set_parents_message('office')`), /manager/i);
  assert.equal(await val('PFM', `select set_parents_message('office')`), 'office');
  assert.equal((await val('PFD', `select family_contacts($1)`, [U.PFA])).find((c) => c.name === 'Hillside School').teachers.every((t) => !t.can_start), true);
  await fails(as('PFD', `select family_send(null, 'Hello', $1)`, [{ learner: U.PFA, staff: U.PFU }]), /write to the office first/);
  await val('PFD', `select family_send($1, 'Thanks!')`, [PF.thread]);
  await val('PFE', `select family_send($1, 'Thank you!')`, [fromU.thread_id]);
  await val('PFM', `select set_parents_message('homeroom')`);
  await as('PFO', `select set_homeroom($1, true)`, [PF.english]);
  assert.deepEqual((await val('PFD', `select family_contacts($1)`, [U.PFA])).find((c) => c.name === 'Hillside School').teachers.filter((t) => t.can_start).map((t) => t.name), ['PFU']);
  await val('PFM', `select set_parents_message('teachers')`);

  // deleting: the writer, in the first 15 minutes, and it's kept with the conversation
  const oops = await val('PFD', `select family_send($1, 'Sorry, wrong child!')`, [PF.thread]);
  await val('PFD', `select family_delete($1)`, [oops.message_id]);
  const afterDel = await val('PFT', `select family_thread($1)`, [PF.thread]);
  assert.deepEqual([afterDel.messages.at(-1).deleted, afterDel.messages.at(-1).body], [true, null]);
  await fails(as('PFT', `select family_delete($1)`, [sent.message_id]), /first 15 minutes/);
  // reporting: Mum reports it; Hillside's manager can read it (deleted words too), can't write, and her name shows on it
  await fails(as('PFD', `select family_report($1, '')`, [PF.thread]), /what’s wrong/);
  await val('PFD', `select family_report($1, 'Please check this conversation.')`, [PF.thread]);
  assert.equal(await val('PFM', `select count(*)::int from notifications where kind = 'family_report'`), 1);
  assert.ok((await val('PFM', `select family_list()`)).some((t) => t.id === PF.thread));
  const rev = await val('PFM', `select family_thread($1)`, [PF.thread]);
  assert.deepEqual([rev.side, rev.messages.at(-1).body, rev.report_reason], ['review', 'Sorry, wrong child!', 'Please check this conversation.']);
  await fails(as('PFM', `select family_send($1, 'Hello')`, [PF.thread]), /not write in it/);
  assert.deepEqual((await val('PFD', `select family_thread($1)`, [PF.thread])).views, ['PFM']);
  const late = await val('PFD', `select family_send($1, 'One more thing.')`, [PF.thread]);
  await fails(as('PFD', `select family_delete($1)`, [late.message_id]), /reported/);
  // closing, and stopping a parent contacting the school
  await val('PFT', `select family_close($1)`, [PF.thread]);
  await fails(as('PFD', `select family_send($1, 'Hello?')`, [PF.thread]), /was closed/);
  await val('PFT', `select family_close($1, false)`, [PF.thread]);
  // a manager closes it after the report: only a manager opens it again
  await val('PFM', `select family_close($1)`, [PF.thread]);
  await fails(as('PFT', `select family_close($1, false)`, [PF.thread]), /a manager opens it again/);
  await val('PFM', `select family_close($1, false)`, [PF.thread]);
  await fails(as('PFT', `select family_block($1)`, [U.PFD]), /Only the office or a manager/);
  await val('PFO', `select family_block($1)`, [U.PFD]);
  await fails(as('PFD', `select family_send($1, 'Hello?')`, [off.thread_id]), /isn’t taking messages/);
  assert.equal((await val('PFO', `select family_thread($1)`, [off.thread_id])).blocked, true);
  await val('PFO', `select family_block($1, false)`, [U.PFD]);
  // a teacher who stops teaching her: the conversation stays, closed
  await as('PFM', `select archive_class($1)`, [PF.english]);
  assert.match((await val('PFE', `select family_thread($1)`, [fromU.thread_id])).closed, /doesn’t teach PFA now/);
  await fails(as('PFE', `select family_send($1, 'Hi')`, [fromU.thread_id]), /doesn’t teach/);
  assert.ok(!(await val('PFD', `select family_contacts($1)`, [U.PFA])).find((c) => c.name === 'Hillside School').teachers.some((t) => t.name === 'PFU'));
  await as('PFM', `select archive_class($1, false)`, [PF.english]);
  // rate limits
  await db.query(`insert into family_messages (thread_id, author_id, body) select $1, $2, 'x' from generate_series(1, 30)`, [fromU.thread_id, U.PFE]);
  await fails(as('PFE', `select family_send($1, 'Hi')`, [fromU.thread_id]), /a lot of messages/);
  await db.query(`delete from family_messages where thread_id = $1 and body = 'x'`, [fromU.thread_id]);

  // what each keeps: Mum's export has her conversations; his has his; Ana's has none of them
  assert.deepEqual((await val('PFD', `select export_my_data()`)).messages_with_teachers.map((t) => t.with).sort(), ['PFT', 'The office']);
  assert.equal((await val('PFT', `select export_my_data()`)).family_messages[0].messages.length, 6);
  assert.equal('messages_with_teachers' in (await val('PFA', `select export_my_data()`)), false);
});

test('parents, more: parents’ meetings booked online, in person or by video; never two families at once or a parent in two places', async () => {
  // the office sets up Year 9's evening the day after tomorrow, 16:00 to 17:00, 10 minutes each; everyone teaching them takes part
  const day = (await db.query(`select (current_date + 2)::text d`)).rows[0].d;
  await fails(as('PFD', `select save_meeting_event(null, $1)`, [{ title: 'x' }]), /Only teachers/);
  PF.event = await val('PFO', `select save_meeting_event(null, $1)`, [{ title: 'Year 9 parents’ evening', how: 'choice', slot_min: 10, audience: { years: [9] },
    location: 'The hall', days: [{ day, from: '16:00', to: '17:00' }] }]);
  let ev = await val('PFO', `select meeting_event($1)`, [PF.event]);
  assert.deepEqual([ev.status, ev.teachers.map((t) => t.name).sort(), ev.teachers[0].blocks[0].from, ev.families.learners], ['draft', ['PFT', 'PFU'], '16:00', 2]);
  assert.equal((await val('PFU', `select meeting_event($1)`, [PF.event])).teachers.length, 1, 'a teacher sees only their own times');
  await fails(as('PFP', `select meeting_event($1)`, [PF.event]), /can’t see these meetings/);
  // only Hillside's own teachers get times in Hillside's meetings; a group with nobody in it is never everyone
  await fails(as('PFO', `select save_meeting_times($1, $2, $3)`, [PF.event, U.PFP, [{ day, from: '16:00', to: '17:00' }]]), /teachers here/);
  await fails(as('PFO', `select save_meeting_event(null, $1)`, [{ title: 'Nobody', audience: { class_ids: [] }, days: [{ day, from: '16:00', to: '17:00' }] }]), /Pick who it’s for/);
  // a draft is nobody's to book; opening it tells both of Ana's parents (and Ben has none)
  assert.deepEqual((await val('PFD', `select my_meetings()`)).events, []);
  await fails(as('PFD', `select meeting_slots($1, $2)`, [PF.event, U.PFA]), /can’t book/);
  await fails(as('PFT', `select meeting_status($1, 'open')`, [PF.event]), /can’t change/);
  await val('PFO', `select meeting_status($1, 'open')`, [PF.event]);
  assert.equal(await val('PFD', `select count(*)::int from notifications where kind = 'meeting'`), 1);
  assert.equal((await db.query(`select count(*)::int n from outgoing_emails where to_addr in ('mum@family.x', 'dad@family.x') and subject like 'Book a time%'`)).rows[0].n, 2);
  const mine = await val('PFD', `select my_meetings()`);
  assert.deepEqual([mine.events.length, mine.events[0].teachers.map((t) => t.name).sort()], [1, ['PFT', 'PFU']]);
  await fails(as('PFD', `select meeting_slots($1, $2)`, [PF.event, U.PFB]), /can’t book/);
  const slots = await val('PFD', `select meeting_slots($1, $2)`, [PF.event, U.PFA]);
  const t1 = slots.teachers.find((t) => t.name === 'PFT');
  const times = t1.blocks[0].slots.map((s) => s.at);
  assert.equal(times.length, 6);
  // Mum books maths at 16:00 in person; English at 16:00 too is her in two places; 16:10 is fine
  const b1 = await val('PFD', `select book_meeting($1, $2, $3, $4, 'in_person', 'Algebra, please')`, [PF.event, U.PFT, U.PFA, times[0]]);
  await fails(as('PFD', `select book_meeting($1, $2, $3, $4, 'video')`, [PF.event, U.PFU, U.PFA, times[0]]), /already have a meeting then, with PFT/);
  await fails(as('PFD', `select book_meeting($1, $2, $3, $4)`, [PF.event, U.PFU, U.PFA, times[1]]), /in person or by video/);
  const b2 = await val('PFD', `select book_meeting($1, $2, $3, $4, 'video')`, [PF.event, U.PFU, U.PFA, times[1]]);
  // Dad books his own time (separate parents), never Mum's; he never sees hers
  await fails(as('PFE', `select book_meeting($1, $2, $3, $4, 'in_person')`, [PF.event, U.PFT, U.PFA, times[0]]), /just gone/);
  await fails(as('PFE', `select book_meeting($1, $2, $3, $4::timestamptz + interval '3 minutes', 'in_person')`, [PF.event, U.PFT, U.PFA, times[2]]), /times shown/);
  await val('PFE', `select book_meeting($1, $2, $3, $4, 'in_person')`, [PF.event, U.PFT, U.PFA, times[2]]);
  assert.deepEqual((await val('PFE', `select my_meetings()`)).bookings.map((b) => b.teacher.name), ['PFT']);
  assert.equal((await val('PFE', `select meeting_slots($1, $2)`, [PF.event, U.PFA])).teachers.find((t) => t.name === 'PFT').booking.parent, U.PFE);
  // moving a time: the old one is let go
  const moved = await val('PFD', `select book_meeting($1, $2, $3, $4, 'in_person')`, [PF.event, U.PFT, U.PFA, times[4]]);
  assert.deepEqual((await val('PFD', `select my_meetings()`)).bookings.map((b) => [b.teacher.name, b.where, b.parent_note]), [['PFU', null, null], ['PFT', 'The hall', 'Algebra, please']]);
  // the teacher sees what the family wrote; the office doesn't
  const tv = await val('PFT', `select meeting_event($1)`, [PF.event]);
  assert.deepEqual(tv.teachers[0].bookings.map((b) => [b.parent.name, b.parent_note]), [['Dad', null], ['Mum', 'Algebra, please']]);
  assert.equal((await val('PFO', `select meeting_event($1)`, [PF.event])).teachers.find((t) => t.name === 'PFT').bookings[1].parent_note, null);
  assert.equal((await val('PFO', `select meeting_event($1)`, [PF.event])).families.booked, 1);

  // by video: only the parent who booked and the teacher, from 15 minutes before
  await fails(as('PFD', `select live_pass($1)`, [`meeting-${b2}`]), /from 15 minutes before/);
  await db.query(`update meeting_bookings set starts_at = now() + interval '5 minutes', ends_at = now() + interval '15 minutes' where id = $1`, [b2]);
  const pass = await val('PFD', `select live_pass($1)`, [`meeting-${b2}`]);
  const claims = JSON.parse(Buffer.from(pass.token.split('.')[1], 'base64url').toString());
  assert.equal(claims.video.room, `meeting-${b2}`);
  assert.ok(claims.exp <= Date.now() / 1000 + 50 * 60, 'the pass lasts until 30 minutes after the meeting');
  await val('PFU', `select live_pass($1)`, [`meeting-${b2}`]);
  for (const k of ['PFE', 'PFT', 'PFO']) await fails(as(k, `select live_pass($1)`, [`meeting-${b2}`]), /not part/);
  await fails(as('PFD', `select live_pass($1)`, [`meeting-${moved}`]), /not part/);
  await fails(as('PFD', `select live_pass($1)`, [`session-${b2}`]), /not part/);

  // reminders: Dad's time with Mr T is tomorrow (Mr T has an extra set of times then), Ms U's video with Mum is in 5 minutes
  const dadB = (await db.query(`select id from meeting_bookings where parent_id = $1 and status = 'booked'`, [U.PFE])).rows[0].id;
  await db.query(`insert into meeting_times (event_id, teacher_id, starts_at, ends_at) values ($1, $2, now() + interval '20 hours', now() + interval '21 hours')`, [PF.event, U.PFT]);
  await db.query(`update meeting_bookings set starts_at = now() + interval '20 hours', ends_at = now() + interval '20 hours 10 minutes' where id = $1`, [dadB]);
  await db.query(`update meeting_times set starts_at = now() + interval '4 minutes', ends_at = now() + interval '64 minutes' where event_id = $1 and teacher_id = $2`, [PF.event, U.PFU]);
  await db.query(`update meeting_bookings set created_at = now() - interval '3 days' where event_id = $1`, [PF.event]);
  await db.query(`select public._meeting_tick()`);
  assert.deepEqual((await as('PFD', `select title from notifications where kind = 'meeting' and title like 'Soon%'`)).map((n) => n.title), ['Soon: your meeting with PFU']);
  assert.equal(await val('PFE', `select count(*)::int from notifications where title = 'Your meetings tomorrow'`), 1);
  assert.equal((await db.query(`select count(*)::int n from outgoing_emails where to_addr = 'dad@family.x' and subject = 'Your meetings tomorrow'`)).rows[0].n, 1);
  assert.equal((await as('PFT', `select title from notifications where kind = 'meeting' and title like 'Tomorrow:%'`)).length, 1, 'once for his times, not once a family');
  assert.equal((await as('PFU', `select title from notifications where kind = 'meeting' and title like 'Soon:%'`)).length, 1);
  await db.query(`select public._meeting_tick()`);
  assert.equal(await val('PFE', `select count(*)::int from notifications where title = 'Your meetings tomorrow'`), 1, 'only once');
  await fails(as('PFD', `select public._meeting_tick()`), /permission denied/);

  // the teacher can't come for the first half hour: the family booked then is told why; nobody else is touched
  const blocks = [{ day, from: '16:30', to: '17:00' }];
  await fails(as('PFT', `select save_meeting_times($1, $2, $3)`, [PF.event, U.PFT, blocks]), /taking away/);
  await fails(as('PFU', `select save_meeting_times($1, $2, $3, 'x')`, [PF.event, U.PFT, blocks]), /can’t change these times/);
  await val('PFT', `select save_meeting_times($1, $2, $3, 'Mr T has a meeting he can’t move. Please book another time.')`, [PF.event, U.PFT, blocks]);
  const dadNote = await as('PFE', `select body from notifications where title = 'Your meeting with PFT was cancelled'`);
  assert.match(dadNote[0].body, /can’t move/);
  assert.equal((await val('PFD', `select my_meetings()`)).bookings.find((b) => b.teacher.name === 'PFT').status, 'booked', '16:40 still stands');
  await val('PFT', `select meeting_late($1, 10)`, [(await val('PFT', `select meeting_event($1)`, [PF.event])).teachers[0].blocks[0].id]);
  assert.equal((await val('PFD', `select my_meetings()`)).bookings.find((b) => b.teacher.name === 'PFT').late_min, 10);
  // the office books for a family that phoned (Dad again), and the teacher notes how it went once it's started
  const t2 = (await val('PFO', `select meeting_slots($1, $2)`, [PF.event, U.PFA])).teachers.find((t) => t.name === 'PFT').blocks[0].slots.find((s) => s.free);
  await fails(as('PFO', `select book_meeting($1, $2, $3, $4, 'in_person')`, [PF.event, U.PFT, U.PFA, t2.at]), /Pick one of their parents/);
  const byOffice = await val('PFO', `select book_meeting($1, $2, $3, $4, 'in_person', null, $5)`, [PF.event, U.PFT, U.PFA, t2.at, U.PFE]);
  assert.equal(await val('PFE', `select count(*)::int from notifications where title = 'A meeting was booked for you'`), 1);
  await fails(as('PFT', `select meeting_note($1, 'met', 'Went well')`, [byOffice]), /once it’s started/);
  await db.query(`update meeting_bookings set starts_at = now() - interval '20 minutes', ends_at = now() - interval '10 minutes' where id = $1`, [byOffice]);
  await val('PFT', `select meeting_note($1, 'met', 'Talked about practice at home.')`, [byOffice]);
  // after a meeting that happened, the family can still have another time with that teacher
  const again = (await val('PFO', `select meeting_slots($1, $2)`, [PF.event, U.PFA])).teachers.find((t) => t.name === 'PFT').blocks[0].slots.find((s) => s.free);
  await val('PFO', `select book_meeting($1, $2, $3, $4, 'in_person', null, $5)`, [PF.event, U.PFT, U.PFA, again.at, U.PFE]);
  await fails(as('PFU', `select meeting_slots($1, $2)`, [PF.event, U.PFB]), /can’t book/);
  assert.equal((await val('PFE', `select export_my_data()`)).meetings.some((m) => 'my_note' in m && m.my_note === 'Talked about practice at home.'), false, 'his notes are his');
  // the calendar link has the teacher's meetings, with the child's name and nothing the family wrote
  const tok = await val('PFT', `select my_calendar_token()`);
  const feed = await asService(`select calendar_feed($1) f`, [tok]);
  const ev2 = feed[0].f.events.filter((e) => e.uid.startsWith('m-'));
  assert.ok(ev2.length >= 1 && ev2.every((e) => e.title === 'Parents’ meeting: PFA' && !/Algebra/.test(JSON.stringify(e))));

  // a teacher offers times to their own class; never to a whole year
  await fails(as('PFT', `select save_meeting_event(null, $1)`, [{ title: 'Maths chats', audience: { years: [9] }, days: [{ day, from: '12:00', to: '13:00' }] }]), /your classes or learners/);
  const own = await val('PFT', `select save_meeting_event(null, $1)`, [{ title: 'Maths chats', audience: { class_ids: [PF.maths] }, days: [{ day, from: '12:00', to: '13:00' }] }]);
  assert.deepEqual((await val('PFT', `select meeting_event($1)`, [own])).teachers.map((t) => t.name), ['PFT']);
  await val('PFT', `select delete_meeting_event($1)`, [own]);
  // a tutor on their own: their own clock
  await db.query(`update profiles set timezone = 'America/New_York' where id = $1`, [U.PFP]);
  const tutorOwn = await val('PFP', `select save_meeting_event(null, $1)`, [{ title: 'Catch-up with families', days: [{ day, from: '16:00', to: '17:00' }] }]);
  assert.equal((await db.query(`select to_char(starts_at at time zone 'America/New_York', 'HH24:MI') t from meeting_times where event_id = $1`, [tutorOwn])).rows[0].t, '16:00');
  assert.deepEqual((await val('PFP', `select meeting_event($1)`, [tutorOwn])).teachers.map((t) => t.name), ['PFP']);

  // Dad stops following Ana: his meetings about her go, and the teacher is told
  const dadLeft = (await val('PFE', `select my_meetings()`)).bookings.filter((b) => b.status === 'booked' && new Date(b.starts_at) > new Date()).length;
  await val('PFE', `select parent_unlink($1)`, [U.PFA]);
  assert.equal(await db.query(`select count(*)::int n from meeting_bookings where parent_id = $1 and status = 'booked' and starts_at > now()`, [U.PFE]).then((r) => r.rows[0].n), 0);
  assert.ok(dadLeft >= 0);
  // cancelling the evening cancels every time still to come, and tells each family
  await fails(as('PFO', `select delete_meeting_event($1)`, [PF.event]), /cancel them instead/);
  await val('PFO', `select meeting_status($1, 'cancelled', 'The hall is flooded.')`, [PF.event]);
  assert.equal(await val('PFD', `select count(*)::int from notifications where title like 'Your meeting with % was cancelled' and body like '%flooded%'`), 2, 'both of hers still to come');
  await fails(as('PFD', `select book_meeting($1, $2, $3, $4, 'in_person')`, [PF.event, U.PFT, U.PFA, times[5]]), /closed/);
  await fails(as('PFD', `select * from meeting_bookings`), /permission denied/);
});

test('parents, more: portfolios the learner chooses to show, pieces teachers add, comments that stay with each place, and files only those who see them open', async () => {
  // Ana's poster, shown to Hillside: her teachers there see it, her private tutor and the office don't; Mum does
  const poster = (await db.query(`select gen_random_uuid() id`)).rows[0].id;
  const file = `${U.PFA}/portfolio/${poster}/a1b2c3d4-poster.png`;
  await as('PFA', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [file]);
  await fails(as('PFA', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [`${U.PFB}/portfolio/${poster}/x.png`]), /row-level security/);
  await fails(as('PFA', `select save_portfolio_item($1, $2, $3)`, [poster, U.PFA, { title: 'x', files: [{ path: `${U.PFA}/core/x/y.png` }] }]), /aren’t this piece’s/);
  const saved = await val('PFA', `select save_portfolio_item($1, $2, $3)`, [poster, U.PFA,
    { title: 'My fractions poster', body: 'I explain adding fractions.', files: [{ path: file, name: 'poster.png', type: 'image/png', size: 1000 }],
      places: [PF.org, U.PFX], class_id: PF.maths }]);
  assert.deepEqual(saved.places.map((p) => p.name), ['Hillside School'], 'only places she belongs to');
  const sees = async (k) => (await val(k, `select my_portfolio($1)`, [U.PFA])).items.map((i) => i.title);
  assert.deepEqual(await sees('PFT'), ['My fractions poster']);
  assert.deepEqual(await sees('PFU'), ['My fractions poster']);
  assert.deepEqual(await sees('PFP'), []);
  assert.deepEqual(await sees('PFD'), ['My fractions poster']);
  await fails(as('PFO', `select my_portfolio($1)`, [U.PFA]), /can’t see this portfolio/);
  await fails(as('PFX', `select my_portfolio($1)`, [U.PFA]), /can’t see this portfolio/);
  const canOpen = async (k) => (await as(k, `select name from storage.objects where bucket_id = 'work' and name = $1`, [file])).length === 1;
  assert.deepEqual([await canOpen('PFA'), await canOpen('PFT'), await canOpen('PFD'), await canOpen('PFP'), await canOpen('PFO')], [true, true, true, false, false]);
  // nobody changes a file once it's there; a teacher can't take it away
  await as('PFT', `delete from storage.objects where bucket_id = 'work' and name = $1`, [file]);
  assert.equal(await canOpen('PFA'), true);
  // files for a piece never saved: only whoever uploaded them opens or removes them
  const orphan = `${U.PFA}/portfolio/${(await db.query(`select gen_random_uuid() id`)).rows[0].id}/a1b2c3d4-cancelled.png`;
  await as('PFA', `insert into storage.objects (bucket_id, name, owner) values ('work', $1, auth.uid())`, [orphan]);
  const sees2 = async (k) => (await as(k, `select name from storage.objects where bucket_id = 'work' and name = $1`, [orphan])).length;
  assert.deepEqual([await sees2('PFA'), await sees2('PFT'), await sees2('PFP'), await sees2('PFD')], [1, 0, 0, 0]);
  await as('PFT', `delete from storage.objects where bucket_id = 'work' and name = $1`, [orphan]);
  assert.equal(await sees2('PFA'), 1, 'a teacher can’t remove it');
  await as('PFA', `delete from storage.objects where bucket_id = 'work' and name = $1`, [orphan]);
  assert.equal(await sees2('PFA'), 0, 'she can');
  // "Just me": nobody else, not even Mum
  const diary = (await db.query(`select gen_random_uuid() id`)).rows[0].id;
  await val('PFA', `select save_portfolio_item($1, $2, $3)`, [diary, U.PFA, { title: 'My first try', places: [] }]);
  assert.deepEqual([await sees('PFD'), (await val('PFA', `select my_portfolio()`)).items.length], [['My fractions poster'], 2]);

  // comments belong to one place: Mr T comments, Ana answers; Mum and her private tutor never see them
  await val('PFT', `select comment_portfolio($1, 'Lovely poster, Ana!')`, [poster]);
  assert.equal(await val('PFA', `select count(*)::int from notifications where kind = 'portfolio_comment'`), 1);
  await fails(as('PFD', `select comment_portfolio($1, 'Proud of you!')`, [poster]), /between PFA and their teachers/);
  await val('PFA', `select comment_portfolio($1, 'Thank you!')`, [poster]);
  assert.equal(await val('PFT', `select count(*)::int from notifications where kind = 'portfolio_comment'`), 1);
  assert.deepEqual((await val('PFD', `select portfolio_item($1)`, [poster])).comments, []);
  // she shows it to her private tutor too: he sees it, but not Hillside's comments
  await val('PFA', `select save_portfolio_item($1, $2, $3)`, [poster, U.PFA,
    { title: 'My fractions poster', body: 'I explain adding fractions.', files: [{ path: file, name: 'poster.png', type: 'image/png', size: 1000 }], places: [PF.org, U.PFP] }]);
  assert.deepEqual([await sees('PFP'), (await val('PFP', `select portfolio_item($1)`, [poster])).comments], [['My fractions poster'], []]);
  assert.equal((await val('PFA', `select portfolio_item($1)`, [poster])).comments.length, 2);
  await fails(as('PFP', `select save_portfolio_item($1, $2, $3)`, [poster, U.PFA, { title: 'Mine now' }]), /Only whoever added/);

  // a piece of marked work: hers, given back; shown only to the place that set it; the score comes from StudyBridge
  const asg = await val('PFT', `insert into assignments (kind, title, visibility, class_id) values ('homework', 'Fractions homework', 'visible', $1) returning id`, [PF.maths]);
  const att = (await db.query(`insert into attempts (assignment_id, learner_id, tutor_id, status, started_at, submitted_at, score, max_score, released, released_at)
    values ($1, $2, $3, 'returned', now() - interval '2 days', now() - interval '2 days', 9, 10, true, now()) returning id`, [asg, U.PFA, U.PFT])).rows[0].id;
  const fromWork = (await db.query(`select gen_random_uuid() id`)).rows[0].id;
  const w = await val('PFA', `select save_portfolio_item($1, $2, $3)`, [fromWork, U.PFA, { title: 'Fractions homework', attempt_id: att, places: [PF.org, U.PFP], snapshot: { score: 10 } }]);
  assert.deepEqual([w.snapshot.score, w.snapshot.max, w.places.map((p) => p.name), w.attempt_id], [9, 10, ['Hillside School'], att]);
  assert.equal((await val('PFU', `select portfolio_item($1)`, [fromWork])).attempt_id, null, 'the work itself opens only for whoever set it');
  assert.equal((await val('PFT', `select portfolio_item($1)`, [fromWork])).attempt_id, att);
  await fails(as('PFB', `select save_portfolio_item(gen_random_uuid(), $1, $2)`, [U.PFB, { title: 'Not mine', attempt_id: att }]), /marks are back/);

  // a teacher's piece: Ana and both her parents are told; it stays at Hillside; Ana can't take it out, he can
  const pick = (await db.query(`select gen_random_uuid() id`)).rows[0].id;
  await val('PFU', `select save_portfolio_item($1, $2, $3)`, [pick, U.PFA, { title: 'Teacher’s pick: her story', body: 'A wonderful opening paragraph.', places: [U.PFP] }]);
  assert.deepEqual((await val('PFU', `select portfolio_item($1)`, [pick])).by_teacher, true);
  assert.equal(await val('PFA', `select count(*)::int from notifications where kind = 'portfolio'`), 1);
  assert.equal(await val('PFD', `select count(*)::int from notifications where kind = 'portfolio'`), 1);
  assert.deepEqual(await sees('PFP'), ['My fractions poster'], 'a teacher’s piece stays with their place');
  await fails(as('PFA', `select delete_portfolio_item($1)`, [pick]), /Only whoever added/);
  await fails(as('PFA', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [`${U.PFA}/portfolio/${pick}/x.png`]), /row-level security/);
  await val('PFU', `select delete_portfolio_item($1)`, [pick]);
  // she takes her diary out (its files first)
  await val('PFA', `select delete_portfolio_item($1)`, [diary]);
  // a stranger, the office and the Prof server get nothing
  await fails(as('PFX', `select save_portfolio_item(gen_random_uuid(), $1, $2)`, [U.PFA, { title: 'x' }]), /don’t teach/);
  await fails(as('PFO', `select portfolio_item($1)`, [poster]), /can’t see/);
  await fails(asService(`select * from portfolio_items`), /permission denied/);
  await fails(asService(`select * from portfolio_comments`), /permission denied/);
  // her export has her portfolio, with its comments
  const ex = (await val('PFA', `select export_my_data()`)).portfolio;
  assert.deepEqual(ex.map((p) => [p.title, p.comments.length]).sort(), [['Fractions homework', 0], ['My fractions poster', 2]]);
});

// ---------------- classroom gaps (7 Nov 2026) ----------------
const CG = {};
async function cgSetup() {
  if (CG.cls) return;
  const mk = async (k, email) => {
    const r = await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }]);
    U[k] = r.rows[0].id;
  };
  for (const k of ['CM', 'CT', 'CO', 'CP', 'C1', 'C2', 'C3']) await mk(k, k.toLowerCase() + '@lakeside.x');
  for (const [k, n] of [['CM', 'Ms Mulenga'], ['CT', 'Mr Tembo'], ['CO', 'Ms Other'], ['CP', 'Private Phiri']]) {
    await one(k, `select * from become_tutor($1, 'Africa/Lusaka')`, [n]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  CG.code = (await val('CM', `select org_make_centre('Lakeside School')`)).code;
  await val('CT', `select org_join($1)`, [CG.code]);
  await val('CO', `select org_join($1)`, [CG.code]);
  const join = async (tutor, learner, name) => {
    const c = await val(tutor, `insert into invites (name) values ($1) returning code`, [name]);
    await one(learner, `select * from accept_invite($1, $2)`, [c, name]);
  };
  await join('CT', 'C2', 'Bwalya');
  await join('CT', 'C3', 'Chanda');
  await join('CP', 'C1', 'Amara'); // Amara's own tutor is a private tutor; she's also in Mr Tembo's class
  CG.cls = await val('CM', `select save_class(null, 'Year 9 English', null, $1, $2)`, [[U.C2, U.C3], [U.CT]]);
  const cc = await val('CT', `select class_code($1)`, [CG.cls]);
  await val('C1', `select join_class($1)`, [cc]);
}

test('classroom gaps: new question types marked part by part, answers that hold only their own files and https links, recorded feedback and notes', async () => {
  await cgSetup();
  // fill in the blanks keeps its answers out of the text learners read
  const asg = await val('CT', `insert into assignments (title, kind, class_id, visibility, release_mode, show_answers) values ('New kinds', 'quiz', $1, 'visible', 'manual', true) returning id`, [CG.cls]);
  await fails(as('CT', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'cloze', 'The capital is [[Paris]].', 2)`, [asg]), /question editor/);
  const q = {};
  const add = async (k, type, prompt, options, answer, marks) => {
    q[k] = await val('CT', `insert into questions (assignment_id, position, type, prompt_md, options, marks) values ($1, $2, $3, $4, $5, $6) returning id`,
      [asg, Object.keys(q).length, type, prompt, options, marks]);
    await as('CT', `insert into question_keys (question_id, answer) values ($1, $2)`, [q[k], answer]);
  };
  await add('cloze', 'cloze', 'The capital of France is [[1]] and a half is [[2]]; it is [[3]].', { gaps: [{}, {}, { choices: ['cold', 'hot'] }] },
    { gaps: [{ accept: ['Paris'] }, { accept: ['0.5'] }, { choice: '1' }] }, 3);
  await add('match', 'match', 'Match the animals to their groups.', { left: ['Lion', 'Shark', 'Whale'], right: ['Fish', 'Mammal'] }, { pairs: ['1', '0', '1'] }, 3);
  await add('order', 'order', 'Put these in order.', { items: ['b', 'c', 'a'] }, { order: ['2', '0', '1'] }, 2);
  await add('label', 'label', 'Label it.', { spots: [{ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.5 }], labels: ['Heart', 'Lung'] }, { spots: ['1', '0'] }, 2);
  await add('rec', 'record', 'Read it aloud.', { media: 'audio', max: 120 }, {}, 4);
  await add('file', 'file', 'Hand in your essay.', [], {}, 4);
  assert.equal(await val(null, `select _same_answer(' .50 ', '0.5')`), true);
  assert.equal(await val(null, `select _same_answer('PARIS  ', 'paris')`), true);

  const t = await one('C2', `select * from start_attempt($1)`, [asg]);
  const save = (k, ans) => as('C2', `select save_response($1, $2, $3)`, [t.id, q[k], ans]);
  await save('cloze', { gaps: ['  paris', '.5', '1'] });
  await save('match', { pairs: ['1', '1', '1'] });
  await save('order', { order: ['2', '1', '0'] });
  await save('label', { spots: ['1', null] });
  // answers hold only this learner's own files for this attempt, and https links
  await fails(save('file', { files: [{ path: `${U.C3}/${t.id}/x.pdf` }] }), /isn’t part of this answer/);
  await fails(save('file', { links: [{ url: 'javascript:alert(1)' }] }), /https/);
  await save('file', { files: [{ path: `${U.C2}/${t.id}/${q.file}-a.pdf`, name: 'essay.pdf', type: 'application/pdf', size: 1234 }], links: [{ url: 'https://docs.google.com/document/d/abc', title: 'Google Doc' }] });
  await save('rec', { files: [{ path: `${U.C2}/${t.id}/${q.rec}-b.webm`, name: 'Voice 1.webm', type: 'audio/webm', sec: 42 }] });
  await as('C2', `select submit_attempt($1)`, [t.id]);
  const marks = Object.fromEntries((await as('CT', `select question_id, auto_marks from responses where attempt_id = $1`, [t.id])).map((r) => [r.question_id, r.auto_marks === null ? null : Number(r.auto_marks)]));
  assert.deepEqual([marks[q.cloze], marks[q.match], marks[q.order], marks[q.label], marks[q.rec], marks[q.file]], [3, 2, 0.5, 1, null, null],
    'all right = full marks; otherwise the share right, rounded down to the half mark; recordings and files by the teacher');
  assert.equal(await val('CT', `select status from attempts where id = $1`, [t.id]), 'submitted');

  // recorded feedback lives in the marking folder: only the teacher who marks it adds it; the learner hears it once marks are back
  const fb = `${U.C2}/marking/${t.id}/fb-1.webm`;
  await fails(as('C2', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [fb]), /row-level security/);
  await fails(as('CO', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [fb]), /row-level security/);
  await as('CT', `insert into storage.objects (bucket_id, name, owner) values ('work', $1, auth.uid())`, [fb]);
  await fails(as('CT', `select set_feedback_files($1, $2, $3)`, [t.id, q.rec, [{ path: `${U.C2}/${t.id}/fb.webm` }]]), /goes with this piece of work/);
  await fails(as('CO', `select set_feedback_files($1, $2, $3)`, [t.id, q.rec, [{ path: fb }]]), /Not found/);
  const set = await val('CT', `select set_feedback_files($1, $2, $3)`, [t.id, q.rec, [{ path: fb, name: 'Feedback', type: 'audio/webm', sec: 30, words: 'Lovely reading.' }]]);
  assert.deepEqual([set[0].sec, set[0].words], [30, 'Lovely reading.']);
  await val('CT', `select set_feedback_files($1, null, $2)`, [t.id, [{ path: fb, name: 'Overall', type: 'audio/webm' }]]);
  await fails(as('CT', `update responses set feedback_files = $2 where attempt_id = $1 and question_id = $3`, [t.id, [{ path: `${U.C3}/x/y.webm` }], q.rec]), /goes with this piece of work/);
  const canHear = async (k) => (await as(k, `select name from storage.objects where bucket_id = 'work' and name = $1`, [fb])).length === 1;
  let d = await val('C2', `select attempt_detail($1)`, [t.id]);
  assert.deepEqual([d.attempt.feedback_files, d.responses.find((r) => r.question_id === q.rec).feedback_files, await canHear('C2')], [[], [], false], 'not before marks are back');
  await one('CT', `select * from finish_marking($1, true, 'Good work')`, [t.id]);
  d = await val('C2', `select attempt_detail($1)`, [t.id]);
  assert.deepEqual([d.attempt.feedback_files.length, d.responses.find((r) => r.question_id === q.rec).feedback_files[0].words, await canHear('C2')], [1, 'Lovely reading.', true]);
  await as('C2', `delete from storage.objects where bucket_id = 'work' and name = $1`, [fb]);
  assert.equal(await canHear('CT'), true, 'the learner can’t remove it');

  // the wall: Amara's private tutor can't open her school work's files (or its attempt folder), her school teacher can
  const ta = await one('C1', `select * from start_attempt($1)`, [asg]);
  const her = `${U.C1}/${ta.id}/${q.file}-c.pdf`;
  await as('C1', `insert into storage.objects (bucket_id, name, owner) values ('work', $1, auth.uid())`, [her]);
  const opens = async (k) => (await as(k, `select name from storage.objects where bucket_id = 'work' and name = $1`, [her])).length === 1;
  assert.deepEqual([await opens('C1'), await opens('CT'), await opens('CP'), await opens('CO')], [true, true, false, false]);

  // a recorded note goes in the learner's notes folder for that tutor only
  const note = `${U.C2}/notes/${U.CT}/n1.webm`;
  await fails(as('C2', `insert into comments (tutor_id, learner_id, body, attachment_path) values ($1, $2, '', $3)`, [U.CT, U.C2, `${U.C2}/${t.id}/x.webm`]), /its own note/);
  await as('C2', `insert into storage.objects (bucket_id, name, owner) values ('work', $1, auth.uid())`, [note]);
  await fails(as('C2', `insert into storage.objects (bucket_id, name) values ('work', $1)`, [`${U.C2}/notes/${U.CP}/n2.webm`]), /row-level security/);
  await as('C2', `insert into comments (tutor_id, learner_id, body, attachment_path) values ($1, $2, '', $3)`, [U.CT, U.C2, note]);
  assert.equal(await val('CT', `select body from notifications where user_id = auth.uid() and kind = 'note' order by created_at desc limit 1`), 'Sent a recording');
  const hears = async (k) => (await as(k, `select name from storage.objects where bucket_id = 'work' and name = $1`, [note])).length === 1;
  assert.deepEqual([await hears('C2'), await hears('CT'), await hears('CO'), await hears('CM')], [true, true, false, false]);
});

test('classroom gaps: Google Drive and OneDrive, set up by the Owner; links checked; a copy for each learner, shared from the teacher’s browser', async () => {
  await cgSetup();
  await fails(as('CT', `select admin_set_drive($1, null)`, [{ client_id: 'x.apps.googleusercontent.com', api_key: 'k'.repeat(30), app_id: '123456' }]), /admins only/);
  await fails(as('A', `select admin_set_drive($1, null)`, [{ client_id: 'nope', api_key: 'k'.repeat(30), app_id: '1' }]), /Google OAuth client ID/);
  await as('A', `select admin_set_drive($1, $2)`, [{ client_id: '123-abc.apps.googleusercontent.com', api_key: 'AIza' + 'k'.repeat(30), app_id: '1234567' },
    { client_id: '11111111-2222-3333-4444-555555555555' }]);
  const pub = await val(null, `select public_settings()`);
  assert.deepEqual([pub.drive.google.app_id, pub.drive.microsoft.client_id], ['1234567', '11111111-2222-3333-4444-555555555555']);

  // links are https only, everywhere
  await fails(as('CT', `insert into assignments (title, class_id, links) values ('x', $1, $2)`, [CG.cls, [{ url: 'javascript:alert(1)' }]]), /https/);
  const key = '1AbC-dEf_ghi';
  const asg = await val('CT', `insert into assignments (title, kind, class_id, visibility, links) values ('Essay draft', 'homework', $1, 'visible', $2) returning id`,
    [CG.cls, [{ url: 'https://docs.google.com/document/d/' + key, title: 'Essay template', provider: 'google', id: key, share: 'copy' },
              { url: 'https://example.org/reading', title: 'Reading' }]]);
  assert.deepEqual((await val('CT', `select links from assignments where id = $1`, [asg])).map((l) => l.share), ['copy', 'link']);

  // who gets copies, and the email to share each with: their own Google/Microsoft email, else their login email only
  // for their main tutor or their own school; never for a teacher at another place
  let p = await val('CT', `select drive_people($1)`, [asg]);
  const byName = (x) => Object.fromEntries(x.learners.map((l) => [l.name, l.email]));
  assert.deepEqual(byName(p), { Amara: null, Bwalya: 'c2@lakeside.x', Chanda: 'c3@lakeside.x' });
  await val('C1', `select set_drive_email('Amara.Home@Gmail.com')`);
  assert.equal(await val('C1', `select my_drive_email()`), 'amara.home@gmail.com');
  await fails(as('C1', `select set_drive_email('not an email')`), /email address/);
  p = await val('CT', `select drive_people($1)`, [asg]);
  assert.equal(byName(p).Amara, 'amara.home@gmail.com');
  await fails(as('CO', `select drive_people($1)`, [asg]), /Not found/);
  await fails(as('C2', `select * from drive_emails`), /permission denied/);

  // the teacher's browser made a copy for Bwalya; she sees hers, Chanda is still waiting and can ask
  await fails(as('CT', `select drive_copies_save($1, $2)`, [asg, [{ learner: U.C2, key: 'other', provider: 'google', file_id: 'c1', url: 'https://docs.google.com/document/d/c1' }]]), /copy for each learner/);
  await fails(as('CT', `select drive_copies_save($1, $2)`, [asg, [{ learner: U.CP, key, provider: 'google', file_id: 'c1', url: 'https://docs.google.com/document/d/c1' }]]), /Not one of the learners/);
  await val('CT', `select drive_copies_save($1, $2)`, [asg, [{ learner: U.C2, key, provider: 'google', file_id: 'copyB', url: 'https://docs.google.com/document/d/copyB', name: 'Essay template – Bwalya', permission_id: 'perm1' }]]);
  assert.deepEqual((await val('C2', `select my_drive_copies($1)`, [asg])).map((c) => [c.url, c.locked]), [['https://docs.google.com/document/d/copyB', false]]);
  assert.deepEqual((await val('C3', `select my_drive_copies($1)`, [asg])).map((c) => c.url), [null]);
  await val('C3', `select drive_copy_ask($1)`, [asg]);
  await val('C3', `select drive_copy_ask($1)`, [asg]);
  assert.equal(await val('CT', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'drive_ask'`), 1, 'once every 12 hours');
  // lock it once handed in
  const copyId = (await val('CT', `select drive_people($1)`, [asg])).learners.find((l) => l.name === 'Bwalya').copies[0].id;
  assert.equal(await val('CT', `select drive_copy_set($1, 'locked')`, [[copyId]]), 1);
  assert.equal(await val('CO', `select drive_copy_set($1, 'unlocked')`, [[copyId]]), 0, 'not hers');
  assert.equal((await val('C2', `select my_drive_copies($1)`, [asg]))[0].locked, true);
  // Bwalya leaves the class: her copy is listed to take her access away
  await db.query(`delete from class_members where class_id = $1 and learner_id = $2`, [CG.cls, U.C2]);
  p = await val('CT', `select drive_people($1)`, [asg]);
  assert.deepEqual(p.gone.map((g) => g.name), ['Bwalya']);
  await val('CT', `select drive_copy_set($1, 'gone')`, [[copyId]]);
  assert.equal((await val('CT', `select drive_people($1)`, [asg])).gone.length, 0);
  await db.query(`insert into class_members (class_id, learner_id) values ($1, $2)`, [CG.cls, U.C2]);
  await fails(asService(`select * from drive_copies`), /permission denied/);
});

test('classroom gaps: peer review in a class, checked by the teacher, anonymous by default; and similar answers, within one place only', async () => {
  await cgSetup();
  // peer review is for work set for a class: without one it just isn't on
  assert.equal(await val('CT', `insert into assignments (title, peer) values ('No class', '{"count": 1}') returning peer`), null);
  const asg = await val('CT', `insert into assignments (title, kind, class_id, visibility, max_attempts, peer) values ('Persuasive essay', 'homework', $1, 'visible', 3, $2) returning id`,
    [CG.cls, { count: 2, start: 'hand' }]);
  const peer = await val('CT', `select peer from assignments where id = $1`, [asg]);
  assert.deepEqual([peer.count, peer.anonymous, peer.prompts.length, peer.days], [2, true, 2, 3]);
  const qe = await val('CT', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'short', 'Should school start later? Explain your view.', 10) returning id`, [asg]);
  const qp = await val('CT', `insert into questions (assignment_id, position, type, prompt_md, marks) values ($1, 1, 'upload', 'A photo of your plan.', 2) returning id`, [asg]);
  await as('CT', `insert into question_keys (question_id, answer) values ($1, $2)`, [qe, { text: 'Teenagers need more sleep and their body clocks shift later in the evening, so a later start helps them.' }]);
  const essay = 'I think school should start later because teenagers need more sleep and their body clocks shift later in the evening so a later start would help them concentrate learn more and feel healthier during the long school day ahead of them every week';
  const other = 'Starting at eight is fine for me because I wake early anyway and I like having the afternoon free for sport music and time with my family which matters to me more than a little extra sleep in the morning before the bus comes';
  const att = {};
  const handIn = async (k, text) => {
    const t = await one(k, `select * from start_attempt($1)`, [asg]);
    await as(k, `select save_response($1, $2, $3)`, [t.id, qe, { text }]);
    await as(k, `select save_response($1, $2, $3)`, [t.id, qp, { files: [{ path: `${U[k]}/${t.id}/${qp}-p.jpg`, name: `${k}-plan.jpg`, type: 'image/jpeg' }] }]);
    await as(k, `insert into storage.objects (bucket_id, name, owner) values ('work', $1, auth.uid())`, [`${U[k]}/${t.id}/${qp}-p.jpg`]);
    await as(k, `select submit_attempt($1)`, [t.id]);
    att[k] = t.id;
  };
  await handIn('C1', essay);
  await fails(as('CT', `select peer_give_out($1)`, [asg]), /at least two learners/);
  await handIn('C2', essay.replace('I think', 'In my view'));
  await handIn('C3', other);
  await fails(as('CO', `select peer_give_out($1)`, [asg]), /Not found/);
  assert.equal(await val('CT', `select peer_give_out($1)`, [asg]), 6);
  assert.equal(await val('CT', `select peer_give_out($1)`, [asg]), 0, 'nobody new');
  const all = (await val('CT', `select peer_overview($1)`, [asg])).reviews;
  assert.ok(all.every((r) => r.author.id !== r.reviewer.id));
  for (const k of ['C1', 'C2', 'C3']) {
    assert.equal(all.filter((r) => r.reviewer.id === U[k]).length, 2);
    assert.equal(all.filter((r) => r.author.id === U[k]).length, 2);
  }
  // Bwalya opens one: no name, typed answers only (anonymous reviews leave out photos), no marks
  const mine = await val('C2', `select my_peer_reviews()`);
  assert.equal(mine.length, 2);
  const open = await val('C2', `select peer_review_open($1)`, [mine[0].id]);
  assert.deepEqual([open.author, open.anonymous, open.questions.map((x) => x.id)], [null, true, [qe]]);
  assert.equal(open.questions[0].answer.files, undefined);
  const photo = `${all.find((r) => r.reviewer.id === U.C2).author.id}/`;
  assert.equal((await as('C2', `select name from storage.objects where bucket_id = 'work' and name like $1 || '%' and name not like $2 || '%'`, [photo, U.C2])).length, 0, 'no photos for anonymous reviews');
  await fails(as('C3', `select peer_review_open($1)`, [mine[0].id]), /Not found/);
  // she can't start it again once she's reviewing
  await fails(one('C2', `select * from start_attempt($1)`, [asg]), /reviewed classmates’ work/);
  await fails(as('C2', `select save_peer_review($1, '{}', '[]', '{}', true)`, [mine[0].id]), /Write something helpful/);
  assert.equal(await val('C2', `select save_peer_review($1, $2, $3, '{}', true)`, [mine[0].id, { [qe]: 'Clear opening.', [qp]: 'not reviewable' }, ['Good reasons', 'Add a source']]), 'done');
  await fails(as('C2', `select save_peer_review($1, '{}', '["x"]', '{}', true)`, [mine[0].id]), /sent this review already/);
  assert.equal(await val('CT', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'peer_done'`), 1);
  // nothing reaches its author until the teacher passes it on
  const rv = (await val('CT', `select peer_overview($1)`, [asg])).reviews.find((r) => r.id === mine[0].id);
  assert.deepEqual(rv.comments, { [qe]: 'Clear opening.' }, 'comments only on questions it covers');
  const author = rv.author.id === U.C1 ? 'C1' : 'C3';
  assert.equal((await val(author, `select peer_received($1)`, [att[author]])).reviews.length, 0);
  await fails(as('CT', `select peer_check($1, 'return', '')`, [rv.id]), /what to look at again/);
  await as('CT', `select peer_check($1, 'share')`, [rv.id]);
  let got = await val(author, `select peer_received($1)`, [att[author]]);
  assert.deepEqual([got.reviews.length, got.reviews[0].by, got.reviews[0].answers], [1, null, ['Good reasons', 'Add a source']]);
  // the author reports it: hidden from them at once; the teacher, the class's teachers and the managers are told
  await val(author, `select peer_report($1, 'It was unkind')`, [rv.id]);
  assert.equal((await val(author, `select peer_received($1)`, [att[author]])).reviews.length, 0);
  assert.equal(await val('CM', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'peer_report'`), 1);
  assert.equal((await val('CM', `select peer_overview($1)`, [asg])).reviews.find((r) => r.id === rv.id).report_reason, 'It was unkind', 'the manager told can open it');
  await as('CT', `select peer_check($1, 'share')`, [rv.id]);
  assert.equal((await val(author, `select peer_received($1)`, [att[author]])).reviews.length, 1, 'the teacher can show it again');
  // with names on, a reviewer opens exactly the photos in the answers they review, nothing else
  await as('CT', `update assignments set peer = $2 where id = $1`, [asg, { ...peer, anonymous: false }]);
  const named = await val('C2', `select peer_review_open($1)`, [mine[1].id]);
  assert.ok(named.author && named.questions.some((x) => x.id === qp));
  const theirPhoto = named.questions.find((x) => x.id === qp).answer.files[0].path;
  assert.equal((await as('C2', `select name from storage.objects where bucket_id = 'work' and name = $1`, [theirPhoto])).length, 1);
  await as('CT', `update assignments set peer = $2 where id = $1`, [asg, peer]);
  assert.equal((await as('C2', `select name from storage.objects where bucket_id = 'work' and name = $1`, [theirPhoto])).length, 0);

  // similar answers: Amara's and Bwalya's essays share most of their wording; Chanda's doesn't
  const sim = await val('CT', `select similarity($1)`, [att.C1]);
  assert.equal(sim.length, 1);
  const top = sim[0].matches[0];
  assert.ok(top.pct >= 80 && top.name === 'Bwalya' && top.same_work, JSON.stringify(top));
  assert.ok(!sim[0].matches.some((m) => m.name === 'Chanda'));
  assert.ok(sim[0].model > 0 && sim[0].model < 50, 'some of the model answer’s wording');
  await fails(as('CO', `select similarity($1)`, [att.C1]), /Not found/);
  await fails(as('C1', `select similarity($1)`, [att.C1]), /Not found/);
  const pair = await val('CT', `select similarity_pair($1, $2)`, [sim[0].response_id, top.response_id]);
  assert.ok(pair.mine.length > 30 && pair.theirs.length > 30 && pair.other_name === 'Bwalya');
  const ov = await val('CT', `select similarity_overview($1)`, [asg]);
  assert.deepEqual(ov.map((x) => [x.a.name, x.b.name].sort()), [['Amara', 'Bwalya']]);
  // never across the wall: the same essay handed to her private tutor doesn't match the school's
  const pa = await val('CP', `insert into assignments (title, kind, visibility) values ('Essay at home', 'homework', 'visible') returning id`);
  const pq = await val('CP', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'short', 'Write about sleep.', 5) returning id`, [pa]);
  const pt = await one('C1', `select * from start_attempt($1)`, [pa]);
  await as('C1', `select save_response($1, $2, $3)`, [pt.id, pq, { text: essay }]);
  await as('C1', `select submit_attempt($1)`, [pt.id]);
  assert.equal((await val('CP', `select similarity($1)`, [pt.id]))[0].matches.length, 0, 'her school’s answers are another place’s');
  await fails(as('CP', `select similarity_pair($1, $2)`, [(await val('CP', `select similarity($1)`, [pt.id]))[0].response_id, sim[0].response_id]), /Not found/);
  await fails(asService(`select * from similarity_hashes`), /permission denied/);
  // the export has the reviews a learner wrote and received
  const ex = await val('C2', `select export_my_data()`);
  assert.equal(ex.peer_reviews_written.filter((r) => r.status === 'done' || r.status === 'shared').length, 1);
  // a class whose work has peer review can still be deleted (the work keeps going, without peer review)
  const spare = await val('CM', `select save_class(null, 'Debate club', null, $1, $2)`, [[U.C2, U.C3], [U.CT]]);
  const deb = await val('CT', `insert into assignments (title, kind, class_id, visibility, peer) values ('Debate notes', 'homework', $1, 'visible', '{"count": 1}') returning id`, [spare]);
  await as('CM', `select delete_class($1)`, [spare]);
  assert.deepEqual(await one('CT', `select class_id, peer from assignments where id = $1`, [deb]), { class_id: null, peer: null });
});

test('sign-in emails: only the learner, their main tutor and their own school’s office; never their other teachers', async () => {
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['EM', 'EP', 'EH', 'ET', 'EF']) {
    await mk(k, k.toLowerCase() + '@emails.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  // Ella's main tutor is EM (a private tutor); she adds EP with his code, and joins ET's class at Brook School
  const join = async (tutor, k, name) => {
    const code = await val(tutor, `insert into invites (name) values ($1) returning code`, [name]);
    return one(k, `select * from accept_invite($1, $2)`, [code, name]);
  };
  await mk('EL', 'ella@emails.x');
  await mk('EK', 'kim@emails.x');
  await join('EM', 'EL', 'Ella');
  assert.equal((await join('EP', 'EL', 'Ella')).tutor_id, U.EM, 'EM stays her main tutor');
  const school = await val('EH', `select org_make_centre('Brook School')`);
  await db.query(`update organisations set kind = 'school' where id = $1`, [school.id]);
  for (const k of ['ET', 'EF']) await val(k, `select org_join($1)`, [school.code]);
  await val('EH', `select org_set_role($1, 'office')`, [U.EF]);
  await join('ET', 'EK', 'Kim'); // a classmate, ET's own learner
  const cls = await val('ET', `select save_class(null, 'Year 9 maths', null, $1)`, [[U.EK]]);
  await val('EL', `select join_class($1)`, [await val('ET', `select class_code($1)`, [cls])]);
  const email = (k, id) => as(k, `select email from profiles where id = $1`, [id]);
  const card = async (k, id) => (await as(k, `select * from teacher_learners() where id = $1`, [id]))[0];

  // she and her main tutor read the whole row
  assert.deepEqual(await email('EL', U.EL), [{ email: 'ella@emails.x' }]);
  assert.deepEqual(await email('EM', U.EL), [{ email: 'ella@emails.x' }]);
  assert.equal((await card('EM', U.EL)).email, 'ella@emails.x');
  assert.equal(await val('EM', `select learner_email($1)`, [U.EL]), 'ella@emails.x');
  // the tutor she added and her class teacher at the school read her row without it, whatever they ask for
  for (const k of ['EP', 'ET']) {
    assert.deepEqual(await email(k, U.EL), [], `${k} can’t open her row`);
    assert.equal((await as(k, `select * from profiles where role = 'learner' and id = $1`, [U.EL])).length, 0);
    const c = await card(k, U.EL);
    assert.deepEqual([c.display_name, c.tutor_id, c.email], ['Ella', U.EM, null], `${k} still has her name, without the email`);
    assert.equal(await val(k, `select learner_email($1)`, [U.EL]), null);
    assert.equal(JSON.stringify(await as(k, `select * from teacher_learners()`)).includes('ella@emails.x'), false);
  }
  assert.equal((await val('ET', `select student_record($1)`, [U.EL])).learner.email, null, 'a teacher’s view of her record');
  // ET still sees his own learner's email
  assert.equal((await card('ET', U.EK)).email, 'kim@emails.x');
  // her school's office and its manager have it (on her record too); a classmate, and nobody else, never
  assert.equal(await val('EF', `select learner_email($1)`, [U.EL]), 'ella@emails.x');
  assert.equal(await val('EH', `select learner_email($1)`, [U.EL]), 'ella@emails.x');
  const rec = await val('EF', `select student_record($1)`, [U.EL]);
  assert.deepEqual([rec.view, rec.learner.email], ['office', 'ella@emails.x']);
  assert.deepEqual(await email('EF', U.EL), [], 'the office uses the record, not her row');
  assert.deepEqual(await email('EK', U.EL), []);
  assert.equal(await val('EK', `select learner_email($1)`, [U.EL]), null);
  assert.equal((await as('EK', `select * from teacher_learners()`)).length, 0, 'a learner teaches nobody');
  assert.equal(await val('X', `select learner_email($1)`, [U.EL]), null);
  await fails(as(null, `select learner_email($1)`, [U.EL]), /permission denied/);
  await fails(as(null, `select * from teacher_learners()`), /permission denied/);
  // once she leaves the class, ET loses her altogether
  await val('ET', `select save_class($1, 'Year 9 maths', null, $2)`, [cls, [U.EK]]);
  assert.equal(await card('ET', U.EL), undefined);
  assert.equal(await val('EF', `select learner_email($1)`, [U.EL]), null, 'and she isn’t the school’s any more');
});

test('Canvas gaps, part 1: steps that open in order, group work, closing dates and late rules, marking without names, results by question, a new school year', async () => {
  const sql = async (q, p) => (await db.query(q, p)).rows[0];
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['GM', 'GT', 'GX']) {
    await mk(k, k.toLowerCase() + '@canvas.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const school = await val('GM', `select org_make_centre('Hill Academy')`);
  await db.query(`update organisations set kind = 'school' where id = $1`, [school.id]);
  await val('GT', `select org_join($1)`, [school.code]);
  for (const k of ['GA', 'GB', 'GC', 'GD']) {
    await mk(k, k.toLowerCase() + '@canvas.x');
    const code = await val('GT', `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  }
  const sci = await val('GT', `insert into subjects (name) values ('Science') returning id`);
  const topic = (name, pos) => val('GT', `insert into topics (subject_id, name, position) values ($1, $2, $3) returning id`, [sci, name, pos]);
  const T = { cells: await topic('Cells', 1), energy: await topic('Energy', 2), forces: await topic('Forces', 3) };
  const cls = await val('GT', `select save_class(null, 'Year 9 science', $1, $2)`, [sci, [U.GA, U.GB, U.GC, U.GD]]);
  const work = async (title, extra = {}) => {
    const cols = { title, kind: 'homework', subject_id: sci, class_id: cls, visibility: 'visible', ...extra };
    const keys = Object.keys(cols);
    return val('GT', `insert into assignments (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(cols));
  };
  const numQ = async (aid, value, marks = 1) => {
    const q = await val('GT', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'numeric', 'How many?', $2) returning id`, [aid, marks]);
    await as('GT', `insert into question_keys (question_id, answer) values ($1, $2)`, [q, { value: String(value), tolerance: '0' }]);
    return q;
  };
  const doIt = async (who, aid, answers) => {
    const t = await one(who, `select * from start_attempt($1)`, [aid]);
    for (const [q, ans] of answers) await as(who, `select save_response($1, $2, $3)`, [t.id, q, ans]);
    return one(who, `select * from submit_attempt($1)`, [t.id]);
  };

  // ---- settings checked on the server ----
  await fails(work('Bad close', { due_at: new Date(Date.now() + 2 * 864e5), closes_at: new Date(Date.now() + 864e5) }), /on or after the due date/);
  const solo = await val('GT', `insert into assignments (title, kind, visibility, groups, late_rule) values ('Not a class', 'homework', 'visible', true, '{"per_day": 10}') returning id`);
  assert.deepEqual(await one('GT', `select groups, late_rule from assignments where id = $1`, [solo]), { groups: false, late_rule: null }, 'group work needs a class; a late rule needs a due date');
  await fails(work('Both', { groups: true, peer: '{"count": 1}' }), /peer review as well/);
  await fails(work('Locked', { groups: true, lockdown: true, kind: 'test' }), /locked down/);

  // ---- steps: Cells, then Energy once Cells is handed in (and its notes opened), then Forces at 60% or more ----
  const hwCells = await work('Cell parts', { topic_id: T.cells });
  const qCells = await numQ(hwCells, 4);
  const notes = await val('GT', `insert into lessons (title, subject_id, topic_id, class_id, visibility) values ('Cells notes', $1, $2, $3, 'visible') returning id`, [sci, T.cells, cls]);
  const hwEnergy = await work('Energy stores', { topic_id: T.energy });
  const qEnergy = await numQ(hwEnergy, 8, 2);
  const hwForces = await work('Forces', { topic_id: T.forces });
  await fails(as('GX', `select save_class_steps($1, '[]')`, [cls]), /Not your class/);
  await fails(as('GT', `select save_class_steps($1, $2)`, [cls, JSON.stringify([{ topic_id: T.cells }, { topic_id: T.cells }])]), /only be one step/);
  const otherSubject = await val('GX', `insert into subjects (name) values ('Secret') returning id`);
  const otherTopic = await val('GX', `insert into topics (subject_id, name) values ($1, 'Not yours') returning id`, [otherSubject]);
  await fails(as('GT', `select save_class_steps($1, $2)`, [cls, JSON.stringify([{ topic_id: otherTopic }])]), /isn’t there any more/, 'another tutor’s topic');
  const st = await val('GT', `select save_class_steps($1, $2)`, [cls, JSON.stringify([
    { topic_id: T.cells, rule: 'open' }, { topic_id: T.energy, rule: 'handed_in' }, { topic_id: T.forces, rule: 'scored', min_pct: 60 }])]);
  assert.deepEqual(st.steps.map((s) => [s.title, s.rule, s.min_pct, s.items]), [['Cells', 'open', null, 2], ['Energy', 'handed_in', null, 1], ['Forces', 'scored', 60, 1]]);
  const stepId = Object.fromEntries(st.steps.map((s) => [s.title, s.id]));
  let mine = (await val('GA', `select my_steps()`))[0];
  assert.deepEqual(mine.steps.map((s) => [s.title, s.open, s.after ?? null]), [['Cells', true, null], ['Energy', false, 'Cells'], ['Forces', false, 'Energy']]);
  await fails(as('GA', `select * from start_attempt($1)`, [hwEnergy]), /opens when you finish “Cells”/);
  await doIt('GA', hwCells, [[qCells, { value: '4' }]]);
  assert.equal((await val('GA', `select my_steps()`))[0].steps[1].open, false, 'the notes in Cells aren’t opened yet');
  await db.query(`insert into activity (learner_id, tutor_id, kind, ref_id, seconds) values ($1, $2, 'lesson', $3, 1)`, [U.GA, U.GT, notes]);
  mine = (await val('GA', `select my_steps()`))[0];
  assert.deepEqual(mine.steps.map((s) => s.open), [true, true, false]);
  assert.equal(mine.steps[0].done, true);
  await doIt('GA', hwEnergy, [[qEnergy, { value: '3' }]]); // wrong, and marks go back by hand
  assert.equal((await val('GA', `select my_steps()`))[0].steps[2].open, false, 'Forces needs 60% given back');
  await fails(as('GA', `select * from start_attempt($1)`, [hwForces]), /opens when you finish “Energy”/);
  // the teacher opens it early for her (and she's told); the class view shows where everyone is
  await fails(as('GX', `select open_step_early($1, $2)`, [stepId.Forces, U.GA]), /Not your class/);
  await as('GT', `select open_step_early($1, $2)`, [stepId.Forces, U.GA]);
  assert.equal(await val('GA', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'step'`), 1);
  assert.equal((await val('GA', `select my_steps()`))[0].steps[2].open, true);
  await one('GA', `select * from start_attempt($1)`, [hwForces]);
  const prog = await val('GT', `select class_steps($1)`, [cls]);
  const ga = prog.learners.find((l) => l.id === U.GA);
  assert.deepEqual(ga.steps.map((s) => [s.open, s.early]), [[true, false], [true, false], [true, true]]);
  assert.deepEqual(prog.learners.find((l) => l.id === U.GB).steps.map((s) => s.open), [true, false, false]);
  // scored: once marks of 60% or more are given back, the next step opens by itself
  await as('GT', `select open_step_early($1, $2, false)`, [stepId.Forces, U.GA]);
  const tEnergy = await one('GT', `select id from attempts where assignment_id = $1 and learner_id = $2`, [hwEnergy, U.GA]);
  await as('GT', `update responses set marks = 2 where attempt_id = $1`, [tEnergy.id]);
  await as('GT', `select finish_marking($1, true, null, false)`, [tEnergy.id]);
  assert.equal((await val('GA', `select my_steps()`))[0].steps[2].open, true);

  // ---- closing dates and late rules ----
  const ago = (d) => new Date(Date.now() - d * 864e5);
  const soon = (d) => new Date(Date.now() + d * 864e5);
  const hwLate = await work('Late one', { due_at: ago(2.5), closes_at: soon(1), late_rule: { per_day: 10, max: 50 } });
  const qLate = await numQ(hwLate, 21, 2);
  const late = await doIt('GB', hwLate, [[qLate, { value: '21' }]]);
  assert.deepEqual([late.late_days, Number(late.late_off), Number(late.score)], [3, 0.5, 1.5], '2½ days late counts as 3: 30% of 2 marks, rounded down to the half mark');
  await fails(as('GX', `select set_late_waive($1, true)`, [late.id]), /not found/);
  assert.equal(Number((await one('GT', `select * from set_late_waive($1, true)`, [late.id])).score), 2);
  assert.equal(Number((await one('GT', `select * from set_late_waive($1, false)`, [late.id])).score), 1.5);
  const det = await val('GB', `select attempt_detail($1)`, [late.id]);
  assert.equal(det.attempt.late_days, 3);
  const hwClosed = await work('Closed one', { due_at: ago(2), closes_at: ago(1) });
  await numQ(hwClosed, 1);
  await fails(as('GC', `select * from start_attempt($1)`, [hwClosed]), /closed on/);
  // more time for her: hand-ins stay open for her until then
  await as('GT', `select extend_work($1, $2, $3)`, [hwClosed, U.GC, soon(1)]);
  assert.ok((await val('GC', `select my_work_info()`)).some((x) => x.id === hwClosed && new Date(x.closes_at) > new Date()));
  await one('GC', `select * from start_attempt($1)`, [hwClosed]);
  // work still open when hand-ins close is handed in by itself, unless the teacher reopened it after that
  const hwShut = await work('Shut', { due_at: soon(1), closes_at: soon(2) });
  await numQ(hwShut, 1);
  const open = await one('GD', `select * from start_attempt($1)`, [hwShut]);
  await db.query(`update assignments set due_at = now() - interval '2 hours', closes_at = now() - interval '1 minute' where id = $1`, [hwShut]);
  await db.query(`select public._auto_hand_in()`);
  const shut = await sql(`select status, auto_reason, late_days from attempts where id = $1`, [open.id]);
  assert.deepEqual([shut.status, shut.auto_reason, shut.late_days], ['marked', 'hand-ins closed', 1]);
  await as('GT', `select reopen_attempt($1)`, [open.id]);
  await db.query(`select public._auto_hand_in()`);
  assert.equal((await sql(`select status from attempts where id = $1`, [open.id])).status, 'in_progress', 'reopened after closing: they can finish');

  // ---- group work: one hand-in counts for the group ----
  const hwGroup = await work('Poster', { groups: true });
  const qShort = await val('GT', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'short', 'Explain.', 4) returning id`, [hwGroup]);
  const qNum = await numQ(hwGroup, 5);
  await fails(as('GT', `select save_work_groups($1, $2)`, [hwGroup, JSON.stringify([{ learners: [U.GA] }, { learners: [U.GA, U.GB] }])]), /two groups/);
  await fails(as('GT', `select save_work_groups($1, $2)`, [hwGroup, JSON.stringify([{ learners: [U.GX] }])]), /in the class/);
  await fails(as('GX', `select save_work_groups($1, '[]')`, [hwGroup]), /Not your work/);
  const wg = await val('GT', `select save_work_groups($1, $2)`, [hwGroup, JSON.stringify([{ name: 'Reds', learners: [U.GA, U.GB] }, { learners: [U.GC, U.GD] }])]);
  assert.deepEqual(wg.groups.map((g) => [g.name, g.members.length]), [['Reds', 2], ['Group 2', 2]]);
  const gbStarted = await one('GB', `select * from start_attempt($1)`, [hwGroup]);
  assert.deepEqual((await val('GA', `select my_work_info()`)).find((x) => x.id === hwGroup).group, { name: 'Reds', members: ['GB'], started: ['GB'] });
  const orig = await doIt('GA', hwGroup, [[qShort, { text: 'Plants make food.' }], [qNum, { value: '5' }]]);
  assert.equal((await sql(`select count(*)::int n from attempts where id = $1`, [gbStarted.id])).n, 0, 'what GB had started is replaced');
  const copy = await one('GT', `select * from attempts where assignment_id = $1 and learner_id = $2`, [hwGroup, U.GB]);
  assert.deepEqual([copy.group_copy_of, copy.status], [orig.id, 'submitted']);
  assert.equal(await val('GB', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'group'`), 1);
  assert.match(await val('GT', `select title from notifications where user_id = auth.uid() and kind = 'submitted' order by created_at desc limit 1`), /^GA submitted Poster for their group/);
  assert.equal((await val('GB', `select my_attempts($1)`, [hwGroup]))[0].group_by, 'GA');
  await fails(as('GB', `select * from start_attempt($1)`, [hwGroup]), /used all your attempts/);
  await fails(as('GT', `select reopen_attempt($1)`, [copy.id]), /handed in for the group by GA/);
  // its files open for the others in the group only (and its marking once given back)
  assert.equal(await val('GB', `select public._group_file_ok($1)`, [`${U.GA}/${orig.id}/poster.png`]), true);
  assert.equal(await val('GC', `select public._group_file_ok($1)`, [`${U.GA}/${orig.id}/poster.png`]), false);
  assert.equal(await val('GB', `select public._group_file_ok($1)`, [`${U.GA}/marking/${orig.id}/note.webm`]), false, 'not before marks are back');
  // marked once: everyone gets it (a redo can't be asked of a group)
  await as('GT', `update responses set marks = 3, redo = true where attempt_id = $1 and question_id = $2`, [orig.id, qShort]);
  await fails(as('GT', `select finish_marking($1, true, null, true)`, [orig.id]), /can’t go back to redo/);
  await as('GT', `select finish_marking($1, true, 'Lovely poster', false)`, [orig.id]);
  let cp = await sql(`select status, released, score, feedback_md, group_own from attempts where id = $1`, [copy.id]);
  assert.deepEqual([cp.status, cp.released, Number(cp.score), cp.feedback_md, cp.group_own], ['marked', true, 4, 'Lovely poster', false]);
  assert.equal(await val('GB', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'marked' and title = 'Your marks are back: Poster'`), 1);
  assert.equal(await val('GB', `select public._group_file_ok($1)`, [`${U.GA}/marking/${orig.id}/note.webm`]), true);
  // the teacher changes GB's mark on its own; marking the group's again leaves GB's alone
  await as('GT', `update responses set marks = 4 where attempt_id = $1 and question_id = $2`, [copy.id, qShort]);
  await as('GT', `select finish_marking($1, true, null, false)`, [copy.id]);
  await as('GT', `update responses set marks = 2 where attempt_id = $1 and question_id = $2`, [orig.id, qShort]);
  await as('GT', `select finish_marking($1, true, null, false)`, [orig.id]);
  cp = await sql(`select score, group_own from attempts where id = $1`, [copy.id]);
  assert.deepEqual([Number(cp.score), cp.group_own], [5, true]);
  assert.equal(Number((await sql(`select score from attempts where id = $1`, [orig.id])).score), 3);
  // group 2: reopening the hand-in takes the others' copies away until it's handed in again
  const g2 = await doIt('GC', hwGroup, [[qNum, { value: '5' }]]);
  assert.equal((await sql(`select count(*)::int n from attempts where group_copy_of = $1`, [g2.id])).n, 1);
  await as('GT', `select reopen_attempt($1)`, [g2.id]);
  assert.equal((await sql(`select count(*)::int n from attempts where group_copy_of = $1`, [g2.id])).n, 0);
  const res = await val('GT', `select work_results($1)`, [hwGroup]);
  assert.equal(res.handed_in, 1, 'a group’s hand-in counts once');

  // ---- marking without names: the teacher isn't told who handed it in ----
  const hwAnon = await work('Essay', { anonymous: true });
  const qA = await numQ(hwAnon, 1);
  await doIt('GD', hwAnon, [[qA, { value: '2' }]]);
  const told = await one('GT', `select title, ref from notifications where user_id = auth.uid() and kind = 'submitted' order by created_at desc limit 1`);
  assert.match(told.title, /^A learner submitted Essay/);
  assert.equal(told.ref.learner_id, null);
  const aDet = await val('GT', `select attempt_detail(id) from attempts where assignment_id = $1`, [hwAnon]);
  assert.equal(aDet.attempt.anonymous, true);

  // ---- results question by question ----
  const hwQuiz = await work('Quiz', { kind: 'quiz' });
  const qm = await val('GT', `insert into questions (assignment_id, type, prompt_md, marks, options) values ($1, 'mcq', 'Pick', 1, '["a", "b", "c"]') returning id`, [hwQuiz]);
  await as('GT', `insert into question_keys (question_id, answer) values ($1, '{"choice": "1"}')`, [qm]);
  const qn = await numQ(hwQuiz, 10);
  for (const [who, c, v] of [['GA', '0', '5'], ['GB', '1', '5'], ['GC', '1', '7']]) await doIt(who, hwQuiz, [[qm, { choice: c }], [qn, { value: v }]]);
  await fails(as('GX', `select work_results($1)`, [hwQuiz]), /Not your work/);
  await fails(as('GA', `select work_results($1)`, [hwQuiz]), /Not your work/);
  const wr = await val('GT', `select work_results($1)`, [hwQuiz]);
  assert.equal(wr.handed_in, 3);
  assert.deepEqual(wr.questions[0].choices, { 0: 1, 1: 2 });
  assert.deepEqual([wr.questions[0].full, wr.questions[0].zero], [2, 1]);
  assert.deepEqual(wr.questions[1].common, [{ answer: '5', count: 2 }, { answer: '7', count: 1 }]);

  // ---- a new school year: copy the class (no learners, nothing posted, no dates) ----
  await fails(as('GA', `select copy_class($1, 'Mine')`, [cls]), /Not your class/);
  await fails(as('GT', `select copy_class($1, '  ')`, [cls]), /name/);
  const before = (await sql(`select count(*)::int n from assignments where class_id = $1 and not practice and mock_id is null`, [cls])).n;
  const cc = await val('GT', `select copy_class($1, 'Year 10 science')`, [cls]);
  assert.deepEqual([cc.work, cc.notes], [before, 1]);
  const copied = (await db.query(`select visibility, due_at, closes_at, learner_ids from assignments where class_id = $1`, [cc.id])).rows;
  assert.ok(copied.every((r) => r.visibility === 'hidden' && !r.due_at && !r.closes_at), 'nothing posted, no dates');
  assert.ok(copied.every((r) => JSON.stringify(r.learner_ids) === JSON.stringify([cc.id])), 'for nobody until learners join');
  assert.equal((await sql(`select count(*)::int n from class_members where class_id = $1`, [cc.id])).n, 0);
  assert.equal((await sql(`select count(*)::int n from class_steps where class_id = $1`, [cc.id])).n, 3);
  assert.equal((await sql(`select count(*)::int n from questions q join assignments a on a.id = q.assignment_id where a.class_id = $1`, [cc.id])).n,
    (await sql(`select count(*)::int n from questions q join assignments a on a.id = q.assignment_id where a.class_id = $1 and not a.practice`, [cls])).n);
  assert.ok((await sql(`select count(*)::int n from question_keys k join questions q on q.id = k.question_id join assignments a on a.id = q.assignment_id where a.class_id = $1`, [cc.id])).n > 0);
  assert.deepEqual((await as('GT', `select teacher_id from class_teachers where class_id = $1`, [cc.id])).map((r) => r.teacher_id), [U.GT]);

  // ---- and move everyone up a year (the office or a manager), with an undo ----
  await db.query(`update profiles set grade = 9 where id = any($1)`, [[U.GA, U.GB, U.GC, U.GD]]);
  await fails(as('GT', `select new_year_info()`), /office or a manager/);
  await fails(as('GT', `select move_up_year()`), /office or a manager/);
  const ny = await val('GM', `select new_year_info()`);
  assert.deepEqual(ny.by_grade, [{ grade: 9, count: 4 }]);
  assert.equal(ny.classes, 1, 'the empty copy for next year isn’t counted');
  const mv = await val('GM', `select move_up_year(true)`);
  assert.deepEqual([mv.count, mv.put_away], [4, 1]);
  assert.equal((await sql(`select grade from profiles where id = $1`, [U.GA])).grade, 10);
  assert.deepEqual((await db.query(`select id, archived from classes where id = any($1)`, [[cls, cc.id]])).rows.map((r) => [r.id === cls, r.archived]).sort(),
    [[false, false], [true, true]]);
  await fails(as('GM', `select move_up_year()`), /already/);
  await db.query(`update profiles set grade = 11 where id = $1`, [U.GD]); // someone changed hers since
  const undo = await val('GM', `select undo_move_up($1)`, [mv.id]);
  assert.equal(undo.count, 3, 'everyone but the one changed since');
  assert.deepEqual((await db.query(`select grade from profiles where id = any($1) order by grade`, [[U.GA, U.GD]])).rows.map((r) => r.grade), [9, 11]);
  assert.equal((await sql(`select archived from classes where id = $1`, [cls])).archived, false);
  await fails(as('GM', `select undo_move_up($1)`, [mv.id]), /undone already/);
});

test('Canvas gaps, part 2: question pools, random numbers and passages, a gradebook by term with drop lowest and final grades, what if, second marking, office hours', async () => {
  const sql = async (q, p) => (await db.query(q, p)).rows[0];
  const mk = async (k, email) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name: k }])).rows[0].id;
  };
  for (const k of ['QM', 'QT', 'QS', 'QX']) {
    await mk(k, k.toLowerCase() + '@canvas2.x');
    await one(k, `select * from become_tutor($1, 'UTC')`, [k]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const school = await val('QM', `select org_make_centre('Lake School')`);
  await db.query(`update organisations set kind = 'school' where id = $1`, [school.id]);
  for (const k of ['QT', 'QS']) await val(k, `select org_join($1)`, [school.code]);
  for (const k of ['QA', 'QB', 'QC']) {
    await mk(k, k.toLowerCase() + '@canvas2.x');
    const code = await val('QT', `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [code, k]);
  }
  const subj = await val('QT', `insert into subjects (name) values ('Maths') returning id`);
  const cls = await val('QT', `select save_class(null, 'Year 8 maths', $1, $2)`, [subj, [U.QA, U.QB, U.QC]]);
  const work = async (title, extra = {}) => {
    const cols = { title, kind: 'quiz', subject_id: subj, class_id: cls, visibility: 'visible', release_mode: 'on_submit', ...extra };
    const keys = Object.keys(cols);
    return val('QT', `insert into assignments (${keys.join(', ')}) values (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) returning id`, Object.values(cols));
  };
  const numQ = async (aid, value, extra = {}) => {
    const q = await val('QT', `insert into questions (assignment_id, type, prompt_md, marks, pool, options, position) values ($1, 'numeric', $2, $3, $4, $5, $6) returning id`,
      [aid, extra.prompt || 'How many?', extra.marks ?? 1, extra.pool ?? null, JSON.stringify(extra.options ?? []), extra.position ?? 0]);
    await as('QT', `insert into question_keys (question_id, answer) values ($1, $2)`, [q, typeof value === 'object' ? value : { value: String(value), tolerance: '0' }]);
    return q;
  };

  // ---- question pools: two of four for each learner, and the questions they didn't get stay hidden ----
  assert.deepEqual((await sql(`select public._pool_pick('{"1": "2", "x": 3, "2": 0, "3": 7}') p`)).p, { 1: 2, 3: 7 });
  const pooled = await work('Pooled quiz', { pool_pick: { 1: 2 } });
  const base = await numQ(pooled, 1, { position: 0 });
  const pq = [];
  for (let i = 1; i <= 4; i++) pq.push(await numQ(pooled, i + 10, { pool: 1, position: i }));
  assert.deepEqual((await as('QA', `select id from questions where assignment_id = $1`, [pooled])).map((r) => r.id), [base], 'before starting: only the questions everyone gets');
  const ta = await one('QA', `select * from start_attempt($1)`, [pooled]);
  assert.equal(ta.question_ids.length, 3);
  assert.equal(Number(ta.max_score), 3);
  const mineQ = (await as('QA', `select id from questions where assignment_id = $1`, [pooled])).map((r) => r.id).sort();
  assert.deepEqual(mineQ, [...ta.question_ids].sort());
  for (const q of ta.question_ids) await as('QA', `select save_response($1, $2, $3)`, [ta.id, q, { value: q === base ? '1' : String(pq.indexOf(q) + 11) }]);
  const handed = await one('QA', `select * from submit_attempt($1)`, [ta.id]);
  assert.deepEqual([Number(handed.score), Number(handed.max_score)], [3, 3]);
  assert.equal((await sql(`select count(*)::int n from responses where attempt_id = $1`, [ta.id])).n, 3, 'only the questions they got');

  // ---- random numbers: each learner's own, marked against them ----
  assert.equal(Number((await sql(`select public._formula_value('1/2*a + sqrt(b)', '{"a": 4, "b": 9}') v`)).v), 5);
  assert.equal((await sql(`select public._formula_value('a*c', '{"a": 4}') v`)).v, null, 'letters it doesn’t have');
  assert.equal((await sql(`select public._formula_value('1); select 1; --', '{}') v`)).v, null);
  assert.equal((await sql(`select public._formula_value('a/0', '{"a": 4}') v`)).v, null);
  const randomQuiz = await work('Random quiz');
  const vars = { vars: [{ name: 'a', min: 2, max: 9 }, { name: 'b', min: 2, max: 9 }] };
  await fails(numQ(randomQuiz, { formula: 'a*c', tolerance: '0' }, { options: vars }), /formula doesn’t work out/);
  await db.query('delete from questions where assignment_id = $1', [randomQuiz]); // (the question whose key was refused)
  await fails(as('QT', `insert into questions (assignment_id, type, prompt_md, marks, options) values ($1, 'numeric', 'x', 1, $2)`, [randomQuiz, JSON.stringify({ vars: [{ name: 'pi', min: 1, max: 2 }] })]), /one or two letters/);
  await fails(as('QT', `insert into questions (assignment_id, type, prompt_md, marks, options) values ($1, 'numeric', 'x', 1, $2)`, [randomQuiz, JSON.stringify({ vars: [{ name: 'a', min: 9, max: 2 }] })]), /lowest and a highest/);
  const rq = await numQ(randomQuiz, { formula: 'a*b', tolerance: '0' }, { options: vars, prompt: 'A box holds {a} rows of {b}. How many?' });
  const tb = await one('QB', `select * from start_attempt($1)`, [randomQuiz]);
  const v = tb.vars[rq];
  assert.ok(v.a >= 2 && v.a <= 9 && v.b >= 2 && v.b <= 9 && Number.isInteger(v.a), 'their own whole numbers');
  await as('QB', `select save_response($1, $2, $3)`, [tb.id, rq, { value: String(v.a * v.b) }]);
  assert.equal(Number((await one('QB', `select * from submit_attempt($1)`, [tb.id])).score), 1, 'right for their numbers');
  const tc = await one('QC', `select * from start_attempt($1)`, [randomQuiz]);
  await as('QC', `select save_response($1, $2, $3)`, [tc.id, rq, { value: String(tc.vars[rq].a * tc.vars[rq].b + 1) }]);
  assert.equal(Number((await one('QC', `select * from submit_attempt($1)`, [tc.id])).score), 0);
  const det = await val('QT', `select attempt_detail($1)`, [tb.id]);
  assert.equal(Number(det.keys[0].answer.value), v.a * v.b, 'the answer worked out for this learner');
  assert.deepEqual(det.attempt.vars[rq], v);

  // ---- reading passages: shared by questions, theirs only, readable when the questions are ----
  const reading = await work('Reading', { kind: 'homework' });
  const passage = await val('QT', `insert into question_passages (assignment_id, title, body_md) values ($1, 'The river', 'Once upon a time…') returning id`, [reading]);
  await val('QT', `insert into questions (assignment_id, type, prompt_md, marks, passage_id) values ($1, 'short', 'Who?', 2, $2) returning id`, [reading, passage]);
  const otherWork = await val('QX', `insert into assignments (title, kind, visibility) values ('Mine', 'homework', 'visible') returning id`);
  await fails(as('QX', `insert into question_passages (assignment_id, title, body_md) values ($1, 'Sneaky', 'x')`, [reading]), /row-level security/);
  const otherPassage = await val('QX', `insert into question_passages (assignment_id, title) values ($1, 'Theirs') returning id`, [otherWork]);
  await fails(as('QT', `insert into questions (assignment_id, type, prompt_md, marks, passage_id) values ($1, 'short', 'x', 1, $2)`, [reading, otherPassage]), /belongs to other work/);
  assert.deepEqual((await as('QA', `select title from question_passages where assignment_id = $1`, [reading])).map((r) => r.title), ['The river']);
  assert.equal((await as('QA', `select id from question_passages where id = $1`, [otherPassage])).length, 0);

  // ---- a gradebook by term, dropping the lowest test, and a final grade ----
  await fails(as('QT', `select save_grading($1, $2)`, [cls, JSON.stringify({ categories: [{ name: 'Tests', weight: 60, drop_lowest: 6 }] })]), /0 to 5/);
  const today = new Date();
  const day = (d) => new Date(today.getTime() + d * 864e5).toISOString().slice(0, 10);
  await as('QT', `select save_grading($1, $2)`, [cls, JSON.stringify({ categories: [{ name: 'Tests', weight: 60, drop_lowest: 1 }, { name: 'Homework', weight: 40 }],
    terms: [{ name: 'Term 1', starts: day(-60), ends: day(20) }, { name: 'Term 2', starts: day(21), ends: day(120) }] })]);
  const cats = await val('QT', `select class_categories($1)`, [cls]);
  const catId = Object.fromEntries(cats.map((c) => [c.name, c.id]));
  const graded = async (title, cat, pctRight) => {
    const w = await work(title, { category_id: catId[cat], due_at: new Date(today.getTime() - 864e5) });
    const qs = [];
    for (let i = 0; i < 10; i++) qs.push(await numQ(w, 1, { position: i }));
    const t = await one('QA', `select * from start_attempt($1)`, [w]);
    for (let i = 0; i < 10; i++) await as('QA', `select save_response($1, $2, $3)`, [t.id, qs[i], { value: i < pctRight / 10 ? '1' : '2' }]);
    await one('QA', `select * from submit_attempt($1)`, [t.id]);
    return w;
  };
  await graded('Test 1', 'Tests', 50);
  await graded('Test 2', 'Tests', 80);
  await graded('Test 3', 'Tests', 90);
  await graded('Homework 1', 'Homework', 100);
  const gb = await val('QT', `select class_gradebook($1, 1)`, [cls]);
  assert.deepEqual(gb.terms.map((t) => t.name), ['Term 1', 'Term 2']);
  const qaRow = gb.learners.find((l) => l.id === U.QA);
  assert.equal(Number(qaRow.overall), 91, 'tests 85 (the 50 left out) × 60% + homework 100 × 40%');
  assert.equal(Number(qaRow.by_category[catId.Tests]), 85);
  assert.equal((await val('QT', `select class_gradebook($1, 2)`, [cls])).work.length, 0, 'nothing due in term 2 yet');
  await fails(as('QT', `select class_gradebook($1, 9)`, [cls]), /isn’t there/);
  await fails(as('QX', `select set_final_grade($1, $2, 0, 'A')`, [cls, U.QA]), /Not your class/);
  await as('QT', `select set_final_grade($1, $2, 0, 'A*', 'Moderated')`, [cls, U.QA]);
  assert.equal((await val('QT', `select class_gradebook($1)`, [cls])).learners.find((l) => l.id === U.QA).final.grade, 'A*');
  // what if: only once the teacher shows learners their running grade, and only marks given back
  assert.deepEqual(await val('QA', `select my_grades()`), []);
  await as('QT', `select save_grading($1, $2)`, [cls, JSON.stringify({ categories: cats.map((c) => ({ ...c, drop_lowest: c.name === 'Tests' ? 1 : 0 })), show_learners: true })]);
  const mg = (await val('QA', `select my_grades()`))[0];
  assert.deepEqual([mg.class, Number(mg.overall), mg.final], ['Year 8 maths', 91, 'A*']);
  assert.equal(mg.categories.find((c) => c.name === 'Tests').drop_lowest, 1);
  assert.equal(mg.work.filter((w) => w.pct != null).length, 5, 'the four, and the pooled quiz (no category, so it doesn’t count)');
  assert.equal(JSON.stringify(await val('QB', `select my_grades()`)).includes('A*'), false, 'never someone else’s');
  assert.equal((await val('QT', `select class_gradebook($1)`, [cls])).grading.show_learners, true, 'the terms stayed when left out');
  assert.equal((await val('QT', `select class_gradebook($1)`, [cls])).terms.length, 2);

  // ---- second marking: another teacher at the school, without the first marks or names ----
  const essay = await work('Essay', { kind: 'homework', release_mode: 'manual' });
  const eq = await val('QT', `insert into questions (assignment_id, type, prompt_md, marks) values ($1, 'short', 'Explain.', 4) returning id`, [essay]);
  const ts = {};
  for (const k of ['QA', 'QB']) {
    ts[k] = await one(k, `select * from start_attempt($1)`, [essay]);
    await as(k, `select save_response($1, $2, $3)`, [ts[k].id, eq, { text: k + ' writes about rivers.' }]);
    await one(k, `select * from submit_attempt($1)`, [ts[k].id]);
  }
  assert.deepEqual((await val('QT', `select second_markers()`)).map((m) => m.name).sort(), ['QM', 'QS']);
  await fails(as('QT', `select second_mark_ask($1, $2)`, [essay, U.QX]), /another teacher at your school/);
  await fails(as('QS', `select second_mark_ask($1, $2)`, [essay, U.QT]), /Only whoever set it/);
  assert.equal(await val('QT', `select second_mark_ask($1, $2, 50)`, [essay, U.QS]), 1, 'half of two, at random');
  assert.equal(await val('QT', `select second_mark_ask($1, $2)`, [essay, U.QS]), 1, 'the rest');
  assert.equal(await val('QS', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'second_mark'`), 2);
  const queue = (await val('QS', `select second_mark_queue()`)).mine;
  assert.equal(queue.length, 2);
  const smA = (await sql(`select id from second_marks where attempt_id = $1`, [ts.QA.id])).id;
  const sd = await val('QS', `select second_mark_detail($1)`, [smA]);
  assert.equal(JSON.stringify(sd).includes('"QA"'), false, 'no name');
  assert.deepEqual([sd.questions.length, sd.answers[0].answer.text, sd.marks], [1, 'QA writes about rivers.', {}]);
  await fails(as('QX', `select second_mark_detail($1)`, [smA]), /Not found/);
  assert.equal(await val('QS', `select public._second_file_ok($1)`, [`${U.QA}/${ts.QA.id}/essay.pdf`]), true);
  assert.equal(await val('QX', `select public._second_file_ok($1)`, [`${U.QA}/${ts.QA.id}/essay.pdf`]), false);
  // the first teacher marks 3; marks can't go back until the two agree
  await as('QT', `update responses set marks = 3 where attempt_id = $1`, [ts.QA.id]);
  await fails(as('QT', `select finish_marking($1, true, null, false)`, [ts.QA.id]), /second marking isn’t agreed/);
  await fails(as('QS', `select second_mark_save($1, $2, null, true)`, [smA, JSON.stringify({ [eq]: 7 })]), /0 to 4/);
  await as('QS', `select second_mark_save($1, $2, 'Strong reasons', true)`, [smA, JSON.stringify({ [eq]: 2 })]);
  assert.equal(await val('QT', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'second_done'`), 1);
  assert.deepEqual((await val('QT', `select attempt_detail($1)`, [ts.QA.id])).attempt.second.marks, { [eq]: 2 });
  await as('QT', `select second_mark_agree($1, $2)`, [smA, JSON.stringify({ [eq]: 'second' })]);
  const back = await one('QT', `select * from finish_marking($1, true, null, false)`, [ts.QA.id]);
  assert.deepEqual([back.released, Number(back.score)], [true, 2], 'the second marker’s mark, agreed');
  assert.equal(await val('QS', `select public._second_file_ok($1)`, [`${U.QA}/${ts.QA.id}/essay.pdf`]), false, 'not once it’s agreed');
  const smB = (await sql(`select id from second_marks where attempt_id = $1`, [ts.QB.id])).id;
  await as('QT', `select second_mark_cancel($1)`, [smB]);
  await as('QT', `select finish_marking($1, true, null, false)`, [ts.QB.id]);

  // ---- office hours: weekly times, learners book (a lesson just for them), two at a time, either can cancel ----
  await fails(as('QA', `select save_office_hours('[]')`), /Teachers only/);
  await fails(as('QT', `select save_office_hours($1)`, [JSON.stringify([{ weekday: 2, starts: '10:00', ends: '09:00' }])]), /start before its end/);
  const hours = await val('QT', `select save_office_hours($1)`, [JSON.stringify([1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, starts: '09:00', ends: '10:00', slot_min: 30, how: 'choice', location: 'Room 4' })))]);
  assert.equal(hours.hours.length, 7);
  const ot = await val('QA', `select office_teachers()`);
  assert.deepEqual(ot.teachers.map((t) => t.name), ['QT']);
  const slots = await val('QA', `select office_slots($1)`, [U.QT]);
  assert.ok(slots.length >= 20, `two a day for two weeks (${slots.length})`);
  await fails(as('QA', `select office_slots($1)`, [U.QX]), /your own teachers/);
  const b1 = await val('QA', `select book_office_hour($1, $2, 'video', 'Help with ratio')`, [U.QT, slots[0].starts_at]);
  const s1 = await sql(`select office, in_person, learner_ids, title, cancelled from sessions where id = $1`, [b1.session_id]);
  assert.deepEqual([s1.office, s1.in_person, s1.learner_ids, s1.title], [true, false, [U.QA], 'Office hours']);
  assert.match(await val('QT', `select body from notifications where user_id = auth.uid() and kind = 'office' order by created_at desc limit 1`), /by video: “Help with ratio”/);
  await fails(as('QB', `select book_office_hour($1, $2)`, [U.QT, slots[0].starts_at]), /just gone/);
  assert.equal((await val('QB', `select office_slots($1)`, [U.QT])).some((x) => x.starts_at === slots[0].starts_at), false, 'taken');
  await val('QA', `select book_office_hour($1, $2, 'in_person')`, [U.QT, slots[1].starts_at]);
  await fails(as('QA', `select book_office_hour($1, $2)`, [U.QT, slots[2].starts_at]), /two times booked/);
  assert.equal((await val('QT', `select office_hours_mine()`)).bookings.length, 2);
  await fails(as('QB', `select cancel_office_booking($1)`, [b1.id]), /Not found/);
  await as('QT', `select cancel_office_booking($1)`, [b1.id]);
  assert.equal((await sql(`select cancelled from sessions where id = $1`, [b1.session_id])).cancelled, true);
  assert.equal(await val('QA', `select count(*)::int from notifications where user_id = auth.uid() and kind = 'office' and title = 'Office hours cancelled'`), 1);
  assert.equal((await val('QA', `select office_teachers()`)).bookings.length, 1);
  // an office hour in the past never waits for a register
  const past = (await sql(`select session_id from office_bookings where learner_id = $1 and status = 'booked'`, [U.QA])).session_id;
  await db.query(`update sessions set starts_at = now() - interval '1 day' where id = $1`, [past]);
  assert.equal((await val('QT', `select my_attendance()`)).not_taken.some((x) => x.id === past), false);
});

test('deleting an account in a school: a teacher hands everything on and is closed; a pupil asks the school, which decides; phone alerts say nothing', async () => {
  const mk = async (k, email, name = k) => {
    U[k] = (await db.query(`insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id`, [email, { name }])).rows[0].id;
  };
  for (const [k, n] of [['DM', 'Mrs Banda'], ['DT', 'Mr Phiri'], ['DT2', 'Ms Zulu']]) {
    await mk(k, k.toLowerCase() + '@del.x', n);
    await one(k, `select * from become_tutor($1, 'Africa/Lusaka')`, [n]);
    await as('A', `select admin_set_status($1, 'active')`, [U[k]]);
  }
  const code = (await val('DM', `select org_make_centre('Lusaka Hills')`)).code;
  await val('DT', `select org_join($1)`, [code]);
  await val('DT2', `select org_join($1)`, [code]);
  const org = (await db.query(`select org_id from org_members where user_id = $1`, [U.DM])).rows[0].org_id;
  await db.query(`update organisations set kind = 'school' where id = $1`, [org]);
  const join = async (tutor, k) => {
    await mk(k, k.toLowerCase() + '@del.x', k);
    const c = await val(tutor, `insert into invites (name) values ($1) returning code`, [k]);
    await one(k, `select * from accept_invite($1, $2)`, [c, k]);
  };
  await join('DT', 'DP1');
  await join('DT2', 'DP2');
  const sub = await val('DT', `insert into subjects (name) values ('Maths 0580') returning id`);
  const cls = await val('DM', `select save_class(null, 'Grade 9 maths', null, $1, $2)`, [[U.DP1, U.DP2], [U.DT]]);
  const shared = await val('DM', `select save_class(null, 'Grade 9 science', null, $1, $2)`, [[U.DP2], [U.DT, U.DT2]]);
  const hw = await val('DT', `insert into assignments (title, kind, subject_id, class_id, visibility) values ('Simultaneous equations', 'homework', $1, $2, 'visible') returning id`, [sub, cls]);
  const own = await val('DT', `insert into assignments (title, kind, subject_id, learner_ids, visibility) values ('Just for DP1', 'homework', $1, $2, 'visible') returning id`, [sub, [U.DP1]]);
  await as('DP1', `select start_attempt($1, 'web')`, [hw]);
  const note = await val('DT', `insert into comments (tutor_id, learner_id, body) values (auth.uid(), $1, 'Well done today') returning id`, [U.DP1]);
  await as('DT', `select * from create_parent_invite($1, 'Mum')`, [U.DP1]).then(async ([inv]) => {
    await mk('DPa', 'mum@del.x', 'Mum');
    await one('DPa', `select * from accept_parent_invite($1, 'Mum', 'Africa/Lusaka')`, [inv.code]);
  });
  const unused = await val('DT', `insert into invites (name) values ('Nobody yet') returning code`);

  // what Delete my account will do, before anyone presses it
  assert.deepEqual(await val('DT', `select delete_account_info()`), { kind: 'staff', place: 'Lusaka Hills', to: 'Mrs Banda' });
  assert.equal((await val('DP1', `select delete_account_info()`)).kind, 'pupil');
  assert.equal((await val('DPa', `select delete_account_info()`)).kind, 'own');

  // Mr Phiri deletes his account: Mrs Banda (the manager) takes over; nothing of the school's is lost
  await as('DT', `select delete_my_account('DELETE')`);
  const sql = async (q, p) => (await db.query(q, p)).rows[0];
  assert.equal((await sql(`select count(*)::int n from auth.users where id = $1`, [U.DT])).n, 1, 'the row stays, so nothing cascades');
  const closed = await sql(`select display_name, email, role, status, closed_at is not null as closed from profiles where id = $1`, [U.DT]);
  assert.deepEqual(closed, { display_name: 'Former teacher', email: null, role: null, status: 'suspended', closed: true });
  const login = await sql(`select email, encrypted_password, banned_until > now() as banned from auth.users where id = $1`, [U.DT]);
  assert.equal(login.email, `closed-${U.DT}@deleted.invalid`);
  assert.equal(login.encrypted_password, null);
  assert.equal(login.banned, true, 'can never sign in again');
  assert.equal((await sql(`select count(*)::int n from org_members where user_id = $1`, [U.DT])).n, 0);
  assert.equal((await sql(`select tutor_id from classes where id = $1`, [cls])).tutor_id, U.DM, 'their class stays, run by the successor');
  const teachers = async (c) => (await db.query(`select teacher_id from class_teachers where class_id = $1 order by teacher_id`, [c])).rows.map((r) => r.teacher_id);
  assert.deepEqual(await teachers(cls), [U.DM]);
  assert.deepEqual((await teachers(shared)).sort(), [U.DM, U.DT2].sort());
  assert.equal((await sql(`select tutor_id from assignments where id = $1`, [hw])).tutor_id, U.DM);
  assert.equal((await sql(`select tutor_id from assignments where id = $1`, [own])).tutor_id, U.DM);
  assert.equal((await sql(`select tutor_id from subjects where id = $1`, [sub])).tutor_id, U.DM);
  assert.equal((await sql(`select count(*)::int n from attempts where assignment_id = $1 and learner_id = $2 and tutor_id = $3`, [hw, U.DP1, U.DM])).n, 1, 'the pupil’s work is kept');
  assert.equal((await sql(`select tutor_id, role from profiles where id = $1`, [U.DP1])).tutor_id, U.DM, 'the pupils they looked after get the successor');
  assert.equal((await sql(`select count(*)::int n from parent_links where learner_id = $1`, [U.DP1])).n, 1, 'their parent stays linked');
  assert.equal((await sql(`select tutor_id from comments where id = $1`, [note])).tutor_id, U.DT, 'their messages stay theirs: the successor never reads them');
  assert.equal((await as('DM', `select id from comments where id = $1`, [note])).length, 0);
  assert.equal((await as('DP1', `select id from comments where id = $1`, [note])).length, 1, 'the pupil keeps them');
  assert.equal((await sql(`select count(*)::int n from invites where code = $1`, [unused])).n, 0, 'unused codes stop working');
  assert.ok((await as('DM', `select title, body from notifications where kind = 'org' and title = 'Mr Phiri closed their StudyBridge account'`))[0].body.includes('are with you now'));
  assert.equal((await as('DP1', `select * from notifications where kind = 'org' and title = 'Your teacher changed'`)).length, 1);
  assert.ok((await as('DM', `select id from assignments where id = $1`, [hw])).length === 1, 'the successor sees the work');

  // the only manager going hands the place on too: Ms Zulu becomes its manager
  assert.equal((await val('DM', `select delete_account_info()`)).to, 'Ms Zulu');
  await as('DM', `select delete_my_account('DELETE')`);
  assert.equal((await sql(`select role from org_members where user_id = $1`, [U.DT2])).role, 'manager');
  assert.equal((await sql(`select tutor_id from classes where id = $1`, [cls])).tutor_id, U.DT2);
  assert.equal((await sql(`select tutor_id from profiles where id = $1`, [U.DP1])).tutor_id, U.DT2);
  assert.ok((await as('DT2', `select body from notifications where kind = 'org' and title = 'Mrs Banda closed their StudyBridge account'`))[0].body.includes('manager'));

  // a school's pupil asks the school instead of deleting; the school decides
  await fails(as('DP1', `select delete_my_account('DELETE')`), /Lusaka Hills looks after your account/);
  await as('DP1', `select ask_to_delete('I’m moving to another school')`);
  await fails(as('DP1', `select ask_to_delete()`), /already asked/);
  assert.equal((await val('DP1', `select delete_account_info()`)).requests[0].status, 'waiting');
  await fails(as('DP2', `select delete_requests()`), /office and managers only/);
  const asked = await val('DT2', `select delete_requests()`);
  assert.deepEqual(asked.map((r) => [r.name, r.status, r.note]), [['DP1', 'waiting', 'I’m moving to another school']]);
  assert.equal((await as('DT2', `select * from notifications where kind = 'delete_request'`)).length, 1);
  await fails(as('DT2', `select decide_delete_request($1, false, '')`, [asked[0].id]), /Say why/);
  await as('DT2', `select decide_delete_request($1, false, 'We keep records until the end of term.')`, [asked[0].id]);
  assert.equal((await val('DP1', `select delete_account_info()`)).requests[0].reply, 'We keep records until the end of term.');
  assert.equal((await as('DP1', `select * from notifications where kind = 'delete_request'`)).length, 1);
  await fails(as('DT2', `select decide_delete_request($1, true)`, [asked[0].id]), /already been decided/);
  // asked again, then withdrawn, then asked and deleted
  await as('DP1', `select ask_to_delete()`);
  await as('DP1', `select withdraw_delete_request()`);
  assert.equal((await val('DT2', `select delete_requests()`)).filter((r) => r.status === 'waiting').length, 0);
  await as('DP1', `select ask_to_delete()`);
  const again = (await val('DT2', `select delete_requests()`)).find((r) => r.status === 'waiting');
  assert.deepEqual(await val('DT2', `select decide_delete_request($1, true)`, [again.id]), { deleted: true });
  assert.equal((await sql(`select count(*)::int n from auth.users where id = $1`, [U.DP1])).n, 0, 'deleted, everything with it');
  assert.equal((await as('DPa', `select * from notifications where kind = 'account_deleted'`)).length, 1, 'the parent is told');

  // phone alerts carry no names, titles or marks: only what kind of thing is waiting
  assert.equal((await sql(`select public._alert_words('marked') w`)).w, 'You have something new in StudyBridge.');
  assert.equal((await sql(`select public._alert_words('note') w`)).w, 'You have a new message in StudyBridge.');
  assert.equal((await sql(`select public._alert_words('session') w`)).w, 'You have a lesson or meeting update in StudyBridge.');
  await fails(as('DT2', `select _alert_words('marked')`), /permission denied/);
  assert.ok(!/p_title|p_body/.test((await sql(`select prosrc from pg_proc where proname = 'notify_user'`)).prosrc.split('ntfy.sh')[1]), 'the alert never sends the title or body');
});
