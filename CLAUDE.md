# StudyBridge — notes for Claude

Read this first in any new chat. It's the hand-off from the chat that built 1.0–1.5.

## What it is
A tutor–learner app by Aaryan Chouhan (GitHub aaryanc-1): Electron desktop app (Windows/Mac) plus a
phone web app, React 19 + Vite (`base: './'`, hash routing), Supabase behind it. Not sold yet; Aaryan is
the only tutor and his sister is a test learner. It's meant to become a paid product for other tutors.

- **Database:** `supabase/setup.sql` (RLS, SECURITY DEFINER functions, pg_cron). Safe to re-run; CI's `server` job runs it
  on every release (secret SUPABASE_DB_URL is set; seen running on 28 Oct 2026), so nothing needs pasting.
- **Prof** (the tutor-only AI assistant): Supabase edge function `supabase/functions/prof/index.ts`
  (service role, `--no-verify-jwt`). CI's `server` job deploys it on every release (SUPABASE_ACCESS_TOKEN). It also
  serves the calendar (ICS) links.
- **Accounts:** one sign-in page; the role decides tutor / learner / admin. The admin is a separate
  account (role 'admin', `aaryanchouhan1+admin@gmail.com`). No authenticator/two-step.
- **Releases:** `.github/workflows/build.yml` builds version 1.1.<run>, publishes to the public repo
  `aaryanc-1/studybridge-releases` (desktop auto-updates) and the website + phone app to its `gh-pages` branch.
  Since 7 Oct 2026 the domain is **gostudybridge.com** (bought on Cloudflare): Cloudflare Pages (project `studybridge-releases`)
  serves that branch, so the website is https://gostudybridge.com and the app https://gostudybridge.com/app/.
  Old aaryanc-1.github.io links redirect there (website at once; the app unless someone is signed in, who gets a note).
- **Logo:** `brand/` → `npm run icons` (scripts/make-icons.py) makes every icon.

## Tests (run before every commit)
- `npm test` — PGlite runs the real setup.sql (`test/db.test.mjs`), fake Supabase/Claude/Stripe/Resend, Prof, website (93)
- `npm run product` and `npm run walkthrough` — Playwright end-to-end, screenshots in `test/screenshots`

## Rules Aaryan set (always)
- Never ask him to paste keys or secrets in chat. Keys go in app settings, Admin, or the server.
- Learners never use AI. Everything AI-made needs tutor approval (admin approval for shared StudyBridge content).
- Tutors never see Prof money or usage; only the admin does.
- Never host or redistribute exam-board papers. Official papers stay private to the tutor who imports
  them; only original (tutor- or Prof-written) papers are shared.
- When he says "discuss", discuss before building. The landing page is built only when he says "build".
- Commit as `git -c user.name="Aaryan Chouhan" -c user.email="aaryanchouhan1@gmail.com" commit`.
- Plain, friendly wording in the app; explain setup steps simply (he's not a database person).
- Keep the master doc updated after each release. A full copy is in `docs/MASTER.md` (features, setup,
  costs and draft pricing, roadmap, known issues, changelog). If the Claude Docs version isn't reachable
  from this account, make a new Claude Doc from `docs/MASTER.md` and keep both in step. Done 5 Oct 2026:
  the master is now the Claude Doc at https://claude.ai/code/artifact/3b8ca1b2-2874-4413-9c2a-d73cdb1eed8f

## Done so far
1.0 core (assignments, marking, lessons, live video, offline, lockdown) · 1.1 service (tutor approval,
Admin, Prof on the server, auto-update, backups) · 1.2 past papers, question bank, practice, parent
reports · 1.3 separate admin account, exams per subject, IB filing · 1.4 crash reports, admin pages,
syllabus + coverage map, Study (flashcards, daily quiz, drills, formula sheets, goal/streak),
self-marking, calendar link, StudyBridge practice papers · coverage you can set, Admin → Prof page
(credit countdown) · 1.5 (app 1.1.30) new logo, getting-started checklist, polish.
1.6 part 1: weekly lessons (`lesson_series` → `sessions` with series_id/series_date, made 8 weeks ahead and topped
up hourly by pg_cron `studybridge-lessons`), skip / move / change-from-here / stop, reminders a day and 15 minutes
before (`_lesson_reminders`), both time zones shown, learners' own ntfy phone alerts (`phone_alerts`).
1.6 part 2: mock exams (`mocks`; papers are assignments with `mock_id`/`mock_position`), grade boundaries per exam and
session (`grade_boundaries`, tutor-only; `_grade_for` scales them to the mock's total; `mock_results`, `my_mocks`,
`mock_history`; latest released mock grade in `_report_numbers`), Prof reads a grade-threshold PDF (job kind
`boundaries`, tutor saves what they check), syllabus shown in order with subtopics and "Set up the whole syllabus"
merging (`applyTopics(..., { reorder: true })`), Library tabs renamed "My files" and "Lesson notes", Prof page shows
the latest 5 requests + History (`/prof/history`).
1.6 part 3: parent accounts (role 'parent', never a tutor_id, so no tutor/learner tables open; `parent_links`,
`parent_invites` with codes 'P'+10 hex, `accept_parent_invite`, `parent_children`, `parent_view` hand out only approved
reports, upcoming lessons/due dates, released marks, topics, released mock grades, exam countdown; learner and tutor
see/remove links via `learner_parents`/`remove_parent`). Weekly report is now a template (`ReportCard.jsx`, prints
as PDF) filled from `_report_numbers`; the tutor writes only a comment (Prof can suggest one) and approves; approving
needs a linked parent or the learner's WhatsApp/email switch. Parent app: `src/screens/parent/ParentApp.jsx`.
1.6 part 4 + fixes: data saver per device (`src/lib/device.js`: smaller photos, PDFs by range requests page by page,
pictures on tap, low/audio-only live video; never for exam cameras), light/dark/auto appearance (`data-theme` on <html>,
dark tokens at the end of styles.css). Lockdown has no Leave button: each try to leave is a strike (`lockdown_strike`,
`assignments.leave_warnings`, default 1 warning), then `_hand_in`; forced exits reopen the exam and count; `_auto_hand_in`
(pg_cron every minute) hands in timed-out attempts; tutor ends early with `end_attempt` (hand in / cancel). Account
switcher (`src/lib/accounts.js`) only on a device where the admin account signed in. The installed shell's fingerprint
includes build/icon.png, so a new logo reinstalls the shell. Syllabus from the tutor's PDF (text, or pictures if scanned)
via `prof_syllabus(..., p_source)`; teaching plans (`teaching_plans`, one per subject; `src/lib/plan.js` spreads evenly,
`prof_plan` asks Prof). Supabase: "Confirm email" is off and Site URL is the phone web app (Aaryan, 6 Oct 2026).
1.6 part 5: drawings are marked from a picture (`strokesPicture` in DrawingPad; old attempts get pictures on the tutor's
side via `ensureDrawingPictures`); Prof's `read_as`/`tutor_note` go to `responses.prof_note`, tutor-only, never in learner
feedback. `src/ui/MathText.jsx` shows feedback/comments/solutions as finished text with a maths keyboard; `plainMaths`
(`src/lib/plain.js`) for WhatsApp/email. Selling basics: forgot password (Supabase email, `NewPassword` in App.jsx),
`export_my_data` → ZIP (`src/lib/zip.js`), `delete_my_account('DELETE')`, plans Free 1 / Starter 5 ($15/mo, $150/yr) /
Pro 25 ($29/mo, $290/yr), limits off until Admin → Selling switches `enforce_plans` on. Ready but off: Google sign-in
(`google_on`, web/phone only), Resend email (`email_from` + key; reports email straight from StudyBridge), Stripe
(checkout/billing in Prof, webhook `prof?stripe=webhook` → `_set_paid_plan`; shown once a secret key and a price exist).
Website: `website/` (one config `site.config.json` for name, prices, currencies; `scripts/build-website.mjs`), published by
CI at the releases repo's Pages root next to `app/`; links `app/#start=tutor|invite|parent|signin` open the right screen.
2.0 step 2 (website 2.0): students first ("Get exam-ready, step by step"), "Where do you fit?" cards, a free exam
countdown (sessions per board in `site.config.json` → `boards[].sessions`), subjects by board (`boards[].levels`, also
`website/subjects.html` with search and "Ask for a subject"), Prof's rules, accessibility, browser vs desktop, tutors +
pricing, FAQ, early-access form → `join_early_access` (anon RPC; table `early_access`, RLS on, no policies; the Owner reads
it in Admin → Selling via `admin_early_access`, with CSV download). Shared header/footer come from build-website.mjs; the
form gets the public Supabase URL/key from env `SB_URL`/`SB_KEY` at build time and hides itself without them.
Website pages (7 Oct 2026): Home (index.html: the introduction, who it's for, how it works, countdown teaser, subjects,
trust), students.html, tutors.html (pricing), parents.html, schools.html, subjects.html, download.html, terms, privacy.
The menu comes from `PAGES` in build-website.mjs; shared pieces live in `website/partials/` and are dropped in with
`{{name:arg}}` (e.g. `{{early:parent}}` presets the form's role, `{{countdown:}}`).
2.0 step 3 (fixes from 6 Oct): lockdown text says the assignment's kind (`log_lockdown_event` swaps "the exam" for
"the test" etc.; `forKind` in format.js for older events); the Marking Total card is sticky (`.mark-side`/`.mark-total`,
plus `.mark-bar` under 900px); `finish_marking(p_attempt, p_release, p_feedback, p_redo)`: "Return marks" is final and
clears redo ticks, "Return marks and ask to redo N" sends them back, "Save, return later" never releases; Prof no longer
sets redo (it can suggest one in tutor_note); `_fix_newlines` (SQL) / `fixNewlines` (Prof) turn a written-out "
" into a
line break; blank or rubbed-out drawings are `answer.blank` (`drawn()` in questions.js) and Prof gets "nothing drawn";
plans come from a list (`profiles_plan_check`: free, starter, pro, custom + `plan_learners`, complimentary + `plan_until`;
`_tutor_limit`; old typed names became complimentary; `PLANS`/`planName` in format.js).
Fixes and polish (8 Oct 2026): tutor Home "Coming up" drops work everyone has handed in ("1 of 2 handed in");
desktop updater keeps the version that was running as a spare and tidies old folders only at start (`tidy` in
updater.cjs), `app:restart` IPC + a "StudyBridge was updated, restart" bar when a lazily loaded part fails (main.jsx,
`vite:preloadError`); an account menu on every screen (`AccountMenu` in Shell.jsx: Settings, switch account, Sign out);
parents get four tabs (This week, Coming up, Marks, Settings; child picker for 2+ children) and a bigger phone menu
(`theme-parent`); text size per device (`applyTextSize`/`setTextSize` in device.js: CSS zoom, parents start on Large);
the welcome screen has the website's look and a link back to gostudybridge.com; the website shows "Open my StudyBridge"
when `sb.auth` is in localStorage (same origin), and the old-address redirect checks `sb.auth` (the app's session key).
Email: hello@ (website) and support@ (inside the app) forward to gostudybridge.hq@gmail.com via Cloudflare Email Routing.
`outgoing_emails` queue + `_email_us(box, …)`: website Contact page (`contact_messages`, anon `send_contact`), early access
and subject requests go to hello@; in-app "Contact StudyBridge" (`send_feedback`) to support@, each with reply-to the
person; Prof's `sendQueued()` sends them through Resend on every kick once Admin → Selling has the Resend key + sender.
Weekly report emails reply to the tutor. Admin → Selling shows website messages and the email queue.
Account menu fix (8 Oct): its classes are `acct-side`/`acct-top` (the old `side` class picked up the sidebar's own
styles and clipped the menu); in the sidebar it floats (fixed) above the button. Drafts (Prof's work, copied papers,
lesson notes) can be discarded from Prof → "Waiting for you" or inside the draft (`useDiscardDraft` in ClaudeInbox.jsx).
test/product.mjs runs on Windows too: `CHROMIUM` = Edge's path (no Playwright browsers installed on Aaryan's PC).
Website 3 (9 Oct 2026): a separate Pricing page (website/pricing.html; a who-are-you picker whose tabs open from the
address, pricing.html#students|tutors|parents|schools; the tutors and students pages link to it instead of showing prices);
Pricing in the menu (`PAGES`); the footer has no email (the Contact link and contact.html carry hello@) and even columns;
livelier pages: drifting colour behind each opening, shimmering italic headline words, rotating "Made for …", a tilting plan
card with floating chips, cards that light up under the pointer (`.spot`), grids that arrive one by one (`.stagger`, set by
site.js), numbers that count up (`data-count`), two rows of subjects drifting past (`marqueeA/B`); all off with reduced
motion. A `.who` class used to leak the section background into the price cards (now `.who-sec` and `.plan .blurb`).
Learner invites are 8-digit codes (`_new_invite_code()`, shown "4829 1375"); the tutor's message has a link
`app/#join=<code>` that fills the code in (Welcome.jsx), or the learner types it; `decodeInvite` accepts the code, the link,
a whole pasted message or the old SB1 token. A wrong code is counted in `invite_tries` and `accept_invite` returns no
profile (an error would undo the count; api.acceptInvite turns it into "That code isn't right"); 10 wrong codes in an hour
and that account waits. Parent invites are unchanged (P + 10 hex, SB1 message). test/walkthrough.mjs also runs on Windows.
One flowing background on every page (9 Oct): `.aurora` (added by build-website.mjs's header) holds four soft colour
fields; site.js sets `--p` (scroll progress) and each field's `--o`, so teal, gold, blue and green fade into one another
as you scroll and back as you scroll up. The old per-section hero glows are off; banded sections fade in and out
(gradient backgrounds) and cards are slightly see-through (`--card` is translucent on the website only).
Later the same day: sections draw no bands at all (one continuous page), and every page asks for `site.css?v=<hash>`,
`site.js?v=<hash>` and `config.js?v=<version>`, because Cloudflare lets browsers keep site.css for 4 hours (Aaryan saw
the old look). App: Ctrl+, (Cmd+,) opens Settings from anywhere; the update banner also shows "Downloading…" and
"couldn't update" (Try again / Download from gostudybridge.com/download), and a desktop-shell install says it closes,
installs and reopens. A shell update after 1.1.56 can look stuck when the app hides in the tray (keep in background):
the installer can't replace a running app, so quit from the tray first.
Launch 1 part 1 (9 Oct 2026), students on their own: they are learners (`self_learner`) whose tutor is the content
account (`profiles.is_studybridge`, a tutor account the Owner picks in Admin → Students with `admin_set_content_account`;
its `_tutor_limit` is unlimited). Every catalogue subject (87, from site.config.json `boards[].levels`, keyed
`board:level:code` in `src/lib/catalogue.js`) is a subject of that account (`subjects.catalogue/board/level/code/live`,
added by `admin_seed_catalogue`); a subject opens to students when the content account ticks "Open to students"
(Structure.jsx, `live`). "I'm a student" shows on the welcome screen (and `#start=student`) only when
`app_config.students_open` (Admin switch, `public_settings().students_open`); `start_self_learner` needs grade 8+ (younger:
a parent's account, part 3) and sets a 7-day `trial_until`. SelfStudy.jsx: `SelfSetup` (board → level, IB skips it →
open subjects → exam session or own date → hours a week; `self_setup` sets learner_subjects, exam_date/label,
study_goal_min, plan_start, setup_done; `/setup` runs it again) and `SelfPlan` on Today (topics spread week by week to the
exams with `spreadEvenly`, last part for papers and a mock). `studentAccess` (src/lib/students.js): paid (`paid_until`,
`paid_plan` monthly|pass) or trial, else `TrialOver` (Progress and Settings stay open). Admin → Students lists them,
"Mark as paid" (Monthly = a month; Exam pass = about 60 days past the first exam), "+7 days free". The trial is enforced
in the app only so far (tighten on the server in part 4). Aranya's maths is 0607, the first subject to fill.
New logo (9 Oct 2026, waiting for the next build): brighter teal figures, a yellow head, a three-page book and a navy
"StudyBridge". Aaryan's files came on a solid black background; brand/logo-mark.png and brand/logo-wordmark.png are
transparent copies (alpha from brightness, the text as solid navy), then `npm run icons` (on Windows:
`python scripts/make-icons.py`). The mark is wider, so `Logo` is 1.62× its height wide. The update that ships it
reinstalls the desktop shell once (build/icon.png is in its fingerprint).
Launch 1 part 2 (9 Oct 2026), StudyBridge's own content: the Owner makes it in Claude Desktop with the connector (1.1.0)
signed in as the content account; content tools refuse any other account (`_content_me()`). Tools → RPCs: content_overview
(`content_status`), set_syllabus (`content_set_syllabus`, topics by name, `details` = subtopics), add_questions
(`content_add_questions` → bank_questions owner = content account, `status 'review'`, `hint_md`, `check_result.state`
'waiting' or 'problems'), add_lesson (`content_add_lesson`, same title replaces, visible when it passes), add_flashcards
(`content_add_cards`), add_practice_paper (`content_add_paper`: a self-marked 'test', draft until every question passes,
says "Not affiliated with or endorsed by"). Plain checks in `_content_problems` (complete, $ and { pair up, answer fits the
type, ©/UCLES flagged). The second check runs in a NEW chat (prompt `check_waiting`): questions_to_check
(`content_to_check`, never answers/hints/solutions) → submit_checks (`content_submit_checks`; `_content_compare`: choices
and numbers (±0.5%) compared, steps by normalised final line, written answers come back as `compare_these`) →
confirm_checks. Passed → approved/live (`_content_mark`, `_content_paper_ready`); failed → Admin → Content
(`admin_content_review`, `admin_content_decide` approve/fix/hide/remove, badge in the admin menu). Students on their own
see practice with "Show a hint" (`questions.hint_md`, `questions.bank_id` copied by start_practice), and "Report a
problem" on questions, lessons and flashcards (`report_content` → `content_reports`, admin notification + email to
support@; the item stays up, Aaryan's choice; `admin_report_done` with an optional reply). Pay by card: two Stripe
Payment Links in Admin → Students (`admin_set_pay_links`, `student_pay_links`); `PayOptions` adds
`client_reference_id=<account id>`; the exam pass link uses quantity = months to the exams. Students can now use Contact
StudyBridge (`send_feedback` allows self-learners); Settings has "Your plan" for them; their wording no longer says "your
tutor". Practice papers and the Study page's practice can be opened from the plan (`/study?subject=&topic=`).
Later on 9 Oct (Aaryan): no Claude Desktop for tutors and no live-video keys for them. The connector (1.2.0) has only the
content tools plus list_library/read_pdf and signs in only as the content account (tutor tools and the mark_latest /
weekly_report prompts are gone); Settings → Claude Desktop shows only on the content account (`me.is_studybridge`);
Marking has no "mark with Claude Desktop". Settings has no Live video section: `live_pass` uses StudyBridge's shared
LiveKit (Admin → StudyBridge settings) first and a tutor's old keys only if that isn't set. Account switching: the
device remembers the admin account used it (`sb.adminDevice` = server URL), so signing out of admin no longer hides
switching; the account menu has "Add another account".
Basic fixes (10 Oct 2026, from an audit Aaryan asked for): tapping an assignment or lesson notes opens options (Edit,
Post now / Hide from learners, Handed in, Duplicate, Delete) and lists split into Not posted yet / Waiting for hand-ins /
Everyone has handed in (`AssignmentOptions`, `quickPost` and `checkReady` in AssignmentEditor.jsx; `LessonOptions` in
Library.jsx); Marking has a "Not handed in" tab; editors ask before you leave with unsaved changes (`useLeaveGuard` in kit.jsx;
`go(path, { force: true })` after a save); saving something already posted stays on the page; My files splits shared and
hidden with Show/Hide and Delete on each row; tutors can delete their own messages and edit flashcards; the question bank
has Write a question, a Reject confirm and a Rejected list; reports can be skipped (`skip_report`, status 'skipped') or
withdrawn (`withdraw_report`); "Let them try again" reopens a hand-in (`reopen_attempt`: answers kept, marks cleared, time
left with at least 5 minutes); mocks have "Post all papers" and a subject picker; confirms on topic removal, invite
cancelling and draft discarding; subject deletion lists everything it deletes; failed deletes say so. Learners: My cards (edit
or delete own and mistake cards), To do sorted by due date, own practice can be cleared (`hide_my_practice`,
`assignments.learner_hidden`), Today's "Marks back" counts this week. Parents: overdue first in Coming up, and Settings →
Your children → Stop following (`parent_unlink`).
Website (10 Oct 2026): an Apple-style layer at the end of website/site.css (from emilkowalski/skills apple-design): system
fonts (no Google Fonts), tight display tracking, a glass header whose links never wrap (menu button under 1180px), pill
buttons that press in on touch, solid quiet cards, no idle loops (bob, float, pulse, shimmer, flow), and rules for reduced
motion, reduced transparency and more contrast. Pages and wording unchanged. Same day, Aaryan found it too spaced out: a "Tighter" block at the very end of site.css halves section padding (64px, 44px on phones), shrinks h1/h2 and the gaps (the home page is about 17% shorter).
Updater bug (10 Oct 2026): after the shell downloads a new bundle (state 'ready', pending), a later check (or "Check now")
finds nothing newer than the pending one and sets 'up-to-date', which hid the restart bar while the old version kept running.
Fixed in the app, not the shell (a shell change forces everyone to reinstall): `restartWaiting(st)` in Shell.jsx (status still
has kind 'restart' and the waiting version, newer than `current`) shows the bar and Settings' "Restart now" (`desktop.restart()`).
Done 21 Oct 2026 with the Google sign-in shell change.
From Aaryan's testing (10 Oct 2026): "Time each day" (Progress.jsx) has a scale with round halves, the time on each bar
(a week), and a hover/tap card with the day's subjects (`learner_summary` by_day now carries `subjects`); the formula sheet sits
under Practice on Study with "Start with my topics"; "Mistake cards" are "Cards from mistakes", explained, and the tutor can
see them (`MistakeCards` in Study.jsx, `api.learnerMistakeCards`). Welcome choices: I'm studying on my own (students), I have a
code from my tutor, I'm a tutor, I'm a parent. Student sign-up opens by itself once a subject is open to students; the Admin
switch only pauses it (`app_config.students_paused`; `students_open` is no longer used). The student setup lists only boards,
levels and subjects that are open. Nothing says "coming soon" (Aaryan: we launch when it's ready), on the website or in the app.
Prices B (10 Oct 2026): Essentials $5/$4/$3 (unchanged), Plus $8/$6/$4, students $11 a month or an exam pass at $9 a month.
Website: features.html (Prof first, as "Meet Prof": StudyBridge's AI teaching assistant for tutors; never says Claude; the
privacy page still names Anthropic as the AI provider, as privacy law needs); the menu is Students, Tutors, Parents, Schools,
Features, Pricing, Subjects (Get the app is in the footer and the phone menu); the "With Prof" badge links to features.html#prof;
student plan buttons start the free week in the app.
Updates by themselves (10 Oct 2026, Aaryan: the bar only showed after Check for updates, because the shell checks 15 s after
opening and then every 3 hours, and the app lives in the tray). No shell change: `src/lib/autoupdate.js` holds the rules and
`useAutoUpdate` in Shell.jsx (inside `UpdateBanner`) runs them. Desktop: asks the shell to check every 15 minutes and on coming
back (5+ minutes since the last check), never while a desktop installer is ready (it would download it again); it restarts into
a downloaded bundle as you come back from the tray or a minimised window (or after 2+ minutes in another app), or after 10
minutes untouched, showing "Updating StudyBridge…". `busyNow` blocks it: attempt/live/watch pages, anything typed or drawn on
the page (`pageChanged` resets on a new page), unsaved changes (`hasUnsaved` in kit.jsx), an open dialog, playing video/audio,
full screen, anything waiting to send. `restartDesktop()` saves the page in `sb.resume` (autoupdate.js is imported first in
main.jsx and reopens it). Web/phone: `webHasUpdate()` compares the main script's name in a fresh index.html (`?fresh=` skips
the service worker), every 15 minutes and on coming back; reloads in the background, as you come back or after 10 minutes
untouched, else "A new version of StudyBridge is ready. Reload". Errors from automatic checks stay quiet. Settings → About
says when it last checked. product.mjs tests both (the desktop shell is played by the page).
Launch 1 finished (19 Oct 2026, Aaryan: "build entirety of launch 1"; his lawyer said the plan is fine). Starting check:
`start_practice('check', subject)` picks a question per topic (up to 12, auto-marked, `assignments.starting_check`, 1 try);
`my_starting_checks`; SelfSetup goes to `/check` (StartingCheck in SelfStudy.jsx; straight to Today if no questions yet),
`CheckNudge` on Today until done or "Not now" (`sb.checkSkip.<subject>`), and SelfPlan shows "Work on first" (weak/developing
topics from `my_topics`, only after the check). Exam conditions: students on their own, in a browser, for tests/exams (practice
papers, mocks) tick "Exam conditions" on WorkDetail: full screen (asked for in the tap), `sb.exam.<attempt>` in sessionStorage,
each exit counted (`note_left_full_screen`, `attempts.left_full_screen`) with a "Back to full screen" bar; phones that can't go
full screen keep just the timer. Young students: below grade 8 (and in India under 18, grade < 13) a parent's code is needed:
`start_parent` ("I'm a parent" → "Set up my child to study on their own"), `parent_child_code` (8 digits, table `child_codes`,
5 waiting at most), the child types it on sign-up (`start_self_learner(..., p_parent_code)`; wrong codes counted in
`invite_tries` and return no profile), which links the parent and records `consent_parent`/`consent_at`. `parent_delete_child`
(only the parent who set it up). Students on their own make parent codes too (`self_parent_invite`, P + 10 hex; Settings → Your
parents), and parents can link with any P code from their app. `parent_view` has `self` (plan, 7-day study time, practice, trial or
plan) and parents can pay for a child (`PayOptions forId`). Server-side free week: `_student_ok()` (self-learners need trial, paid
or test) is in `can_learner_see` (redefined in the launch 1 block: files, lessons, assignments, questions), shared cards, and a
trigger on self practice (`assignments_self_ok`). Test students: Admin → Students → Try it as a student (`admin_set_test_emails`,
`app_config.test_emails`, `profiles.test_student`): sign up via `#start=student-test` even while closed, see subjects not open
yet, never pay. Website: `open_subjects()` (anon) marks "Start now" on subjects.html (keys from `catalogueKey` in
build-website.mjs = the app's catalogue keys); privacy/terms have the children's section. Accessibility basics: a "Skip to the
page" button and one `<main id="main-content">` in Shell, reduced motion everywhere in the app, and product.mjs's `a11y()` scan
(names, labels, alt, one main) on the main screens of each account. Also built: past live lessons open into notes
(`lessons.session_id`), Start now picks learners, weekly lessons always editable; Admin → Content → Browse everything
(`admin_content_browse`, `admin_content_decide` kind 'practice_paper'); announcements edit/delete. Website intro: the home page
plays a 5-second logo animation once per session (layers in website/intro/ cut by `python scripts/make-intro.py`; timeline at the
end of site.css; skip with any key/tap; off with reduced motion). CI keeps build files 1 day (`retention-days: 1`): 90 days had
filled GitHub's 0.5 GB Actions storage.
Ready for students (20 Oct 2026, Aaryan: "go for all"). Student emails go in `outgoing_emails` (Prof sends them via Resend,
reply-to support@; never to test students): `_email_welcome` (from start_self_learner; the parent who made the code too),
`_student_emails_tick` (pg_cron `studybridge-students` hourly: "your free week ends in 2 days" once, `profiles.trial_reminded`, reset
by admin_extend_trial; not if paid) and `_email_all_set` (admin_set_student_paid and card payments); `_email_student` writes one to
the student and one to each linked parent. Card payments record themselves: Prof's stripeWebhook, for checkout.session.completed
with client_reference_id and a payment_link, looks the link up (`payment_links/<id>` url vs app_config pay links) and, for the exam
pass, the quantity (`checkout/sessions/<id>/line_items`), then `_student_paid_by_card` (service only; pass for enough months to
the exams = exam_date + 60 days, else the months bought; monthly = +1 month, `profiles.stripe_student_sub`); invoice.paid with
billing_reason subscription_cycle → `_student_renewed`. The webhook needs invoice.paid too (Admin → Selling says so). The
button sweep (test/sweep.mjs) also presses buttons inside pop-ups (`insidePopup`), fails the walkthrough when anything breaks,
and runs as its own CI job `sweep` (SWEEP=1 node test/product.mjs); the release waits for it. Blocked notifications explain how to
allow them; the PDF viewer's page buttons grey out at the first and last page.
Daily study reminder (same update): learners switch it on in Settings (time, default 17:00; `set_study_reminder`,
`profiles.remind_on/remind_time/reminded_on`); pg_cron `studybridge-reminders` every 10 min runs `_study_reminders()` (their own
clock reached the time, not reminded today, no `activity` today, and not a student whose free week is over unpaid) →
`notify_user(..., 'study_reminder', ...)` (in-app + ntfy) and one web push per device (`push_subscriptions` → `push_outbox`, then
`_prof_kick`). Prof's `sendPushes()` sends payload-free web pushes with VAPID (`vapidKeys()` makes the key pair itself the first
time: `app_config.vapid_public`, `platform_secrets.vapid_private`; action `push_key`; WebCrypto only), drops a device on 404/410,
and only posts to the big browsers' push services. public/sw.js shows "Time for StudyBridge" on a push. In a browser Shell.jsx
doesn't also pop the in-page notification for 'study_reminder'. Website (same update): a page per catalogue subject
(`subject-<board>-<level>-<code>.html` from `website/partials/subject-page.html`, `subjectPages()` in build-website.mjs; its call
to action asks `open_subjects()`: free week if open, else "Ask for this subject"), sitemap.xml, robots.txt (no /app/), canonical +
og/twitter tags added to every page by the build, share.png (1200×630) from `python scripts/make-share.py`. Student buttons on
students.html, index.html and the countdown show "Start your free week" once any subject is open (`data-students="open"`), the
early-access ones until then (`data-students="closed"`). Submit https://gostudybridge.com/sitemap.xml to Google Search Console.
`copyText` (kit.jsx) copies with the old copy command first and only then the newer clipboard, and never throws (the CI sweep
found "Write permission denied" errors); the sweep refuses the newer clipboard on purpose to keep it that way.
Google sign-in works everywhere (21 Oct 2026, Aaryan: "make continue with google work, no hiding"). Web/phone: `signInWithGoogle()`
goes to Google and back (`sessionFromLink` takes the tokens from the address). Desktop: `desktop.google.signIn(url)` (preload →
main.cjs `auth:google`): Google opens in the normal browser (Google refuses sign-in inside apps) and returns to a one-time page on
`http://127.0.0.1:53682/auth/callback`, which hands the tokens to the app (`setSession`). That address and
`https://gostudybridge.com/app/**` must be in Supabase → Authentication → URL Configuration → Redirect URLs. The button is on the
sign-in page and on every sign-up path (`GoogleButton prepare`): what the new account will be (tutor, student with grade/country/
parent code, parent) waits in `sb.pendingSetup` (localStorage, 30 min) and App.jsx's loadProfile finishes it after Google; errors
show on "Almost there" (FinishSetup, which now also offers studying on your own and a parent account). Admin → Selling →
Google sign-in lists the Google Cloud and Supabase steps and checks Supabase live (`api.googleReady()`: /auth/v1/settings).
This changed the desktop shell (main.cjs, preload.cjs): one automatic reinstall. Same shell change: updater.cjs's check() keeps
'ready' when a downloaded version is still waiting (no more "up to date" while one waits). The "Students can sign up" switch is
gone from Admin → Students: sign-up opens only when a subject is opened to students (`students_paused` stays false).
One StudyBridge library (same update): everything StudyBridge makes comes from the content account (Claude Desktop, checked
twice). Admin's "StudyBridge papers" and "Shared question bank" pages are gone (PapersAdmin.jsx deleted; `sb_papers` and
`prof_bank(p_shared)` left in place, unused; tutors can't read old shared questions or sb_papers). Tutors get the content
account's approved questions for the exams set on their subjects (`bank_studybridge_read`, `_sb_library()`: active tutors; the
Plus-plan check goes there later; `content_add_questions` now sets `exam_code`/`exam_board` from `_subject_exam()`), shown as
"StudyBridge" in their bank, and its practice papers in Library → Past papers (`studybridge_papers(p_exam)`,
`copy_studybridge_paper` → a hidden draft test in the tutor's account, keeping the not-affiliated line). Rule kept: with a tutor a
person approves everything, so StudyBridge questions never go into a tutored learner's practice by themselves (`start_practice`
and `practice_topics` use only the tutor's own bank); the tutor uses them by putting them in work they post.

Launch 2 part 1 (22 Oct 2026, app 1.1.76; Aaryan: "start launch 2 with organisations and classes; go"), organisations and classes.
Every tutor is in one organisation (`organisations` kind tutor|centre|school|studybridge, `org_members` role manager|tutor, one each
for now; made by `_ensure_org` from the `profiles_org` trigger: their own is "<name>’s tutoring"; the content account's is StudyBridge's
own, where students on their own are). A learner is in their tutor's (`_org_of`). Settings → Your organisation (`my_org`): rename,
Make it a tuition centre (`org_make_centre`, an 8-digit `join_code`), Join a centre (`org_join`; wrong codes counted in `invite_tries`,
returns null), New code, Make manager/tutor (`org_set_role`, always one manager), Take out of the centre (`org_remove`), Leave the
centre (`org_leave`); `_org_tidy` drops an empty organisation and promotes a manager if none is left. A centre's managers get Centre
(`org_overview`, src/screens/tutor/Centre.jsx: every tutor and learner, read-only: subjects, classes, time this week, hand-ins; never
work, marks or messages). Nothing moves between tutors and each tutor still approves everything for their own learners. Admin → Tutors
shows each tutor's centre and classes. Classes (`classes`, `class_members`; changed only through `save_class`, `archive_class` ("Put
away"), `delete_class`): Learners → Classes tab (`/learners/classes`), a learner's classes on their card and page, invites with
`class_ids` (`_invite_classes` puts them in on accepting). Assignments, lessons, files, sessions and lesson_series have `class_id`:
`_class_audience` (BEFORE trigger) sets `learner_ids` to the class's members (work already started stays; past live lessons keep who
was there; an empty class gives `[class id]`, meaning nobody, never everyone) and `_class_sync` re-runs it when someone joins or leaves.
AudiencePicker has "A class" (`onChange(ids, classId)`); Live's form has "Who"; `create/change_lesson_series(..., p_class)`. Not yet:
a learner with a school and a tutor at once (still one tutor each), one bill for a centre.
Decided 22 Oct 2026 (Aaryan): next the new Home and shorter menu, then "option A": in centres and schools learners belong to the
organisation, a manager makes a class (name, subject, teacher(s), learners) and a teacher sees, marks and approves only the learners
in their classes; independent tutors work as now; this is also what lets a learner have a school and a private tutor at once.
Also agreed 22 Oct: "See it as your learner" (a tutor previews their own work, notes and a learner's Today as the learner sees it)
goes in the next build with the new Home. Screen gallery from the tests: https://claude.ai/artifact/UqRwAq1RiH36xQhjAaRSFt
The demo StudyBridge (22 Oct 2026, app 1.1.79; Aaryan: "go, build the demo"; replaced by the demo school on 14 Dec 2026, below): Admin → Demo (src/screens/admin/Demo.jsx). `api.makeDemo` signs up
eight accounts on a side connection (`sideClient()` in supabase.js: never keeps a sign-in), emails demo-<who>-<tag>@gostudybridge.com
with passwords nobody keeps, then `admin_demo_build(p_accounts)` (admin only; brand-new demo addresses with no role) fills them in:
Riverside Tuition (demo), Grace Mwansa (manager) and Daniel Okafor (tutor), Chipo/Tendai/Amara/Kofi in Year 10 maths and Year 11 physics,
homework marked and back, a quiz to mark, notes, a weekly lesson, a Term 1 mock (grade B), messages, Ruth Banda (parent, approved report)
and Lina Haddad (test student). `profiles.demo`/`demo_label` fence them out of admin_overview, admin_tutors and admin_students. "Open as":
`admin_demo_open` sets a fresh password (demo accounts only), the side connection signs in and `switchToSession` (accounts.js) switches;
`DemoBar` in Shell.jsx says who you are with "Back to my account". `admin_demo_remove` deletes them (and half-made demo sign-ups).
The device's account list keeps 16 and never drops the admin account. The sweep never opens, makes or resets the demo.
Website fix (same day): in dark mode a later rule painted the early-access fields dark while their text stayed dark, and the open
dropdowns took dark colours inside a white box; the fix is a block at the end of website/site.css (`.early-box` fields always light,
`color-scheme: light`, option colours). Only "A student" is asked the age question (`#ea-age`), and the thank-you line fits the role.

Launch 2 builds 1–6 (22 Oct 2026, Aaryan: "build all go"; builds 1–3 = app 1.1.80, 4–6 = the next release).
1. New Home + 8-item menu + See it as your learner. Tutor menu: Home, Learners (tabs Learners/Classes/Reports; `/learners/reports`),
Assignments, Marking, Library (Subjects tab = `<Structure embedded />`; `/structure` goes there), Messages, Live, Prof, plus Centre for
managers. Home.jsx: Needs you, Today and this week (Join, Nudge = `nudge_assignment`, once per 12 h, `assignments.nudged_at`), Your learners
cards from `tutor_home()` (streak, last mark, mock, exam, plan). See it as: `/see/:learner/:tab` (SeeAs.jsx: Today, My work, Library, Study,
Progress); `AsLearnerCtx` in data.js prefixes query keys `as:<id>:` and api.js filters with `seenBy` (mirrors `can_learner_see`);
`AsLearnerApp` overrides `me`; links are rewritten and buttons blocked ("you can’t press things here"); logTime/markCommentsRead do
nothing while previewing. The demo is now 12 accounts: Grace (manager, doesn't teach), Mercy (maths), Daniel (physics), Joseph (biology),
six learners in three classes, Ruth (parent), Lina (test student).
2. Classes with teachers (option A): `class_teachers`; `_teaches(teacher, learner)`, `_my_teachers()`, `_can_view_learner`; a class teacher
sees, marks and posts to the learners in their classes even if another tutor in the centre is their main tutor (`can_learner_see` uses
`_my_teachers()`; profiles/subjects/topics/comments/storage policies follow). `save_class(..., p_teacher_ids)` (managers pick teachers
from `class_pool()`; new teachers are told "You teach X now"); class codes (`class_code`, learners `join_class` in Settings, also on
sign-up via accept_invite). Learners message any of their teachers (Messages picker; `my_teachers()`). `_audience` includes class learners.
3. Essentials and Plus: `profiles.level` (essentials|plus), 7-day Plus trial on approval (`_tutor_trial`), `paid_until`; `_plus(tutor)` is
true while plan limits are off, or for Plus paid/trial/complimentary/custom. Plus-only (`_plus_only` trigger and checks): Prof
(`_prof_ready`), StudyBridge's library (`_sb_library`), mocks, the exam camera. Admin → Tutors sets level/paid-up/free days
(`admin_set_level`); tutors "Ask for" a level (`ask_level`) while online payment is closed. Settings → Your plan shows both levels.
4. Watched mode: `assignments.watched` lets a lockdown/camera test run in any browser (full screen, every leave is a strike via
`lockdown_strike`); `attempts.client` records the device ("Done on a Chromebook (watched)"). Pausing: `pause_learner` sets
`profiles.paused_at`: work kept, no new work starts, not told about new work (`_audience`), not counted on the plan (`my_plan`
learners/paused, `_check_plan_room`). Closing the tab in watched mode isn't counted yet.
5. Change with Prof: "Change with Prof" on a question in the editor → `prof_revise(question, 'question'|'scheme', instruction)` (job kind
'revise', Prof's `stepRevise` + `save_question`), the assignment goes back to draft until the tutor checks it. Cheaper Prof: weekly
reports use `app_config.prof_small_model` (default claude-haiku-5-5, Admin → Prof).
6. Online checkout (ready, off until keys): tutors pay by card for Essentials/Plus monthly or yearly (Prof `checkout`, `body.level`,
Stripe price per unit with graduated tiers, keys `essentials_month|essentials_year|plus_month|plus_year`, quantity = active learners,
`automatic_tax` when Admin → Selling "Add tax" is on); the webhook (events with `metadata.level`) calls `_set_paid_level` (paid up to
the period end + 2 days; ended → `stripe_tutor_sub` null); `syncSeats()` on every kick updates the subscription quantity when
`_seats_due()` says the learner count changed (proration). Mobile money (Flutterwave v3): Prof `mobile_pay` → `_mobile_payment_new`
(tutors 1–12 months, 12 = 11 months' price; students monthly or pass; a parent with `p_for` = their child) → hosted page;
`prof?flutterwave=webhook` checks `verif-hash`, then asks Flutterwave (`/v3/transactions/<id>/verify`) and `_mobile_payment_done` counts it
only if the amount and currency are right, once. Prices live in `app_config.pricing` (same as site.config.json; website.test.mjs checks);
`public_settings` gives `card_prices`, `mobile_on`, `currencies`, `rates`. UI: Settings → Your plan (Pay by card / Mobile money per
level; "Ask for" only while both are closed), `MobileMoney.jsx`, student/parent `PayOptions`, Admin → Selling (Stripe steps, tax switch,
Flutterwave keys). (The old Starter/Pro learner caps went in "Ready to charge tutors", below.)
7. Signed apps: needs Aaryan's Apple Developer and a Windows code-signing account; not done.

Decided 23 Oct 2026 (Aaryan): classroom and running a school move up (they make StudyBridge complete for schools). Order:
1 Ready to charge tutors → 2 a learner with a school and a tutor at once → classroom (stream, classwork, rubrics, gradebook; then
school sign-in, class lists, exam-room view) → running a school (attendance, behaviour, timetable; then report cards, IB criteria,
planners) → IB core (CAS/EE/TOK/PP) → Chromebook extension. A learner in a school and with a tutor has ONE login ("easy, accessible
and simple but safe and private both ways"): one Today labelled by who set what, a wall between school and tutor (each sees only
what it set; the learner's own flashcards, streak and study time are theirs), sharing across the wall off unless the learner (or a
parent for young children) switches it on, and both the school and the tutor pay for that learner.
Ready to charge tutors (23 Oct 2026, build 1 of that order). No Free/Starter/Pro caps: `_bill(tutor)` says who pays (own, or the
centre when its `organisations.billing = 'centre'`, `_billing_org`) and the state: free (content account, Complimentary: any number),
trial (any number), card (Stripe subscription: any number, `syncSeats` keeps the quantity in step), paid (paid_until; places =
`paid_seats`, any number when null; old custom/starter/pro = paid by hand for plan_learners/5/25), unpaid (no new learners).
`_tutor_limit`, `_plus`, `_check_plan_room`, `pause_learner` (unpausing needs a place) and `my_plan` (state, seats, learners = the
payer's, own_learners, centre {id, name, manager}, own_card) use it; limits still apply only with `enforce_plans`. Mobile money:
`_mobile_payment_new(user, what, months, currency, for, seats)`: tutors choose learners to pay for (at least their active ones);
what 'seats' adds places for the whole months left (`age()`, a part month counts) at the next steps' price; kind 'centre' payments
(`mobile_payments.org_id`) go on the organisation. One bill for a centre: a manager's Settings → Your organisation → Who pays
(`org_set_billing(centre, level)`, a 7-day centre trial once; switching back needs the centre's card plan cancelled and gives unpaid
tutors a week, `_bill_grace`, also when a tutor leaves a paying centre via the `org_members_bill_grace` trigger); the centre has its
own level, paid_until, paid_seats, trial_until, stripe_customer/sub/seats; Prof `checkout`/`billing` use `_checkout_target` (only a
manager pays; metadata `org`), the webhook calls `_set_org_paid`, `_seats_due` lists centres too (`_org_seats_synced`). Admin →
Tutors → Plan & Prof: Pays per learner or Complimentary (old plans show only for tutors on them), Learners paid for
(`admin_set_seats`), and when the centre pays the fields change the centre (`admin_bill`, `admin_set_org_plan`). Watched mode: the
page calls `watch_seen` every 30 s (`attempts.seen_at`; tutors see "On the page now / Not on the page since …", `onPage` in Live.jsx);
`_watch_away()` (run by `_auto_hand_in` every minute) logs and tells the tutor once when a watched browser page is quiet for 2 minutes;
the open marker `sb.watched.<attempt>` is in localStorage now, so closing the tab counts as a try to leave when they come back.
Decided 23 Oct 2026 (Aaryan), for build 2: an unpaid tutor after the free week is "over": read-only (as the website's pricing FAQ
already promises: nothing deleted, they can see and download everything, pay to switch it all back); their learners see past work
only, like paused. A learner can have more than one private tutor (and a school), each walled off. Parents see everything about
their child from every side. Sharing across the wall: marks, mock grades, topic strengths and study time only, never answers, work
or messages. Students who joined StudyBridge on their own (self_learner) can't add a tutor or school.
Also decided 23 Oct: schools and centres have one price ($15 per learner a year, everything included, at least 30 learners =
$450 a year, yearly by invoice, a free pilot term); centres match schools, never tutor prices; the organisation always pays
(its tutors don't pay as well); StudyBridge sets each one up. Website and app must always match (memory: website-app-match).
The bigger build 2, "Schools and centres, part 1", ships as three updates: A one login, B school pricing, C classroom (the class
stream waits until it's been discussed).
Update A (23 Oct 2026, app 1.1.83), one login, many places. `learner_links` (learner, tutor, paused_at): a learner with a main tutor
(profiles.tutor_id, who still looks after the account, password, parents) who types another tutor's invite code gets a link
(accept_invite), and class codes from any school or centre add classes as before; self-learners are refused. A "place" is a
centre/school organisation or an independent tutor (`_place_of`, `_place_name`). `_teachers_of(learner)`, `_learners_of(tutor)`,
`_my_teachers()`, `_teaches`, `_is_linked` include links, so RLS (assignments, files, sessions, subjects, comments, cards, storage)
follows. The wall: `_sees_from(owner, learner)` (the learner, the owner, the same place, or a place in `learner_shares`) filters
learner_summary, learner_progress, study_summary, mock_history, org_overview (managers). Sharing: `set_share(place, on, learner)`
by the learner or a linked parent; `my_places(learner)` (also for parents). Pausing is per place (`_paused_for`: links.paused_at,
or the main tutor's place via profiles.paused_at); `pause_learner`/`_audience`/`start_attempt` use it. Each place pays
(`_active_learners`, `_org_learner_ids`); `_room_check` runs on main-tutor changes, new links and class joins. Unpaid after the
free week (enforce on): `_paid_guard` triggers make a tutor read-only; `start_attempt` starts nothing new from that place
(`_place_unpaid`); hourly `_bill_tick` (pg_cron studybridge-bills) tells the tutor/centre and each learner "<name>’s StudyBridge is
paused for now" once (and "back on"). remove_learner: a linked tutor just goes; the main tutor going hands the account to the
oldest link. Parents see every place (`parent_view` with `from` and `places`, `parent_children`, `_parent_link` no longer tied to
one tutor); weekly reports come from the main tutor and every linked tutor (`_refresh_reports`). UI: Settings → Your schools and
tutors (YourPlaces, replaces Join a class: list, Leave, Sharing, Add with a code), parents' Your children → Sharing, `places.jsx`
(usePlaces, FromPlace labels on My work, PausedPlaces on Today), Learners shows added learners as "Your learner" (no Account or
Parents for them), Shell's ReadOnlyBar. Fixed on the way: the storage rules at the end of setup.sql had reset the class-teacher
versions (files and work photos of class teachers who aren't the main tutor). Not yet: practice for a linked tutor's subjects
uses the main tutor's question bank.
Update B (24 Oct 2026, app 1.1.84), school and centre pricing, the same on the website and in the app. site.config.json
`schoolPlan` {perLearnerYear 15, minLearners 30} = `app_config.pricing.school` {year, min} (website.test.mjs checks); website:
pricing.html Schools tab ($15 per learner a year, at least 30 = $450, one bill a year by invoice, a free pilot term) and FAQ "How do
schools and tuition centres pay?", schools.html ("What you get", the price, a link to pricing), tokens schoolYear/schoolMin/
schoolMinYear in build-website.mjs; `earlyAccessPayment` now "For now, we arrange payment with you directly." A centre or school
always pays for everyone in it (`billing = 'centre'`, level plus; `org_make_centre` sets that and a 7-day free week); the "Who pays"
switch (`org_set_billing`) and `admin_set_org_plan` are gone; card checkout (Prof) and mobile money refuse centres ("pays yearly by
invoice"). Managers: Settings → Your plan → CentrePlan (price, status, places meter, "Ask for an invoice" → `org_ask_invoice(learners,
note)`: admin notification with ref org_id → Admin's /schools, and an email to hello@ with reply-to the manager; `invoice_asked_at`);
tutors in it see who pays. Admin → Schools and centres (Schools.jsx): `admin_orgs()` (manager, teachers, learners, state, paid up to,
places, pilot, invoice asked; demo excluded) and Set up → `admin_set_school_plan(org, paid_until, seats, pilot_days, kind)` (centre or
school, notifies managers), with a note when it has fewer than 3 teachers (the school price is for several teachers).
`_school_year_usd(n)`. Plan & Prof for a tutor whose centre pays links to Schools and centres. Also fixed: time studied (`log_time`) now
counts for whoever set the item, not always the main tutor (the wall needs it), and Settings refreshes Your plan after centre changes.
Update C (24 Oct 2026, app 1.1.85), classroom part 1 (the class stream came next, below). Each class has a page,
Learners → Classes → its name (`/learners/classes/:id/:tab`, src/screens/tutor/ClassPage.jsx), for its teachers only
(`_class_teacher`: the class's tutor or a class teacher; a manager who doesn't teach it sees the Centre page, never marks). Tabs:
Classwork (`class_work(class)`: assignments, lesson notes and files set for the class by any of its teachers, grouped by topic, with
posted/draft/hidden/scheduled and hand-ins; "Set work for <class>" opens the editor with `?class=`), Gradebook (`class_gradebook(class)`: each
learner × each posted assignment, latest try, released or not, late; class average; Download (spreadsheet) = CSV) and People (members,
"Add a class list": one name per line → `class_invites(class, names)`, up to 200, an 8-digit invite code each that puts them in the
class; Copy all and Print). Rubrics: `rubrics` (tutor_id, title, criteria jsonb [{name, levels [{label, points, text}]}], 1–12
criteria, 2–6 levels, checked by `_rubric_ok`; read-only when unpaid via `_paid_guard`), the teacher's own; learners read a rubric
used by a question they can see. `questions.rubric_id` (`_question_rubric`: only your own rubric), `responses.rubric` ({criterion
index: level index}). src/screens/shared/Rubric.jsx: RubricPicker in the question editor ("Mark with a rubric", "New rubric…" opens
RubricEditor; the question becomes worth the rubric's top marks, `_rubric_max`), RubricGrid in Marking (picking levels sets the mark,
`rubricMark`) and on the learner's results once marks are back (`attempt_detail` gives `rubrics` and each response's `rubric` only
when released).
The class stream (25 Oct 2026, app 1.1.88; Aaryan: learners reply only if the post allows it; classmates see each other's replies, with names,
only if allowed; parents see posts, never replies ("too much"); managers read every class stream in their centre and post too; a
teacher or manager posts to one class, several or all at once). Tables `class_posts` (one row per class, copies share `group_id` so
replies stay inside each class; `replies` off|teachers|class; `pinned`, one per class; `visible_from` for later; `notified_at`),
`class_post_replies` (`reply_to`; `removed_at`/`removed_by`: removed replies stay visible to the class's staff, marked), `class_mutes`,
`class_members.stream_seen_at`; RLS on with no policies, so everything goes through functions. `_stream_staff(class)` = its teachers
(`_class_teacher`) or its organisation's managers (`_class_org_manager`). `stream_classes()`, `post_to_classes(classes, body, files,
replies, pinned, at, group)`, `edit_class_post` (only the poster; every copy), `delete_class_post(post, everywhere)` (one class: its
staff or the poster; everywhere: the poster or a manager), `pin_class_post`, `reply_to_post(post, body, reply_to)` (learners: in the
class, replies on, not muted, not paused, place not unpaid, 20 per 10 minutes), `remove_reply`, `mute_in_class`, `class_stream(class)`
(posts via `_post_json`, which filters replies per viewer: staff all; learners own + teachers' general replies + answers to them, or
everyone's in 'class' mode; plus `_class_cards`: work, notes, files, one-off and weekly live lessons set for the class), `my_classes()`
(teachers, new since `stream_seen_at`, latest post), `stream_seen`, `parent_class_posts(child)` (last 30 days, no replies).
Notifications: `_notify_post(group)` once per person per post ('class_post', not paused learners, the class's other teachers);
'stream_reply' to the poster and teachers (once until read) or to the learner a teacher answered; `_stream_tick` (pg_cron
`studybridge-stream` every 5 minutes) for scheduled posts. Pictures/files: uploaded first to `library/<uid>/stream/<group>/…`
(`api.uploadStreamFile`), checked by `_stream_files_ok`, read through storage policy `sb_library_stream` → `_can_see_post_files`
(staff, learners in the class, their parents). UI: src/screens/shared/Stream.jsx (Stream, PostEditor, StreamFiles), the class page
opens on Stream (`/learners/classes/:id/stream`; a manager who doesn't teach it gets only the Stream tab), learners' Classes menu item
when they're in a class (src/screens/learner/Classes.jsx: `/classes`, `/classes/:id`, NewInClasses on Today), parents' "From <name>'s
classes" on This week; live-updates refresh 'stream' and 'my-classes' with each notification. Demo: Grace's pinned notice in every
class and Mercy's question in Year 10 maths with replies. Website: schools.html "A page for every class". Also fixed: re-running
setup.sql made a manager a teacher of every class they'd made for someone else (the old-classes line now fills only classes with no
teacher), and `_class_teacher` no longer counts whoever created the class (a manager could open its gradebook). CI's walkthrough and product steps
post their last 40 lines as an error annotation (readable without signing in; 1.1.86 and 1.1.87 failed on a test that waited for
typed text instead of saved results).
School sign-up (26 Oct 2026; Aaryan: no Microsoft sign-in for now; both a school-email sign-up and spreadsheets; year only; every
teacher sees the waiting list; the manager approves teachers). `organisations.email_domains` (set by the Owner in Admin → Schools,
`admin_set_school_domains`: never a public email service or another school's). Welcome → "I’m at a school" (`#start=school`): name,
school email, password, year (`SCHOOL_GRADES` in students.js) → `start_school_learner(name, grade, tz)`: the school by email ending
(`_school_by_domain`) or by its spreadsheet (`_school_by_roster`, any email); sets role learner, `profiles.school_id`, grade;
`school_ok` straight away with Google (`_email_proven`: auth.users raw_app_meta_data provider google), else a 6-digit code emailed
(`send_school_code`, `school_email_codes` hashed with crypt, 30 min, 5 tries, `confirm_school_email`) when email is on (`_email_on`:
Resend key + sender), else state 'teacher' (a teacher adding them vouches). Until they're in a class (`tutor_id` null) LearnerApp shows
only `SchoolWaiting` (src/screens/learner/SchoolJoin.jsx: the code box, a class code box, polls `my_school()`). `_org_of` falls back to
`school_id` for learners; `_org_learner_ids` counts them; `_class_pool` includes confirmed school learners for school staff
(`_school_staff`). Learners → "New from your school" (`/learners/school`, src/screens/tutor/SchoolLearners.jsx, tab only in a
school/centre, count in its label): `school_waiting()` by year, tick + "Add to class" (`school_add_to_class`, also confirms them),
managers' "Not in our school" (`school_remove`). Any way into a class gives a learner with no main teacher that class's first teacher
(trigger `class_members_main` → `_school_main_teacher`). Spreadsheets: `school_roster` (org, email, name, grade, class_ids, account_id);
paste or .csv (`parseTable`: tab/comma/semicolon, header names or email,name,year,classes; "Year 10" = grade 9) → `school_roster_save`
(classes by name: teachers only their own, managers any; people already in are placed now; unknown classes reported),
`school_roster_list`, `school_roster_remove`; `_school_place` puts a confirmed learner in their listed classes. Accounts in advance:
Prof action `school_accounts` (`_school_accounts_todo` → GoTrue admin API `POST /auth/v1/admin/users` with email_confirm → 
`_school_account_made`: `must_change_password`), starting passwords like "kite-4827" shown once as printable slips (a hidden iframe
prints only them); App.jsx shows `NewPassword first` until `password_changed()`. Teachers: `become_tutor` with a school's email ending
joins that school (own org removed), pending, `school_id` set, managers told; Settings → Your organisation → "Teachers waiting for you"
(`org_waiting_teachers`, `org_approve_teacher(user, ok)`: not ours → back to their own organisation, waiting for StudyBridge);
WaitingForApproval names the school. Website: schools.html step 3 "Everyone signs up with the school email". test/fake-supabase.mjs
has auth.users.raw_app_meta_data and `admin/users`.
Access arrangements and the exam room (27 Oct 2026; Aaryan: teachers and managers set them; parents see them; teachers message the
whole room). `access_arrangements` (learner, place_id = `_place_of` the teacher; extra_time_pct 0–100, extra_days 0–30, a staff-only
note): `set_access` (zeros clear it), `access_for` (staff), `my_access(learner)` (the learner or a parent; no note), `_can_arrange`
(one of their teachers, or a manager of their centre). Extra time is fixed when they start: trigger `attempts_extra` →
`attempts.extra_min` (their % of the time limit + a one-off `work_extensions.extra_min`); `_attempt_timed_out` adds `extra_min`, so
`_auto_hand_in` waits for them. Due dates: `_due_for(assignment, learner)` (plpgsql, defined near the top of setup.sql because plain SQL
functions there use it) = their extension's date or due + extra days; every "late"/"missing" check uses it (learner_summary,
report_numbers, parent_view marks and due list, class_gradebook); `my_due_changes()` → api.listAssignments shows a learner their own
due date (`class_due_at` keeps the class's). One-off: `extend_work(assignment, learner, due_at, extra_min)` from Marking → Not handed
in → More time (`ExtendWork` in src/screens/tutor/Access.jsx; the learner is told). UI: the learner page's "Access arrangements" line
(`AccessLine`), Settings → Extra time and deadlines (learners), "<name>’s extra time and deadlines" on parents' This week. The exam
room (`/exam/:assignment`, src/screens/tutor/ExamRoom.jsx; from the assignment's options and its editor, for timed/locked/test/exam
work; the poster or the class's teachers, `_exam_staff`): `exam_room` (everyone it's for, latest try, `ends_at` with extra time,
strikes, seen_at, client; polls every 5 s), `exam_add_time(assignment, minutes, learner?)` (in-progress tries), `exam_end`
(hands in all), `exam_message` (`exam_messages`); the learner's exam page asks `exam_updates(attempt)` every 15 s (extra minutes and
messages, shown as "From your teacher" banners even locked down, "You have N extra minutes on this."). Website: schools.html "Real
mocks" mentions the exam room and extra time. Tests: a product.mjs run froze for 10 hours on 27 Oct (in the content account's sweep;
not seen again), so the sweep now prints each screen ("· <who>: <path>"), logs each press once a screen passes a minute, fails a screen
after 10 minutes ("stuck"), and product.mjs exits after 75 minutes. A normal run is about 20–25 minutes; the content account's
Library → Subjects (87 subjects, each Edit pop-up) takes about 4 of them.
Readable dark mode and fuller Home pages (27 Oct 2026; Aaryan: "cant read the notifications white and white", "home page looks
slightly blank"). Dark mode painted pop-ups (`.toast`), the lockdown/watched banner (`.banner.lock`), the camera chip and question
numbers in `--ink` (near-white there) with white writing; they have their own dark colours now (end of the dark block in styles.css),
and white writing on the bright dark-mode teal/orange/green (primary buttons, counts, picked chips, tick buttons) sits on deeper
colours (#1A7F74, #B5532B, #1F7A52). product.mjs's `contrast()` fails any text under 3:1 against its solid background (gradients
skipped), with sample pop-ups, a lockdown banner, a camera chip and a question number added for the check, on Settings and Home in
dark mode and Settings in light. Tutor Home: a row of five numbers (`.home-stats`: to mark, due in 7 days, live lessons in 7 days,
studied this week, marks returned this week; each opens its page; a sideways-scrolling row on phones), empty cards that still look
finished (`Clear`: "You’re all caught up"; "Nothing in the next 7 days" says what's next after that), learner cards beside "Your
classes" (teachers with classes) and "Recent activity" (`RecentActivity`: hand-ins, practice, marks going back, messages and time
studied in the last week, from attempts/comments/activity the tutor can already see; 4 lines with one or two learners, 7 otherwise,
"Show more"); learner cards stretch when there are few. Learner Today: an exam countdown in the hero for tutored learners
(`study_summary().exam`), "Nothing to do right now" offers Flashcards, Practise (their weakest topic) and My progress, This week has
four numbers (marks back, handed in, practice done, minutes today of their goal), and Marks back moves beside To do when that side
is otherwise empty. `activity.day` is read as `String(day).slice(0, 10)` (the test server sends a full timestamp).
Review fixes (27 Oct 2026; Aaryan: "go fix all", from a code review of the stream, school sign-up and exam room). A teacher leaving a
centre or school (`org_leave`, `org_remove`, a school manager's `org_approve_teacher(…, false)`): `_classes_follow(user, old_org)` moves a
class with them only when nobody else there teaches it and every learner in it is theirs (main tutor or a link); every other class stays,
they're taken off it, and another of its teachers (or a manager) becomes its `tutor_id`; `org_join` brings their own classes into the centre.
`extend_work` changes `extra_min` on a try already in progress by the difference. `_org_learner_ids` counts school sign-ups only once
`school_ok`. School codes: 5 sends a day (`school_email_codes.sends/sends_day`), and wrong codes go in `invite_tries` too (10 an hour,
20 a day, then even the right one waits). `_email_proven` needs an `auth.identities` row with provider google whose email is the
account's (the test stubs have auth.identities). Editing a scheduled class post to "Now" sends now. "Almost there" has "I’m at a school"
(FinishSetup → `startSchoolLearner`). The spreadsheet reader is `src/lib/roster.js` (`parseTable`, tested in text.test.mjs): a Year column
(or no header) means UK years (10 = Grade 9), a Grade or Form column means grades, and a singular Class column is the classes. The exam
page asks `exam_updates` once more before handing in at 0 (`askedAt`/`asking` in Attempt.jsx), and `reopen_attempt` counts extra time once.
Teachers' "Late" and "Overdue" (Home, Marking) use each learner's own date: `due_changes()` (work they set or a class they teach) via
`useDueFor()` in Access.jsx. The sweep now presses at most 3 of a long run (7+) of buttons that only differ in what they name ("Edit <subject>"):
the content account's 87 subject pop-ups once pushed Library → Subjects past the 10-minute limit. When the sweep moves to
the next screen it answers "Leave without saving?" with yes (`leaving` in sweep.mjs): answering no had kept it in the first editor it changed,
so every later tutor screen was really that editor again (slow, and those screens were never swept).
Desktop updates stuck on the version it came with (28 Oct 2026, app 1.1.94; Aaryan: "it updates and brings me back there").
His PC ran 1.1.75 and said "latest version": eight updates had been set aside as "didn't start" (`bad` in
%APPDATA%/StudyBridge/app-updates/state.json). Cause: a second copy of StudyBridge (`app.quit()` after a failed single-instance
lock doesn't stop it) still ran `startPage()` on its way out, marking the version the first copy was opening as bad; a copy
still on an older version could also re-download a version into the folder another window was loading. Now (a shell change,
so every desktop reinstalls once): a second copy `app.exit(0)`s and `whenReady` does nothing without the lock (`primary` in
main.cjs); a start that never says it started gets a second go, the second miss sets it aside (`fails`) and opens the last
version that did start (`good`), not the built-in one; `check()` counts the state file's `current`/`pending` as already here,
unpacks into `<version>.part` and renames, and re-reads state before writing; `confirm()` only confirms the version its own
window runs; Settings → About says "Version X didn’t start properly on this computer" (`status.skipped`) and its Check now
passes `{ retry: true }`, which clears that mark. The app says it started as soon as App mounts, not after the sign-in check.
test/updater.test.mjs runs updater.cjs with a pretend Electron; test/electron-update.mjs (CI, real Electron under xvfb)
checks a second copy changes nothing, the second go, the fall-back to the last good version and Check now's retry.
Running a school, part 1 (29 Oct 2026; Aaryan: "go": a register every lesson, parents told the same day about an absence,
behaviour shown all round with staff notes kept for staff, attendance for live lessons too). Centres and schools: the school day
(`school_periods`, `save_periods`, a "Start with a usual day" template), its clock (`organisations.timezone`, `set_school_timezone`;
else the manager's), terms and holidays (`school_dates`, `save_school_dates`; `_school_open`: no lessons on holidays or outside terms
once any are set) and each class's lessons (`timetable_slots` class × weekday × period, room, teacher; `save_slot` by managers or the
class's teachers, refusing a teacher or room in two places; `delete_slot`; `timetable_paste` from a spreadsheet, read by `parseTimetable`
in src/lib/roster.js). `my_timetable(from, to, learner?)`: a teacher's lessons (slot teacher, else the class's teachers) with how many are
marked, a learner's (or a parent's/teacher's view of a learner) by class membership, plus live lessons (shown in the device's time).
Registers (`attendance`, place_id = the school, centre or tutor; unique per slot+day+learner or session+learner): `register(kind,
ref, day)` / `save_register` (present, late + minutes, absent, excused, a staff-only note; on the day or after, never before). Parents hear
the same day about an absence, once a day per place (`attendance_told`, `_absence_check`: in-app + email with reply-to the teacher), and
again if it's put right ("marked in today after all"); catching up on an older register tells nobody. Live lessons: `live_pass` calls
`_live_joined` for a learner, which fills in their line (present, or late after 5 minutes; a teacher's "absent" becomes late/present when
they come in); the tutor marks the rest (Live → Register). Behaviour (centres and schools): `behaviour_types` (eight to start with,
`behaviour_list`, managers' `save_behaviour_types`; left-out ones are archived), `give_behaviour(learners, type, comment, staff_note,
class)` tells the learner and their parents (in-app), `remove_behaviour` (giver or a manager). The wall: `learner_attendance` /
`learner_behaviour` show the learner and parents every place's records without staff notes; staff see only their own place's, with
notes. Managers: `attendance_overview` (by year and class, below 90% with 5+ marks, today's registers not taken) and
`behaviour_overview`. UI: src/screens/shared/School.jsx (TimetablePage `/timetable`, TodayLessons on Home and Today, RegisterPage
`/register/lesson/:slot/:day` and `/register/live/:session`, GiveBehaviour, AttendanceCard, BehaviourCard), src/screens/tutor/SchoolSetup.jsx
(Centre tabs Overview/Timetable/Attendance/Behaviour at `/centre/:tab`, `/timetable/setup` for teachers, ClassAttendance on a class's new
Attendance tab, Give points on People), a learner's page tab "Attendance & behaviour" (`/learners/:id/school`), Timetable in the tutor menu
(`timetable_on()`) and the learner menu, Progress and the parent's This week show attendance and behaviour. The data export has them. The demo
has a five-period day, two weeks of registers and a few points (and its learners have years). Website: schools.html three new cards;
privacy.html "School life". Not yet: two-week (A/B) timetables, cover lessons, a register for a class without a timetable.
Every tutor's Timetable (30 Oct 2026, app 1.1.99; Aaryan: "as a tutor on my side i dont see attendance or timetables... it should have
its own menu"; behaviour for centres, schools and tutors). Timetable is in every tutor's menu (`timetable_on()` is true for tutors; a
learner's is on with school lessons or a lesson in person in the last 14 days): `TutorTimetable` (end of SchoolSetup.jsx) has tabs Week
(`Week` in School.jsx; "Add a lesson" opens Live.jsx's exported `SessionForm`, in person to begin with; "Set out lessons" only in a centre or
school (`useInSchool`); a live or in-person lesson's name opens `LessonOptions`: register, Join, Change, Skip/Cancel), Attendance
(`my_attendance`: the learners they teach (`_learners_of`) at their place, each one's %, the latest absences and lates, and lessons from the
last week with no register: sessions with no row a person marked (a video lesson anyone came into counts as taken) and their school slots)
and Behaviour (`my_behaviour`: per learner, the latest, Give points, the list editor when `can_edit`). Lessons in person: `in_person` and
`location` on `sessions` and `lesson_series` (added next to the other session columns, early in setup.sql, so later SQL functions can use
them; `_fill_series` passes them on; `create/change_lesson_series(..., p_in_person, p_location)`). No video: `_live_joined` ignores them,
nothing offers Join; the tutor takes the register by hand (`register` says where; the label is 'lesson “…”'); learners hear where
(`on_session_created`, `_lesson_reminders`); the calendar link adds LOCATION (Prof); parents' Coming up and the class stream say in person.
Behaviour for tutors on their own: `_behaviour_org()` = the tutor's organisation (`_org_of`: their own, or their centre or school), so
`behaviour_list`, `save_behaviour_types` (a tutor is their own organisation's manager) and `give_behaviour` work for every tutor; records go
on `_place_of(me)` (for a tutor on their own, themselves, shown with their name). Give points is on every register, class and learner page.
Home's "Lessons in 7 days" opens Timetable and an in-person lesson there has "Take the register" instead of Join; the report card says "lessons".
Website: tutors.html "Teach live or in person", features.html adds attendance and points to tutors' "Progress at a glance".
Running a school, part 2 (3 Nov 2026, app 1.1.102; Aaryan: "go for part 2"; run 101's Prof deploy failed because `supabase@latest`
became CLI 3.0 on 2 Nov, so build.yml pins `supabase@2.122.1`). Two-week timetables: `organisations.ab_weeks/ab_monday/ab_first`,
`timetable_slots.week` (0 every week, 1 Week A, 2 Week B; unique index `timetable_slots_one` on class+day+period+week, clashes count an
every-week lesson in both weeks); `_school_week(org, day)` counts school weeks from `ab_monday` (a week with no open day, a holiday, doesn't
count); `_slot_on(slot, day)` = weekday, week and open; `set_ab_weeks(on, this_week)` (off again: Week A becomes every week, Week B comes
off); `save_slot(..., p_week)`; the spreadsheet can have a Week column (A/B). Cover and changes for a day: `staff_away` (`set_staff_away`,
`remove_staff_away`), `timetable_changes` (slot + day: `cover_id`, `cancelled`, `room`, `note`; `save_cover(slot, day, cover, cancelled, room,
note)` by managers: the cover teacher must be free then (`_slot_teacher`), not away; the cover teacher and the usual teacher are told
('cover'), the class when it's cancelled or moves room ('timetable_change'); nothing left changed deletes the row), `cover_day(day)` for
Centre → Cover (`CoverPage` in SchoolSetup.jsx). `my_timetable` (a materialized `days` CTE so `_school_week` runs once a day) gives `week`
('A'/'B'), `cancelled`, `cover` (I'm covering), `covered_by`, `covered`, `room_changed`, `cover_note` (staff), `planned`, `for_learners`;
the cover teacher takes the register (`_slot_staff_on`), a cancelled lesson has none; my_attendance/attendance_overview's "not taken" follow
covers and cancellations. Planners: `units` (per class; title, dates, IB fields: inquiry, key_concept, related_concepts, global_context; summary,
objectives, skills, assessment, resources, reflection (staff only), topic_ids, shared), `class_units`, `save_unit`, `delete_unit` (staff =
`_plan_staff`: the class's teachers or its managers; learners in the class and their parents read shared units); `lesson_plans` (a slot + day,
or a session; unit, objectives, activities, homework, resources, `for_learners` shown on their timetable, notes): `lesson_plan`,
`save_lesson_plan` (all empty deletes it). UI: src/screens/shared/Planner.jsx (Planner tab on the class page, also for managers who don't
teach it; `ClassUnits` "What we’re learning" on the learner's class page; `LessonPlanPage` at `/plan/:kind/:id/:day`); every lesson on a
tutor's Week opens options (school lessons: register, plan, the cover note). The demo has three units for Year 10 maths. IB MYP criteria:
`subjects.myp_group` (eight subject groups, `set_myp_group`), `assignments.criteria` (text[] ⊂ A–D), `attempts.criteria` ({A: 0–8}, by
`set_attempt_criteria`); `_myp_criteria(group)` = the names (the same in src/lib/myp.js; db.test checks), `_myp_grade(total)` the 1–7 grade.
The assignment editor's "IB MYP criteria" (MypCriteria), Marking's CriteriaCard, the learner's results (after release, `attempt_detail`'s
`attempt.criteria` and `myp`), the gradebook ("A6 · C5"). Term reports: `report_rounds` (org, title, starts/ends, due, scale letters|gcse|ib|
percent|none, effort, class_ids or every class, status writing|published), `report_entries` (round, learner, class: grade, criteria, effort
1–4, comment, done), `report_overall`. Managers (a tutor on their own is one) `save_report_round`, `delete_report_round`,
`publish_report_round(round, on)` (learners and parents told; parents emailed); class teachers `report_class` (hints: average on work given
back, median criteria levels, attendance, points, over the report's dates at `_org_place(org)`) and `save_report_entry` (an MYP class's grade
comes from all four criteria); the overall comment by a manager or the learner's main teacher (`report_round`, `save_report_overall`);
`my_reports(learner)`, `report_card(round, learner)` (learner/parents once out; staff any time), `report_cards(round)` to print them all;
export_my_data has `term_reports`. UI: Learners → Term reports (`/learners/terms`, TermReports.jsx: list, RoundEditor, ClassReports
`/learners/terms/:round/:class`, RoundOverview `/learners/terms/:round`, PrintAll `/learners/terms/:round/print`); the Reports tab is now
"Weekly reports"; src/screens/shared/TermReport.jsx (`TermCard`, `TermReportPage` at `/report/:round/:learner` for every role,
`MyReports` on the learner's Progress and the parent's Marks, `printTerms` with `body.print-terms`, a page each); Home's Needs you lists
parts still to write. Website: schools.html "Term reports", "Planners, and IB criteria", "Cover and two-week timetables"; features.html
"Plan and set work", "Progress and reports"; privacy.html School life mentions term reports and plans.
Decided 4 Nov 2026 (Aaryan, after a feature-by-feature comparison with ManageBac and Google Classroom): the order for schools is
1 IB core + the PYP → 2 gradebook depth (categories/weighting, formative/summative, predicted grades, an assessment calendar with
clashes) → 3 report polish (branding/templates, ATL and Learner Profile sections, proofreading, transcripts) → 4 school office basics
(student records, homeroom registers, parents reporting absences, more roles) → 5 parents (messaging teachers, conference booking,
a portfolio) → 6 classroom gaps (Drive/OneDrive and a copy per student, recordings, more question types, peer review, a plagiarism
check) → 7 activities, trips and consent forms → 8 reach (languages, Microsoft sign-in, school-system sync). Admissions and university
guidance are only a future idea. IBIS (sending registrations and predicted grades to the IB) needs an IB partnership.
IB core and the PYP (4 Nov 2026, app 1.1.104; Aaryan: "go"). Projects beside classes, for centres and schools: kinds cas, ee, tok, pp, cp, sa,
exhibition (`_core_kind(kind)` = name, what learners add, staff kinds, outcomes/criteria/teams; the same in src/lib/core.js `KINDS`).
`core_cohorts` (org, kind, title, session, deadlines [{key, label, due}], `titles` typed by the coordinator, archived), `core_projects`
(cohort, learner, supervisor, team for cp/exhibition, title, subject, status active|completed|withdrawn, MYP `criteria` A–C 0–8,
`grade`, staff_note), `core_entries` (experience, reflection, journal, draft, final by learners; meeting, interview by staff; strands
C/A/S, outcomes 1–7, hours, minutes, milestone = a deadline key, is_project, experience_id, files, status done|waiting|approved|
returned, feedback). Coordinators = the centre's or school's managers (`_my_school()`): `core_cohorts`, `save_core_cohort`,
`archive_core_cohort`, `delete_core_cohort` (refused once anyone wrote), `core_cohort` (projects, teachers, pool = `_org_learner_ids`),
`core_add(cohort, learners, supervisor, team)`, `core_set` (coordinator: supervisor/team/status; staff: title/subject/staff_note;
learner: title/subject). `_core_staff` = supervisor or coordinator, `_core_mine` = the learner or their team (teams see each
other's entries). `core_project(id)`, `my_core()` (a learner's; a teacher's supervised), `save_core_entry` (experiences, drafts and
finals go to the supervisor as 'waiting'; files must be under `<learner>/core/<project>/` in the work bucket, read through storage policy
`sb_work_core` → `_core_files_ok`), `delete_core_entry`, `review_core_entry(id, approved|returned|comment, feedback)`, `core_mark`
(MYP projects; the grade is typed, from the IB's boundaries for the session), `_core_progress` (outcomes and strands from approved
experiences, interviews, meetings, waiting, each deadline done/late/open), `parent_core(child)` (progress and deadlines, never what's
written), `_core_tick` (pg_cron `studybridge-core` hourly: a reminder 2 days before a deadline, once, `core_reminded`), `core_on()` for
the menus. Our own wording: CAS/SA outcomes paraphrased (`OUTCOMES`), no IB forms, prescribed titles or prompts. UI: Projects in the tutor
menu (coordinators and supervisors) and the learner menu (`/projects`, src/screens/tutor/ProjectsAdmin.jsx: "Your students" and
"Cohorts (coordinators)", CohortPage `/projects/cohorts/:id`; src/screens/shared/Projects.jsx: ProjectPage `/projects/p/:id`,
EntryEditor, ProgressCard, DeadlinesCard, MarkCard, MyProjects, ParentProjects on the parent's This week); export_my_data has
`projects`. The PYP: `units.pyp/theme/central_idea/lines_of_inquiry/key_concepts/learner_profile` (the planner's "Kind of unit": a unit,
IB MYP unit, PYP unit of inquiry), `programme_of_inquiry()` (every PYP unit in the org by `_class_grade` and theme; `/programme`,
`ProgrammeOfInquiry` in Planner.jsx, from a planner with PYP units), Learner Profile notes (`profile_notes`, `give_profile_note`,
`remove_profile_note`, `learner_profile_notes`; GiveProfile and ProfileCard in School.jsx: class People tab, the learner's page, Progress,
the parent's This week; 'profile' notifications), term reports in words (`report_rounds.descriptors`, scale 'words', `atl`, `profile`;
`report_entries.atl` {skill: index}; `_round_json` is now every column; `report_card` gives each subject's `atl` and a `profile` section).
The demo has a CAS cohort (Daniel advises Amara and Kofi). Website: schools.html "IB core and the PYP" (the cover card folded into "A
timetable for everyone"), privacy.html School life mentions IB projects and Learner Profile notes.
From a review before shipping (same day): a supervisor counts only while still in the cohort's centre or school (`_core_staff`, `core_on`,
`my_core`); a withdrawn team member stops seeing the team; marks and the grade go to staff, and to the learner only once completed
(`_core_project_json`); project files are add-only for learners (`sb_work_learner` and `sb_work_tutor` skip `<learner>/core/`, insert via
`sb_work_core_add`), so an approved final can't be swapped, and other teachers of the learner never touch them; a new deadline gets the
first free `dN` (duplicate keys refused); an edit on a team page goes to the entry's own project and review buttons follow each entry's
`can_review`; reflections survive their experience being deleted (`on delete set null`); approving or sending back writes only the new
note; `core_mark` can't revive a withdrawn learner; deleting needs the same rights as changing; reminders count the team's hand-ins;
`programme_of_inquiry` needs an approved teacher and a PYP unit needs its theme; report words are trimmed after cutting, can't change
once teachers used them, and a subject with only ATL ratings shows on the card.
Gradebook depth (4 Nov 2026, app 1.1.107; Aaryan: "go", step 2 of the order for schools). Per class (its teachers only, via
`_class_teacher`; tables `grade_categories`, `class_grading`, `predicted_grades`, RLS on with no policies): categories with weights
(`save_grading(class, {categories [{id?, name, weight 0–100}], counts all|summative, scale [{grade, min %}], scale_name})`, up to 12, names
unique, at least one weight above 0; a category left out goes and its work keeps none; `class_categories(class)` for the editor).
`assignments.category_id` (trigger `assignments_category` drops it when the work's class isn't the category's) and `assignments.assessment`
(formative|summative, null = from the kind: `_assessment(kind, set)`, tests and exams summative; the same rule is `assessmentOf` in
src/lib/grading.js); `set_work_grading(assignment, category, assessment)` lets any of the class's teachers change both from the gradebook.
`_class_marks(class)` = each member's latest try at each posted piece (pct once status marked or returned, `counts` = everything counts or
it's summative); `_class_overall`: with weighted categories, each category's average weighted (categories with no marks left out, work with
no category doesn't count), else the plain average; `_class_myp`: an MYP class's median level per criterion and the 1–7 grade once all four
have one. `class_gradebook` (moved to the gradebook-depth block) adds categories, grading, each learner's overall, by_category, counted,
levels, `suggested` (MYP criteria; else the class's scale via `_scale_grade`; else the teacher's own newest grade boundaries for the subject's
exam via `_grade_for(…, overall, 100)`) and predicted, each work's category/assessment/counts/mine, and each cell's pct. Predicted grades:
`set_predicted_grade(class, learner, grade, note, shared)` (an empty grade deletes; a changed grade goes into `history`, 20 kept; the note is
staff-only; when shared and new or changed, the learner and their parents get a 'predicted' notification), `my_predicted(learner?)` (the learner
or a parent: shared ones from every class, never the note; in export_my_data), and `report_class` hints include the class's predicted grade.
The assessment calendar: `assessment_calendar(from, to, all)` = summative work due between two days at the teacher's place
(`_place_of`; their own drafts too, never another place's), for the learners they teach (`_learners_of`), or the whole centre or school for a
manager (`all`); days in `_school_tz`; `clashes` = a learner with 2+ on one day, `busy` = 3+ in a Monday week; `_work_learners(a)` is who a
piece is for. `assessment_clashes(due, class, learners, subject, except)` for the editor: other summative work those learners have that day,
and how many would have 3+ that week. UI: the class's Gradebook tab (ClassPage.jsx: Set up = `GradingSetup` with "Start with tests 60% and
homework 40%" and starting scales `SCALES` in grading.js (IB 1–7, GCSE 9–1, IGCSE, A Level, letters; starting points only), a view filter
(all/summative/formative/category), each work header opens `WorkGrading`, category columns, Overall, Suggested, Predicted (`Predicted`
dialog: use the suggestion, note, share), faded columns that don't count, "Use suggested grades (N)", the CSV with all of it); the editor's
"Formative or summative", "Gradebook category" and `ClashNote` under Due (AssignmentEditor.jsx); Timetable → Assessments and Centre →
Assessments (`AssessmentCalendar` in src/screens/tutor/Assessments.jsx: four weeks a page, clashes and busy weeks, filter by year or class);
`PredictedGrades` (TermReport.jsx) on the learner's Progress and the parent's Marks. Demo: Year 10 maths has Tests 60% / Homework 40%,
Chipo's predicted A (shared) and two pieces due the same day next week. Website: schools.html "A gradebook that adds it up" and "An
assessment calendar", features.html's "Progress and reports", privacy.html (predicted grades).
Run 106 failed (nothing released): the walkthrough waited for a "Saved" pop-up that an earlier one already satisfied and left the editor
before the save; it now waits for "All changes saved". CI's sweep job posts its last 40 lines as an error annotation too (it had none).
Report polish (5 Nov 2026, app 1.1.109; Aaryan: "go", step 3 of the order for schools). A place's look: `report_brands` (org_id; logo as a
small data: URL the app shrinks to 320 px (`shrinkImage` in TermReports.jsx; under 300 KB, PNG or JPEG), colour, address, contact, head_name,
head_title, footer; `save_report_brand` managers only, `report_brand()` for anyone teaching there, `_brand_json(org)` = it plus the place's name);
colours are picked from `BRAND_COLOURS` in src/lib/proof.js (each ≥ 4.5:1 with white writing; text.test.mjs checks); "How reports look" on
Learners → Term reports (`BrandEditor`). Every report card (`report_card` gives `brand`) and transcript shows it: `BrandHead` (logo, name,
address/contact on the colour, `--rc`), the head's signature line (`Signature`) and the footer. Each report: `report_rounds.layout` full|grid
(grid: one table of subject, teacher, effort, grade, then the comments), `show` {attendance, behaviour, teachers, signature} (false hides),
`proofing`, `proofreaders` (teachers of the place a manager names; managers always can; `_proofreader(round)`; `_round_json` leaves the ids out,
`report_rounds()`/`report_round()` give them to managers). ATL ratings are now one table on the card (subjects × the five skills). Proofreading:
`report_entries.check_state` (null | checked | returned), `check_note`, `checked_by/at`; `report_proof(round)` (every part, for proofreaders),
`proof_entry(round, class, learner, checked|returned|reopen, note, comment)`: checked (the part must be finished; a new comment replaces the
teacher's), returned (a note; the part goes back to not finished and the class's other teachers get 'term_proof', which opens their writing page);
`save_report_entry` clears the check when anything changes or a sent-back part is finished again; counts in `report_round().proof`
(to_check/checked/returned/finished) and the send-out confirm says how many aren't proofread. Plain checks (no AI) in src/lib/proof.js:
`proofIssues(comment, {learner, others, twins, grade})` (another learner's name, the same comment as another's, placeholders, a word twice,
small letters starting sentences, no full stop, two spaces, a space before punctuation, a lone "i", unclosed brackets, very short, no grade) and
`tidyComment` ("Fix the small things": spaces, capitals, "I", the full stop); they show on the writing page, the overall comments and the
proofreaders' page (`ProofPage`, `/learners/terms/:round/proof`: To check / Sent back / Checked / Still being written). Transcripts:
`transcript(learner, org?, predicted?)`: the grades from every report a place sent out (a column a report, efforts too), attendance over each
report's dates, IB core projects at that place (grade once completed), and predicted grades when asked (staff: all; learners and parents: shared
ones); staff = the place's managers or a teacher of the learner; learners and parents pick from `places`. UI: `TranscriptPage`
(TermReport.jsx, `/transcript/:learner` for tutors and parents, `/transcript` for learners), the learner page's Transcript button, and a link under
the learner's/parent's Term reports. The demo: Riverside's look and a proofread, sent-out Term 1 report for Year 10 maths (Chipo's transcript).
Website: schools.html "Term reports", features.html "Progress and reports", privacy.html (transcripts, proofreaders).
Run 108 failed (nothing released) the same way as 106: the walkthrough waited for an "Anaya’s part is finished" pop-up that an
earlier one already satisfied; it now waits for the part's own "Finished" mark. In walkthrough steps, wait for something on the page
that only the new save can make, never a pop-up's words.
School office basics (5 Nov 2026, app 1.1.111; Aaryan: "go", step 4 of the order for schools). Roles: `org_members.role` manager|tutor|office
and `org_members.years` (int[] of grades: head of year, any member). `_org_office(org)` = an active manager or office member of a centre or
school; `_my_years()`; `_school_learner_ids(org)` (paused and school sign-ups too); `_looks_after(learner)` = the office/managers of their
school, or the head of their year; `_can_arrange` now includes `_looks_after` (access arrangements, attendance, behaviour, timetable,
Learner Profile notes for them), and report_card/my_reports/transcript let them read. `org_set_role(user, 'office')`, `org_set_years(user,
years)` (managers; the person is told), `org_approve_teacher(user, ok, role)` (a school-email sign-up let in as teacher or office). The office
gets only Office and Centre in its menu (TutorApp `officeOnly`; Centre overview, cover, timetable read-only) and is never a teacher to pick
(school_setup/cover_day lists skip it). Records: `student_records` (place_id = `_place_of` the staff, learner; student number, the name they go
by, birth date, home language, address, `contacts` [{name, relation, phone, email, collect}] up to 6 in calling order, allergies, medical,
dietary, doctor, support, photos, going_home, office_note) and `student_record_changes` (last 50). `_record_view(place, learner)`: 'office'
(`_looks_after`, or a tutor on their own with their own learner), 'teacher' (`_teaches` at that place: `_record_json` gives only what teachers
need: contacts, allergies, health, diet, support, photos, going home), 'parent' (all but the office note; they change all but the student
number and office note, and can send the same to other places with `p_also`), 'learner' (read). `student_record`, `save_student_record`
(only the parts given; a parent's change tells `_office_people`: the office, else managers, plus the head of the year; a tutor on their own),
`student_records()` (office list with flags), `child_records(learner)` (every place, `_places_of`, never StudyBridge's own). Homerooms:
`classes.homeroom`, `organisations.daily_registers` (1 or 2) / `am_at` / `pm_at` (`homeroom_setup`, `set_homeroom`, `set_daily_registers`:
the office or managers). Daily registers are `attendance.part` 'am'|'pm' rows (class_id = the homeroom; unique per place+learner+day+part,
`attendance_daily`); `register('am'|'pm', class, day)` and `save_register` take them (the homeroom's teachers, the office, the head of a year in
it; `_school_day`: open and a weekday, or a weekday with lessons); `_on_register(a, kind, ref, day)` matches rows to a register.
`learner_attendance` counts lessons (`part is null`) and gives `days` for the daily ones; `attendance_overview` counts school days when
the school has homerooms (`basis` 'days'|'lessons'; heads of year: their years), `class_attendance` lists am/pm registers, `my_homerooms(day)`
for a teacher's Home/Timetable. Absences: `absence_reports` (place, learner, by, by_parent, starts/ends (≤ 60 days), part day|am|pm|late|early,
at_time, reason ill|medical|family|religious|holiday|other (`_absence_reason` = REASONS in src/lib/office.js; db.test checks), note, status
waiting|accepted|not_accepted|withdrawn, reply). `report_absence(learner, starts, ends, part, reason, note, at, places)`: a parent (to every
place or the ones picked; 14 days back at most, 30 a day) → `_absence_tell` (the office people and the homeroom's teachers); the office (or
a head of year, or a tutor on their own) notes a call: accepted already. `decide_absence(id, status, reply)` tells the parents;
`withdraw_absence` (the parent); `absence_list('open'|'past')` (staff at their place: decide when 'office', read when teacher);
`child_absences(learner)`. Registers show `reported` and suggest (`_absence_suggest`: excused, or absent if not accepted, for the parts
covered) a status the page fills in until saved, plus an `alert` (allergies, health, learning support from the record); `_absence_check`
tells nobody about an absence someone reported. `office_day(day)`: homerooms' am/pm counts, who isn't in (with the report, or
"unexplained" and the first contact), late, reported. UI: src/screens/tutor/Office.jsx (`/office/:tab` Today, Absences, Students,
Attendance, Behaviour, Homerooms (office/managers); `StudentPage` at `/student/:id`; `officeAccess(org)`), src/screens/shared/Office.jsx
(`RecordView`, `RecordEditor`, `NeedToKnow` (learner page → Details tab) and `NeedToKnowLine`, `ReportAbsence`, `AbsenceItem`, `Decide`,
`FamiliesToldUs` (Timetable → Attendance), `ChildAbsences` and `ChildRecords` (parent's This week), `MyRecords` (learner Settings → Your
details), `HomeroomRegisters` (Home and Timetable), `YearPicker`), Settings → Your organisation → Role (`StaffRole`) and "In the office" for
waiting teachers. The data export has `school_records` and `absences_reported`. Demo: homerooms Form 10M/11D/9L with two weeks of morning
registers, Daniel head of Grade 10, records for Chipo, Amara and Kofi, Ruth's accepted "ill" and a waiting dentist note. Website:
schools.html "The school office", parents.html and features.html (say they'll be away), privacy.html (records, absences, the office).

Parents, more (6 Nov 2026, app 1.1.113; Aaryan: "go", step 5 of the order for schools). Design reviewed first for privacy, schools and
code fit. Helpers: `_teaches_now(t, l)` (active, never the content account, main tutor / link / a class not put away while still in its
org), `_teachers_now`, `_staff_for(staff, learner)`, `_place_tz(place)` (a school's clock or a tutor's own), `_place_unpaid_at(place)` (an
org asks its first manager), `_first_name`, `_is_centre`. Parent codes: `create_parent_invite` for any teacher now or the office
(`_looks_after`); `accept_parent_invite` takes a code from the main tutor or anyone `_staff_for` the child; `learner_parents` for those staff
(emails only for the main tutor and the office; `can_remove`); when a code from someone else is used, the main tutor and the office
(`_office_people`) are told whose code it was; `remove_parent` also the office; `class_parent_codes(class)` (class teachers or
the office: one unused code per learner, reused) → ClassPage People → Parent codes (`ParentLetters`, printed letters in a hidden frame).
Messages: `family_threads` (learner, parent, place, `to_office`, staff, last_at, emailed_at, closed_*, reported_*; FKs set null so the other
side keeps it; unique per learner+parent+place+staff, or +office), `family_messages` (deleted_at hides; the body is kept for a report),
`family_reads`, `family_blocks` (place stops a parent), `family_views` (managers who read a reported one); all revoked from authenticated
AND service_role (Prof never reads them). `_family_side(t)` parent|staff (staff_id = me and place in (_place_of(me), me))|office
(`_family_office`: the school's office, managers, head of the child's year)|review (a manager, once reported); `_family_closed(t)` (closed,
parent unlinked, child left the place, teacher doesn't `_teaches_now`, parent blocked, place unpaid). `organisations.parents_message`
teachers|homeroom|office (`_family_can_start`; `set_parents_message`, Settings → Your organisation → Messages from families). RPCs:
`family_list`, `family_thread` (marks read and the 'family_message' notifications too; review leaves a family_views row), `family_contacts`
(parent), `family_parents` (staff), `family_send(thread, body, to)` (starts a thread on the first message; 30 per 10 min, 200 a day, 20 new
a day), `family_delete` (15 minutes, never once reported), `family_close`, `family_report` (managers told; a tutor on their own → support@),
`family_block` (cancels their meetings there; the teacher is told). A conversation a manager closed after a report reopens only by a
manager. `_family_tell`: 'family_message' once until read, never the text; parents also get an email (at most every 6 hours, reply-to
support, never demo accounts). Meetings: `meeting_events` (place, title, note, how in_person|video|choice, location, slot_min, gap_min,
audience {years, class_ids, learner_ids}, closes_at, status draft|open|closed|cancelled, told_at, nudged_at), `meeting_times` (a teacher's
blocks, room, late_min, reminded_*), `meeting_bookings` (teacher, learner, parent, booked_by, how, status booked|cancelled|met|missed,
parent_note for the teacher only, staff_note the teacher's own; unique teacher+start and event+teacher+learner+parent while not cancelled).
`_meeting_manager` (office/managers of a centre, a tutor on their own, or the teacher who offered their own), `_meeting_pool`,
`_meeting_learners(e)`, `_meeting_teachers_for(e, child)`, `_meeting_audience` (a plain teacher: only their classes/learners),
`_meeting_add_days` (days in the place's clock via `_series_start`). RPCs: `save_meeting_event(id, {…, days})` (default teachers: everyone
who teaches someone it's for at the place), `meeting_add`, `save_meeting_times(event, teacher, blocks, reason)` (only the place's teachers, `_meeting_staff_ok`; a group with nobody
in it is refused, never everyone; booked times taken away
need a reason; families told), `meeting_late`, `meeting_status` (open tells families once: in-app + email; cancelled cancels every time to
come), `delete_meeting_event` (nobody booked), `meeting_list`, `meeting_event`, `meeting_slots`, `book_meeting` (advisory locks on teacher and
parent; the time must be a generated slot; no overlap for the teacher in any event or for the parent; staff book for a linked parent),
`cancel_meeting`, `meeting_note`, `my_meetings` (parent). `_meeting_tick` (pg_cron `studybridge-meetings` every 5 min): families the day
before (one notification + one email listing that day's times) and 15 minutes before; teachers once per block; a nudge 2 days before booking
closes. Trigger `parent_links_gone` cancels a parent's future meetings about that child. `live_pass` 'meeting-<booking>' rooms: the
booking's teacher and parent only, video, from 15 minutes before to 30 after, token exp capped. `calendar_feed` adds a teacher's bookings
('m-' uid, the child's name only). Portfolios: `portfolio_items` (id made by the app, learner, added_by set null, place_id, title, body, files
≤6 under work/<learner>/portfolio/<item>/, attempt_id + server-made snapshot, class_id, places uuid[] ('{}' = just me), by_teacher) and
`portfolio_comments` (place_id: each place has its own strand). `_portfolio_side(i)` learner|parent (not "just me")|staff
(`_teaches_now` at a place in `places`; never the office). Storage: `sb_work_learner`/`sb_work_tutor` exclude 'core' and 'portfolio'
(`coalesce(...) not in (...)`); `sb_work_portfolio_add` (`_portfolio_add_ok(learner, item)`), `sb_work_portfolio` (`_portfolio_files_ok`),
`sb_work_portfolio_del` (`_portfolio_files_mine`): these three helpers are NOT revoked; `_files_ok`/`_files_mine` take
`storage.objects.owner`, so files of a piece never saved are only their uploader's. A teacher who has left can't change their pieces. RPCs: `my_portfolio(learner)` (items, can_add, places,
classes, work = released attempts (a teacher: set at their place), photos permission), `portfolio_item`, `save_portfolio_item(id, learner,
item)` (marked work only to the place that set it; a teacher's piece stays with their place and tells the learner and parents),
`delete_portfolio_item` (whoever added it; the app removes its files first), `comment_portfolio` (staff for their place; the learner to one of
the piece's places; parents can't), `delete_portfolio_comment`. Exports: tutors `family_messages`, `parents_meetings`,
`portfolio_pieces_added`; learners `portfolio`; parents `messages_with_teachers`, `meetings`. UI: src/screens/shared/Families.jsx (FamilyInbox,
FamilyThread, NewFamilyMessage, MessageFamily, FamilyThreadsFor, `useFamilyUnread` from the notifications cache), Meetings.jsx (MeetingsList
on Timetable → Parents’ meetings and Office → Parents’ meetings, MeetingPage `/meetings/:id`, MeetingsToday on Home, SlotPicker, BookMeetings
`/meetings/:event?child=` for parents, ParentMeetings on Coming up, MeetingNudge on This week), Portfolio.jsx (Portfolio, PieceEditor,
AddWorkToPortfolio on Results, PortfolioCard on the parent's Marks), `MeetingRoom` in Live.jsx (LiveRoom with a room name, no study time) at
`/live/meeting/:booking`. Tutor Messages has Learners | Families tabs (`/messages/families/:thread`); office-only staff get Office → Messages
(`/office/messages/:thread`); the parent app has five tabs (Messages added; `/portfolio?child=`); learners have Portfolio in the menu; learner
pages have Portfolio and Parents tabs for every teacher. `StreamFiles` takes a `bucket`. Demo: Ruth ↔ Mercy and Ruth ↔ the office, "Term 1
parents’ meetings" next Thursday 16:00–18:00 (Ruth booked Mercy at 16:20), Chipo's poster (with Mercy's comment and her reply), her
Simultaneous equations and Mercy's teacher's pick; `admin_demo_remove` deletes meeting_events and family_blocks of the demo centre. Website:
parents.html (no longer "read-only"; FAQ "Can I message their teachers here? Yes"), features.html, tutors.html, schools.html "Families in
touch", pricing.html, terms.html, privacy.html (messages, meetings, portfolio, LiveKit); website.test.mjs checks the old promise is gone from
the website and the app. A code review before shipping found the
parent "New message" crash (no LookupsProvider in the parent app), orphan portfolio files readable by teachers, meeting times for teachers
of another place, empty groups meaning everyone, re-booking after "met", and reopening after a report; all fixed with db tests.
Classroom gaps (7 Nov 2026, app 1.1.115; Aaryan: "go", step 6 of the order for schools). Design reviewed first (privacy, schools, code fit).
Question types: `questions`/`bank_questions` type checks add cloze (fill in the blanks), match (matching, or sorting into groups), order
(put in order), label (label a picture), record (record an answer), file (hand in a file or links). Learners read only the public part in
`options` (cloze `{gaps:[{choices?}]}` with `[[1]]` gaps in prompt_md; match `{left, right}`; order `{items}` shuffled; label `{spots:[{x,y}],
labels}`; record `{media audio|video|screen|any, max}`); keys stay in question_keys (`{gaps:[{accept}|{choice}]}`, `{pairs}`, `{order}`,
`{spots}`). src/lib/qkinds.js builds/reads them (clozeBuild/clozeSource, matchBuild, orderBuild, labelBuild, editModel, buildQuestion keeps
the order learners saw when nothing changed, kindProblem, answeredKind, rightText, gapRight = the server's `_same_answer`). `_auto_mark` marks
the four part by part: all right = full marks, else the share right rounded down to the half mark. Trigger `questions_text_ok` refuses a
cloze whose text still holds answers. True or false is an mcq preset; a written answer can show a word guide (`options.words`). Editors in
src/screens/tutor/KindEditors.jsx, inputs and displays in src/screens/shared/Kinds.jsx (GappedText portals inputs into the rendered text).
Mistake cards skip the new types; practice still uses mcq/numeric only. Prof never gets record/file questions, and only picture files.
`save_response` cleans answers (`_answer_clean`: files only under `<learner>/<attempt>/`, links https only). Recordings: src/ui/Recorder.jsx
(MediaRecorder: voice ≤10 min, video/screen ≤5 min, low bitrate on data saver; played from short-lived signed links, never kept on the
device). Answer files go up straight away (`api.saveWorkFile`, not the outbox). Teachers' recorded feedback: `responses.feedback_files`,
`attempts.feedback_files` (≤3, {path,name,type,size,sec,words}), `set_feedback_files`, files in `work/<learner>/marking/<attempt>/` (storage
`sb_work_marking*` via `_marking_files_ok`: the marker writes, the learner reads once released); attempt_detail gives them when released.
Notes and messages carry one recording: `comments.attachment_path` = `work/<learner>/notes/<tutor>/a-…` or `v-…` (trigger `comments_file`,
storage `sb_work_notes*` via `_note_files_ok`); class posts and portfolio pieces have Record buttons. The wall for files: `sb_work_tutor`
now also needs `_work_staff_ok` (an attempt's folder only for whoever set the work or teaches its class), and learner/tutor rules leave out
marking/ and notes/. Locked-down, watched and camera work: no screen recording, files or links. Google Drive and OneDrive:
`app_config.drive_google` {client_id, api_key, app_id} and `drive_microsoft` {client_id} (public ids; Admin → StudyBridge settings →
`admin_set_drive`, `admin_drive`; `public_settings().drive`). src/lib/drive.js runs in the teacher's browser with their own sign-in (Google
Identity Services + Picker + Drive API, drive.file scope; Microsoft PKCE popup → public/drive-auth.html → Graph Files.ReadWrite + User.Read;
tokens in memory only); the desktop app opens the web app for it. `links jsonb` on assignments, lessons and class_posts (`_links_clean`:
https only, ≤10, share link|view|copy; `set_post_links`): view = anyone with the link (no emails), copy = a copy for each learner in the
teacher's Drive shared with that learner alone (`drive_copies`, `drive_people` with each learner's email: their own Google/Microsoft email
from `drive_emails`/Settings, else the login email only for their main tutor or own school; schools with email domains need the teacher's
school account; `drive_copies_save`, `drive_copy_set` locked/unlocked/gone, `my_drive_copies`, `drive_copy_ask`). UI: src/screens/shared/
DriveUI.jsx (LinksEditor, MsPicker, ShareCopies, CopiesCard, MyCopies, TheirCopy, LockAllCopies, DriveEmailCard). Peer review:
`assignments.peer` (`_peer_clean`: count 1–3, anonymous, prompts, rubric, start due|hand, days; class work only) and `peer_started_at`;
`peer_reviews` (todo|done|shared|returned|removed); `_peer_give_out` (each who handed in reviews `count` classmates and gets `count`, late
hand-ins added), `peer_give_out`, `_peer_tick` (pg_cron `studybridge-peer` every 15 min: starts at the due date, tops up, reminds a day
before), trigger `attempts_peer` (a reviewer can't start the work again), `peer_overview`, `peer_check` share|return|remove,
`my_peer_reviews`, `peer_review_open` (anonymous: short/steps/drawing only, no files), `save_peer_review`, `peer_received`, `peer_report`
(hides it from the author; teacher, class teachers and managers told), storage `sb_work_peer` (`_peer_file_ok`: exact paths, named reviews
only). The teacher always reads a review first. UI: src/screens/shared/Peer.jsx (PeerPage `/peer/:id`, ReviewPage `/review/:id`, MyReviews,
PeerReceived), the editor's Peer review card. Similar answers (a plagiarism check that stays in StudyBridge): `similarity_docs` and
`similarity_hashes` (5-word fingerprints of written answers of 30+ words, per place, made on hand-in by `attempts_similarity`; last year's
backfilled), `similarity(attempt)`, `similarity_pair`, `similarity_overview`; words from the question don't count; the model answer's share is
shown apart; names and words only for work the teacher could open; teachers only, never across places, never the internet.
src/screens/tutor/MarkingExtras.jsx (FeedbackRecorder, SimilarLine with Compare, SimilarOverview, PeerCard). Exports: `peer_reviews_written`,
`peer_reviews_received`, `drive_email`. Website: features.html, tutors.html, schools.html "Classroom, complete", privacy.html (recordings,
peer review, similar answers, Google and Microsoft); website.test.mjs checks nothing promises an internet or AI-writing check.
Sign-in emails behind the wall (12 Nov 2026, from the step 6 review; shipped in app 1.1.117). `profiles_read` gives the whole profile row,
email included, only to the person, a learner's main tutor (`tutor_id = auth.uid()`) and a learner reading their own teachers. A
learner's other teachers (a class teacher, a tutor they added with a code) read the same rows without the email from
`teacher_learners()` (setof profiles; `api.listLearners` uses it), so never read other teachers' learners `from('profiles')`.
`learner_email(learner)` gives the email to the learner, their main tutor and `_looks_after` (their centre's or school's office,
managers, head of year); `student_record` carries it as `learner.email`, shown on Office → a student's page. Older app versions
read `profiles` directly, so until they update a class teacher's list briefly misses learners who aren't their own (no crash).
Compared with Canvas (16 Nov 2026): docs/MASTER.md "Compared with Canvas" (what we have, partly have, and lack). Aaryan put Canvas gaps
part 1 before step 7 of the 4 Nov order, with the defaults agreed ("go").
Canvas gaps, part 1 (16 Nov 2026, app 1.1.117; run 117 passed every job, the sweep too). All in one block near the end of setup.sql ("Canvas gaps, part 1"), which
redefines `_hand_in`, `finish_marking`, `reopen_attempt`, `_auto_hand_in`, `my_attempts` and `attempt_detail`. Work settings (trigger
`assignments_rules` → `_work_rules`): `assignments.closes_at` (on or after due_at), `late_rule` {per_day, max} (`_late_rule`; needs a due
date), `anonymous`, `groups` (class work only; not with peer, lockdown/camera/watched, mocks or self-marking). Closing: `_closes_for(a, learner)`
= closes_at + their extra days, or a later `work_extensions` date; trigger `attempts_gate` (`_attempt_gate`, before insert, skipped for
group copies, practice and self work) refuses new tries after it and before a step opens; `_auto_hand_in` hands in tries still open at
closing ('hand-ins closed') unless reopened after it (`attempts.reopened_at`) or a redo. Late: `_late_days` (by `_due_for`, each part day
counts, set once at the first hand-in in `attempts.late_days`), `_late_off` (rule × days, of max_score, rounded down to the half mark) is
taken off `score` in `_hand_in`/`finish_marking` (`attempts.late_off`); `set_late_waive(attempt, waived)`. Steps: `class_steps` (class,
topic, position, rule open|opened|handed_in|scored, min_pct; unique class+topic) and `step_unlocks` (RLS on, no policies);
`_step_items(class, topic)` = the class's posted work, notes and files on that topic; `_item_done` (notes/files: an `activity` row, which
`useReadingTime` now logs at once on opening; work: started / handed in / given back with min_pct); `_learner_steps(class, learner)`
(is_open, is_done, after_title, is_early), `_step_lock`; RPCs `class_steps`, `save_class_steps`, `open_step_early` ('step' notification),
`my_steps` (learners). Locks are enforced on starting work (server); notes and files in a shut step are greyed in the app only.
Groups: `work_groups`, `work_group_members` (assignment, group, learner; one group each); `work_groups(a)` (+ class pool and other group
work to reuse), `save_work_groups(a, [{name, learners}])` (owner or class teacher, `_exam_staff`). `_group_handed_in(t)` (from `_hand_in`)
gives each other member a copy (`attempts.group_copy_of`, responses copied, their own late days; their in-progress try is deleted; anyone
who handed in their own keeps it; 'group' notification); `finish_marking` → `_group_sync` copies marks/feedback/release to copies not
`group_own` (finishing a copy sets it); a group can't be sent back to redo; reopening the original deletes its copies; a copy can't be
reopened. `attempt_detail` falls back to the original's annotations and feedback files for copies; storage `sb_work_group` →
`_group_file_ok` lets members read the group's answer files (and its marking once released). `my_work_info()` (learners: own due and
closing dates, `group` from `_my_group_json`) replaces my_due_changes in api.listAssignments. Blind marking: `_hand_in` says "A learner
submitted …" with no learner_id; the app shows `handInLabel(id)` (MarkingExtras.jsx) until released, also in similar answers.
`work_results(a)` (teachers via `_exam_staff`): latest hand-in per learner (copies left out): full/zero/average per question, mcq choice
counts, commonest wrong numeric/short answers. New year: `copy_class(class, name, {work, notes, steps, planner, grading})` (teachers or
managers; same teachers still there; work hidden, no dates, release 'at' → manual, mocks and files left out, categories mapped);
`year_moves` + `new_year_info`, `move_up_year(put_away, again)` (office/managers via `_org_office`; grade+1 for `_school_learner_ids`
grades 1–12; puts away only classes with learners; refuses within 150 days unless again), `undo_move_up` (30 days; only learners whose
grade wasn't changed since). UI: src/screens/tutor/WorkRules.jsx (LateFields and GroupFields in the editor, ClassSteps on Classwork
(classwork grouped in step order), CopyClass from the class page, WorkResults at `/work-results/:id` (from Marking and assignment options),
NewSchoolYear on Office → Students), src/screens/learner/Steps.jsx (useLocks/useMySteps, MyClassSteps on the class page, GroupCard,
WorkRulesNote); My work, WorkDetail, Library, Today and Results show locks, closing, groups and late marks. The sweep never presses
"Move everyone up…", "Undo it" or "Copy the class". Website: schools.html, features.html, privacy.html.
Canvas gaps, part 2 (17 Nov 2026, app 1.1.118; run 118 passed every job, the sweep too; Aaryan: "yes and part 2 before step 7, go"; learners see their running grade
only when the teacher switches it on). Block "Canvas gaps, part 2" near the end of setup.sql (before "Live updates in the app"); it
also changes part 1's `_work_rules`, `_group_handed_in`, `_hand_in`, `finish_marking`, `_attempt_gate`, `attempt_detail`, `work_results`
and `copy_class` in place. Pools: `questions.pool` (1–9) and `assignments.pool_pick` {pool: how many} (cleaned by `_pool_pick` in
`_work_rules`; the column is added in the part 1 section because that trigger names it); `_attempt_gate` picks each try's
`attempts.question_ids` (every question not in a pool, plus a random few from each pool) and its max_score; `_hand_in`, marking, results,
second marking and `attempt_detail` use only those (null = all); a pool's questions need the same marks (`poolsProblem` in the editor).
Random numbers: a numeric question's `options.vars` [{name, min, max, step}] (up to 6, names of 1–2 letters, not pi/ln; trigger
`_question_rules`) and its key's `answer.formula` (trigger `_key_formula_ok`: it must work at the lowest and highest values);
`_pick_vars` → `attempts.vars` {question id: {a: 3, …}} (up to 10 tries until `_formula_value` works); `_formula_value(formula, vars)`
checks the text (letters, numbers, + - * / ^, brackets, sqrt abs round pi sin cos tan ln log exp) and evaluates it, null on any error;
`_resolved_key(key, vars)` gives `_auto_mark` the value. src/lib/randomq.js (`evalFormula`, a safe parser that works like Postgres:
unary minus first, ^ left to right; `fillVars`, `withVars`, `sampleVars`, `varsProblem`) fills {a} in for learners, markers and the
editor's example; mistake cards skip formula questions. Passages: `question_passages` (assignment, title, body_md, position; teachers
through the assignment, learners via `_questions_open`) and `questions.passage_id` (same assignment, `_question_rules`), shown above the
first question that uses it (`PassageBox`, `passageStarts` in src/screens/tutor/QuestionExtras.jsx, with QuestionPlace, PoolsCard,
RandomNumbers, PassagesCard); duplicateAssignment and copy_class copy them. Gradebook: `grade_categories.drop_lowest` (0–5: each learner's
lowest few left out once they have more marks than that), `class_grading.terms` (the class's own [{name, starts, ends}], else the school's
`school_dates` terms: `_class_terms`), `class_grading.show_learners`, `final_grades` (class, learner, term 0 = the year, grade, a staff
note; `set_final_grade`); `_class_marks_in(class, from, to, released)`, `_class_overall_in` (drop lowest), `_class_overall` = the year;
`class_gradebook(class, term)` (terms, own_terms, each learner's final); `save_grading` takes drop_lowest, terms and show_learners;
`my_grades()` (learners, classes that show it: released marks only, overall, final, suggested from the class's scale) → `MyGrades`
(src/screens/learner/MyGrades.jsx) on Progress with "What if…?" (`overallOf` in grading.js is the same sum; text.test checks).
Second marking: `second_marks` (attempt, marker, asked_by, status asked|done|agreed|cancelled, marks {question: mark}, total, note; one
open per attempt); `second_markers()` (the other active teachers of `_my_school()`), `second_mark_ask(assignment, marker, share,
attempts)` (whoever set it; all or a share, at random, of the latest hand-ins), `second_mark_queue`, `second_mark_detail` (never a name,
the first marks or feedback: "Hand-in 3F2A"), `second_mark_save(id, marks, note, done)`, `second_mark_cancel`, `second_mark_agree(id, take
{question: 'second'})`, `second_marks_for(assignment)`; `finish_marking` won't give marks back while one is asked or done; storage
`sb_work_second` (`_second_file_ok`) lets the marker read the answer files. UI: src/screens/tutor/SecondMarking.jsx (AskSecondMarking from a
piece's marking list, SecondMarkCard on the marking page (agreeing clears marks typed on the page), SecondQueue = Marking → Second marking,
SecondMarkPage `/second/:id`). Office hours: `office_hours` (teacher, weekday, starts, ends, slot_min, how in_person|video|choice,
location) and `office_bookings` (unique teacher+start while booked); `_office_slots(teacher, days)` in the teacher's clock,
`save_office_hours`, `office_hours_mine`, `office_teachers` (a learner's `_teachers_now` with hours, and their bookings), `office_slots`,
`book_office_hour` (two upcoming per teacher at most; makes a `sessions` row just for them with `office = true`, in person or by video;
the teacher is told, 'office'), `cancel_office_booking` (cancels the lesson and tells the other side); `my_attendance` leaves office-hours
lessons out of "no register". UI: src/screens/shared/OfficeHours.jsx (OfficeHoursTeacher = Timetable → Office hours, OfficeHoursCard on
Today, OfficeHoursLearner `/office-hours`). Website: schools.html "Fair tests, clear grades" and "Office hours", features.html "Fair tests
and office hours", privacy.html (second marking, office hours).
Data protection fixes 1 and 2 (12 Dec 2026, app 1.1.119; run 119 passed every job; Aaryan: "go", after the GDPR/Zambia check, Claude Doc
https://claude.ai/artifact/XGv9Y1yYB89ByqiUcKYopa). Phone alerts carry nothing: `notify_user` posts to ntfy.sh only the title
"StudyBridge", `_alert_words(kind)` (something new / a new message / a lesson or meeting update / the study reminder / the test) and
`click` = the web app; Settings says so under both phone-alert switches, privacy.html lists ntfy. Deleting in a centre or school
(block "Deleting an account in a centre or school" near the end of setup.sql): a plain `delete from auth.users` cascades through
~110 tables, so a school teacher's account took their classes, the work they set and their learners' answers and marks with it.
Now `delete_my_account` for a tutor (or office member) in a centre/school with anyone else in it calls `_close_teacher(user, org,
_successor(user, org))`: the successor is another manager, else the longest-standing teacher (never the office), made manager if the
leaver was the only one; they're added to every class the leaver ran or taught (others stay); work set for a class goes to whoever
teaches that class now (a class nobody teaches loses class_id, keeping its learners), its questions, keys, passages, attempts and
responses follow the work; the leaver's main learners get the successor as main teacher ("Your teacher changed"); their links,
subjects and everything else with a `tutor_id`/`owner_id` FK to profiles go to the successor (a generic loop; `comments` stay with the
leaver so nobody new reads their messages; Prof's money tables stay); unused invites and parent codes go, future parents' meetings and
office hours are cancelled (families told), second marking asked of them is cancelled, IB supervisor set null; then the account is
closed, not deleted: `profiles` display_name 'Former teacher', email/role/tutor_id/school_id null, status 'suspended', `closed_at`;
`auth.users` email `closed-<id>@deleted.invalid`, no password, empty metadata, banned_until 2999; identities, sessions and refresh
tokens deleted; their notifications, push devices, phone alerts, settings, secrets, calendar token, Drive email, support messages and
admin notes deleted. `_paid_guard` and `_room_check` skip while `studybridge.handing_on` is set (transaction-local), so an unpaid
place never blocks deleting. A sole member of a place deletes as before. School pupils (`_pupil_schools`: a school teacher or class,
or a confirmed school sign-up; centres' learners are unchanged) can't delete themselves: `delete_my_account` refuses, Settings → Your
data shows "Ask to delete my account" (`AskSchoolToDelete`: `ask_to_delete(note)`, `withdraw_delete_request`, table `delete_requests`
waiting|kept|withdrawn, one waiting per school, at most 6 asks in 30 days), the school's office and managers get 'delete_request' and
decide on Office → Students (`DeleteRequests`: `delete_requests()`, `decide_delete_request(id, delete, reply)`: delete removes the whole
account and tells linked parents ('account_deleted'); keep needs a reason, which the pupil sees). `delete_account_info()` tells
Settings which case applies (staff with place and successor, pupil with schools and requests, own). Admin's no-role list skips closed
accounts. Not yet (in the doc): files in storage stay after an account is deleted; retention limits; an access log; the privacy page rewrite.
The demo school (14 Dec 2026; Aaryan: "go"; replaces Riverside Tuition). Admin → Demo makes Mopane Ridge International School (demo), a
pretend school in Lusaka (PYP, MYP, IGCSE, IB Diploma; no real school has the name), from 20 app sign-ups (19 without the student),
labels in `_demo_labels()`: head Grace Mwansa (manager, doesn't teach), coordinator Samuel Chanda (manager, IB coordinator, teaches TOK,
proofreads the DP report), office Esther Mulenga (role office), maths Mercy Tembo (IGCSE + DP maths, Form 10M), science Daniel Okafor
(physics + DP biology, head of Grade 9 = Year 10, Form DP1, CAS adviser, second marker, away on the next school day so his lessons are
covered), english Priya Nair (MYP Grade 8, Form 8N), pyp Thandiwe Mbewe (Grade 4T, a PYP homeroom class), tutor Peter Mumba (a private
chemistry tutor outside the school: a learner_link to Amara, who shares with him); learners pyp1 Mapalo Banda / pyp2 Leo Sakala (grade 4),
myp1 Aisha Patel / myp2 Tomas Kunda (8), igcse1 Chipo Banda / igcse2 Tendai Moyo (25% extra time) / igcse3 Kofi Mensah (9), dp1 Amara Phiri /
dp2 Kabwe Zulu (11; asked to delete his account); parents Ruth Banda (Chipo and Mapalo) and Joseph Phiri (Amara); student Lina Haddad.
Something in every feature: A/B timetable, terms, cover and a room change, lesson and am/pm registers, behaviour and Learner Profile notes,
units (maths, MYP, three PYP), a lesson plan, steps, categories and scales, predicted and final grades, a late rule, a mock with boundaries,
random numbers and a pool, second marking, group work, a watched test, similar answers, a rubric, MYP criteria, peer review, a passage with
cloze/match/order, office hours, an in-person club, CAS/EE/TOK/community project, three report rounds (letters, words with ATL, a DP one being
proofread), the school's look, records, absences, a delete request, streams, family messages, parents' meetings, portfolios, a weekly report.
Each person has a tour (src/screens/shared/DemoTour.jsx: `DEMO_PEOPLE`, `TOURS`, shown under the DemoBar in Shell.jsx; Show me / Back /
Next / Hide, where it's up to in localStorage `sb.demoTour.<id>`, opens by itself the first time; works on phones). `api.makeDemo` waits 30 s
and tries again when Supabase says too many sign-ups (about 30 sign-ups and sign-ins per 5 minutes per address) and tells Demo.jsx how far it is;
openDemo retries too. `admin_demo_remove` deletes the demo's lessons first (taking a lesson away notifies its learners, who must still
exist), then the place-only rows (similarity, shares), the accounts and the demo's organisations. The block is near the end of setup.sql
("The demo school"), after every feature. Demo accounts never see Home's "Get StudyBridge ready" checklist. Privacy page: Flutterwave (name and email passed on) and Gmail (where hello@/support@ arrive).
Run 120 (16 Dec 2026) released nothing: the sweep job failed in an older step (Canvas gaps to students on their own) while the test job
passed the same commit, and its error note showed only step names: GitHub cuts a note at about 4 KB and the note kept the start of
the last 40 lines. The walkthrough, product and sweep notes now keep the last 3,000 bytes, so the error itself shows.

## 2.0 (agreed 7 Oct 2026, not built; full plan in docs/MASTER.md "2.0 plan")
- Aaryan is the Owner and decides everything, including who gets Admin/Reviewer access. He is Owner, Admin and
  Reviewer until he adds a team.
- Self-learners (no tutor): StudyBridge's own content goes out after automatic checks with a report button; reports
  go to the Owner. Learners with a tutor, centre or school keep the strict rule: a person approves everything.
- Practice papers are original (same format as the real paper, never copied or reworded) and say "not affiliated with
  or endorsed by" the board. Aaryan said on 7 Oct that his lawyer OK'd copying IB papers question by question; Claude
  declined (copyright, and it breaks the rule above). Don't copy or reword real exam papers.
- Payment only on the website. The Claude Desktop connector is Owner-only (content on his subscription); removed for
  tutors on 9 Oct 2026 (connector 1.2.0).
- Vision (8 Oct 2026): one whole education platform (what ManageBac + Canvas + Google Classroom give, plus lockdown).
- Order (8 Oct 2026, replaces the 7 Oct order): **launch 1 = self-learners** (web and phone; they sit in StudyBridge's own
  organisation; every subject, IGCSE/A-Level/IB, switching on one by one as its content is ready), then **launch 2 = tutors**
  (organisations and classes, new Home + shorter menu, Essentials/Plus, watched mode, signed apps), then online checkout
  (Stripe + mobile money via Flutterwave/DPO), then classroom, school running, reach. Until checkout, Aaryan takes payment
  himself and sets plans in Admin (Custom/Complimentary); tutors stay in free early access with a 7-day trial.
- Prices (8 Oct 2026) live in website/site.config.json: `tutorLevels` (per learner, graduated: Essentials $5/$4/$3, Plus
  $8/$6/$4 since 10 Oct, with unlimited Prof, mocks with grades, exam camera, StudyBridge content), `yearlyMonthsFree` 1,
  `trialDays` 7, `selfLearner` ($11 a month, or an exam pass at $9 a month paid once until the exams). No discounts; one US price shown
  (and later charged) in local currency. Parents and a tutor's learners are free. test/website.test.mjs checks the app's
  Settings says the same. Prof has no limit on Plus (Admin gets an alert, nothing stops); "change this part" should redo
  only that part.
- Reports on StudyBridge's own content (9 Oct 2026): the item stays up and the Owner gets an alert; nothing hides
  itself (hiding could make a student think it was fixed). Students pay by Stripe or straight to Aaryan for now; he
  records it in Admin → Students.
- Students never chat with AI: self-learners get hints and worked solutions written ahead and checked. The website must
  not promise "Prof as your guide" (a website test checks).
- Plans live in three Claude Docs: launch priorities https://claude.ai/code/artifact/75865270-1c1c-453a-8eda-128170b852bd,
  price sheet https://claude.ai/code/artifact/43264c30-63b7-4a77-93fa-66ef9bfb8cd7, features by user
  https://claude.ai/code/artifact/bbc39170-31c0-49c6-90d8-4aff29d32ced. Nothing is built until Aaryan says "build" or "go".

## Next (1.6, agreed)
Recurring lessons with reminders in both time zones · mock exam mode with predicted grade (Cambridge
grade boundaries) · parent accounts (read-only) · data-saver mode · then selling basics: email from his
domain, Google sign-in, terms/privacy, data export/delete, payments (after pricing), landing page.

Decided 5 Oct 2026, before building 1.6:
- Build 1.6 in parts, each its own auto-update; update the master doc after each part.
- Recurring lessons keep the tutor's clock time when clocks change (Aaryan is in New York, his sister in Lusaka,
  which has no daylight saving): US clocks go back on 1 Nov 2026, so 10:00 New York moves from 16:00 to 17:00 Lusaka.
- Mock exam grade boundaries are set once per exam and session (changed 5 Oct 2026 from "per mock"): every mock for
  that exam uses the newest, and a mock can be pinned to another session. The tutor types them, or Prof reads the
  tutor's own grade-threshold PDF and the tutor checks them. Boundaries stay private to that tutor; learners see
  only their grade ("Mock grade", not "predicted") and how many marks short of the next one. Plain maths, never AI.
- Weekly parent reports always wait for the tutor's approval before going to a parent.
- Lesson recording + Prof notes: on hold (paid services: speech-to-text and LiveKit recording).
- Website/landing page: built in part 5; on GitHub Pages until Aaryan gives a domain. He plans to rename StudyBridge
  (6 Oct 2026): keep the name in one place where possible (website/site.config.json for the site).
- Prices raised slightly (6 Oct 2026): Starter $15, Pro $29; yearly = 2 months free; parents free; "free now, paid soon".
- The repo `aaryanc-1/studybridge` is publicly readable (it was thought to be private). Raise it with Aaryan
  before selling; private repos get limited Actions minutes and the Mac builds use them fastest.
