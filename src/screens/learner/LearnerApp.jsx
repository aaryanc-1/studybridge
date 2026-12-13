import { useEffect } from 'react';
import { useApp } from '../../App.jsx';
import { desktop } from '../../lib/config.js';
import { useRoute } from '../../ui/kit.jsx';
import { useQuery } from '../../lib/data.js';
import * as api from '../../lib/api.js';
import Shell from '../shared/Shell.jsx';
import { LookupsProvider } from '../shared/lookups.jsx';
import Today from './Today.jsx';
import Work, { WorkDetail } from './Work.jsx';
import Attempt from './Attempt.jsx';
import Results from './Results.jsx';
import LearnerLibrary, { LessonView } from './LearnerLibrary.jsx';
import ProgressView from '../shared/Progress.jsx';
import Messages from '../shared/Messages.jsx';
import Live from '../shared/Live.jsx';
import Settings from '../shared/Settings.jsx';
import FileView from '../shared/FileView.jsx';
import Study from './Study.jsx';
import { ClassList, ClassView, useMyClasses } from './Classes.jsx';
import { SchoolWaiting } from './SchoolJoin.jsx';
import { SelfSetup, StartingCheck, TrialOver } from './SelfStudy.jsx';
import { studentAccess } from '../../lib/students.js';
import { AttendanceCard, BehaviourCard, ProfileCard, TimetablePage, useTimetableOn } from '../shared/School.jsx';
import { MyReports, PredictedGrades, TermReportPage, TranscriptPage } from '../shared/TermReport.jsx';
import { MyProjects, ProjectPage } from '../shared/Projects.jsx';
import Portfolio from '../shared/Portfolio.jsx';
import { ReviewPage } from '../shared/Peer.jsx';
import { OfficeHoursLearner } from '../shared/OfficeHours.jsx';
import { MyGrades } from './MyGrades.jsx';
import { ErrorBoundary, Page, go } from '../../ui/kit.jsx';

function notificationTarget(n) {
  const r = n.ref || {};
  if ((n.kind === 'marked' || n.kind === 'auto_submitted') && r.attempt_id) return `/results/${r.attempt_id}`;
  if (n.kind === 'group' && r.attempt_id) return `/results/${r.attempt_id}`; // someone handed in group work for them
  if (n.kind === 'step' && r.class_id) return `/classes/${r.class_id}`; // a step opened early for them
  if (n.kind === 'office') return '/office-hours'; // office hours cancelled
  if (n.kind === 'attempt_cancelled') return '/work';
  if (n.kind === 'cards') return '/study';
  if (n.kind === 'feedback_reply') return '/settings?s=contact';
  if (n.kind === 'delete_request') return '/settings?s=data'; // the school replied about deleting their account
  if (n.kind === 'message') return '/messages';
  if (n.kind === 'session') return '/live';
  if (n.kind === 'assignment' && r.assignment_id) return `/work/${r.assignment_id}`;
  if (n.kind === 'lesson' && r.lesson_id) return `/lesson/${r.lesson_id}`;
  if ((n.kind === 'class_post' || n.kind === 'stream_reply') && r.class_id) return `/classes/${r.class_id}`;
  if (n.kind === 'behaviour') return '/progress';
  if (n.kind === 'timetable_change') return '/timetable';
  if (n.kind === 'term_report' && r.round_id) return `/report/${r.round_id}/${r.learner_id}`;
  if (n.kind === 'core') return r.project_id ? `/projects/p/${r.project_id}` : '/projects';
  if (n.kind === 'profile') return '/progress';
  if (n.kind === 'predicted') return '/progress';
  if (n.kind === 'portfolio' || n.kind === 'portfolio_comment') return '/portfolio';
  // peer review (7 Nov 2026)
  if (n.kind === 'peer_review') return '/work';
  if (n.kind === 'peer_returned' && r.review_id) return `/review/${r.review_id}`;
  if (n.kind === 'peer_shared' && r.attempt_id) return `/results/${r.attempt_id}`;
  return '/';
}

function useBackIntoLockedExam(inside) {
  useEffect(() => {
    if (!desktop || inside) return;
    let alive = true;
    (async () => {
      try {
        const [mine, list] = await Promise.all([api.myAttempts(), api.listAssignments()]);
        const locked = (mine || []).find((t) => t.status === 'in_progress' && (list || []).find((x) => x.id === t.assignment_id)?.lockdown);
        if (!alive || !locked) return;
        const r = await api.lockdownStrike(locked.id, 'Closed StudyBridge during the exam and came back');
        go(r.handed_in ? `/results/${locked.id}` : `/attempt/${locked.id}`);
      } catch {
        /* offline: nothing to do */
      }
    })();
    return () => {
      alive = false;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}

export default function LearnerApp() {
  const app = useApp();
  const route = useRoute();
  const comments = useQuery('comments', api.listComments);
  const unread = (comments.data || []).filter((c) => c.author_id !== app.me.id && !c.read_at).length;
  // Classes only for learners in one (a school's or a centre's, or a tutor's group)
  const classes = useMyClasses(!app.me.self_learner).data || [];
  const fresh = classes.reduce((n, c) => n + (c.new || 0), 0);
  const [a, b] = route.parts;
  useBackIntoLockedExam(a === 'attempt');
  // A student on their own: no tutor to message or meet live; a setup first, and a free week before paying
  const self = !!app.me.self_learner;
  // joined a school with its email, not in a class yet: one page until a teacher adds them (or they type a class code)
  const waiting = !self && !!app.me.school_id && !app.me.tutor_id;
  // a school's or centre's timetable, once their classes have lessons on it (asked before the early return below:
  // hooks must run the same way every time)
  const timetable = useTimetableOn(!self && !waiting);
  // IB core and the PYP: CAS, the Extended Essay, TOK, MYP projects, the Exhibition
  const projects = useQuery(!self && !waiting ? 'core-on' : null, api.coreOn).data;

  // Doing work takes over the whole window (and may be locked down)
  if (a === 'attempt' && b)
    return (
      <LookupsProvider>
        <div className="theme-learner" style={{ height: '100%' }}>
          <ErrorBoundary>
            <Attempt id={b} />
          </ErrorBoundary>
        </div>
      </LookupsProvider>
    );

  const nav = waiting
    ? [{ to: '/', label: 'My school', icon: 'cap' }]
    : self
    ? [
        { to: '/', label: 'Today', icon: 'home', also: ['/setup', '/check'] },
        { to: '/study', label: 'Study', icon: 'flame' },
        { to: '/work', label: 'Practice', icon: 'clipboard', also: ['/results'] },
        { to: '/library', label: 'Library', icon: 'book', also: ['/lesson', '/file'] },
        { to: '/progress', label: 'Progress', icon: 'chart' },
        { to: '/portfolio', label: 'Portfolio', icon: 'star' },
      ]
    : [
        { to: '/', label: 'Today', icon: 'home' },
        ...(timetable ? [{ to: '/timetable', label: 'Timetable', icon: 'calendar' }] : []),
        { to: '/work', label: 'My work', icon: 'clipboard', also: ['/results'] },
        ...(classes.length ? [{ to: '/classes', label: 'Classes', icon: 'users', count: fresh }] : []),
        ...(projects ? [{ to: '/projects', label: 'Projects', icon: 'flag' }] : []),
        { to: '/study', label: 'Study', icon: 'flame' },
        { to: '/library', label: 'Library', icon: 'book', also: ['/lesson', '/file'] },
        { to: '/progress', label: 'Progress', icon: 'chart' },
        { to: '/portfolio', label: 'Portfolio', icon: 'star' },
        { to: '/messages', label: 'Messages', icon: 'message', count: unread },
        { to: '/live', label: 'Live', icon: 'video' },
      ];
  const byTo = (to) => nav.find((x) => x.to === to);
  const tabs = waiting ? nav : self ? nav.slice(0, 5) : [byTo('/'), byTo('/work'), byTo('/study'), byTo('/messages'), byTo('/library')];

  let page;
  if (!a) page = <Today />;
  else if (a === 'work' && b) page = <WorkDetail id={b} />;
  else if (a === 'work') page = <Work />;
  else if (a === 'results' && b) page = <Results id={b} />;
  else if (a === 'review' && b) page = <ReviewPage id={b} />;
  else if (a === 'study') page = <Study />;
  else if (a === 'library') page = <LearnerLibrary />;
  else if (a === 'lesson' && b) page = <LessonView id={b} />;
  else if (a === 'file' && b) page = <FileView id={b} />;
  else if (a === 'progress')
    page = (
      <Page title="My progress" subtitle="Time you’ve spent, how your work went, and which topics are strong or need more practice.">
        <MyReports />
        <MyGrades />
        <PredictedGrades />
        <ProgressView learnerId={app.me.id} name={app.me.display_name} />
        <AttendanceCard learnerId={app.me.id} name={app.me.display_name} />
        <BehaviourCard learnerId={app.me.id} name={app.me.display_name} />
        <ProfileCard learnerId={app.me.id} name={app.me.display_name} />
      </Page>
    );
  else if (a === 'messages') page = <Messages />;
  else if (a === 'office-hours') page = <OfficeHoursLearner />;
  else if (a === 'portfolio')
    page = (
      <Page title="My portfolio">
        <Portfolio />
      </Page>
    );
  else if (a === 'live') page = <Live sessionId={b} />;
  else if (a === 'settings') page = <Settings />;
  else if (a === 'classes' && b) page = <ClassView id={b} />;
  else if (a === 'classes') page = <ClassList />;
  else if (a === 'timetable') page = <TimetablePage />;
  else if (a === 'projects' && b === 'p' && route.parts[2]) page = <ProjectPage id={route.parts[2]} />;
  else if (a === 'projects') page = <MyProjects />;
  else if (a === 'report' && b && route.parts[2]) page = <TermReportPage round={b} learner={route.parts[2]} />;
  else if (a === 'transcript') page = <TranscriptPage learner={app.me.id} />;
  else page = <Today />;
  if (waiting && a !== 'settings') page = <SchoolWaiting />;
  if (self && a !== 'settings') {
    if (!app.me.setup_done) page = <SelfSetup />;
    else if (a === 'setup') page = <SelfSetup again />;
    else if (a === 'check') page = <StartingCheck />;
    if (!studentAccess(app.me).ok && a !== 'progress') page = <TrialOver />;
  }

  return (
    <LookupsProvider>
      <Shell nav={nav} tabs={tabs} roleLabel={self ? 'Student' : 'Learner'} notificationTarget={notificationTarget} theme="learner">
        {page}
      </Shell>
    </LookupsProvider>
  );
}
