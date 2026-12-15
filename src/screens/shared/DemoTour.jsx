// The demo school (Admin → Demo): who each pretend account is, and a short tour for each, shown under the demo bar so
// the Owner can try every kind of user on a laptop or a phone. A tour is a few steps; each opens a page and says what
// to look for there. Where it is up to is kept on this device, one per demo account.
import { useState } from 'react';
import Icon from '../../ui/Icon.jsx';
import { go } from '../../ui/kit.jsx';

// label → who they are. kind groups them on Admin → Demo; role finishes "you're Grace Mwansa, …"
export const DEMO_PEOPLE = {
  head: { kind: 'Staff', title: 'Head of school', role: 'the head of school', about: 'Runs Mopane Ridge and doesn’t teach: the whole school at a glance, cover, attendance, reports' },
  coordinator: { kind: 'Staff', title: 'IB coordinator', role: 'the IB coordinator', about: 'CAS, the Extended Essay, TOK and the community project; proofreads the DP report; teaches TOK' },
  office: { kind: 'Staff', title: 'School office', role: 'the school office', about: 'Who isn’t in today, notes from families, student records, a request to delete an account' },
  maths: { kind: 'Staff', title: 'Teacher', role: 'a maths teacher', about: 'IGCSE and DP maths: marking, second marking, a gradebook, steps, office hours, a mock' },
  science: { kind: 'Staff', title: 'Teacher', role: 'a science teacher', about: 'Physics and biology, head of Year 10: group work, a watched test, similar answers, CAS' },
  english: { kind: 'Staff', title: 'Teacher', role: 'an English teacher', about: 'MYP English: peer review, a rubric, MYP criteria, new kinds of question' },
  pyp: { kind: 'Staff', title: 'Teacher', role: 'a Grade 4 teacher', about: 'PYP units of inquiry, Learner Profile notes, a report in words' },
  tutor: { kind: 'Staff', title: 'Private tutor', role: 'a private tutor', about: 'Outside the school: tutors Amara in chemistry, sees her school marks only because she shares them' },
  pyp1: { kind: 'Learner', title: 'Grade 4', role: 'a Grade 4 learner', about: 'Ruth’s daughter: marks back, a portfolio, the class stream' },
  pyp2: { kind: 'Learner', title: 'Grade 4', role: 'a Grade 4 learner', about: 'Homework to do' },
  myp1: { kind: 'Learner', title: 'Grade 8', role: 'a Grade 8 learner', about: 'A letter marked with a rubric, a peer review, the community project' },
  myp2: { kind: 'Learner', title: 'Grade 8', role: 'a Grade 8 learner', about: 'A peer review he wrote, his letter waiting to be marked' },
  igcse1: { kind: 'Learner', title: 'Year 10', role: 'a Year 10 learner', about: 'Ruth’s daughter: running grade, mock grade, report, transcript, portfolio' },
  igcse2: { kind: 'Learner', title: 'Year 10', role: 'a Year 10 learner', about: '25% extra time, late homework, group work' },
  igcse3: { kind: 'Learner', title: 'Year 10', role: 'a Year 10 learner', about: 'Homework not started, a locked step, more time on a lab report' },
  dp1: { kind: 'Learner', title: 'DP1', role: 'a DP1 student', about: 'CAS, EE and TOK, office hours booked, a private tutor too' },
  dp2: { kind: 'Learner', title: 'DP1', role: 'a DP1 student', about: 'An EE draft waiting, asked the school to delete his account' },
  parent: { kind: 'Parent', title: 'Parent', role: 'a parent', about: 'Chipo’s and Mapalo’s mum: meetings booked, messages, an absence to report' },
  parent2: { kind: 'Parent', title: 'Parent', role: 'a parent', about: 'Amara’s dad: the school and her private tutor in one place' },
  student: { kind: 'On their own', title: 'Student on their own', role: 'a student on their own', about: 'A plan to the exams (a test student: never pays)' },
};

// label → the tour: [page, title, what to look for]
const T = (to, title, text) => ({ to, title, text });
export const TOURS = {
  head: [
    T('/', 'Home', 'What needs you today, the lessons going on, and numbers for the week.'),
    T('/centre', 'Centre', 'Every teacher and learner at Mopane Ridge, with their classes and time studied (never their work or marks).'),
    T('/centre/cover', 'Cover', 'Daniel is away on the next school day. See who covers his lessons, and change one.'),
    T('/centre/attendance', 'Attendance', 'The school’s attendance by year, who is often away, and registers still to take.'),
    T('/centre/assessments', 'Assessments', 'Year 10 have three tests or projects in one week: the calendar shows clashes.'),
    T('/learners/terms', 'Term reports', 'Two reports have gone out; the DP report is being written and proofread. Try “How reports look”.'),
    T('/projects/cohorts', 'IB core', 'CAS, the Extended Essay, TOK and the Grade 8 community project, with every student’s progress.'),
    T('/settings?s=org', 'Your organisation', 'In Settings: everyone’s role, the head of year, and who families can message.'),
  ],
  coordinator: [
    T('/projects/cohorts', 'Cohorts', 'CAS, the Extended Essay, TOK and the community project: progress and deadlines for each student.'),
    T('/learners/terms', 'Proofreading', 'Open “Term 1 report (DP)”, then Proofread: one part waits for you, one went back to Daniel.'),
    T('/programme', 'Programme of inquiry', 'Every PYP unit of inquiry in the school, by year and theme.'),
    T('/learners/classes', 'DP1 TOK', 'Your class’s stream, with Amara’s question about the exhibition.'),
    T('/timetable', 'Timetable', 'On the next school day you cover Daniel’s biology lesson.'),
  ],
  office: [
    T('/', 'Today', 'Who isn’t in: Mapalo (her mum told us) and Tomas (nobody has said why), with who to call. On a weekend, pick a weekday.'),
    T('/office/absences', 'Absences', 'Notes from families to accept: Mapalo’s cold and Chipo’s dentist appointment.'),
    T('/office/students', 'Students', 'Records (allergies, health, who collects them) and Kabwe’s request to delete his account.'),
    T('/office/homerooms', 'Homerooms', 'The morning and afternoon registers for every form.'),
    T('/office/messages', 'Messages', 'Ruth’s message about Chipo’s adrenaline pen.'),
    T('/office/meetings', 'Parents’ meetings', 'Next week’s meetings: who has booked whom, in the hall or by video.'),
    T('/centre/cover', 'Cover', 'Daniel is away: see how his lessons are covered.'),
  ],
  maths: [
    T('/', 'Home', 'What needs you, today’s lessons and your form’s register. Kabwe hasn’t done the functions quiz yet: try Nudge.'),
    T('/marking', 'Marking', 'Tendai’s homework came in a day late (20% off a day). On the calculus test, Daniel’s second marks are back: compare and agree.'),
    T('/learners/classes', 'Year 10 IGCSE Maths', 'Open the class: its stream, classwork in steps (Geometry opens after Algebra), the planner and the gradebook (tests 60%, homework 40%).'),
    T('/assignments', 'Assignments', '“Functions quick check”: every student gets their own numbers and two of three pool questions.'),
    T('/timetable', 'Timetable', 'Week A and Week B, the revision club in person, and Amara’s booked office hours.'),
    T('/timetable/assessments', 'Assessments', 'Year 10 have three pieces due in one week.'),
    T('/messages/families', 'Families', 'Ruth Banda asked how to help Chipo at home.'),
    T('/learners', 'See it as a learner', 'Open Chipo, then “See it as your learner” to see her screens.'),
  ],
  science: [
    T('/timetable', 'Timetable', 'You’re away on the next school day: your lessons show who covers them.'),
    T('/marking', 'Marking', 'Kofi’s quiz; the group lab report (Chipo’s hand-in counts for Tendai too); “Enzymes”: two answers are very alike.'),
    T('/marking', 'Second marking', 'In Marking, Second marking: Mercy asked you to second-mark Kabwe’s calculus test.'),
    T('/assignments', 'A watched test', '“Electricity test” runs full screen in any browser. Open its Exam room: Tendai has 25% extra time.'),
    T('/projects', 'CAS', 'You advise Amara and Kabwe: Kabwe’s tree planting waits for your OK.'),
    T('/timetable/attendance', 'Attendance', 'As head of Year 10, your learners’ attendance and lessons with no register.'),
    T('/learners/terms', 'Term reports', 'The DP report: Samuel sent your part for Amara back with a note.'),
  ],
  english: [
    T('/marking', 'Marking', 'Tomas’s letter to the council: mark it with the rubric and MYP criteria C and D.'),
    T('/assignments', 'Peer review', '“A letter to the council”: check Tomas’s review of Aisha’s letter before she sees it.'),
    T('/assignments', 'New kinds of question', '“Persuasive techniques”: a reading passage with fill in the blanks, matching and putting in order.'),
    T('/learners/classes', 'Grade 8', 'The MYP unit in the planner (key concept, global context) and the class stream.'),
    T('/timetable/attendance', 'Registers', 'Your last Grade 8 register isn’t taken yet.'),
    T('/projects', 'Projects', 'You supervise Kabwe’s Extended Essay (a draft waits for you) and the Grade 8 community project.'),
  ],
  pyp: [
    T('/', 'Home', 'Today’s lessons and Grade 4T’s registers.'),
    T('/learners/classes', 'Grade 4T', 'The PYP units of inquiry in the planner, the stream, and Learner Profile notes on People.'),
    T('/programme', 'Programme of inquiry', 'Every unit of inquiry by year and theme.'),
    T('/messages/families', 'Families', 'Your message to Ruth about Mapalo’s market stall.'),
    T('/learners/terms', 'Term reports', 'The mid-term learning report: in words, with ATL skills.'),
    T('/timetable/behaviour', 'Behaviour', 'Points and concerns for your class.'),
  ],
  tutor: [
    T('/', 'Home', 'One learner, Amara, who also goes to Mopane Ridge.'),
    T('/learners', 'Amara', 'Open her: your own work, plus her school marks because she chose to share them (never her school work or messages).'),
    T('/live', 'Live', 'Your weekly video lesson with Amara, every Saturday.'),
    T('/learners/reports', 'Weekly reports', 'Last week’s report for her dad.'),
    T('/messages/families', 'Families', 'Joseph Phiri asked about past papers.'),
    T('/messages', 'Messages', 'Amara asked to do equilibrium on Saturday.'),
  ],
  pyp1: [
    T('/', 'Today', 'What’s on today, and what’s new.'),
    T('/work', 'My work', '“Market maths”: done, with marks back.'),
    T('/classes', 'Classes', 'Grade 4T’s stream: bring a box for the market stall.'),
    T('/portfolio', 'Portfolio', 'Her market stall, with Ms Mbewe’s comment.'),
    T('/progress', 'Progress', 'Learner Profile notes, her report, attendance and points.'),
  ],
  pyp2: [
    T('/', 'Today', 'What’s on today.'),
    T('/work', 'My work', '“Market maths” is still to do.'),
    T('/classes', 'Classes', 'Grade 4T’s stream.'),
    T('/progress', 'Progress', 'His Learner Profile note and his report.'),
  ],
  myp1: [
    T('/work', 'My work', 'Her letter, marked with a rubric and MYP criteria; the peer review she wrote for Tomas.'),
    T('/work', 'A reading passage', '“Persuasive techniques”: fill in the blanks, match and put in order.'),
    T('/classes', 'Classes', 'What the class is learning now (the MYP unit) and the stream.'),
    T('/projects', 'Community project', 'Her team’s reading corner for the clinic.'),
    T('/progress', 'Progress', 'Points, a Learner Profile note and attendance.'),
  ],
  myp2: [
    T('/work', 'My work', 'His letter is waiting to be marked; his review of Aisha’s letter is done.'),
    T('/projects', 'Community project', 'The reading corner, with Aisha.'),
    T('/timetable', 'Timetable', 'Week A and Week B.'),
  ],
  igcse1: [
    T('/', 'Today', 'Today’s lessons, what’s due and what’s new.'),
    T('/work', 'My work', 'Homework back with feedback; the lab report she handed in for her group.'),
    T('/classes', 'Classes', 'Year 10 maths: the stream and the steps (what opens next).'),
    T('/progress', 'Progress', 'Her running grade (try “What if…?”), predicted grade, mock grade, term report and transcript.'),
    T('/portfolio', 'Portfolio', 'Her poster, her homework and her teacher’s pick.'),
    T('/study', 'Study', 'Flashcards from Mrs Tembo.'),
  ],
  igcse2: [
    T('/work', 'My work', '“Electricity test” with 25% extra time; the lab report Chipo handed in for their group; late homework.'),
    T('/settings?s=access', 'Extra time', 'In Settings: his extra time and deadlines.'),
    T('/classes', 'Classes', 'Year 10 maths: the stream and the steps.'),
  ],
  igcse3: [
    T('/work', 'My work', 'Homework still to do (late now), and two more days on the lab report.'),
    T('/classes', 'Classes', 'Geometry opens once he has read the Algebra notes and started its homework.'),
    T('/timetable', 'Timetable', 'His lessons, Week A and Week B.'),
  ],
  dp1: [
    T('/', 'Today', 'Lessons, what’s due, and Saturday’s chemistry with Peter.'),
    T('/projects', 'Projects', 'CAS (football coaching approved), her Extended Essay and TOK.'),
    T('/work', 'My work', '“Functions quick check”: her own numbers; chemistry homework from Peter.'),
    T('/office-hours', 'Office hours', 'Her booked time with Mrs Tembo.'),
    T('/settings?s=places', 'Schools and tutors', 'In Settings: Mopane Ridge and Peter, and what she shares with whom.'),
    T('/progress', 'Progress', 'Her running grade and predicted grades.'),
  ],
  dp2: [
    T('/projects', 'Projects', 'His Extended Essay draft is waiting for Ms Nair.'),
    T('/work', 'My work', 'The calculus test (being marked twice) and his biology.'),
    T('/settings?s=data', 'Your data', 'He asked the school to delete his account; the office decides.'),
  ],
  parent: [
    T('/', 'This week', 'Pick Chipo or Mapalo at the top. “Report an absence” is here too.'),
    T('/coming', 'Coming up', 'Parents’ meetings booked with Mrs Tembo and Ms Mbewe, and what’s due.'),
    T('/marks', 'Marks', 'Marks back, reports, predicted grades and the portfolio.'),
    T('/messages', 'Messages', 'With Chipo’s maths teacher, Mapalo’s teacher and the office.'),
    T('/settings?s=children', 'Settings', 'Your children, and what each one shares.'),
  ],
  parent2: [
    T('/', 'This week', 'Amara at school and with her private tutor, in one place.'),
    T('/coming', 'Coming up', 'A video meeting with Mr Okafor, and Saturday’s chemistry.'),
    T('/marks', 'Marks', 'School marks and Peter’s weekly report.'),
    T('/messages', 'Messages', 'His conversation with Peter.'),
  ],
  student: [
    T('/', 'Today', 'Her plan, week by week, to the exams.'),
    T('/study', 'Study', 'Flashcards, the daily quiz and practice.'),
    T('/progress', 'Progress', 'Time studied and how each topic is going.'),
    T('/settings?s=plan', 'Your plan', 'Her free week (a test student never pays).'),
  ],
};

const KEY = (id) => `sb.demoTour.${id}`;
function load(id) {
  try {
    return JSON.parse(localStorage.getItem(KEY(id))) || { open: true, step: 0 };
  } catch {
    return { open: true, step: 0 };
  }
}

// Under the demo bar: the tour for this account (opens by itself the first time)
export function DemoTour({ me }) {
  const steps = TOURS[me.demo_label] || [];
  const [st, setSt] = useState(() => load(me.id));
  if (!steps.length) return null;
  const save = (x) => {
    setSt(x);
    try {
      localStorage.setItem(KEY(me.id), JSON.stringify(x));
    } catch {
      /* private mode: the tour just starts again next time */
    }
  };
  const step = Math.min(st.step, steps.length - 1);
  const s = steps[step];
  const to = (i) => {
    save({ open: true, step: i });
    go(steps[i].to);
  };
  if (!st.open) {
    return (
      <button type="button" className="btn sm" onClick={() => save({ ...st, open: true })}>
        <Icon name="flag" size={16} /> Tour
      </button>
    );
  }
  return (
    <div className="demo-tour" role="region" aria-label="Demo tour">
      <div className="small muted">
        Tour · {step + 1} of {steps.length}
      </div>
      <div className="demo-tour-text">
        <b>{s.title}.</b> {s.text}
      </div>
      <div className="row wrap" style={{ gap: 8 }}>
        <button type="button" className="btn sm primary" onClick={() => go(s.to)}>
          Show me
        </button>
        <button type="button" className="btn sm" disabled={step === 0} onClick={() => to(step - 1)}>
          Back
        </button>
        {step < steps.length - 1 ? (
          <button type="button" className="btn sm" onClick={() => to(step + 1)}>
            Next
          </button>
        ) : (
          <button type="button" className="btn sm" onClick={() => save({ open: false, step: 0 })}>
            Done
          </button>
        )}
        <button type="button" className="btn sm ghost" onClick={() => save({ ...st, open: false })}>
          Hide
        </button>
      </div>
    </div>
  );
}
