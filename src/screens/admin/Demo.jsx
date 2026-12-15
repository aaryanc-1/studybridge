// Admin → Demo: a pretend international school in Lusaka (PYP, MYP, IGCSE and the IB Diploma) made of fake accounts with
// something in every part of StudyBridge, so the Owner can try what every kind of user sees, on a laptop or a phone.
// "Open as" switches straight into any of them (only ever a demo account); the bar at the top of a demo account has a
// short tour for that person and switches back. Demo accounts never show in Admin's numbers or lists and are never emailed.
import { useState } from 'react';
import { useApp } from '../../App.jsx';
import Icon from '../../ui/Icon.jsx';
import { Avatar, Page, useConfirm, useToast } from '../../ui/kit.jsx';
import { useQuery, invalidate } from '../../lib/data.js';
import * as api from '../../lib/api.js';
import { forgetAccount } from '../../lib/accounts.js';
import { ago } from '../../lib/format.js';
import { DEMO_PEOPLE } from '../shared/DemoTour.jsx';

const GROUPS = ['Staff', 'Learner', 'Parent', 'On their own'];
const GROUP_NAME = { Staff: 'Staff', Learner: 'Learners', Parent: 'Parents', 'On their own': 'On their own' };

export default function DemoPage() {
  const app = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const q = useQuery('admin-demo', api.adminDemo);
  const d = q.data;
  const [busy, setBusy] = useState('');
  const [student, setStudent] = useState(true);
  const [step, setStep] = useState('');
  const accounts = d?.accounts || [];

  async function act(what, fn) {
    setBusy(what);
    try {
      await fn();
    } catch (e) {
      toast({ title: 'That didn’t work', body: e.message, tone: 'bad' });
    } finally {
      setBusy('');
      setStep('');
      invalidate('admin-demo');
    }
  }
  const make = () =>
    act('make', async () => {
      await api.makeDemo({ student: student && d?.content, onStep: setStep });
      toast('The demo is ready');
    });
  const remove = async (again) => {
    const ok = await confirm(
      again
        ? { title: 'Start the demo again?', body: 'Everything done in it so far goes, and it’s filled in fresh.', ok: 'Reset the demo' }
        : { title: 'Remove the demo?', body: 'Its accounts and everything in them are deleted. You can make it again any time.', ok: 'Remove the demo', danger: true },
    );
    if (!ok) return;
    act(again ? 'reset' : 'remove', async () => {
      await api.removeDemo();
      accounts.forEach((a) => forgetAccount(a.id)); // and off this device's account list
      if (again) await api.makeDemo({ student: accounts.some((a) => a.label === 'student') && d?.content, onStep: setStep });
      toast(again ? 'The demo is fresh again' : 'The demo is removed');
    });
  };

  return (
    <Page title="Demo" subtitle="A pretend school with fake accounts and something in every part of StudyBridge, to try what everyone sees. It never shows in Admin’s numbers and never sends emails.">
      {!d ? null : accounts.length === 0 ? (
        <div className="card stack">
          <h2>Make the demo</h2>
          <div className="small muted">It makes Mopane Ridge International School (demo), a pretend school in Lusaka with the PYP, MYP, IGCSE and the IB Diploma:</div>
          <ul className="small" style={{ margin: 0, paddingLeft: 20 }}>
            <li>Grace Mwansa (head of school), Samuel Chanda (IB coordinator), Esther Mulenga (the office) and four teachers: maths, science, English and Grade 4</li>
            <li>Nine learners in Grade 4, Grade 8, Year 10 and DP1, with timetables, registers, classes, homework, tests, mocks, reports, CAS, the Extended Essay and more</li>
            <li>Two parents with messages and parents’ meetings booked, and Peter Mumba, a private tutor outside the school</li>
            <li>Lina Haddad, a student on their own (if you tick the box)</li>
          </ul>
          <div className="small muted">Each person has a short tour at the top of their screens. Making it takes about a minute, or a few if Supabase asks it to wait.</div>
          <label className="check">
            <input type="checkbox" checked={student && !!d.content} disabled={!d.content} onChange={(e) => setStudent(e.target.checked)} />
            <span className="t">Include a student on their own</span>
            <span className="s">{d.content ? 'She studies the first subject that’s open (0607 if it is).' : 'Pick the content account first (Admin → Students).'}</span>
          </label>
          <div>
            <button className="btn primary" disabled={!!busy} onClick={make}>
              <Icon name="plus" size={18} /> {busy === 'make' ? 'Making the demo…' : 'Make the demo'}
            </button>
            {step && (
              <span className="small muted" role="status" style={{ marginLeft: 12 }}>
                {step}
              </span>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="card stack">
            <div className="row between wrap">
              <h2>Open as…</h2>
              <span className="small muted">Made {ago(d.made_at)}</span>
            </div>
            <div className="small muted">Opening one switches this device to that account. The bar at the top of every demo screen brings you back here.</div>
            {GROUPS.map((g) => {
              const people = accounts.filter((a) => (DEMO_PEOPLE[a.label]?.kind || 'Staff') === g);
              if (!people.length) return null;
              return (
                <div key={g} className="stack" style={{ gap: 6 }}>
                  <h3 className="small muted" style={{ margin: '6px 0 0' }}>
                    {GROUP_NAME[g]}
                  </h3>
                  <div className="list">
                    {people.map((a) => (
                      <div key={a.id} className="item">
                        <Avatar person={{ id: a.id, display_name: a.name }} />
                        <span className="grow">
                          <span className="name">
                            {a.name} <span className="pill">{DEMO_PEOPLE[a.label]?.title || a.role}</span>
                          </span>
                          <span className="meta">{DEMO_PEOPLE[a.label]?.about}</span>
                        </span>
                        <button className="btn sm" disabled={!!busy} onClick={() => act('open', () => api.openDemo(app.me.id, a.id))}>
                          Open as {a.name.split(' ')[0]}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="card row wrap">
            <span className="grow small muted">{step || 'Start again from the beginning, or take the demo away.'}</span>
            <button className="btn" disabled={!!busy} onClick={() => remove(true)}>
              {busy === 'reset' ? 'Starting again…' : 'Reset the demo'}
            </button>
            <button className="btn danger ghost" disabled={!!busy} onClick={() => remove(false)}>
              {busy === 'remove' ? 'Removing…' : 'Remove the demo'}
            </button>
          </div>
        </>
      )}
    </Page>
  );
}
