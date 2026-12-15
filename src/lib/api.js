// Everything the app asks the server, in one place.
import { sb, run, isOffline, sideClient, friendly } from './supabase.js';
import { asLearner, previewOpen } from './data.js';
import { switchToSession } from './accounts.js';
import { sendOrQueue } from './outbox.js';
import * as store from './store.js';
import { timezone, getServer, desktop } from './config.js';
import { parseOfficialPage, officialPage } from './exams.js';
import { buildQuestion } from './qkinds.js';

let me = null;
export const setMe = (p) => (me = p);
export const getMe = () => me;
const uid = () => me?.id;

const uuid = () => crypto.randomUUID();
const safeName = (n) => String(n || 'file').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, '-').slice(-80) || 'file';

// ---------------- account ----------------
export async function signUp(email, password, name) {
  const d = await run(sb().auth.signUp({ email: email.trim(), password, options: { data: { name } } }));
  if (!d.session) {
    throw new Error('Nearly there: we’ve emailed you a link to confirm your address. Open it, then come back here and choose “I already have one” to sign in. Your invite is kept.');
  }
  return d;
}
export const signIn = (email, password) => run(sb().auth.signInWithPassword({ email: email.trim(), password }));
export async function signOut() {
  try {
    await sb().auth.signOut({ scope: 'local' });
  } catch {}
}
export async function session() {
  const { data } = await sb().auth.getSession();
  return data.session;
}
export const getProfile = (id) => run(sb().from('profiles').select('*').eq('id', id).maybeSingle());
export const becomeTutor = (name, signup = null) => run(sb().rpc('become_tutor', { p_name: name, p_timezone: timezone(), p_signup: signup }));
export async function acceptInvite(code, name) {
  const p = await run(sb().rpc('accept_invite', { p_code: code, p_name: name, p_timezone: timezone() }));
  if (!p?.id) throw new Error('That code isn’t right. Check it with your tutor and try again.');
  return p;
}
export const updateProfile = (patch) => run(sb().from('profiles').update(patch).eq('id', uid()).select().maybeSingle());
export const changePassword = (password) => run(sb().auth.updateUser({ password }));
// Where links in StudyBridge's emails open (the phone/web version; set as Supabase's Site URL too)
export const WEB_APP = 'https://gostudybridge.com/app/';
const webHome = () => (typeof location !== 'undefined' && location.protocol.startsWith('http') && !window.studybridge ? location.origin + location.pathname : WEB_APP);
export const sendPasswordReset = (email) => run(sb().auth.resetPasswordForEmail(email.trim(), { redirectTo: webHome() }));
// "Continue with Google". On the web the page goes to Google and comes back signed in (sessionFromLink). In the
// desktop app Google opens in the normal browser and the sign-in comes back to the app (electron/main.cjs).
export async function signInWithGoogle() {
  const g = window.studybridge?.google;
  if (!g) return run(sb().auth.signInWithOAuth({ provider: 'google', options: { redirectTo: webHome() } }));
  const d = await run(sb().auth.signInWithOAuth({ provider: 'google', options: { redirectTo: await g.redirect(), skipBrowserRedirect: true } }));
  const r = await g.signIn(d.url);
  if (r?.error) throw new Error(r.error);
  const s = await run(sb().auth.setSession({ access_token: r.access_token, refresh_token: r.refresh_token }));
  return { user: s.user };
}
// Is Google switched on in Supabase itself (Admin → Selling shows it)?
export async function googleReady() {
  const s = getServer();
  const r = await fetch(`${s.url}/auth/v1/settings`, { headers: { apikey: s.key } });
  return !!(await r.json())?.external?.google;
}
// What a new account will be, kept while the page is away at Google (who they said they are, a grade, a code)
const SETUP = 'sb.pendingSetup';
export function savePendingSetup(o) {
  try {
    localStorage.setItem(SETUP, JSON.stringify({ ...o, at: Date.now() }));
  } catch {}
}
export function takePendingSetup() {
  try {
    const o = JSON.parse(localStorage.getItem(SETUP) || 'null');
    localStorage.removeItem(SETUP);
    return o && Date.now() - o.at < 30 * 60 * 1000 ? o : null;
  } catch {
    return null;
  }
}
// After a link in an email (password reset) or Google sign-in: the sign-in arrives in the address
export async function sessionFromLink() {
  const h = typeof location !== 'undefined' ? location.hash || '' : '';
  if (!/access_token=/.test(h)) return null;
  const q = new URLSearchParams(h.replace(/^#\/?/, '').replace(/^.*?(access_token=)/, '$1'));
  const access_token = q.get('access_token');
  const refresh_token = q.get('refresh_token');
  const type = q.get('type');
  history.replaceState(null, '', location.pathname + location.search + '#/');
  if (!access_token || !refresh_token) return null;
  const d = await run(sb().auth.setSession({ access_token, refresh_token }));
  return { user: d.user, recovery: type === 'recovery' };
}
export const publicSettings = () => run(sb().rpc('public_settings')).catch(() => ({}));
// Plans, payments, your data, deleting your account
export const myPlan = () => run(sb().rpc('my_plan'));
// Essentials or Plus: the Owner sets a tutor's level and what they've paid up to (or more free days); a tutor asks to switch
export const adminSetLevel = (userId, level, paidUntil = null, trialDays = null) =>
  run(sb().rpc('admin_set_level', { p_user: userId, p_level: level, p_paid_until: paidUntil || null, p_trial_days: trialDays }));
export const askLevel = (level) => run(sb().rpc('ask_level', { p_level: level }));
// The Owner: a tutor's plan as it stands (theirs or their centre's), the places they've paid for, a centre's plan
export const adminBill = (userId) => run(sb().rpc('admin_bill', { p_tutor: userId }));
export const adminSetSeats = (userId, seats) => run(sb().rpc('admin_set_seats', { p_user: userId, p_seats: seats }));
// Admin → Schools and centres: every centre and school, and setting one up (paid up to, learners paid for, pilot days)
export const adminOrgs = () => run(sb().rpc('admin_orgs'));
export const adminSetSchoolPlan = (orgId, paidUntil = null, seats = null, pilotDays = null, kind = null) =>
  run(sb().rpc('admin_set_school_plan', { p_org: orgId, p_paid_until: paidUntil || null, p_seats: seats, p_pilot_days: pilotDays, p_kind: kind }));
export const adminSetSchoolDomains = (orgId, domains) => run(sb().rpc('admin_set_school_domains', { p_org: orgId, p_domains: domains }));
// Schools: signing up with the school email (a 6-digit code, or Google), waiting for a class, the school's spreadsheet
export const startSchoolLearner = (name, grade) => run(sb().rpc('start_school_learner', { p_name: name, p_grade: grade, p_timezone: timezone() }));
export const sendSchoolCode = () => run(sb().rpc('send_school_code'));
export const confirmSchoolEmail = (code) => run(sb().rpc('confirm_school_email', { p_code: code }));
export const mySchool = () => run(sb().rpc('my_school'));
export const schoolWaiting = () => run(sb().rpc('school_waiting'));
export const schoolAddToClass = (classId, learnerIds) => run(sb().rpc('school_add_to_class', { p_class: classId, p_learners: learnerIds }));
export const schoolRemove = (learnerId) => run(sb().rpc('school_remove', { p_learner: learnerId }));
export const schoolRosterSave = (rows) => run(sb().rpc('school_roster_save', { p_rows: rows }));
export const schoolRosterList = () => run(sb().rpc('school_roster_list'));
export const schoolRosterRemove = (id) => run(sb().rpc('school_roster_remove', { p_id: id }));
export const makeSchoolAccounts = (ids) => callProf('school_accounts', { ids });
export const passwordChanged = () => run(sb().rpc('password_changed'));
// Access arrangements (extra time on timed work, extra days on deadlines) and the exam room
export const setAccess = (learnerId, extraTime, extraDays, note = null) =>
  run(sb().rpc('set_access', { p_learner: learnerId, p_extra_time: extraTime, p_extra_days: extraDays, p_note: note }));
export const accessFor = (learnerId) => run(sb().rpc('access_for', { p_learner: learnerId }));
export const myAccess = (learnerId = null) => run(sb().rpc('my_access', { p_learner: learnerId }));
export const extendWork = (assignmentId, learnerId, dueAt, extraMin = 0) =>
  run(sb().rpc('extend_work', { p_assignment: assignmentId, p_learner: learnerId, p_due_at: dueAt, p_extra_min: extraMin }));
// For teachers: each learner's own due date where it's later than everyone's (an extension or extra days)
export const dueChanges = () => run(sb().rpc('due_changes')).catch((e) => (e.offline ? Promise.reject(e) : []));
export const examRoom = (assignmentId) => run(sb().rpc('exam_room', { p_assignment: assignmentId }));
export const examAddTime = (assignmentId, minutes, learnerId = null) => run(sb().rpc('exam_add_time', { p_assignment: assignmentId, p_minutes: minutes, p_learner: learnerId }));
export const examEnd = (assignmentId) => run(sb().rpc('exam_end', { p_assignment: assignmentId }));
export const examMessage = (assignmentId, body) => run(sb().rpc('exam_message', { p_assignment: assignmentId, p_body: body }));
// Running a school: the timetable, a register every lesson (live lessons fill theirs in as learners join) and behaviour
export const timetableOn = () => run(sb().rpc('timetable_on')).catch((e) => (e.offline ? Promise.reject(e) : false));
export const schoolSetup = () => run(sb().rpc('school_setup'));
export const savePeriods = (periods) => run(sb().rpc('save_periods', { p_periods: periods }));
export const saveSchoolDates = (dates) => run(sb().rpc('save_school_dates', { p_dates: dates }));
export const setSchoolTimezone = (tz) => run(sb().rpc('set_school_timezone', { p_tz: tz }));
export const saveSlot = (id, classId, weekday, periodId, room = null, teacherId = null, week = 0) =>
  run(sb().rpc('save_slot', { p_id: id, p_class: classId, p_weekday: weekday, p_period: periodId, p_room: room, p_teacher: teacherId, p_week: week }));
// Running a school, part 2: two-week timetables, cover and changes for a day, planners
export const setAbWeeks = (on, thisWeek = 1) => run(sb().rpc('set_ab_weeks', { p_on: on, p_this_week: thisWeek }));
export const coverDay = (d = null) => run(sb().rpc('cover_day', { p_day: d }));
export const setStaffAway = (teacherId, starts, ends = null, note = null) =>
  run(sb().rpc('set_staff_away', { p_teacher: teacherId, p_starts: starts, p_ends: ends, p_note: note }));
export const removeStaffAway = (id) => run(sb().rpc('remove_staff_away', { p_id: id }));
export const saveCover = (slotId, d, { cover = null, cancelled = false, room = null, note = null } = {}) =>
  run(sb().rpc('save_cover', { p_slot: slotId, p_day: d, p_cover: cover, p_cancelled: cancelled, p_room: room, p_note: note }));
export const classUnits = (classId) => run(sb().rpc('class_units', { p_class: classId }));
export const saveUnit = (id, classId, unit) => run(sb().rpc('save_unit', { p_id: id, p_class: classId, p_unit: unit }));
export const deleteUnit = (id) => run(sb().rpc('delete_unit', { p_id: id }));
export const lessonPlan = (kind, id, d = null) => run(sb().rpc('lesson_plan', { p_kind: kind, p_ref: id, p_day: d }));
export const saveLessonPlan = (kind, id, d, plan) => run(sb().rpc('save_lesson_plan', { p_kind: kind, p_ref: id, p_day: d, p_plan: plan }));
// IB MYP criteria, and term reports
export const setMypGroup = (subjectId, group) => run(sb().rpc('set_myp_group', { p_subject: subjectId, p_group: group }));
export const setAttemptCriteria = (attemptId, levels) => run(sb().rpc('set_attempt_criteria', { p_attempt: attemptId, p_levels: levels }));
export const reportRounds = () => run(sb().rpc('report_rounds'));
export const saveReportRound = (id, round) => run(sb().rpc('save_report_round', { p_id: id, p_round: round }));
export const deleteReportRound = (id) => run(sb().rpc('delete_report_round', { p_id: id }));
export const reportClass = (roundId, classId) => run(sb().rpc('report_class', { p_round: roundId, p_class: classId }));
export const saveReportEntry = (roundId, classId, learnerId, entry) =>
  run(sb().rpc('save_report_entry', { p_round: roundId, p_class: classId, p_learner: learnerId, p_entry: entry }));
export const reportRound = (roundId) => run(sb().rpc('report_round', { p_round: roundId }));
export const saveReportOverall = (roundId, learnerId, comment) => run(sb().rpc('save_report_overall', { p_round: roundId, p_learner: learnerId, p_comment: comment }));
export const publishReportRound = (roundId, on) => run(sb().rpc('publish_report_round', { p_round: roundId, p_on: on }));
export const myReports = (learnerId = null) => run(sb().rpc('my_reports', { p_learner: learnerId }));
export const reportCard = (roundId, learnerId) => run(sb().rpc('report_card', { p_round: roundId, p_learner: learnerId }));
export const reportCards = (roundId) => run(sb().rpc('report_cards', { p_round: roundId }));
// Report polish: a place's own look on its reports, proofreading before they go out, and transcripts
export const reportBrand = () => run(sb().rpc('report_brand'));
export const saveReportBrand = (brand) => run(sb().rpc('save_report_brand', { p_brand: brand }));
export const reportProof = (roundId) => run(sb().rpc('report_proof', { p_round: roundId }));
export const proofEntry = (roundId, classId, learnerId, action, { note = null, comment = null } = {}) =>
  run(sb().rpc('proof_entry', { p_round: roundId, p_class: classId, p_learner: learnerId, p_action: action, p_note: note, p_comment: comment }));
export const transcript = (learnerId, orgId = null, predicted = false) => run(sb().rpc('transcript', { p_learner: learnerId, p_org: orgId, p_predicted: predicted }));
// School office basics: the office and heads of year, each learner's record, homerooms' daily registers, absences parents report
export const orgSetYears = (userId, years) => run(sb().rpc('org_set_years', { p_user: userId, p_years: years }));
export const studentRecord = (learnerId, placeId = null) => run(sb().rpc('student_record', { p_learner: learnerId, p_place: placeId }));
export const saveStudentRecord = (learnerId, placeId, fields, also = null) =>
  run(sb().rpc('save_student_record', { p_learner: learnerId, p_place: placeId, p_fields: fields, p_also: also }));
export const studentRecords = () => run(sb().rpc('student_records'));
export const childRecords = (learnerId = null) => run(sb().rpc('child_records', { p_learner: learnerId }));
export const homeroomSetup = () => run(sb().rpc('homeroom_setup'));
export const setHomeroom = (classId, on) => run(sb().rpc('set_homeroom', { p_class: classId, p_on: on }));
export const setDailyRegisters = (count, am = null, pm = null) => run(sb().rpc('set_daily_registers', { p_count: count, p_am: am, p_pm: pm }));
export const myHomerooms = (day = null) => run(sb().rpc('my_homerooms', { p_day: day }));
export const reportAbsence = (learnerId, { starts, ends = null, part = 'day', reason = 'ill', note = null, at = null, places = null }) =>
  run(sb().rpc('report_absence', { p_learner: learnerId, p_starts: starts, p_ends: ends, p_part: part, p_reason: reason, p_note: note, p_at: at, p_places: places }));
export const withdrawAbsence = (id) => run(sb().rpc('withdraw_absence', { p_id: id }));
export const decideAbsence = (id, status, reply = null) => run(sb().rpc('decide_absence', { p_id: id, p_status: status, p_reply: reply }));
export const absenceList = (which = 'open') => run(sb().rpc('absence_list', { p_which: which }));
export const childAbsences = (learnerId = null) => run(sb().rpc('child_absences', { p_learner: learnerId }));
export const officeDay = (day = null) => run(sb().rpc('office_day', { p_day: day }));
// Parents, more (6 Nov 2026): families and teachers message each other; parents' meetings; portfolios
export const familyList = (learnerId = null) => run(sb().rpc('family_list', { p_learner: learnerId }));
export const familyThread = (id) => run(sb().rpc('family_thread', { p_thread: id }));
export const familyContacts = (learnerId) => run(sb().rpc('family_contacts', { p_learner: learnerId }));
export const familyParents = (learnerId) => run(sb().rpc('family_parents', { p_learner: learnerId }));
// to: {learner, staff} or {learner, office: true, place} (a parent); {learner, parent} or {learner, parent, office: true} (staff)
export const familySend = (threadId, body, to = null) => run(sb().rpc('family_send', { p_thread: threadId, p_body: body, p_to: to }));
export const familyDelete = (messageId) => run(sb().rpc('family_delete', { p_message: messageId }));
export const familyClose = (threadId, closed = true) => run(sb().rpc('family_close', { p_thread: threadId, p_closed: closed }));
export const familyReport = (threadId, reason) => run(sb().rpc('family_report', { p_thread: threadId, p_reason: reason }));
export const familyBlock = (parentId, on = true) => run(sb().rpc('family_block', { p_parent: parentId, p_on: on }));
export const setParentsMessage = (mode) => run(sb().rpc('set_parents_message', { p_mode: mode }));
export const classParentCodes = (classId) => run(sb().rpc('class_parent_codes', { p_class: classId }));
export const meetingList = () => run(sb().rpc('meeting_list'));
export const meetingEvent = (id) => run(sb().rpc('meeting_event', { p_event: id }));
export const saveMeetingEvent = (id, event) => run(sb().rpc('save_meeting_event', { p_id: id, p_event: event }));
export const meetingAdd = (id, teacherIds, days) => run(sb().rpc('meeting_add', { p_event: id, p_teachers: teacherIds, p_days: days }));
export const saveMeetingTimes = (id, teacherId, blocks, reason = null) =>
  run(sb().rpc('save_meeting_times', { p_event: id, p_teacher: teacherId, p_blocks: blocks, p_reason: reason }));
export const meetingLate = (timeId, minutes) => run(sb().rpc('meeting_late', { p_time: timeId, p_min: minutes }));
export const meetingStatus = (id, status, reason = null) => run(sb().rpc('meeting_status', { p_event: id, p_status: status, p_reason: reason }));
export const deleteMeetingEvent = (id) => run(sb().rpc('delete_meeting_event', { p_event: id }));
export const myMeetings = (learnerId = null) => run(sb().rpc('my_meetings', { p_learner: learnerId }));
export const meetingSlots = (id, learnerId) => run(sb().rpc('meeting_slots', { p_event: id, p_learner: learnerId }));
export const bookMeeting = (id, teacherId, learnerId, at, how = null, note = null, parentId = null) =>
  run(sb().rpc('book_meeting', { p_event: id, p_teacher: teacherId, p_learner: learnerId, p_at: at, p_how: how, p_note: note, p_parent: parentId }));
export const cancelMeeting = (bookingId, reason = null) => run(sb().rpc('cancel_meeting', { p_booking: bookingId, p_reason: reason }));
export const meetingNote = (bookingId, status, note = null) => run(sb().rpc('meeting_note', { p_booking: bookingId, p_status: status, p_note: note }));
export const myPortfolio = (learnerId = null) => run(sb().rpc('my_portfolio', { p_learner: learnerId }));
export const portfolioItem = (id) => run(sb().rpc('portfolio_item', { p_id: id }));
export const savePortfolioItem = (id, learnerId, item) => run(sb().rpc('save_portfolio_item', { p_id: id, p_learner: learnerId, p_item: item }));
export const deletePortfolioItem = (id) => run(sb().rpc('delete_portfolio_item', { p_id: id }));
export const commentPortfolio = (itemId, body, placeId = null) => run(sb().rpc('comment_portfolio', { p_item: itemId, p_body: body, p_place: placeId }));
export const deletePortfolioComment = (id) => run(sb().rpc('delete_portfolio_comment', { p_id: id }));
export const newId = () => uuid();
// A portfolio piece's pictures and files go in the learner's own work folder, under the piece: work/<learner>/portfolio/<piece>/…
// (straight up, never through the outbox: a file in a portfolio is never replaced)
export async function uploadPortfolioFile(learnerId, itemId, file) {
  const safe = (file.name || 'file').replace(/[^\w.() -]+/g, '_').slice(-80) || 'file';
  const path = `${learnerId}/portfolio/${itemId}/${uuid().slice(0, 8)}-${safe}`;
  const bytes = await file.arrayBuffer();
  await run(sb().storage.from('work').upload(path, bytes, { contentType: file.type || 'application/octet-stream' }));
  await store.blobs.set(`work/${path}`, new Blob([bytes], { type: file.type || 'application/octet-stream' }));
  return { path, name: file.name || safe, type: file.type || '', size: file.size || bytes.byteLength };
}
export const removePortfolioFiles = (paths) => (paths.length ? sb().storage.from('work').remove(paths).catch(() => {}) : Promise.resolve());
// IB core (CAS, the Extended Essay, TOK, MYP projects, the PYP Exhibition) and the PYP
export const coreOn = () => run(sb().rpc('core_on')).catch((e) => (e.offline ? Promise.reject(e) : false));
export const coreCohorts = () => run(sb().rpc('core_cohorts'));
export const saveCoreCohort = (id, cohort) => run(sb().rpc('save_core_cohort', { p_id: id, p_cohort: cohort }));
export const archiveCoreCohort = (id, on) => run(sb().rpc('archive_core_cohort', { p_id: id, p_on: on }));
export const deleteCoreCohort = (id) => run(sb().rpc('delete_core_cohort', { p_id: id }));
export const coreCohort = (id) => run(sb().rpc('core_cohort', { p_id: id }));
export const coreAdd = (cohortId, learnerIds, supervisorId = null, team = null) =>
  run(sb().rpc('core_add', { p_cohort: cohortId, p_learners: learnerIds, p_supervisor: supervisorId, p_team: team }));
export const coreSet = (projectId, patch) => run(sb().rpc('core_set', { p_project: projectId, p: patch }));
export const coreProject = (id) => run(sb().rpc('core_project', { p_id: id }));
export const myCore = () => run(sb().rpc('my_core'));
export const saveCoreEntry = (projectId, entry) => run(sb().rpc('save_core_entry', { p_project: projectId, p_entry: entry }));
export const deleteCoreEntry = (id) => run(sb().rpc('delete_core_entry', { p_id: id }));
export const reviewCoreEntry = (id, status, feedback = null) => run(sb().rpc('review_core_entry', { p_id: id, p_status: status, p_feedback: feedback }));
export const coreMark = (projectId, criteria, grade, status = null) => run(sb().rpc('core_mark', { p_project: projectId, p_criteria: criteria, p_grade: grade, p_status: status }));
export const parentCore = (childId) => run(sb().rpc('parent_core', { p_child: childId }));
// a learner's project files go in their own work folder: work/<learner>/core/<project>/…
export async function uploadCoreFile(projectId, file) {
  const safe = (file.name || 'file').replace(/[^\w.() -]+/g, '_').slice(-80) || 'file';
  const path = `${uid()}/core/${projectId}/${uuid().slice(0, 8)}-${safe}`;
  const bytes = await file.arrayBuffer();
  await run(sb().storage.from('work').upload(path, bytes, { contentType: file.type || 'application/octet-stream' }));
  await store.blobs.set(`work/${path}`, new Blob([bytes], { type: file.type || 'application/octet-stream' }));
  return { path, name: file.name || safe, type: file.type || '', size: file.size || bytes.byteLength };
}
export const programmeOfInquiry = () => run(sb().rpc('programme_of_inquiry'));
export const giveProfileNote = (learnerIds, attribute, note = null, classId = null) =>
  run(sb().rpc('give_profile_note', { p_learners: learnerIds, p_attribute: attribute, p_note: note, p_class: classId }));
export const removeProfileNote = (id) => run(sb().rpc('remove_profile_note', { p_id: id }));
export const learnerProfileNotes = (learnerId) => run(sb().rpc('learner_profile_notes', { p_learner: learnerId }));
export const deleteSlot = (id) => run(sb().rpc('delete_slot', { p_id: id }));
export const timetablePaste = (rows) => run(sb().rpc('timetable_paste', { p_rows: rows }));
export const myTimetable = (from, to, learnerId = null) => run(sb().rpc('my_timetable', { p_from: from, p_to: to, p_learner: learnerId }));
export const register = (kind, id, day = null) => run(sb().rpc('register', { p_kind: kind, p_ref: id, p_day: day }));
export const saveRegister = (kind, id, day, marks) => run(sb().rpc('save_register', { p_kind: kind, p_ref: id, p_day: day, p_marks: marks }));
export const learnerAttendance = (learnerId, from = null, to = null) => run(sb().rpc('learner_attendance', { p_learner: learnerId, p_from: from, p_to: to }));
export const classAttendance = (classId) => run(sb().rpc('class_attendance', { p_class: classId }));
export const attendanceOverview = (from = null, to = null) => run(sb().rpc('attendance_overview', { p_from: from, p_to: to }));
export const myAttendance = (from = null, to = null) => run(sb().rpc('my_attendance', { p_from: from, p_to: to }));
export const behaviourList = () => run(sb().rpc('behaviour_list'));
export const saveBehaviourTypes = (types) => run(sb().rpc('save_behaviour_types', { p_types: types }));
export const giveBehaviour = (learnerIds, typeId, comment = null, staffNote = null, classId = null) =>
  run(sb().rpc('give_behaviour', { p_learners: learnerIds, p_type: typeId, p_comment: comment, p_staff_note: staffNote, p_class: classId }));
export const removeBehaviour = (id) => run(sb().rpc('remove_behaviour', { p_id: id }));
export const learnerBehaviour = (learnerId, from = null, to = null) => run(sb().rpc('learner_behaviour', { p_learner: learnerId, p_from: from, p_to: to }));
export const behaviourOverview = (from = null, to = null) => run(sb().rpc('behaviour_overview', { p_from: from, p_to: to }));
export const myBehaviour = (from = null, to = null) => run(sb().rpc('my_behaviour', { p_from: from, p_to: to }));
export const examUpdates = (attemptId) => run(sb().rpc('exam_updates', { p_attempt: attemptId }));
export const orgWaitingTeachers = () => run(sb().rpc('org_waiting_teachers'));
export const orgApproveTeacher = (userId, ok, role = 'tutor') => run(sb().rpc('org_approve_teacher', { p_user: userId, p_ok: ok, p_role: role }));
export const exportMyData = () => run(sb().rpc('export_my_data'));
export const deleteMyAccount = (confirm) => run(sb().rpc('delete_my_account', { p_confirm: confirm }));
// Deleting in a centre or school (12 Dec 2026): what Delete my account will do ('staff' hands on, 'pupil' asks the
// school, 'own' deletes), a pupil's request to their school, and the office's list to decide
export const deleteAccountInfo = () => run(sb().rpc('delete_account_info'));
export const askToDelete = (note) => run(sb().rpc('ask_to_delete', { p_note: note || null }));
export const withdrawDeleteRequest = () => run(sb().rpc('withdraw_delete_request'));
export const deleteRequests = () => run(sb().rpc('delete_requests'));
export const decideDeleteRequest = (id, del, reply) => run(sb().rpc('decide_delete_request', { p_id: id, p_delete: del, p_reply: reply || null }));
export const adminSelling = () => run(sb().rpc('admin_selling'));
export const adminEarlyAccess = () => run(sb().rpc('admin_early_access'));
export const adminContactMessages = () => run(sb().rpc('admin_contact_messages'));
export const adminContactDone = (id, done = true) => run(sb().rpc('admin_contact_done', { p_id: id, p_done: done }));
export const adminEmailQueue = () => run(sb().rpc('admin_email_queue'));
export const adminSetSelling = (patch) =>
  run(sb().rpc('admin_set_selling', {
    p_enforce: patch.enforce ?? null, p_google: patch.google ?? null, p_email_from: patch.email_from ?? null, p_resend_key: patch.resend_key || null,
    p_stripe_secret: patch.stripe_secret || null, p_stripe_webhook: patch.stripe_webhook || null, p_prices: patch.prices ?? null,
  }));
// Pay by card (Essentials or Plus, monthly or yearly, for each active learner) or by mobile money (what: essentials |
// plus for tutors, monthly | pass for students; a parent passes their child as forId)
export const checkout = (level, period) => callProf('checkout', { level, period, return_url: webHome() });
export const mobilePay = (what, months, currency, forId = null, seats = null) => callProf('mobile_pay', { what, months, currency, for: forId, seats, return_url: webHome() });
export const adminSetCheckout = (patch) =>
  run(sb().rpc('admin_set_checkout', { p_tax: patch.tax ?? null, p_flw_secret: patch.flw_secret || null, p_flw_hash: patch.flw_hash || null }));
// Stripe's page for a card plan: the centre's (for its manager) or, with own, the tutor's own
export const billingPortal = (own = false) => callProf('billing', { own, return_url: webHome() });
export const emailReport = (reportId) => callProf('email_report', { report_id: reportId });
export const profUrl = () => (getServer()?.url ? `${getServer().url}/functions/v1/prof` : null);

// ---------------- structure ----------------
export const listProgrammes = () => run(sb().from('programmes').select('*').order('created_at'));
export const listSubjects = () => run(sb().from('subjects').select('*').order('position').order('name'));
export const listTopics = () => run(sb().from('topics').select('*').order('position').order('name'));
export async function save(table, row) {
  if (row.id) {
    const { id, ...patch } = row;
    return run(sb().from(table).update(patch).eq('id', id).select().maybeSingle());
  }
  return run(sb().from(table).insert(row).select().maybeSingle());
}
export const remove = (table, id) => run(sb().from(table).delete().eq('id', id));

// ---------------- learners ----------------
// Everyone I teach, by name; the sign-in email only on my own learners' (teacher_learners in setup.sql)
export const listLearners = () => run(sb().rpc('teacher_learners'));
export const listLearnerSubjects = () => {
  const as = asLearner();
  return run(as ? sb().from('learner_subjects').select('*').eq('learner_id', as) : sb().from('learner_subjects').select('*'));
};

// ---------------- "See it as …" (a tutor sees one learner's own screens) ----------------
// The same rule the server uses for what a learner can see (can_learner_see): posted (or its time has come), not a
// draft, and for them: chosen learners include them (a class is its learners), else the subject is one of theirs,
// else everyone. Built from what the tutor can already read; nothing is done as the learner.
async function seenBy(learner, rows) {
  const mine = new Set(((await run(sb().from('learner_subjects').select('subject_id').eq('learner_id', learner))) || []).map((x) => x.subject_id));
  const now = Date.now();
  return (rows || []).filter(
    (x) =>
      !x.draft &&
      (x.visibility === 'visible' || (x.visibility === 'scheduled' && x.visible_from && new Date(x.visible_from).getTime() <= now)) &&
      (x.learner_ids?.length ? x.learner_ids.includes(learner) : x.subject_id ? mine.has(x.subject_id) : true),
  );
}
// Their attempts as they see them (my_attempts): marks and feedback only once given back
async function attemptsSeenBy(learner, aid) {
  let q = sb().from('attempts').select('*').eq('learner_id', learner).order('started_at', { ascending: false });
  if (aid) q = q.eq('assignment_id', aid);
  const rows = (await run(q)) || [];
  const ids = [...new Set(rows.map((t) => t.assignment_id))];
  const as = ids.length ? (await run(sb().from('assignments').select('id,release_mode,release_at').in('id', ids))) || [] : [];
  const byId = Object.fromEntries(as.map((a) => [a.id, a]));
  return rows.map((t) => {
    const a = byId[t.assignment_id];
    const released = t.released || (a?.release_mode === 'at' && a.release_at && new Date(a.release_at) <= new Date() && ['marked', 'returned'].includes(t.status));
    return {
      id: t.id, assignment_id: t.assignment_id, number: t.number, status: t.status, started_at: t.started_at, submitted_at: t.submitted_at,
      time_spent_sec: t.time_spent_sec, released, released_at: released ? t.released_at : null, score: released ? t.score : null,
      max_score: t.max_score, feedback_md: released ? t.feedback_md : null,
    };
  });
}
export const setLearner = (id, name, programme, subjects) =>
  run(sb().rpc('set_learner', { p_learner: id, p_name: name, p_programme: programme || null, p_subject_ids: subjects }));
export const removeLearner = (id) => run(sb().rpc('remove_learner', { p_learner: id }));
export const listInvites = () => run(sb().from('invites').select('*').order('created_at', { ascending: false }));

// ---------------- the demo school (Admin → Demo, the Owner only) ----------------
export const DEMO_ACCOUNTS = ['head', 'coordinator', 'office', 'maths', 'science', 'english', 'pyp', 'tutor', 'pyp1', 'pyp2', 'myp1', 'myp2',
  'igcse1', 'igcse2', 'igcse3', 'dp1', 'dp2', 'parent', 'parent2', 'student'];
export const adminDemo = () => run(sb().rpc('admin_demo'));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const tooMany = (e) => e?.status === 429 || /rate limit|too many/i.test(e?.message || '');
// The demo's accounts are plain sign-ups made on a side connection (the Owner stays signed in here) with passwords
// nobody keeps; then the server fills them in as a pretend school. Supabase lets one address make about 30 sign-ups
// and sign-ins in 5 minutes, so when it says "too many" this waits and tries again (onStep says so).
export async function makeDemo({ student = true, onStep = () => {} } = {}) {
  const side = sideClient();
  const tag = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, '0')).join('');
  const who = DEMO_ACCOUNTS.filter((w) => w !== 'student' || student);
  const ids = {};
  for (const [i, w] of who.entries()) {
    onStep(`Making account ${i + 1} of ${who.length}…`);
    const password = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, '0')).join('');
    for (let tries = 0; ; tries++) {
      const { data, error } = await side.auth.signUp({ email: `demo-${w}-${tag}@gostudybridge.com`, password });
      if (!error && data?.user?.id) {
        ids[w] = data.user.id;
        break;
      }
      if (!tooMany(error) || tries >= 12) throw new Error(error ? friendly(error) : 'StudyBridge couldn’t make the demo’s accounts.');
      onStep(`Supabase asks for a short wait. Account ${i + 1} of ${who.length} in 30 seconds…`);
      await pause(30000);
    }
  }
  onStep('Filling in the school…');
  return run(sb().rpc('admin_demo_build', { p_accounts: ids }));
}
// "Open as": a fresh sign-in for that demo account (the server only makes one for a demo account), then switch to it
export async function openDemo(currentId, userId) {
  const a = await run(sb().rpc('admin_demo_open', { p_user: userId }));
  let res = await sideClient().auth.signInWithPassword({ email: a.email, password: a.password });
  for (let tries = 0; tooMany(res.error) && tries < 4; tries++) {
    await pause(15000);
    res = await sideClient().auth.signInWithPassword({ email: a.email, password: a.password });
  }
  const { data, error } = res;
  if (error || !data?.session) throw new Error(error ? friendly(error) : 'That demo account wouldn’t open.');
  switchToSession(currentId, { id: a.id, email: a.email, name: a.name, role: a.role }, data.session);
}
export const removeDemo = () => run(sb().rpc('admin_demo_remove'));

// ---------------- the tutor's Home ----------------
// One card per learner: streak, last mark back, latest mock grade, exam, and this week in the teaching plan
export const tutorHome = () => run(sb().rpc('tutor_home'));
// A reminder to everyone it's for who hasn't handed it in (once in 12 hours); returns how many were told
export const nudgeAssignment = (id) => run(sb().rpc('nudge_assignment', { p_assignment: id }));

// ---------------- organisations and classes ----------------
// Every tutor is in an organisation (their own, or a tuition centre they joined with its code)
export const myOrg = () => run(sb().rpc('my_org'));
// A centre or school pays for everyone in it, yearly by invoice: its manager asks StudyBridge for one
export const myOrgBilling = () => run(sb().rpc('my_org_billing'));
export const orgAskInvoice = (learners = null, note = null) => run(sb().rpc('org_ask_invoice', { p_learners: learners, p_note: note }));
export const orgRename = (name) => run(sb().rpc('org_rename', { p_name: name }));
export const orgMakeCentre = (name = null) => run(sb().rpc('org_make_centre', { p_name: name }));
export const orgNewCode = () => run(sb().rpc('org_new_code'));
export async function orgJoin(code) {
  const r = await run(sb().rpc('org_join', { p_code: code }));
  if (!r) throw new Error('That code isn’t right. Check it with the centre and try again.');
  return r;
}
export const orgLeave = () => run(sb().rpc('org_leave'));
export const orgRemove = (userId) => run(sb().rpc('org_remove', { p_user: userId }));
export const orgSetRole = (userId, role) => run(sb().rpc('org_set_role', { p_user: userId, p_role: role }));
export const orgOverview = () => run(sb().rpc('org_overview'));
// Classes: a tutor's teaching groups (empty until the server has them)
export const listClasses = () => run(sb().from('classes').select('*').order('name')).catch((e) => (e.offline ? Promise.reject(e) : []));
export const listClassMembers = () => run(sb().from('class_members').select('*')).catch((e) => (e.offline ? Promise.reject(e) : []));
// teacher_ids: only a centre's manager chooses them (everyone else teaches their own classes)
export const saveClass = (c) =>
  run(sb().rpc('save_class', { p_id: c.id || null, p_name: c.name, p_subject: c.subject_id || null, p_learner_ids: c.learner_ids || [], p_teacher_ids: c.teacher_ids || null }));
export const listClassTeachers = () => run(sb().from('class_teachers').select('*')).catch((e) => (e.offline ? Promise.reject(e) : []));
// Who can be put in a class: a manager, everyone in the centre; anyone else, their own learners and their classes'
export const classPool = () => run(sb().rpc('class_pool'));
// A class's code (made the first time; renew: a new one, the old one stops working)
export const classCode = (id, renew = false) => run(sb().rpc('class_code', { p_class: id, p_new: renew }));
export async function joinClass(code) {
  const r = await run(sb().rpc('join_class', { p_code: code }));
  if (!r) throw new Error('That code isn’t right. Check it with your teacher and try again.');
  return r;
}
// A learner's teachers (their own tutor first), for Messages
export const myTeachers = () => run(sb().rpc('my_teachers'));
// A class's page: its classwork by topic, its gradebook, and a whole class list at once (an invite each)
export const classWork = (classId) => run(sb().rpc('class_work', { p_class: classId }));
export const classGradebook = (classId) => run(sb().rpc('class_gradebook', { p_class: classId }));
// Gradebook depth: a class's categories and weights, what counts and its grade scale; each piece of work's category and
// formative or summative; predicted grades (shared with the learner and their parents when the teacher chooses)
export const classCategories = (classId) => run(sb().rpc('class_categories', { p_class: classId }));
export const saveGrading = (classId, setup) => run(sb().rpc('save_grading', { p_class: classId, p_setup: setup }));
export const setWorkGrading = (assignmentId, categoryId, assessment) =>
  run(sb().rpc('set_work_grading', { p_assignment: assignmentId, p_category: categoryId || null, p_assessment: assessment || null }));
export const setPredictedGrade = (classId, learnerId, { grade, note = '', shared = false }) =>
  run(sb().rpc('set_predicted_grade', { p_class: classId, p_learner: learnerId, p_grade: grade, p_note: note, p_shared: shared }));
export const myPredicted = (learnerId = null) => run(sb().rpc('my_predicted', { p_learner: learnerId }));
// The assessment calendar (summative work with due dates; a manager can see the whole centre or school) and, before
// setting work, what the same learners already have that day
export const assessmentCalendar = (from, to, all = false) => run(sb().rpc('assessment_calendar', { p_from: from, p_to: to, p_all: all }));
export const assessmentClashes = ({ due, classId = null, learners = null, subject = null, except = null }) =>
  run(sb().rpc('assessment_clashes', { p_due: due, p_class: classId, p_learners: learners?.length ? learners : null, p_subject: subject, p_except: except }));
export const classInvites = (classId, names) => run(sb().rpc('class_invites', { p_class: classId, p_names: names }));
// The class stream: posts to one class or several at once, replies when a post allows them
export const streamClasses = () => run(sb().rpc('stream_classes'));
export const classStream = (classId) => run(sb().rpc('class_stream', { p_class: classId }));
export const postToClasses = ({ classes, body, files = [], replies = 'off', pinned = false, at = null, group = null }) =>
  run(sb().rpc('post_to_classes', { p_classes: classes, p_body: body, p_files: files, p_replies: replies, p_pinned: pinned, p_at: at, p_group: group }));
export const editClassPost = (postId, { body, files = [], replies = 'off', at = null }) =>
  run(sb().rpc('edit_class_post', { p_post: postId, p_body: body, p_files: files, p_replies: replies, p_at: at }));
export const deleteClassPost = (postId, everywhere = false) => run(sb().rpc('delete_class_post', { p_post: postId, p_everywhere: everywhere }));
export const pinClassPost = (postId, on) => run(sb().rpc('pin_class_post', { p_post: postId, p_on: on }));
export const replyToPost = (postId, body, replyTo = null) => run(sb().rpc('reply_to_post', { p_post: postId, p_body: body, p_reply_to: replyTo }));
export const removeReply = (replyId) => run(sb().rpc('remove_reply', { p_reply: replyId }));
export const muteInClass = (classId, learnerId, on) => run(sb().rpc('mute_in_class', { p_class: classId, p_learner: learnerId, p_on: on }));
export const myClasses = () => run(sb().rpc('my_classes'));
export const streamSeen = (classId) => run(sb().rpc('stream_seen', { p_class: classId }));
export const parentClassPosts = (learnerId) => run(sb().rpc('parent_class_posts', { p_learner: learnerId }));
// A picture or file for a post, put in the poster's own folder for that post before it goes up
export async function uploadStreamFile(file, group) {
  const safe = (file.name || 'file').replace(/[^\w.() -]+/g, '_').slice(-80) || 'file';
  const path = `${uid()}/stream/${group}/${uuid().slice(0, 8)}-${safe}`;
  const bytes = await file.arrayBuffer();
  await run(sb().storage.from('library').upload(path, bytes, { contentType: file.type || 'application/octet-stream' }));
  await store.blobs.set(`library/${path}`, new Blob([bytes], { type: file.type || 'application/octet-stream' }));
  return { path, name: file.name || safe, type: file.type || '', size: file.size || bytes.byteLength };
}
export const setPostLinks = (group, links) => run(sb().rpc('set_post_links', { p_group: group, p_links: links || [] }));
export const removeStreamFiles = (paths) => (paths.length ? sb().storage.from('library').remove(paths).catch(() => {}) : Promise.resolve());
// Rubrics (a teacher's own; a learner reads the ones on their questions)
export const listRubrics = () => run(sb().from('rubrics').select('*').order('title'));
// A learner's places (main tutor, other tutors, schools and centres): or, for a parent, their child's
export const myPlaces = (learnerId = null) => run(sb().rpc('my_places', { p_learner: learnerId }));
export const setShare = (placeId, on, learnerId = null) => run(sb().rpc('set_share', { p_place: placeId, p_on: on, p_learner: learnerId }));
export const leavePlace = (placeId) => run(sb().rpc('leave_place', { p_place: placeId }));
// A tutor's learners who added them with a code (their main tutor is someone else)
export const myLinkedLearners = () => run(sb().rpc('my_linked_learners'));
export const archiveClass = (id, archived = true) => run(sb().rpc('archive_class', { p_id: id, p_archived: archived }));
export const deleteClass = (id) => run(sb().rpc('delete_class', { p_id: id }));
export const createInvite = (inv) => run(sb().from('invites').insert(inv).select().maybeSingle());
export const revokeInvite = (id) => run(sb().from('invites').update({ revoked: true }).eq('id', id));

// ---------------- files ----------------
export const listFiles = () => {
  const as = asLearner();
  const rows = run(sb().from('files').select('*').order('created_at', { ascending: false }));
  return as ? rows.then((r) => seenBy(as, r)) : rows;
};

export async function uploadFile(file, meta = {}) {
  const path = `${uid()}/files/${uuid()}-${safeName(file.name)}`;
  const bytes = await file.arrayBuffer();
  await run(sb().storage.from('library').upload(path, bytes, { contentType: file.type || 'application/octet-stream' }));
  await store.blobs.set(`library/${path}`, new Blob([bytes], { type: file.type }));
  return run(
    sb()
      .from('files')
      .insert({ name: file.name, mime: file.type || null, size: file.size, storage_path: path, visibility: 'hidden', ...meta })
      .select()
      .maybeSingle(),
  );
}
export async function deleteFile(f) {
  await run(sb().from('files').delete().eq('id', f.id));
  await sb().storage.from('library').remove([f.storage_path]);
  await store.blobs.del(`library/${f.storage_path}`);
}
// ---------------- past papers ----------------
const EXAM_COLS = ['exam_board', 'exam_code', 'exam_year', 'exam_session', 'exam_kind', 'exam_paper', 'exam_level', 'exam_tz'];
const examMeta = (x) => Object.fromEntries(EXAM_COLS.map((k) => [k, x[k] ?? null]));

export async function sha256(blob) {
  const buf = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// A paper kept on this computer only: listed in the library, opened from this device, never uploaded
// until the tutor shares it with learners.
export async function importPaper(blob, name, meta, { hash, subject_id = null } = {}) {
  const sha = hash || (await sha256(blob));
  const path = `local/${uid()}/${sha}${/\.pdf$/i.test(name) || /pdf/.test(blob.type) ? '.pdf' : ''}`;
  await store.blobs.set(`library/${path}`, blob);
  const existing = await run(sb().from('files').select('*').eq('storage_path', path).maybeSingle());
  if (existing && !('exam_board' in existing)) throw new Error('The StudyBridge server needs its latest update before past papers work. (Admin: run the new setup.sql.)');
  if (existing) return { ...existing, duplicate: true };
  return run(
    sb()
      .from('files')
      .insert({ name, mime: blob.type || 'application/pdf', size: blob.size, storage_path: path, visibility: 'hidden', cloud: false, sha256: sha, subject_id, ...examMeta(meta) })
      .select()
      .maybeSingle(),
  ).catch((e) => {
    if (/exam_|sha256|cloud|column/i.test(e.message)) throw new Error('The StudyBridge server needs its latest update before past papers work. (Admin: run the new setup.sql.)');
    throw e;
  });
}

// Before learners can open a paper kept on this computer, a copy goes to the tutor's private storage.
export async function ensureCloud(f) {
  if (!f || f.cloud !== false) return f;
  const blob = await store.blobs.get(`library/${f.storage_path}`);
  if (!blob) throw new Error(`“${f.name}” is saved on the computer it was imported on. Share it from there.`);
  const path = `${uid()}/files/${uuid()}-${safeName(f.name)}`;
  await run(sb().storage.from('library').upload(path, await blob.arrayBuffer(), { contentType: f.mime || 'application/pdf' }));
  await store.blobs.set(`library/${path}`, blob);
  const row = await run(sb().from('files').update({ storage_path: path, cloud: true }).eq('id', f.id).select().maybeSingle());
  await store.blobs.del(`library/${f.storage_path}`);
  return row;
}
export async function ensureCloudIds(ids, files) {
  for (const id of ids || []) {
    const f = (files || []).find((x) => x.id === id);
    if (f && f.cloud === false) await ensureCloud(f);
  }
}

// The tutor's own link for a paper (private, opened in the browser)
export const addPaperLink = (url, name, meta) =>
  run(
    sb()
      .from('files')
      .insert({ name, mime: 'text/uri-list', size: 0, storage_path: `link/${uid()}/${uuid()}`, link_url: url, visibility: 'hidden', ...examMeta(meta) })
      .select()
      .maybeSingle(),
  );

export const setExamSubjects = (codes) =>
  run(sb().from('tutor_settings').upsert({ tutor_id: uid(), exam_subjects: codes }, { onConflict: 'tutor_id' }).select().maybeSingle());

// The papers an exam board publishes itself, read from its own website (desktop app). Kept on this
// device for a week; nothing is stored on StudyBridge's servers.
export const canReachBoards = () => !!desktop?.webFetch;
export async function officialPapers(code, { refresh = false } = {}) {
  const key = `official:cie:${code}`;
  const hit = await store.get(key);
  if (hit && !refresh && Date.now() - hit.at < 7 * 864e5) return hit;
  const url = officialPage(code);
  if (!url || !desktop?.webFetch) return hit || { at: 0, items: [], page: url, unavailable: true };
  const r = await desktop.webFetch(url, 'text');
  if (r.error) {
    if (hit) return { ...hit, stale: true };
    throw new Error(r.error);
  }
  const out = { at: Date.now(), items: parseOfficialPage(code, r.text), page: url };
  await store.set(key, out);
  return out;
}
export async function officialBlob(url) {
  const key = `official/${url}`;
  const hit = await store.blobs.get(key);
  if (hit) return hit;
  if (!desktop?.webFetch) throw new Error('Open this one in your browser.');
  const r = await desktop.webFetch(url, 'bytes');
  if (r.error) throw new Error(r.error);
  const blob = new Blob([r.bytes], { type: r.type || 'application/pdf' });
  await store.blobs.set(key, blob);
  return blob;
}

// ---------------- question bank ----------------
export const listBank = () => run(sb().from('bank_questions').select('*').neq('status', 'rejected').order('created_at', { ascending: false }).limit(2000));
export const saveBank = (row) => save('bank_questions', row);
export const setBankStatus = (ids, status) => run(sb().from('bank_questions').update({ status, updated_at: new Date().toISOString() }).in('id', ids));
export const profBank = ({ board = null, code = null, topic, count = 10, difficulty = null, subject = null, shared = false }) =>
  run(sb().rpc('prof_bank', { p_board: board, p_code: code, p_topic: topic, p_count: count, p_difficulty: difficulty, p_subject: subject, p_shared: shared })).then((r) => {
    callProf().catch(() => {});
    return r;
  });
// A bank question as an assignment question (the editor's shape)
export const bankToQuestion = (b) => ({
  type: b.type,
  prompt_md: b.prompt_md,
  image_path: b.image_path || null,
  options: b.options || [],
  marks: b.marks,
  topic_id: null,
  key: { answer: b.answer || {}, mark_scheme_md: b.mark_scheme_md || '', solution_md: b.solution_md || '' },
  _bank: b.id,
});
export async function addQuestionsToAssignment(assignmentId, questions, start = 0) {
  let i = start;
  for (const q of questions) {
    const saved = await save('questions', { assignment_id: assignmentId, position: i++, type: q.type, prompt_md: q.prompt_md || '', image_path: q.image_path || null, options: q.options || [], marks: Number(q.marks) || 0, topic_id: q.topic_id || null });
    await saveKey({ question_id: saved.id, answer: q.key?.answer || {}, solution_md: q.key?.solution_md || null, mark_scheme_md: q.key?.mark_scheme_md || null });
  }
}
// topicIdFor(name) maps a bank topic ("Algebra") to the tutor's own topic in that subject, for progress
export async function assignmentFromBank(rows, { title, kind = 'homework', subject_id = null, topicIdFor = () => null }) {
  const a = await save('assignments', { title, kind, subject_id, visibility: 'hidden' });
  await addQuestionsToAssignment(a.id, rows.map((b) => ({ ...bankToQuestion(b), topic_id: topicIdFor(b.topic) })));
  await sb().rpc('bank_used', { p_ids: rows.map((r) => r.id) });
  return a;
}
export const bankUsed = (ids) => sb().rpc('bank_used', { p_ids: ids });
// Practice for one learner: auto-marked questions, any number of tries, answers shown straight away
export async function practiceFromBank(rows, { learnerId, title, subject_id = null, topicIdFor = () => null }) {
  const a = await save('assignments', {
    title, kind: 'quiz', practice: true, subject_id, learner_ids: [learnerId], visibility: 'hidden',
    max_attempts: 50, release_mode: 'on_submit', show_answers: true, time_limit_min: null, lockdown: false, camera: false, allow_notes: true,
  });
  await addQuestionsToAssignment(a.id, rows.map((b) => ({ ...bankToQuestion(b), topic_id: topicIdFor(b.topic) })));
  await sb().rpc('bank_used', { p_ids: rows.map((r) => r.id) });
  // only now does the learner see it, complete
  return save('assignments', { id: a.id, visibility: 'visible' });
}
export async function saveQuestionsToBank(qs, { subject_id = null, topicName = () => null, ref = null } = {}) {
  const rows = qs.map((q0) => {
    const b = buildQuestion(q0); // the editor's newest options and key (fill in the blanks, matching…)
    const q = { ...q0, prompt_md: b.prompt_md, options: b.options, key: { ...q0.key, answer: b.answer } };
    return {
    owner_id: uid(),
    status: 'approved',
    subject_id,
    topic: topicName(q.topic_id) || null,
    type: q.type,
    prompt_md: q.prompt_md || '',
    image_path: q.image_path || null,
    options: q.options || [],
    marks: Number(q.marks) || 0,
    answer: q.key?.answer || {},
    mark_scheme_md: q.key?.mark_scheme_md || null,
    solution_md: q.key?.solution_md || null,
    source: 'tutor',
    source_ref: ref,
    };
  });
  return run(sb().from('bank_questions').insert(rows).select());
}

// ---------------- parent accounts (read-only) ----------------
// Parent codes are 'P' + 10 letters/numbers; learner codes are 10. One "join with a code" for both.
export const isParentCode = (code) => /^P[0-9A-F]{10}$/i.test(String(code || '').trim());
export const acceptParentInvite = (code, name) => run(sb().rpc('accept_parent_invite', { p_code: code, p_name: name, p_timezone: timezone() }));
export const joinWithCode = (code, name) => (isParentCode(code) ? acceptParentInvite(code, name) : acceptInvite(code, name));

// Students on their own (launch 1): a 7-day trial, a guided setup, and the Owner's tools for them
export async function startSelfLearner(name, grade, country, parentCode = null) {
  const p = await run(sb().rpc('start_self_learner', { p_name: name, p_grade: grade, p_country: country, p_timezone: timezone(), p_parent_code: parentCode || null }));
  // a wrong code from a parent is counted on the server, so it comes back empty rather than as an error
  if (!p?.id) throw new Error('That code from your parent isn’t right. Check it with them: it’s 8 digits.');
  return p;
}
// Launch 1, part 3: the starting check, exam conditions, parents for children studying on their own, test students
export const startCheck = (subjectId) => run(sb().rpc('start_practice', { p_mode: 'check', p_subject: subjectId }));
export const myStartingChecks = () => run(sb().rpc('my_starting_checks'));
export const noteLeftFullScreen = (attemptId) => run(sb().rpc('note_left_full_screen', { p_attempt: attemptId }));
export const startParent = (name) => run(sb().rpc('start_parent', { p_name: name, p_timezone: timezone() }));
export const parentChildCode = (name, grade) => run(sb().rpc('parent_child_code', { p_name: name, p_grade: grade }));
export const parentChildCodes = () => run(sb().rpc('parent_child_codes'));
export const parentCancelChildCode = (id) => run(sb().rpc('parent_cancel_child_code', { p_id: id }));
export const parentDeleteChild = (learnerId, confirm) => run(sb().rpc('parent_delete_child', { p_learner: learnerId, p_confirm: confirm }));
export const selfParentInvite = (name) => run(sb().rpc('self_parent_invite', { p_name: name || null }));
export const adminSetTestEmails = (emails) => run(sb().rpc('admin_set_test_emails', { p_emails: emails }));
// Daily study reminder (learners): the time, and this device's browser notifications (web push)
export const myStudyReminder = (endpoint = null) => run(sb().rpc('my_study_reminder', { p_endpoint: endpoint }));
export const setStudyReminder = (on, time) => run(sb().rpc('set_study_reminder', { p_on: on, p_time: time || null }));
export const savePushSubscription = (s) => run(sb().rpc('save_push_subscription', { p_endpoint: s.endpoint, p_p256dh: s.keys?.p256dh || null, p_auth: s.keys?.auth || null }));
export const sendTestReminder = () => run(sb().rpc('send_test_reminder'));
// StudyBridge's public push key; Prof makes it the first time anyone needs it
export async function pushKey() {
  const k = await run(sb().rpc('push_key'));
  return k || (await callProf('push_key'))?.key || null;
}
export const selfSetup = (o) =>
  run(sb().rpc('self_setup', { p_board: o.board, p_level: o.level, p_subjects: o.subjects, p_exam_date: o.examDate, p_exam_label: o.examLabel || null, p_hours: o.hours }));
export const setSubjectLive = (id, live) => run(sb().from('subjects').update({ live }).eq('id', id));
export const adminStudents = () => run(sb().rpc('admin_students'));
export const adminSetContentAccount = (email) => run(sb().rpc('admin_set_content_account', { p_email: email }));
export const adminSeedCatalogue = (items) => run(sb().rpc('admin_seed_catalogue', { p_items: items }));
export const adminStudentsOpen = (open) => run(sb().rpc('admin_students_open', { p_open: open }));
export const adminSetStudentPaid = (id, plan, until) => run(sb().rpc('admin_set_student_paid', { p_user: id, p_plan: plan, p_until: until }));
export const adminExtendTrial = (id, days = 7) => run(sb().rpc('admin_extend_trial', { p_user: id, p_days: days }));
// StudyBridge's own content: students report problems, the Owner sorts them (Admin → Content), pay-by-card links
export const reportContent = (kind, id, message) => run(sb().rpc('report_content', { p_kind: kind, p_id: id, p_message: message }));
export const adminContentReview = () => run(sb().rpc('admin_content_review'));
export const adminContentDecide = (kind, id, action, fix = null) => run(sb().rpc('admin_content_decide', { p_kind: kind, p_id: id, p_action: action, p_fix: fix }));
// Everything StudyBridge has made: kind 'question' | 'lesson' | 'card' | 'practice_paper'; status 'live' | 'waiting' | 'problems' | 'hidden'
export const adminContentBrowse = ({ subject = null, kind = null, status = null, search = '', limit = 100 } = {}) =>
  run(sb().rpc('admin_content_browse', { p_subject: subject || null, p_kind: kind || null, p_status: status || null, p_search: search.trim() || null, p_limit: limit }));
export const adminReportDone = (id, reply = null) => run(sb().rpc('admin_report_done', { p_report: id, p_reply: reply }));
export const adminSetPayLinks = (monthly, pass) => run(sb().rpc('admin_set_pay_links', { p_monthly: monthly, p_pass: pass }));
export const studentPayLinks = () => run(sb().rpc('student_pay_links'));
// Basic fixes: let a learner carry on after handing in, skip or withdraw a weekly report, clear own practice, a parent unlinks
export const reopenAttempt = (id) => run(sb().rpc('reopen_attempt', { p_attempt: id }));
export const skipReport = (id) => run(sb().rpc('skip_report', { p_report: id }));
export const withdrawReport = (id) => run(sb().rpc('withdraw_report', { p_report: id }));
export const hideMyPractice = (ids) => run(sb().rpc('hide_my_practice', { p_ids: ids }));
export const parentUnlink = (learnerId) => run(sb().rpc('parent_unlink', { p_learner: learnerId }));
export const learnerMistakeCards = (learnerId) =>
  run(sb().from('cards').select('id,front_md,created_at').eq('learner_id', learnerId).eq('source', 'mistake').order('created_at', { ascending: false }).limit(60));
export const createParentInvite = (learnerId, name) => run(sb().rpc('create_parent_invite', { p_learner: learnerId, p_name: name || null }));
export const revokeParentInvite = (id) => run(sb().rpc('revoke_parent_invite', { p_invite: id }));
export const learnerParents = (learnerId = null) => run(sb().rpc('learner_parents', { p_learner: learnerId }));
export const removeParent = (linkId) => run(sb().rpc('remove_parent', { p_link: linkId }));
export const myParentCounts = () => run(sb().rpc('my_parent_counts')).catch((e) => (e.offline ? Promise.reject(e) : {}));
export const parentChildren = () => run(sb().rpc('parent_children'));
export const parentView = (learnerId) => run(sb().rpc('parent_view', { p_learner: learnerId }));

// ---------------- weekly parent reports ----------------
export const listLearnerReports = () => run(sb().from('learner_reports').select('*'));
export const listParentReports = () => run(sb().from('parent_reports').select('*').order('week_start', { ascending: false }).limit(500));
export const setParentReports = (on, name, phone, email) => run(sb().rpc('set_parent_reports', { p_on: on, p_name: name || null, p_phone: phone || null, p_email: email || null }));
export const setLearnerExam = (learner, name, date) => run(sb().rpc('set_learner_exam', { p_learner: learner, p_name: name || null, p_date: date || null }));
// Draft (or refresh the numbers of) a learner's report for one week
export async function draftReport(learnerId, from, to) {
  const data = await run(sb().rpc('report_numbers', { p_learner: learnerId, p_from: from.toISOString(), p_to: to.toISOString() }));
  const week = ymdLocal(from);
  const existing = await run(sb().from('parent_reports').select('*').eq('learner_id', learnerId).eq('week_start', week).maybeSingle());
  if (existing) {
    if (existing.status === 'sent') return existing;
    return run(sb().from('parent_reports').update({ data, updated_at: new Date().toISOString() }).eq('id', existing.id).select().maybeSingle());
  }
  return run(sb().from('parent_reports').insert({ learner_id: learnerId, week_start: week, data }).select().maybeSingle());
}
const ymdLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export async function profReport(id) {
  const r = await run(sb().rpc('prof_report', { p_report: id }));
  callProf().catch(() => {});
  return r;
}
export const saveReport = (id, patch) => run(sb().from('parent_reports').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id).select().maybeSingle());
export const markReportSent = (id, via) => saveReport(id, { status: 'sent', sent_via: via, sent_at: new Date().toISOString() });

// Images inside questions and lessons (always readable by the tutor's learners)
export async function uploadImage(file, kind = 'questions') {
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const path = `${uid()}/${kind}/${uuid()}.${ext}`;
  const bytes = await file.arrayBuffer();
  await run(sb().storage.from('library').upload(path, bytes, { contentType: file.type }));
  await store.blobs.set(`library/${path}`, new Blob([bytes], { type: file.type }));
  return path;
}

// Download once, keep on this device (offline), hand back a Blob
export async function getBlob(bucket, path, { fresh = false } = {}) {
  const key = `${bucket}/${path}`;
  if (!fresh) {
    const hit = await store.blobs.get(key);
    if (hit) return hit;
  }
  if (path.startsWith('local/')) throw new Error('This paper is kept on the computer it was imported on. Open it there, or import it on this device too.');
  if (path.startsWith('link/')) throw new Error('This is a saved link, not a file.');
  const { data, error } = await sb().storage.from(bucket).download(path);
  if (error) {
    const hit = await store.blobs.get(key);
    if (hit) return hit;
    throw new Error(isOffline(error) ? 'This file isn’t saved on this device yet. Open it once while online.' : 'Couldn’t open this file.');
  }
  await store.blobs.set(key, data);
  return data;
}
// A short-lived link to a stored file (data saver reads PDFs from it a page at a time)
export const signedUrl = (bucket, path) => run(sb().storage.from(bucket).createSignedUrl(path, 3600)).then((d) => d?.signedUrl);
export async function isSavedOffline(bucket, path) {
  return !!(await store.blobs.get(`${bucket}/${path}`));
}

// ---------------- lessons ----------------
export const listLessons = () => {
  const as = asLearner();
  const rows = run(sb().from('lessons').select('*').order('created_at', { ascending: false }));
  return as ? rows.then((r) => seenBy(as, r)) : rows;
};

// ---------------- assignments ----------------
export const listAssignments = () => {
  const as = asLearner();
  const rows = run(sb().from('assignments').select('*').order('created_at', { ascending: false }));
  if (as) return rows.then((r) => seenBy(as, r));
  // a learner sees their own due date and closing date (extra days, or a one-off extension) and their group
  if (me?.role !== 'learner') return rows;
  return rows.then(async (r) => {
    const info = await run(sb().rpc('my_work_info')).catch(() => []);
    if (!info?.length) return r;
    const by = Object.fromEntries(info.map((x) => [x.id, x]));
    return r.map((a) => {
      const x = by[a.id];
      if (!x) return a;
      return { ...a, ...(x.due_at ? { class_due_at: a.due_at, due_at: x.due_at } : {}), ...(x.closes_at ? { class_closes_at: a.closes_at, closes_at: x.closes_at } : {}), group: x.group || null };
    });
  });
};
export const getAssignment = (id) => run(sb().from('assignments').select('*').eq('id', id).maybeSingle());
export const listQuestions = (aid) => run(sb().from('questions').select('*').eq('assignment_id', aid).order('position'));
export const listKeys = (qids) => (qids.length ? run(sb().from('question_keys').select('*').in('question_id', qids)) : []);
export const saveKey = (key) => run(sb().from('question_keys').upsert(key, { onConflict: 'question_id' }));

export async function duplicateAssignment(a) {
  // a copy never joins the original's mock exam
  const { id, created_at, updated_at, mock_id, mock_position, peer_started_at, ...rest } = a; // a copy's peer reviews start afresh
  const copy = await save('assignments', { ...rest, title: a.title + ' (copy)', visibility: 'hidden', draft: false });
  const qs = await listQuestions(id);
  const keys = await listKeys(qs.map((q) => q.id));
  // reading passages go with it, each question pointing at the copy
  const passages = {};
  for (const p of await listPassages(id)) {
    const { id: pid, created_at: _pc, assignment_id: _pa, ...pr } = p;
    passages[pid] = (await save('question_passages', { ...pr, assignment_id: copy.id })).id;
  }
  for (const q of qs) {
    const { id: qid, created_at: _c, assignment_id, ...qr } = q;
    const nq = await save('questions', { ...qr, assignment_id: copy.id, passage_id: qr.passage_id ? passages[qr.passage_id] || null : null });
    const k = keys.find((x) => x.question_id === qid);
    if (k) await saveKey({ question_id: nq.id, answer: k.answer, mark_scheme_md: k.mark_scheme_md, solution_md: k.solution_md });
  }
  return copy;
}

// ---------------- mock exams and grade boundaries ----------------
// Boundaries are private to the tutor; learners only ever get their grade from the server.
export const listMocks = () => run(sb().from('mocks').select('*').order('created_at', { ascending: false }));
export const saveMock = (row) => save('mocks', row);
export const deleteMock = (id) => remove('mocks', id);
export const mockResults = (id) => run(sb().rpc('mock_results', { p_mock: id }));
export const myMocks = () => run(sb().rpc('my_mocks'));
export const mockHistory = (learnerId = null) => run(sb().rpc('mock_history', { p_learner: learnerId }));
export const setMockPapers = async (mockId, ids, removed = []) => {
  for (const [i, id] of ids.entries()) await run(sb().from('assignments').update({ mock_id: mockId, mock_position: i + 1 }).eq('id', id));
  for (const id of removed) await run(sb().from('assignments').update({ mock_id: null }).eq('id', id));
};
export const listBoundaries = () => run(sb().from('grade_boundaries').select('*').order('created_at', { ascending: false }));
export const saveBoundaries = (row) => save('grade_boundaries', row);
export const deleteBoundaries = (id) => remove('grade_boundaries', id);
// Pictures of the tutor's own grade-threshold PDF go to their private folder; Prof copies the numbers out
export async function profBoundaries(exam, label, blob) {
  const { renderPdfPages } = await import('../ui/PdfViewer.jsx');
  const r = await renderPdfPages(blob, [1, 2, 3, 4], { maxSide: 1700, quality: 0.85 });
  if (!r.pages.length) throw new Error('Couldn’t open that PDF.');
  const pages = [];
  for (const p of r.pages) {
    const path = `${uid()}/prof/${uuid()}.jpg`;
    await run(sb().storage.from('library').upload(path, await p.blob.arrayBuffer(), { contentType: 'image/jpeg' }));
    pages.push({ path, label: `page ${p.page}` });
  }
  const job = await run(sb().rpc('prof_boundaries', { p_exam: exam, p_label: label || '', p_pages: pages }));
  callProf().catch(() => {});
  return job;
}

// ---------------- attempts (tutor) ----------------
export const listAttempts = () => run(sb().from('attempts').select('*').order('started_at', { ascending: false }).limit(500));
export const attemptDetail = (id) => run(sb().rpc('attempt_detail', { p_attempt: id }));
export const updateResponse = (id, patch) => run(sb().from('responses').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id));
// Drawings handed in without a picture (older apps, or handed in automatically): make the pictures here
export async function ensureDrawingPictures(detail, questions) {
  const { strokesPicture } = await import('../ui/DrawingPad.jsx');
  let made = 0;
  for (const r of detail?.responses || []) {
    const q = (questions || []).find((x) => x.id === r.question_id);
    if (q?.type !== 'drawing' || !r.answer?.strokes?.length || r.answer.image || r.answer.blank) continue;
    const pic = await strokesPicture(r.answer.strokes);
    if (!pic) {
      // nothing really drawn: mark it blank so it shows as no answer and Prof isn't asked about it
      await run(sb().from('responses').update({ answer: { ...r.answer, blank: true } }).eq('id', r.id));
      made++;
      continue;
    }
    const path = `${detail.attempt.learner_id}/${detail.attempt.id}/${q.id}-drawing.png`;
    await run(sb().storage.from('work').upload(path, await pic.arrayBuffer(), { contentType: 'image/png', upsert: true }));
    await run(sb().from('responses').update({ answer: { ...r.answer, image: path } }).eq('id', r.id));
    made++;
  }
  return made;
}
export const finishMarking = (id, release, feedback, redo = false) =>
  run(sb().rpc('finish_marking', { p_attempt: id, p_release: release, p_feedback: feedback ?? null, p_redo: !!redo }));
export async function uploadAnnotation(learnerId, attemptId, questionId, blob) {
  const path = `${learnerId}/${attemptId}/${questionId}-marked-${Date.now()}.png`;
  await run(sb().storage.from('work').upload(path, await blob.arrayBuffer(), { contentType: 'image/png', upsert: true }));
  await store.blobs.set(`work/${path}`, blob);
  return path;
}

// ---------------- attempts (learner) ----------------
export const myAttempts = (aid = null) => {
  const as = asLearner();
  return as ? attemptsSeenBy(as, aid) : run(sb().rpc('my_attempts', { p_assignment: aid }));
};
// which device it's done on (the tutor sees it; watched mode on anything that isn't the desktop app)
export function deviceName() {
  if (window.studybridge) return 'desktop';
  const ua = navigator.userAgent || '';
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1); // (iPads say they're Macs)
  return /CrOS/.test(ua) ? 'Chromebook' : ipad ? 'iPad' : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : 'browser';
}
export const startAttempt = (aid) => run(sb().rpc('start_attempt', { p_assignment: aid, p_client: deviceName() }));
// A tutor pauses (or unpauses) one of their own learners: their work stays, they don't count on the plan
export const pauseLearner = (id, paused = true) => run(sb().rpc('pause_learner', { p_learner: id, p_paused: paused }));

export async function saveAnswer(attemptId, questionId, answer) {
  const local = (await store.get(`ans:${attemptId}`)) || {};
  local[questionId] = answer;
  await store.set(`ans:${attemptId}`, local);
  return sendOrQueue({ kind: 'rpc', fn: 'save_response', args: { p_attempt: attemptId, p_question: questionId, p_answer: answer }, dedupe: `ans:${attemptId}:${questionId}` });
}
export const localAnswers = async (attemptId) => (await store.get(`ans:${attemptId}`)) || {};

// Learner photo / drawing: keep it locally first, upload when possible
export async function saveWorkImage(attemptId, questionId, blob, name = 'work.png') {
  const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const path = `${uid()}/${attemptId}/${questionId}-${uuid()}.${ext}`;
  await store.blobs.set(`work/${path}`, blob);
  await sendOrQueue({ kind: 'upload', bucket: 'work', path, blobKey: `work/${path}`, contentType: blob.type || 'image/png' });
  return { path, name, type: blob.type };
}

// Any file in an answer (a recording, a document): it goes up straight away (not through the offline queue), so an
// answer never points at a file that didn't arrive
const extOf = (blob, name) => {
  const fromName = /\.([a-z0-9]{1,8})$/i.exec(name || '')?.[1];
  return (fromName || (blob.type.split('/')[1] || 'bin').split(';')[0]).toLowerCase().replace('jpeg', 'jpg').replace('x-m4a', 'm4a');
};
const named = (name, ext) => (/\.[a-z0-9]{1,8}$/i.test(name || '') ? name : `${name || 'file'}.${ext}`);
async function putWork(path, blob) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new Error('You’re offline. Recordings and files go up when you’re back online, so try again then.');
  const type = (blob.type || 'application/octet-stream').split(';')[0];
  await run(sb().storage.from('work').upload(path, await blob.arrayBuffer(), { contentType: type }));
  return type;
}
export async function saveWorkFile(attemptId, questionId, blob, name = 'file') {
  const ext = extOf(blob, name);
  const path = `${uid()}/${attemptId}/${questionId}-${uuid()}.${ext}`;
  const type = await putWork(path, blob);
  return { path, name: named(name, ext), type, size: blob.size };
}
// A teacher's recorded feedback: work/<learner>/marking/<attempt>/… (questionId null = on the whole piece)
export async function uploadFeedbackRecording(learnerId, attemptId, blob, name = 'Feedback') {
  const ext = extOf(blob, name);
  const path = `${learnerId}/marking/${attemptId}/${uuid().slice(0, 8)}.${ext}`;
  const type = await putWork(path, blob);
  return { path, name: named(name, ext), type, size: blob.size };
}
export const setFeedbackFiles = (attemptId, questionId, files) =>
  run(sb().rpc('set_feedback_files', { p_attempt: attemptId, p_question: questionId || null, p_files: files || [] }));
export const removeWorkFiles = (paths) => (paths.length ? sb().storage.from('work').remove(paths).catch(() => {}) : Promise.resolve());
// A recording in a note or message: work/<learner>/notes/<tutor>/…
export async function uploadNoteRecording(learnerId, tutorId, blob) {
  const ext = extOf(blob, '');
  const path = `${learnerId}/notes/${tutorId}/${blob.type.startsWith('audio') ? 'a' : 'v'}-${uuid().slice(0, 8)}.${ext}`; // a- voice, v- video
  await putWork(path, blob);
  return path;
}
// Recordings play from a short-lived link (they aren't kept on the device like pictures)
export const mediaUrl = (bucket, path) => signedUrl(bucket, path);

export async function submitAttempt(attemptId) {
  const r = await sendOrQueue({ kind: 'rpc', fn: 'submit_attempt', args: { p_attempt: attemptId } });
  await store.set(`submitted:${attemptId}`, { at: Date.now(), queued: !!r.queued });
  return r;
}
export const logTime = (kind, ref, seconds) =>
  previewOpen() ? Promise.resolve(null) : sendOrQueue({ kind: 'rpc', fn: 'log_time', args: { p_kind: kind, p_ref: ref, p_seconds: Math.round(seconds) } }).catch(() => {});
// A try to leave a locked-down exam: the server counts it, and hands the exam in after the tutor's warnings
export const lockdownStrike = (attemptId, event) => run(sb().rpc('lockdown_strike', { p_attempt: attemptId, p_event: event }));
// Watched mode: the page is still there (every 30 seconds)
export const watchSeen = (attemptId) => run(sb().rpc('watch_seen', { p_attempt: attemptId }));
// The tutor ends an exam early: 'hand_in' now, or 'cancel' so it can be started again
export const endAttempt = (attemptId, mode) => run(sb().rpc('end_attempt', { p_attempt: attemptId, p_mode: mode }));
export const logLockdown = (attemptId, event) =>
  sendOrQueue({ kind: 'rpc', fn: 'log_lockdown_event', args: { p_attempt: attemptId, p_event: event } }).catch(() => {});

// ---------------- notes & messages ----------------
// (seen as a learner: their messages stay private, so none)
export const listComments = () => (asLearner() ? Promise.resolve([]) : run(sb().from('comments').select('*').order('created_at', { ascending: true }).limit(2000)));
export async function sendComment(row) {
  const full = { author_id: uid(), ...row };
  if (me.role === 'learner') return sendOrQueue({ kind: 'insert', table: 'comments', row: full });
  return run(sb().from('comments').insert(full));
}
export const markCommentsRead = (ids) => (ids.length && !previewOpen() ? run(sb().rpc('mark_comments_read', { p_ids: ids })) : null);

// ---------------- notifications ----------------
export const listNotifications = () => run(sb().from('notifications').select('*').order('created_at', { ascending: false }).limit(100));
export const markNotificationsRead = (ids) =>
  ids.length ? run(sb().from('notifications').update({ read_at: new Date().toISOString() }).in('id', ids)) : null;

// ---------------- sessions / live ----------------
// Skipped lessons are left out everywhere except the tutor's Live page (sessions:all)
export const listSessions = () => {
  const as = asLearner();
  return run(sb().from('sessions').select('*').order('starts_at')).then((rows) => (rows || []).filter((s) => !s.cancelled && (!as || (s.learner_ids || []).includes(as))));
};
export const listAllSessions = () => run(sb().from('sessions').select('*').order('starts_at'));
// Weekly lessons (empty until the 1.6 server update is in)
export const listSeries = () => run(sb().from('lesson_series').select('*').order('created_at')).catch((e) => (e.offline ? Promise.reject(e) : []));
const seriesArgs = (s) => ({
  p_title: s.title,
  p_first: s.starts_at,
  p_duration: Number(s.duration_min) || 60,
  p_learner_ids: s.learner_ids,
  p_timezone: timezone(),
  p_until: s.until || null,
  p_notes: s.notes_md || null,
  p_class: s.class_id || null,
  p_in_person: !!s.in_person,
  p_location: (s.in_person && s.location?.trim()) || null,
});
export const createSeries = (s) => run(sb().rpc('create_lesson_series', seriesArgs(s)));
export const changeSeries = (id, s, from = null) => run(sb().rpc('change_lesson_series', { p_series: id, ...seriesArgs(s), p_from: from }));
export const endSeries = (id) => run(sb().rpc('end_lesson_series', { p_series: id }));
export const skipLesson = (id, skip = true) => run(sb().rpc('skip_lesson', { p_session: id, p_skip: skip }));
export const myPhoneAlerts = (enabled = null) => run(sb().rpc('my_phone_alerts', { p_enabled: enabled }));
export const livePass = (room) => run(sb().rpc('live_pass', { p_room: room }));
export const liveStatus = () => run(sb().rpc('live_status'));
export const setLiveKeys = (url, key, secret) => run(sb().rpc('set_live_keys', { p_url: url, p_key: key, p_secret: secret }));

// ---------------- progress ----------------
export const learnerProgress = (id) => run(sb().rpc('learner_progress', { p_learner: id }));
export const learnerSummary = (id, from, to) => run(sb().rpc('learner_summary', { p_learner: id, p_from: from.toISOString(), p_to: to.toISOString() }));
export const listActivity = () => {
  const as = asLearner();
  let q = sb().from('activity').select('learner_id,seconds,day,subject_id').order('day', { ascending: false }).limit(5000);
  if (as) q = q.eq('learner_id', as);
  return run(q);
};

// ---------------- Claude drafts ----------------
export const listDrafts = () => run(sb().from('claude_drafts').select('*').eq('status', 'pending').order('created_at', { ascending: false }));
export const applyDraft = (id, payload) => run(sb().rpc('apply_draft', { p_draft: id, p_payload: payload ?? null }));
export const discardDraft = (id) => run(sb().from('claude_drafts').update({ status: 'discarded' }).eq('id', id));

// ---------------- settings ----------------
export const getSettings = () => run(sb().from('tutor_settings').select('*').eq('tutor_id', uid()).maybeSingle());
export const saveSettings = (patch) => run(sb().from('tutor_settings').update(patch).eq('tutor_id', uid()));

// ---------------- tutor admin ----------------
export const learnerAccounts = () => run(sb().rpc('learner_accounts'));
export const setLearnerPassword = (id, password) => run(sb().rpc('set_learner_password', { p_learner: id, p_password: password }));
export async function deleteLearnerAccount(id) {
  // Their uploaded work first (storage rules only let you remove it while they're still your learner)
  const paths = (await run(sb().rpc('learner_work_paths', { p_learner: id }))) || [];
  for (let i = 0; i < paths.length; i += 100) await sb().storage.from('work').remove(paths.slice(i, i + 100));
  await run(sb().rpc('delete_learner_account', { p_learner: id }));
}

// ---------------- StudyBridge admin (account details only) ----------------
export const isAdmin = () => run(sb().rpc('is_platform_admin'));
export const adminToMove = () => run(sb().rpc('admin_to_move'));
export const adminMoveTo = (email) => run(sb().rpc('admin_move_to', { p_email: email }));
export const adminInvited = () => run(sb().rpc('admin_invited'));
export const claimAdmin = () => run(sb().rpc('claim_admin'));

export const adminTutors = () => run(sb().rpc('admin_tutors'));
export const adminAccounts = (tutorId) => run(sb().rpc('admin_accounts', { p_tutor: tutorId || null }));
export const adminSetStatus = (id, status) => run(sb().rpc('admin_set_status', { p_user: id, p_status: status }));
export const adminSetPlan = (id, plan, limitCents, learners = null, until = null) =>
  run(sb().rpc('admin_set_plan', { p_user: id, p_plan: plan, p_ai_limit_cents: limitCents ?? null, p_learners: learners ?? null, p_until: until || null }));
export const adminSetPassword = (id, password) => run(sb().rpc('admin_set_password', { p_user: id, p_password: password }));
export async function adminDeleteAccount(id) {
  const r = await run(sb().rpc('admin_delete_account', { p_user: id }));
  // the server removes the files that belonged to the account
  callProf('cleanup').catch(() => {});
  return r;
}
export const adminSettings = () => run(sb().rpc('admin_settings'));
export const adminOverview = () => run(sb().rpc('admin_overview'));
export const adminProf = () => run(sb().rpc('admin_prof'));
export const adminSetProfSmallModel = (model) => run(sb().rpc('admin_set_prof_small_model', { p_model: model }));
// "Change this part": Prof changes one question, or just its mark scheme ('question' | 'scheme')
export const profRevise = (questionId, part, instruction) => run(sb().rpc('prof_revise', { p_question: questionId, p_part: part, p_instruction: instruction }));
export const adminSetProfCredit = (balanceCents, lowCents = null) => run(sb().rpc('admin_set_prof_credit', { p_balance_cents: balanceCents, p_low_cents: lowCents }));
export const adminTutor = (id) => run(sb().rpc('admin_tutor', { p_user: id }));
export const adminSetNote = (id, body) => run(sb().rpc('admin_set_note', { p_user: id, p_body: body }));
export const adminErrors = () => run(sb().rpc('admin_errors'));
export const adminResolveError = (id, resolved = true) => run(sb().rpc('admin_resolve_error', { p_id: id, p_resolved: resolved }));
export const adminFeedback = () => run(sb().rpc('admin_feedback'));
export const adminReplyFeedback = (id, reply, close = true) => run(sb().rpc('admin_reply_feedback', { p_id: id, p_reply: reply, p_close: close }));
export const adminAnnounce = (title, body, audience, until) => run(sb().rpc('admin_announce', { p_title: title, p_body: body, p_audience: audience, p_until: until || null }));
export const adminEndAnnouncement = (id) => run(sb().rpc('admin_end_announcement', { p_id: id }));
export const adminEditAnnouncement = (id, title, body, audience, until) =>
  run(sb().rpc('admin_edit_announcement', { p_id: id, p_title: title, p_body: body, p_audience: audience, p_until: until || null }));
export const adminDeleteAnnouncement = (id) => run(sb().rpc('admin_delete_announcement', { p_id: id }));
export const adminSetMinVersion = (v) => run(sb().rpc('admin_set_min_version', { p_version: v || null }));
export const listAnnouncements = () => run(sb().from('announcements').select('*').order('created_at', { ascending: false }).limit(50));
export const sendFeedback = (kind, body) => run(sb().rpc('send_feedback', { p_kind: kind, p_body: body, p_version: appVersion() }));
export const myFeedback = () => run(sb().from('feedback').select('*').order('created_at', { ascending: false }).limit(30));
export const appConfig = () => run(sb().from('app_config').select('min_version').eq('id', 1).maybeSingle());
export function appVersion() {
  return import.meta.env?.VITE_APP_VERSION || desktop?.version || null;
}
export function platformName() {
  if (desktop) return `desktop ${navigator.userAgent.includes('Mac') ? 'Mac' : navigator.userAgent.includes('Windows') ? 'Windows' : 'Linux'}`;
  const ua = navigator.userAgent;
  return /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : 'browser';
}
export const markSeen = () => run(sb().rpc('seen', { p_version: appVersion() || 'dev', p_platform: platformName() }));
export const adminSetSignups = (open) => run(sb().rpc('admin_set_signups', { p_open: open }));
export const adminSetProf = ({ key, model, defaultLimitCents }) =>
  run(sb().rpc('admin_set_prof', { p_key: key || null, p_model: model || null, p_default_limit_cents: defaultLimitCents ?? null }));
// Google Drive and OneDrive (public browser values only)
export const adminDrive = () => run(sb().rpc('admin_drive'));
export const adminSetDrive = (google, microsoft) => run(sb().rpc('admin_set_drive', { p_google: google, p_microsoft: microsoft }));
export const adminSetLivekit = (url, key, secret) => run(sb().rpc('admin_set_livekit', { p_url: url, p_key: key, p_secret: secret }));
export const adminLog = () => run(sb().from('admin_log').select('*').order('at', { ascending: false }).limit(200));

// ---------------- Prof (the AI assistant, tutors only) ----------------
// Wakes the Prof server. The database also does this by itself; this makes it instant.
export async function callProf(action = 'kick', extra = {}) {
  const s = getServer();
  const { data } = await sb().auth.getSession();
  const token = data.session?.access_token;
  if (!s || !token) return null;
  const r = await fetch(`${s.url}/functions/v1/prof`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: s.key, authorization: `Bearer ${token}` },
    body: JSON.stringify({ action, ...extra }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || (r.status === 404 ? 'The Prof server isn’t installed yet.' : `Prof server error ${r.status}`));
  return body;
}
const JOB_COLS = 'id,kind,status,prompt,attempt_id,result,progress,error,created_at,updated_at,finished_at,context';
export const profJobs = () => run(sb().from('prof_jobs').select(JOB_COLS).order('created_at', { ascending: false }).limit(40));
export const profJob = (id) => run(sb().from('prof_jobs').select(JOB_COLS).eq('id', id).maybeSingle());
// Every request ever made, newest first, a page at a time (Prof → History)
export function profHistory({ kinds = null, text = '', before = null, limit = 30 } = {}) {
  let q = sb().from('prof_jobs').select(JOB_COLS).order('created_at', { ascending: false }).limit(limit);
  if (kinds?.length) q = q.in('kind', kinds);
  const words = text.replace(/[%_*,()]/g, ' ').trim();
  if (words) q = q.ilike('prompt', `%${words}%`);
  if (before) q = q.lt('created_at', before);
  return run(q);
}
export const profUsage = () => run(sb().rpc('prof_usage'));

// ---------------- self-study: flashcards, practice, notes, goal ----------------
export const listCards = () => run(sb().from('cards').select('*').order('created_at', { ascending: true }).limit(5000));
export const myReviews = () => run(sb().from('card_reviews').select('*').eq('learner_id', uid()).limit(5000));
export const reviewCard = (cardId, grade) => run(sb().rpc('review_card', { p_card: cardId, p_grade: grade }));
export const syncMistakeCards = () => run(sb().rpc('sync_mistake_cards'));
export const addCards = (rows) => run(sb().from('cards').insert(rows.map((r) => ({ tutor_id: uid(), source: 'tutor', ...r }))).select());
export const addOwnCard = (row) => run(sb().from('cards').insert({ ...row, source: 'own', learner_id: uid(), created_by: uid(), tutor_id: me?.tutor_id }).select().maybeSingle());
export const profCards = (subjectId, topic, count = 12, note = '') =>
  run(sb().rpc('prof_cards', { p_subject: subjectId, p_topic: topic, p_count: count, p_note: note || null })).then((r) => (callProf().catch(() => {}), r));
export const startPractice = (mode, { subject = null, topic = null, count = 5, minutes = null } = {}) =>
  run(sb().rpc('start_practice', { p_mode: mode, p_subject: subject, p_topic: topic, p_count: count, p_minutes: minutes }));
export const practiceTopics = () => run(sb().rpc('practice_topics'));
export const studySummary = (learnerId = null) => run(sb().rpc('study_summary', { p_learner: learnerId || asLearner() }));
export const setStudyGoal = (minutes) => run(sb().rpc('set_study_goal', { p_minutes: minutes }));
export const myTopics = () => run(sb().rpc('my_topics'));
export const getStudyNotes = (learnerId = null) => run(sb().from('study_notes').select('*').eq('learner_id', learnerId || uid()));
export const saveStudyNotes = (subjectId, body) =>
  run(sb().from('study_notes').upsert({ learner_id: uid(), subject_id: subjectId, body_md: body, updated_at: new Date().toISOString() }, { onConflict: 'learner_id,subject_id' }));
export const logStudy = (seconds, subjectId = null) => logTime('study', subjectId, seconds);
export async function calendarLink(reset = false) {
  const token = await run(sb().rpc('my_calendar_token', { p_reset: reset }));
  const s = getServer();
  return s && token ? `${s.url}/functions/v1/prof?calendar=${token}` : null;
}
// ---------------- StudyBridge practice papers (made on the content account, checked twice) ----------------
// For one exam ('cie:0607'): the papers that are up, with their questions, answers and mark schemes (tutors only)
export const studybridgePapers = (exam) => run(sb().rpc('studybridge_papers', { p_exam: exam }));
// A copy as a draft test of the tutor's own (they check it, then give it to learners); gives the new test's id
export const copyStudybridgePaper = (id) => run(sb().rpc('copy_studybridge_paper', { p_assignment: id }));
export const saveSelfMarks = (attemptId, marks) => run(sb().rpc('save_self_marks', { p_attempt: attemptId, p_marks: marks }));

// ---------------- syllabus & coverage ----------------
export const profSyllabus = (subjectId, label, note = '') => run(sb().rpc('prof_syllabus', { p_subject: subjectId, p_label: label, p_note: note || null })).then((r) => (callProf().catch(() => {}), r));
// Prof reads the tutor's own syllabus PDF: its text (or, for a scanned one, pictures of its pages)
export async function profSyllabusFromPdf(subjectId, blob, name, label = '', note = '') {
  const { pdfAllText, renderPdfPages } = await import('../ui/PdfViewer.jsx');
  const { text } = await pdfAllText(blob);
  let source;
  if (text.replace(/\[page \d+\]|\s/g, '').length > 800) {
    const path = `${uid()}/prof/${uuid()}.txt`;
    await run(sb().storage.from('library').upload(path, new Blob([text], { type: 'text/plain' }), { contentType: 'text/plain' }));
    source = { text_path: path, name };
  } else {
    // no text in it (a scan): pictures of its first pages
    const r = await renderPdfPages(blob, Array.from({ length: 16 }, (_, i) => i + 1), { maxSide: 1500, quality: 0.8 });
    const pages = [];
    for (const p of r.pages) {
      const path = `${uid()}/prof/${uuid()}.jpg`;
      await run(sb().storage.from('library').upload(path, await p.blob.arrayBuffer(), { contentType: 'image/jpeg' }));
      pages.push({ path, label: `page ${p.page}` });
    }
    if (!pages.length) throw new Error('Couldn’t open that PDF.');
    source = { pages, name };
  }
  const r = await run(sb().rpc('prof_syllabus', { p_subject: subjectId, p_label: label || '', p_note: note || null, p_source: source }));
  callProf().catch(() => {});
  return r;
}
// Teaching plans: one per subject, by week, month or chapter
export const getPlan = (subjectId) => run(sb().from('teaching_plans').select('*').eq('subject_id', subjectId).maybeSingle());
export const savePlan = (row) => run(sb().from('teaching_plans').upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: 'subject_id' }).select().maybeSingle());
export const deletePlan = (subjectId) => run(sb().from('teaching_plans').delete().eq('subject_id', subjectId));
export const profPlan = (subjectId, kind, start, end, lessons = null, note = '') =>
  run(sb().rpc('prof_plan', { p_subject: subjectId, p_kind: kind, p_start: start, p_end: end, p_lessons: lessons, p_note: note || null })).then((r) => (callProf().catch(() => {}), r));
export const coverage = (subjectId) => run(sb().rpc('coverage', { p_subject: subjectId }));
// The tutor's own call on a topic for a learner: 'taught' | 'not_yet' | 'weak' | 'developing' | 'strong',
// or null to go back to what lessons, work and marked answers say
export async function setTopicState(learnerId, topicId, state) {
  if (state) return run(sb().from('taught_topics').upsert({ learner_id: learnerId, topic_id: topicId, tutor_id: uid(), state }, { onConflict: 'learner_id,topic_id' }));
  return run(sb().from('taught_topics').delete().eq('learner_id', learnerId).eq('topic_id', topicId));
}
export const setTaught = (learnerId, topicId, on) => setTopicState(learnerId, topicId, on ? 'taught' : null);
// Put a list of topics into a subject: adds the new ones, updates codes/details of ones with the same name.
// With reorder, the subject's topics then follow the list's order (the syllabus order); topics not in the
// list keep their order after them. Matching topics keep their id, so questions, flashcards and coverage stay.
export const topicKey = (name) => String(name || '').toLowerCase().replace(/^\s*(?:[a-z]{1,3}\s?)?\d+(?:\.\d+)*[a-z]?[.):]?\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
export async function applyTopics(subjectId, list, existing = [], { reorder = false } = {}) {
  const byName = new Map(existing.map((t) => [topicKey(t.name), t]));
  let pos = existing.reduce((m, t) => Math.max(m, t.position || 0), -1) + 1;
  const order = [];
  for (const t of list) {
    const old = byName.get(topicKey(t.name));
    if (old) {
      await run(sb().from('topics').update({ code: t.code || old.code || null, details: t.details?.length ? t.details : old.details || [] }).eq('id', old.id));
      if (!order.includes(old.id)) order.push(old.id);
    } else {
      const row = await run(sb().from('topics').insert({ subject_id: subjectId, name: t.name.trim(), code: t.code || null, details: t.details || [], position: pos++ }).select('id').maybeSingle());
      if (row?.id) order.push(row.id);
    }
  }
  if (!reorder) return;
  const rest = [...existing].sort((a, b) => (a.position || 0) - (b.position || 0)).map((t) => t.id).filter((id) => !order.includes(id));
  const was = new Map(existing.map((t) => [t.id, t.position]));
  for (const [i, id] of [...order, ...rest].entries()) if (was.get(id) !== i) await run(sb().from('topics').update({ position: i }).eq('id', id));
}
export const profSettings = () => run(sb().from('prof_settings').select('*').eq('tutor_id', uid()).maybeSingle());
export const saveProfSettings = (patch) =>
  run(sb().from('prof_settings').upsert({ tutor_id: uid(), ...patch, updated_at: new Date().toISOString() }, { onConflict: 'tutor_id' }));
export async function profAsk(prompt, { learnerIds = [], pages = [], books = [], replyTo = null } = {}) {
  // pages: [{ blob, label }] images of book pages, kept in the tutor's own library folder until Prof has read them
  // books: [{ file_id, name, pages, outline }] whole PDFs: Prof asks for the pages it needs
  const stored = [];
  for (const p of pages) {
    const path = `${uid()}/prof/${uuid()}.jpg`;
    await run(sb().storage.from('library').upload(path, await p.blob.arrayBuffer(), { contentType: p.blob.type || 'image/jpeg' }));
    stored.push({ path, label: p.label });
  }
  const r = await run(sb().rpc('prof_ask', { p_prompt: prompt, p_context: { learner_ids: learnerIds, pages: stored, books, ...(replyTo ? { reply_to: replyTo } : {}) } }));
  callProf().catch(() => {});
  return r;
}
// Prof asked to see pages of a book: open it here, take pictures of those pages and send them
export async function profProvidePages(job) {
  const need = job.result?.need_pages;
  if (!need) return;
  const f = (await listFiles()).find((x) => x.id === need.file_id);
  const out = [];
  if (f) {
    const { renderPdfPages } = await import('../ui/PdfViewer.jsx');
    const r = await renderPdfPages(await getBlob('library', f.storage_path), need.pages);
    for (const p of r.pages) {
      const path = `${uid()}/prof/${uuid()}.jpg`;
      await run(sb().storage.from('library').upload(path, await p.blob.arrayBuffer(), { contentType: 'image/jpeg' }));
      out.push({ path, label: `${f.name}, PDF page ${p.page}` });
    }
  }
  await run(sb().rpc('prof_pages', { p_job: job.id, p_pages: out }));
  callProf().catch(() => {});
}
export async function profMark(attemptId) {
  const r = await run(sb().rpc('prof_mark', { p_attempt: attemptId }));
  callProf().catch(() => {});
  return r;
}
export const profCancel = (id) => run(sb().rpc('prof_cancel', { p_job: id }));
export async function profRetry(id) {
  await run(sb().rpc('prof_retry', { p_job: id }));
  callProf().catch(() => {});
}

// ---------------- classroom gaps (7 Nov 2026) ----------------
// Google Drive and OneDrive: copies for each learner, made in the teacher's browser
export const drivePeople = (assignmentId) => run(sb().rpc('drive_people', { p_assignment: assignmentId }));
export const driveCopiesSave = (assignmentId, rows) => run(sb().rpc('drive_copies_save', { p_assignment: assignmentId, p_rows: rows }));
export const driveCopySet = (ids, what) => run(sb().rpc('drive_copy_set', { p_ids: ids, p_what: what }));
export const myDriveCopies = (assignmentId) => (asLearner() ? Promise.resolve([]) : run(sb().rpc('my_drive_copies', { p_assignment: assignmentId })));
export const driveCopyAsk = (assignmentId) => run(sb().rpc('drive_copy_ask', { p_assignment: assignmentId }));
export const myDriveEmail = () => run(sb().rpc('my_drive_email'));
export const setDriveEmail = (email) => run(sb().rpc('set_drive_email', { p_email: email || null }));
// Peer review
export const peerGiveOut = (assignmentId) => run(sb().rpc('peer_give_out', { p_assignment: assignmentId }));
export const peerOverview = (assignmentId) => run(sb().rpc('peer_overview', { p_assignment: assignmentId }));
export const peerCheck = (id, action, note = null) => run(sb().rpc('peer_check', { p_id: id, p_action: action, p_note: note }));
export const myPeerReviews = () => (asLearner() ? Promise.resolve([]) : run(sb().rpc('my_peer_reviews')));
export const peerReviewOpen = (id) => run(sb().rpc('peer_review_open', { p_id: id }));
export const savePeerReview = (id, { comments = {}, answers = [], rubric = {} }, submit = false) =>
  run(sb().rpc('save_peer_review', { p_id: id, p_comments: comments, p_answers: answers, p_rubric: rubric, p_submit: !!submit }));
export const peerReceived = (attemptId) => (asLearner() ? Promise.resolve(null) : run(sb().rpc('peer_received', { p_attempt: attemptId })));
export const peerReport = (id, reason) => run(sb().rpc('peer_report', { p_id: id, p_reason: reason }));
// Similar answers (for teachers marking)
export const similarity = (attemptId) => run(sb().rpc('similarity', { p_attempt: attemptId }));
export const similarityPair = (responseId, otherId) => run(sb().rpc('similarity_pair', { p_response: responseId, p_other: otherId || null }));
export const similarityOverview = (assignmentId) => run(sb().rpc('similarity_overview', { p_assignment: assignmentId }));

// ---------------- Canvas gaps, part 1 (16 Nov 2026) ----------------
// Steps: a class's topics in order, each opening once the one before is done
export const classSteps = (classId) => run(sb().rpc('class_steps', { p_class: classId }));
export const saveClassSteps = (classId, steps) => run(sb().rpc('save_class_steps', { p_class: classId, p_steps: steps }));
export const openStepEarly = (stepId, learnerId, on = true) => run(sb().rpc('open_step_early', { p_step: stepId, p_learner: learnerId, p_on: on }));
export const mySteps = () => run(sb().rpc('my_steps'));
// Group work: one hand-in counts for the group
export const workGroups = (assignmentId) => run(sb().rpc('work_groups', { p_assignment: assignmentId }));
export const saveWorkGroups = (assignmentId, groups) => run(sb().rpc('save_work_groups', { p_assignment: assignmentId, p_groups: groups }));
// Late rules: don't take marks off on one hand-in (or put it back)
export const setLateWaive = (attemptId, waived) => run(sb().rpc('set_late_waive', { p_attempt: attemptId, p_waived: waived }));
// Results question by question (teachers)
export const workResults = (assignmentId) => run(sb().rpc('work_results', { p_assignment: assignmentId }));
// A new school year: copy a class; move a centre's or school's learners up a year (and undo it)
export const copyClass = (classId, name, what = {}) => run(sb().rpc('copy_class', { p_class: classId, p_name: name, p_what: what }));
export const newYearInfo = () => run(sb().rpc('new_year_info'));
export const moveUpYear = (putAway, again = false) => run(sb().rpc('move_up_year', { p_put_away: !!putAway, p_again: !!again }));
export const undoMoveUp = (id) => run(sb().rpc('undo_move_up', { p_move: id }));

// ---------------- Canvas gaps, part 2 (17 Nov 2026) ----------------
// Reading passages several questions share
export const listPassages = (assignmentId) => run(sb().from('question_passages').select('*').eq('assignment_id', assignmentId).order('position').order('created_at'));
// The gradebook for the year (term null) or one term; final grades; what learners see
export const classGradebookTerm = (classId, term) => run(sb().rpc('class_gradebook', term ? { p_class: classId, p_term: term } : { p_class: classId }));
export const setFinalGrade = (classId, learnerId, term, grade, note) => run(sb().rpc('set_final_grade', { p_class: classId, p_learner: learnerId, p_term: term || 0, p_grade: grade, p_note: note || null }));
export const myGrades = () => run(sb().rpc('my_grades'));
// Second marking
export const secondMarkers = () => run(sb().rpc('second_markers'));
export const secondMarkAsk = (assignmentId, markerId, share = 100, attempts = null) => run(sb().rpc('second_mark_ask', { p_assignment: assignmentId, p_marker: markerId, p_share: share, p_attempts: attempts }));
export const secondMarkQueue = () => run(sb().rpc('second_mark_queue'));
export const secondMarkDetail = (id) => run(sb().rpc('second_mark_detail', { p_id: id }));
export const secondMarkSave = (id, marks, note, done = false) => run(sb().rpc('second_mark_save', { p_id: id, p_marks: marks, p_note: note || null, p_done: done }));
export const secondMarkCancel = (id) => run(sb().rpc('second_mark_cancel', { p_id: id }));
export const secondMarkAgree = (id, take) => run(sb().rpc('second_mark_agree', { p_id: id, p_take: take }));
export const secondMarksFor = (assignmentId) => run(sb().rpc('second_marks_for', { p_assignment: assignmentId }));
// Office hours
export const officeHoursMine = () => run(sb().rpc('office_hours_mine'));
export const saveOfficeHours = (hours) => run(sb().rpc('save_office_hours', { p_hours: hours }));
export const officeTeachers = () => run(sb().rpc('office_teachers'));
export const officeSlots = (teacherId) => run(sb().rpc('office_slots', { p_teacher: teacherId }));
export const bookOfficeHour = (teacherId, startsAt, how, note) => run(sb().rpc('book_office_hour', { p_teacher: teacherId, p_starts: startsAt, p_how: how || null, p_note: note || null }));
export const cancelOfficeBooking = (id) => run(sb().rpc('cancel_office_booking', { p_id: id }));
