// StudyBridge as a product, end to end in real browsers: an app build with the
// server built in, tutor sign-up and approval, the admin console, Prof making
// a quiz from a textbook page (stand-in Claude), approving it, and pausing a tutor.
//   node test/product.mjs
import http from 'node:http';
import { execSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createClient } from '@supabase/supabase-js';
import { startFakeSupabase } from './fake-supabase.mjs';
import { startFakeClaude, seen } from './fake-claude.mjs';

// The whole run takes about 20 minutes: if it's still going after 75, something is stuck, so stop and say so
setTimeout(() => {
  console.error('Product walkthrough FAILED: still running after 75 minutes, so something is stuck (the sweep prints the screen it was on).');
  process.exit(1);
}, 75 * 60 * 1000).unref();

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(ROOT, 'test', '.dist-product');
const SHOTS = process.env.SHOTS || join(ROOT, 'test', 'screenshots');
mkdirSync(SHOTS, { recursive: true });
const PDF = join(ROOT, 'test', 'fixtures', 'algebra-chapter-3.pdf');

const claude = await startFakeClaude();
const srv = await startFakeSupabase({ port: 54329, anthropicUrl: claude.url });
console.log('• Building the app with the StudyBridge server built in');
execSync(`npx vite build --outDir "${OUT}" --emptyOutDir`, { cwd: ROOT, stdio: 'ignore', env: { ...process.env, VITE_SB_URL: srv.url, VITE_SB_KEY: srv.anonKey } });

function serve(dir) {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png', '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf' };
  // (a file just built can be held for a moment, e.g. by a virus scan on Windows: look again for up to 3 seconds)
  const found = async (f) => {
    for (let i = 0; i < 30; i++) {
      try {
        if (existsSync(f) && !statSync(f).isDirectory()) return readFileSync(f);
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  };
  const s = http.createServer(async (req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/index.html';
    const f = join(dir, p);
    const body = f.startsWith(dir) ? await found(f) : null;
    if (!body) {
      console.log('  (the test server has no file for', req.url + ')');
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { 'content-type': types[extname(f)] || 'application/octet-stream' });
    res.end(body);
  });
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${s.address().port}/`, close: () => s.close() })));
}
const web = await serve(OUT);
const step = (n) => console.log('•', n);
const nav = (page, name) => page.locator('aside.side').getByRole('link', { name, exact: false }).filter({ hasText: new RegExp('^' + name) }).first();
let shotN = 50;
const shot = async (page, name) => {
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(SHOTS, `${++shotN}-${name}.png`) });
};
const errors = [];
// Accessibility basics: every button and link has a name, every field has a label, every picture has alt text,
// one main area, and the page language is set. Run on the main screens of each kind of account.
async function a11y(page, where) {
  const problems = await page.evaluate(() => {
    const out = [];
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length) && getComputedStyle(el).visibility !== 'hidden';
    const named = (el) =>
      (el.getAttribute('aria-label') || '').trim() ||
      (el.getAttribute('aria-labelledby') && document.getElementById(el.getAttribute('aria-labelledby'))?.textContent.trim()) ||
      (el.getAttribute('title') || '').trim() ||
      (el.textContent || '').trim() ||
      [...el.querySelectorAll('img[alt]')].map((i) => i.alt).join('').trim();
    const what = (el) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''}`;
    for (const el of document.querySelectorAll('button, a[href], [role="button"], [role="switch"], [role="tab"]')) {
      if (visible(el) && !named(el)) out.push(`no name: ${what(el)}`);
    }
    for (const el of document.querySelectorAll('input:not([type="hidden"]), select, textarea')) {
      if (!visible(el)) continue;
      const label =
        (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) || el.closest('label') || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || el.getAttribute('title');
      if (!label) out.push(`no label: ${what(el)}${el.placeholder ? ` (placeholder “${el.placeholder}”)` : ''}`);
    }
    for (const el of document.querySelectorAll('img')) if (visible(el) && !el.hasAttribute('alt')) out.push(`no alt: img ${el.getAttribute('src')?.slice(0, 40)}`);
    if (document.querySelectorAll('main').length !== 1) out.push(`${document.querySelectorAll('main').length} main areas`);
    if (!document.documentElement.lang) out.push('no page language');
    return [...new Set(out)];
  });
  if (problems.length) throw new Error(`Accessibility on ${where}:\n  ${problems.join('\n  ')}`);
}
// Readable colours: no writing too close to the colour behind it (in dark mode, white on near-white once hid every
// pop-up). Pop-ups, an error pop-up, the lockdown warning, the camera chip and a question number are added to the page
// for a moment so they're checked too.
async function contrast(page, where) {
  // colours fade when the theme changes: measure once they've finished (at most 3 seconds)
  await page.evaluate(() =>
    Promise.race([
      Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {}))),
      new Promise((r) => setTimeout(r, 3000)),
    ]),
  );
  await page.waitForTimeout(200);
  const problems = await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      `<div id="contrast-samples"><div class="toasts"><div class="toast"><div><div class="t">A pop-up</div><div class="b">What happened</div></div></div>
       <div class="toast bad"><div><div class="t">Couldn’t save that</div><div class="b">Try again</div></div></div></div>
       <div style="position:fixed;left:0;right:0;top:0;z-index:70"><div class="banner lock">Locked until you hand in.</div>
       <span class="qnum">1</span><span class="camchip">Tutor can see you</span></div></div>`,
    );
    const rgb = (s) => (s.match(/[\d.]+/g) || []).map(Number);
    const lum = ([r, g, b]) => {
      const f = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    // the colour behind: the nearest solid background (a gradient or picture can't be judged, so it's skipped)
    const behind = (el) => {
      for (let e = el; e; e = e.parentElement) {
        const cs = getComputedStyle(e);
        if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
        const c = rgb(cs.backgroundColor);
        if (c.length >= 3 && (c.length < 4 || c[3] > 0.5)) return c;
      }
      return [255, 255, 255];
    };
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
      if (!(el.offsetWidth || el.offsetHeight) || getComputedStyle(el).visibility === 'hidden') continue;
      const bg = behind(el);
      if (!bg) continue;
      const [a, b] = [lum(rgb(getComputedStyle(el).color)), lum(bg)].sort((x, y) => y - x);
      const ratio = (a + 0.05) / (b + 0.05);
      if (ratio < 3) out.push(`${ratio.toFixed(1)}:1 “${el.textContent.trim().slice(0, 40)}” (${el.tagName.toLowerCase()}.${[...el.classList].join('.')})`);
    }
    document.getElementById('contrast-samples').remove();
    return [...new Set(out)];
  });
  if (problems.length) throw new Error(`Hard to read on ${where}:\n  ${problems.join('\n  ')}`);
}
async function expectValue(loc, re, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (re.test(await loc.inputValue().catch(() => ''))) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${re}`);
}
const watch = (page, label) => {
  page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/WebSocket|realtime|Failed to load resource|ERR_CONNECTION|net::|sb:\/\//i.test(m.text())) errors.push(`${label}: ${m.text()}`);
  });
};

let mediaBrowser = null; // a second browser with a pretend microphone and camera (classroom gaps), closed at the end whatever happens
let mediaPage = null; // its teacher's page, pictured if the run fails
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || (existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined) });
const A = await (await browser.newContext({ viewport: { width: 1400, height: 900 }, timezoneId: 'America/New_York' })).newPage();
const B = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'Europe/London' })).newPage();
const ADM = await (await browser.newContext({ viewport: { width: 1300, height: 860 }, timezoneId: 'America/New_York' })).newPage();
watch(A, 'tutor');
watch(B, 'tutor2');
watch(ADM, 'admin');

async function signUpTutor(P, name, email) {
  await P.goto(web.url);
  await P.getByText('I’m a tutor').click();
  await P.getByLabel('Your name').fill(name);
  await P.getByLabel('Email').fill(email);
  await P.getByLabel('Password').fill('secret123');
  await P.getByRole('button', { name: 'Create account' }).click();
}

try {
  step('First tutor signs up (no server to set up); admin goes to its own account');
  await signUpTutor(A, 'Aaryan Chouhan', 'aaryan@example.com');
  await nav(A, 'Prof').waitFor();
  await nav(A, 'Admin').click();
  await A.getByRole('heading', { name: 'Admin has its own account now' }).waitFor();
  assert.equal(await A.getByLabel('Email for the admin account').inputValue(), 'aaryan+admin@example.com', 'filled in for you');
  await A.getByRole('button', { name: 'Make this the admin account' }).click();
  await A.getByText('aaryan+admin@example.com will be the admin account').waitFor();
  await shot(A, 'tutor-moves-admin');

  step('The admin account signs up with that email and opens Admin');
  await signUpTutor(ADM, 'Aaryan (admin)', 'aaryan+admin@example.com');
  await ADM.getByRole('heading', { name: /Set up as the StudyBridge admin/ }).waitFor();
  await ADM.getByRole('button', { name: 'Set up admin account' }).click();
  await nav(ADM, 'Tutors').waitFor();
  assert.equal(await nav(ADM, 'Learners').count(), 0, 'the admin account has no teaching screens');
  await A.reload();
  await nav(A, 'Learners').waitFor();
  assert.equal(await nav(A, 'Admin').count(), 0, 'the tutor account no longer has Admin');

  step('One sign-in page for everyone: the admin email opens Admin');
  await ADM.evaluate(() => localStorage.removeItem('sb.auth'));
  await ADM.goto(web.url);
  await ADM.getByRole('heading', { name: 'Sign in' }).waitFor();
  await ADM.getByLabel('Email').fill('aaryan+admin@example.com');
  await ADM.getByLabel('Password').fill('secret123');
  await ADM.getByRole('button', { name: 'Sign in' }).click();
  await nav(ADM, 'Tutors').waitFor();
  await shot(ADM, 'admin-home');

  step('Another tutor signs up and waits for approval');
  await B.goto(web.url);
  await B.getByText('I’m a tutor').click();
  await B.getByText(/approved by StudyBridge/).waitFor();
  await B.getByLabel('Your name').fill('Maria Banda');
  await B.getByLabel('Email').fill('maria@example.com');
  await B.getByLabel('Password').fill('secret123');
  await B.getByRole('button', { name: 'Create account' }).click();
  await B.getByText('Waiting for approval', { exact: true }).waitFor();
  await shot(B, 'tutor-waiting-for-approval');

  step('Admin approves her');
  await ADM.reload();
  await nav(ADM, 'Tutors').click();
  await ADM.getByRole('heading', { name: 'Waiting for approval' }).waitFor();
  await shot(ADM, 'admin-waiting');
  await ADM.getByRole('button', { name: 'Approve' }).click();
  await ADM.getByText('Maria Banda approved').waitFor();
  // (the page also checks by itself every 15 seconds, so it may already have moved on)
  await B.getByRole('button', { name: 'Check again' }).click({ timeout: 5000 }).catch(() => {});
  await nav(B, 'Learners').waitFor();
  assert.equal(await nav(B, 'Admin').count(), 0, 'only the admin has Admin');

  step('Admin switches Prof on (Claude key, write-only) and checks the server');
  await nav(ADM, 'StudyBridge settings').click();
  await ADM.getByLabel('Claude API key').fill('sk-ant-test-key');
  await ADM.getByRole('button', { name: 'Save', exact: true }).click();
  await ADM.getByText('Prof settings saved').waitFor();
  await ADM.getByRole('button', { name: 'Check the Prof server' }).click();
  await ADM.getByText(/Prof server is working/).waitFor();
  assert.equal(await ADM.getByLabel('Claude API key').inputValue(), '');
  await shot(ADM, 'admin-console');

  step('A learner joins; the tutor’s textbook is in the library');
  const tc = createClient(srv.url, srv.anonKey, { auth: { persistSession: false } });
  await tc.auth.signInWithPassword({ email: 'aaryan@example.com', password: 'secret123' });
  const me = (await tc.auth.getUser()).data.user.id;
  const maths = (await tc.from('subjects').insert({ name: 'Mathematics' }).select().single()).data;
  const inv = (await tc.from('invites').insert({ name: 'Anaya', subject_ids: [maths.id] }).select().single()).data;
  const lc = createClient(srv.url, srv.anonKey, { auth: { persistSession: false } });
  await lc.auth.signUp({ email: 'anaya@example.com', password: 'secret123' });
  await lc.rpc('accept_invite', { p_code: inv.code, p_name: 'Anaya' });
  const path = `${me}/files/algebra.pdf`;
  await tc.storage.from('library').upload(path, readFileSync(PDF), { contentType: 'application/pdf' });
  await tc.from('files').insert({ name: 'Algebra chapter 3.pdf', mime: 'application/pdf', size: 1000, storage_path: path, subject_id: maths.id });

  step('Tutor asks Prof for a quiz from page 1 of the book');
  await A.reload();
  await nav(A, 'Prof').click();
  await A.getByRole('heading', { name: 'Ask Prof' }).waitFor();
  await A.getByLabel('What should Prof make?').fill('A 5 question quiz on linear equations for Anaya from this page, due Friday');
  await A.getByRole('button', { name: 'Use a book from my library' }).click();
  await A.getByRole('textbox', { name: 'Pages' }).fill('1');
  await A.getByRole('button', { name: 'Add these pages' }).click();
  await A.getByText(/Algebra chapter 3\.pdf: page 1/).waitFor();
  await A.getByRole('button', { name: 'Ask Prof' }).click();
  await A.getByText('Prof is on it').waitFor();
  await A.locator('.item', { hasText: 'Linear equations quiz' }).first().waitFor({ timeout: 30000 });
  const img = seen.find((x) => x.body.tools?.some((t) => t.name === 'start_assignment'))?.body.messages[0].content.find((b) => b.type === 'image');
  assert.ok(img && img.source.data.length > 5000, 'Prof got a picture of the page');
  await shot(A, 'prof-draft-ready');

  step('Tutor reviews the draft and approves it');
  await A.locator('.item', { hasText: 'Linear equations quiz' }).first().getByRole('link', { name: 'Review' }).click();
  await A.getByText('Drafted by Prof').waitFor();
  await shot(A, 'prof-draft-review');
  await A.getByRole('button', { name: 'Approve & post' }).click();
  await A.getByText(/Posted/).first().waitFor();
  const visible = (await lc.from('assignments').select('title')).data;
  assert.deepEqual(visible.map((x) => x.title), ['Linear equations quiz']);

  step('Tutor gives Prof the whole book (no page numbers): the app sends the pages Prof asks for');
  await nav(A, 'Prof').click();
  await A.getByLabel('What should Prof make?').fill('Homework on linear equations from the book');
  await A.getByRole('button', { name: 'Use a book from my library' }).click();
  await A.getByRole('button', { name: 'Add the book' }).click();
  await A.getByText(/Algebra chapter 3\.pdf: Prof finds the pages/).waitFor();
  const before = seen.length;
  await A.getByRole('button', { name: 'Ask Prof' }).click();
  const bookJob = A.locator('.prof-job', { hasText: 'Homework on linear equations from the book' });
  await bookJob.getByRole('link', { name: /Linear equations quiz · 5 questions/ }).waitFor({ timeout: 45000 });
  const looked = seen.slice(before).find((x) => x.body.messages.length === 3 && x.body.tools.some((t) => t.name === 'look_at_pages'));
  assert.ok(looked, 'Prof asked for pages and got them');
  const tr = looked.body.messages[2].content.find((b) => b.type === 'tool_result');
  assert.ok(tr.content.filter((b) => b.type === 'image').length >= 1, 'the app sent pictures of the pages');
  await shot(A, 'prof-whole-book');

  step('Tutor replies to Prof under its answer');
  await bookJob.getByRole('button', { name: 'Reply to Prof' }).click();
  await bookJob.getByLabel('Reply to Prof').fill('Make questions 4 and 5 harder');
  await bookJob.getByRole('button', { name: 'Send' }).click();
  await A.getByText('Sent to Prof').waitFor();
  const replyJob = A.locator('.prof-job', { hasText: 'Make questions 4 and 5 harder' });
  await replyJob.getByText(/↳ Reply to “Homework on linear equations/).waitFor();
  await replyJob.getByRole('link', { name: /Linear equations quiz/ }).waitFor({ timeout: 45000 });

  step('Tutor discards a draft they don’t want, straight from “Waiting for you”');
  await nav(A, 'Prof').click();
  const draftsBefore = (await tc.from('assignments').select('id').eq('draft', true)).data.length;
  assert.ok(draftsBefore >= 1, 'Prof’s drafts are waiting');
  await A.locator('.card', { has: A.getByRole('heading', { name: 'Waiting for you' }) }).getByRole('button', { name: /^Discard/ }).first().click();
  await A.getByRole('dialog', { name: 'Discard this draft?' }).getByRole('button', { name: 'Discard' }).click();
  await A.getByText('Draft discarded').waitFor();
  assert.equal((await tc.from('assignments').select('id').eq('draft', true)).data.length, draftsBefore - 1);

  step('Tutor switches on auto-marking');
  await nav(A, 'Prof').click();
  await A.getByText('Mark hand-ins for me').click();
  await A.getByText('Saved').first().waitFor();
  const ps = (await tc.from('prof_settings').select('*').single()).data;
  assert.equal(ps.auto_mark, true);
  await shot(A, 'prof-page');

  step('Past papers: import a folder; papers are filed, paired and de-duplicated; nothing is uploaded');
  const pdfBytes = readFileSync(PDF);
  const variantOf = (tag) => Buffer.concat([pdfBytes, Buffer.from(`\n%${tag}\n`)]);
  const paperFiles = [
    { name: '0607_s23_qp_41.pdf', mimeType: 'application/pdf', buffer: variantOf('qp41') },
    { name: '0607_s23_ms_41.pdf', mimeType: 'application/pdf', buffer: variantOf('ms41') },
    { name: '0607_s23_qp_41 (1).pdf', mimeType: 'application/pdf', buffer: variantOf('qp41') },
    { name: '0580_w22_qp_22.pdf', mimeType: 'application/pdf', buffer: variantOf('qp22') },
    { name: 'November_2025_Math_AA_SL_Paper_1_for_IB.pdf', mimeType: 'application/pdf', buffer: variantOf('ibnov25') },
    { name: 'Mathematics_analysis_and_approaches_paper_1_TZ1_SL.pdf', mimeType: 'application/pdf', buffer: variantOf('ibtz1') },
    { name: 'chapter notes.pdf', mimeType: 'application/pdf', buffer: variantOf('notes') },
    { name: 'readme.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
  ];
  const storageBefore = (await tc.storage.from('library').list(`${me}/files`)).data?.length || 0;
  await nav(A, 'Library').click();
  await A.getByRole('button', { name: 'Past papers' }).click();
  // The tutor says which exam the subject is for, right there; Past papers then follows the learners
  await A.getByText('Which exam is each subject for?').waitFor();
  await shot(A, 'pastpapers-set-exam');
  await A.getByLabel('Exam for Mathematics').selectOption('cie:0607');
  // choosing in the list doesn't save on its own (a stray key press used to); Save does
  await A.getByText('Which exam is each subject for?').waitFor();
  await A.locator('.card.tint').getByRole('button', { name: 'Save' }).click();
  await A.locator('.pill.click', { hasText: '(Anaya)' }).waitFor();
  await A.getByText('Which exam is each subject for?').waitFor({ state: 'detached' });
  await nav(A, 'Library').click();
  await A.getByRole('button', { name: 'Subjects', exact: true }).click();
  await A.locator('.pill', { hasText: '(0607)' }).waitFor();
  await nav(A, 'Library').click();
  await A.getByRole('button', { name: 'Past papers' }).click();
  await A.locator('.pill.click', { hasText: '(Anaya)' }).waitFor();
  await A.getByText('For Anaya (Mathematics)').waitFor();
  await A.getByRole('button', { name: 'Import papers' }).click();
  const dlg = A.getByRole('dialog', { name: 'Import past papers' });
  await dlg.locator('input[type=file][accept]').setInputFiles(paperFiles);
  await dlg.getByRole('button', { name: /Import 5 papers/ }).waitFor({ timeout: 30000 });
  await dlg.getByText('Same file twice').waitFor();
  await dlg.getByText('Couldn’t tell which paper').waitFor();
  // Fix one that was read without its session: the tutor sets it
  await dlg.getByRole('button', { name: 'Fix Mathematics_analysis_and_approaches_paper_1_TZ1_SL.pdf' }).click();
  const fix = A.getByRole('dialog', { name: 'Which paper is this?' });
  await fix.getByLabel('Session').selectOption('may');
  await fix.getByLabel('Year').fill('2024');
  await fix.getByText('Files as: Mathematics: analysis and approaches SL May 2024 Paper 1 TZ1').waitFor();
  await fix.getByRole('button', { name: 'Use this' }).click();
  await dlg.getByText('Mathematics: analysis and approaches SL May 2024 Paper 1 TZ1').waitFor();
  await shot(A, 'papers-import');
  await dlg.getByRole('button', { name: /Import 5 papers/ }).click();
  await A.getByText('Imported 5 papers').waitFor({ timeout: 30000 });
  const papers = (await tc.from('files').select('*').not('exam_board', 'is', null)).data;
  assert.equal(papers.length, 5);
  assert.ok(papers.every((f) => f.cloud === false && f.storage_path.startsWith('local/') && f.sha256), 'kept on the computer, not uploaded');
  assert.equal((await tc.storage.from('library').list(`${me}/files`)).data?.length || 0, storageBefore, 'nothing uploaded');
  // the folder's subject is opened and pinned
  await A.locator('.papers-grid').waitFor();
  const chip41 = A.locator('.papers-grid tr', { hasText: 'June 2023' }).locator('.paper-chip', { hasText: '41' });
  assert.match(await chip41.getAttribute('class'), /mine/);
  assert.equal(await chip41.locator('.ms-dot').count(), 1, 'mark scheme paired');
  assert.match(await A.locator('.papers-grid tr', { hasText: 'June 2023' }).locator('.paper-chip', { hasText: '42' }).getAttribute('class'), /missing/);
  await shot(A, 'papers-grid');

  step('Open the paper: share it with the learner (uploaded only now); save a link for a missing one');
  await chip41.click();
  const panel = A.getByRole('dialog', { name: '0607 June 2023 Paper 41' });
  await panel.locator('.upper', { hasText: 'Mark scheme' }).waitFor();
  await panel.getByRole('button', { name: 'Turn into a test with Prof' }).waitFor();
  await shot(A, 'papers-slot');
  await panel.getByRole('button', { name: 'Share' }).first().click();
  const fs = A.getByRole('dialog', { name: 'File settings' });
  await fs.getByText('Visible now').click();
  await fs.getByRole('button', { name: 'Save' }).click();
  await fs.waitFor({ state: 'detached' });
  const shared = (await tc.from('files').select('*').eq('exam_kind', 'qp').eq('exam_paper', '41').single()).data;
  assert.equal(shared.cloud, true);
  assert.equal(shared.visibility, 'visible');
  assert.ok(!shared.storage_path.startsWith('local/'));
  assert.equal((await lc.from('files').select('id').eq('id', shared.id)).data.length, 1, 'the learner can open the shared paper');
  await panel.getByRole('button', { name: 'Close' }).click();
  await A.locator('.papers-grid tr', { hasText: 'June 2023' }).locator('.paper-chip', { hasText: '42' }).click();
  const p42 = A.getByRole('dialog', { name: '0607 June 2023 Paper 42' });
  await p42.getByRole('button', { name: 'Add my link' }).click();
  await A.getByLabel('Web address').fill('https://example.org/0607-42.pdf');
  await A.getByRole('button', { name: 'Save link' }).click();
  await A.getByRole('dialog', { name: 'Add your link' }).waitFor({ state: 'detached' });
  await p42.getByText('your link').waitFor();
  await p42.getByRole('button', { name: 'Close' }).click();
  assert.match(await A.locator('.papers-grid tr', { hasText: 'June 2023' }).locator('.paper-chip', { hasText: '42' }).getAttribute('class'), /link/);

  step('Find a paper by typing it');
  await A.getByLabel('Find a paper').fill('0580 November 2022 paper 2');
  await A.getByRole('button', { name: 'Find' }).click();
  await A.getByRole('dialog', { name: '0580 November 2022 Paper 2' }).getByText('0580 November 2022 Paper 22').waitFor();
  await A.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

  step('IB: papers filed by level and paper; private to the tutor; Prof can write one in the same style');
  await A.getByLabel('Subject').selectOption('ib:math-aa');
  const sl1 = A.locator('.ib-paper', { hasText: 'Paper 1' }).first();
  await sl1.locator('.paper-chip', { hasText: 'Nov 2025' }).waitFor();
  await sl1.locator('.paper-chip', { hasText: 'May 2024 TZ1' }).waitFor();
  await shot(A, 'papers-ib');
  await sl1.locator('.paper-chip', { hasText: 'Nov 2025' }).click();
  const ibp = A.getByRole('dialog', { name: 'Mathematics: analysis and approaches SL November 2025 Paper 1' });
  await ibp.getByText(/IB paper, private to you/).waitFor();
  await ibp.getByRole('button', { name: 'Prof: practice paper in this style' }).waitFor();
  await ibp.getByRole('button', { name: 'Close' }).click();

  step('Syllabus: Prof sets out 0607, the tutor uses it; coverage per learner');
  await A.getByRole('button', { name: 'Syllabus' }).click();
  await A.getByRole('heading', { name: 'Set up the syllabus for Mathematics' }).waitFor();
  assert.match(await A.getByLabel('Exam or syllabus').inputValue(), /0607/);
  await A.getByRole('button', { name: 'Set it up with Prof' }).click();
  await A.getByRole('heading', { name: /Prof’s syllabus for Mathematics: 5 topics/ }).waitFor({ timeout: 60000 });
  await shot(A, 'syllabus-proposal');
  await A.getByRole('button', { name: 'Use these topics' }).click();
  await A.locator('.syllabus-topic', { hasText: 'Coordinate geometry' }).waitFor();
  const geoRow = A.locator('table.coverage tr', { hasText: 'Geometry' }).filter({ hasNotText: 'Coordinate' });
  await geoRow.locator('.cov-cell').click();
  await A.getByRole('menu').waitFor();
  await shot(A, 'syllabus-coverage-menu');
  await A.getByRole('menuitem', { name: 'Getting there' }).click();
  await geoRow.locator('.cov-cell.developing.mine').waitFor();
  await geoRow.locator('.cov-cell').click();
  await A.getByRole('menuitem', { name: 'Taught' }).click();
  await geoRow.locator('.cov-cell.taught').waitFor();
  await geoRow.locator('.cov-cell').click();
  await A.getByRole('menuitem', { name: 'Let StudyBridge decide' }).click();
  await geoRow.locator('.cov-cell:not(.taught)').waitFor();
  await geoRow.locator('.cov-cell').click();
  await A.getByRole('menuitem', { name: 'Taught' }).click();
  await geoRow.locator('.cov-cell.taught').waitFor();
  await shot(A, 'syllabus-coverage');
  // a teaching plan from the syllabus, spread evenly by StudyBridge (no AI)
  await A.getByRole('heading', { name: 'Teaching plan' }).waitFor();
  await A.getByRole('button', { name: 'Spread the topics evenly' }).click();
  await A.getByRole('button', { name: 'Use this plan' }).click();
  await A.getByText('Teaching plan saved').waitFor();
  assert.ok((await A.locator('.plan-item').count()) >= 5, 'weeks planned');
  await A.locator('.plan-item.now').first().waitFor();
  await shot(A, 'teaching-plan', true);
  // the account button (bottom of the sidebar) opens a menu with Settings and Sign out
  await A.locator('aside.side').getByRole('button', { name: /Settings and sign out/ }).click();
  await A.getByRole('menuitem', { name: 'Sign out' }).waitFor();
  await shot(A, 'account-menu');
  await A.getByRole('menuitem', { name: 'Settings' }).click();
  await A.getByRole('group', { name: 'Appearance' }).waitFor();
  // dark theme for this device
  await A.getByRole('group', { name: 'Appearance' }).getByRole('button', { name: 'Dark' }).click();
  assert.equal(await A.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await shot(A, 'settings-dark');
  await contrast(A, 'Settings in dark mode');
  await A.evaluate(() => (location.hash = '#/'));
  await A.locator('.home-stats').waitFor();
  await contrast(A, 'Home in dark mode');
  await shot(A, 'home-dark');
  await A.evaluate(() => (location.hash = '#/settings'));
  await A.getByRole('group', { name: 'Appearance' }).getByRole('button', { name: 'Light' }).click();
  await contrast(A, 'Settings in light mode');
  await nav(A, 'Library').click();
  await A.getByRole('button', { name: 'Free textbooks' }).click();
  await A.getByText('Prealgebra 2e').waitFor();
  await A.getByRole('button', { name: 'My files' }).click();
  await A.getByText(/past papers? (is|are) filed under/).waitFor();

  step('Question bank: Prof writes questions, a second check flags a wrong one, the tutor approves the rest');
  await A.getByRole('button', { name: 'Question bank' }).click();
  await A.getByText('No questions yet').waitFor();
  await A.getByRole('button', { name: 'Ask Prof for questions' }).click();
  const ask = A.getByRole('dialog', { name: 'Ask Prof for bank questions' });
  await ask.getByLabel('Syllabus or subject').selectOption('cie:0607');
  await ask.getByRole('button', { name: 'Number', exact: true }).click();
  await ask.getByLabel('How many').fill('3');
  await ask.getByRole('button', { name: /Write 3 questions/ }).click();
  await A.getByText('Waiting for your approval').waitFor({ timeout: 60000 });
  await A.locator('.bank-q.flagged').waitFor();
  await shot(A, 'bank-review');
  await A.getByRole('button', { name: 'Approve 2 the check agreed with' }).click();
  await A.getByText('Approved 2').waitFor();
  await A.locator('.bank-q', { hasText: 'Work out' }).first().waitFor();
  assert.equal(await A.locator('.bank-q').count(), 2 + 1, 'two in the bank, the flagged one still waiting');
  await A.getByRole('button', { name: /Choose all 2/ }).click();
  await A.getByRole('button', { name: 'Make an assignment' }).click();
  await A.getByRole('dialog', { name: /Make an assignment from 2 questions/ }).getByRole('button', { name: 'Make it' }).click();
  await A.getByText('Assignment made').waitFor();
  await A.getByText('Number practice').first().waitFor();
  const made = (await tc.from('assignments').select('id,title,visibility').eq('title', 'Number practice').single()).data;
  assert.equal(made.visibility, 'hidden');
  assert.equal((await tc.from('questions').select('id').eq('assignment_id', made.id)).data.length, 2);
  await A.getByRole('button', { name: 'From the bank' }).click();
  const picker = A.getByRole('dialog', { name: 'Add questions from the bank' });
  await picker.getByRole('button', { name: /Choose all 2/ }).click();
  await picker.getByRole('button', { name: /Add 2/ }).click();
  await A.getByText('Added 2 questions from the bank').waitFor();
  await shot(A, 'bank-in-editor');
  await A.getByRole('button', { name: 'Save draft' }).click(); // leaving with unsaved changes would ask first
  await A.getByText('Saved', { exact: true }).waitFor();

  step('Practice: the tutor gives the learner bank questions; she practises on her phone and it marks itself');
  await nav(A, 'Library').click();
  await A.getByRole('button', { name: 'Question bank' }).click();
  await A.getByRole('button', { name: 'Set practice for a learner' }).click();
  const pb = A.getByRole('dialog', { name: 'Set practice for a learner' });
  await pb.getByRole('button', { name: /Give 2 questions to Anaya/ }).click();
  await A.getByText('Practice set for Anaya').waitFor();
  const prac = (await tc.from('assignments').select('*').eq('practice', true).single()).data;
  assert.equal(prac.visibility, 'visible');
  assert.deepEqual(prac.learner_ids.length, 1);
  const C = await (await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true })).newPage();
  watch(C, 'learner');
  await C.goto(web.url);
  await C.evaluate(() => localStorage.setItem('sb.seen', '1'));
  await C.reload();
  await C.getByText(/already have an account|Sign in/).first().click().catch(() => {});
  await C.getByLabel('Email').fill('anaya@example.com');
  await C.getByLabel('Password').fill('secret123');
  await C.getByRole('button', { name: 'Sign in' }).click();
  await C.getByText('New practice from your tutor').click();
  await C.getByText(/Extra practice from your tutor/).waitFor();
  await shot(C, 'learner-practice');
  await C.locator('.work-card', { hasText: 'Practice' }).first().click();
  await C.getByRole('button', { name: 'Start', exact: true }).click();
  const inputs = C.getByLabel('Your answer');
  await inputs.first().waitFor();
  const prompts = await tc.from('questions').select('prompt_md,position').eq('assignment_id', prac.id).order('position');
  const nums = prompts.data.map((p) => Number(p.prompt_md.match(/\$(\d+) /)[1]) * 7);
  for (let i = 0; i < nums.length; i++) await inputs.nth(i).fill(String(nums[i]));
  await C.getByRole('button', { name: 'Hand in', exact: true }).first().click();
  await C.getByRole('dialog', { name: 'Hand in now?' }).getByRole('button', { name: 'Hand in' }).click();
  await C.getByText('2 / 2 · 100%').waitFor({ timeout: 20000 });
  await C.getByRole('button', { name: 'Practise again' }).waitFor();
  await shot(C, 'learner-practice-marked');
  const tries = (await tc.from('attempts').select('status,score').eq('assignment_id', prac.id)).data;
  assert.equal(tries[0].status, 'marked');
  assert.equal(Number(tries[0].score), 2);

  step('Study: Prof writes flashcards, the tutor picks; the learner reviews them, takes the daily quiz, writes a formula sheet');
  await nav(A, 'Library').click();
  await A.getByRole('button', { name: 'Flashcards' }).click();
  await A.getByLabel('Topic').fill('Algebra');
  await A.getByRole('button', { name: 'Write them' }).click();
  await A.getByRole('button', { name: /Add 12 cards/ }).waitFor({ timeout: 60000 });
  await A.locator('.card-tile.pick input').first().uncheck();
  await A.getByRole('button', { name: /Add 11 cards/ }).click();
  await A.getByText('11 cards added. Learners see them in Study.').waitFor();
  await shot(A, 'tutor-flashcards');
  await C.goto(web.url + '#/study');
  await C.getByRole('heading', { name: 'Flashcards' }).waitFor();
  await C.getByRole('button', { name: /Start \(11\)/ }).click();
  await C.locator('.flashcard').click();
  await C.locator('.flashcard .face.back').waitFor();
  await shot(C, 'learner-flashcard');
  await C.getByRole('button', { name: 'Good' }).click();
  await C.locator('.flashcard .face.back').waitFor({ state: 'detached' });
  await C.locator('.flashcard').click();
  await C.getByRole('button', { name: 'Again' }).click();
  await C.getByRole('button', { name: 'Stop' }).click();
  await C.getByRole('button', { name: 'Daily quiz (5 questions)' }).waitFor();
  const reviews = (await lc.from('card_reviews').select('*')).data;
  assert.equal(reviews.length, 2);
  await C.getByLabel('Formula sheet').fill('Area of a circle: $\\pi r^2$');
  await C.getByRole('button', { name: 'Save', exact: true }).click();
  await C.getByText('Formula sheet saved').waitFor();
  await shot(C, 'learner-study');
  await C.getByRole('button', { name: 'Daily quiz (5 questions)' }).click();
  await C.getByRole('button', { name: 'Start', exact: true }).waitFor();
  assert.equal((await tc.from('assignments').select('id').eq('source', 'self')).data.length, 1);
  await nav(A, 'Assignments').click();
  await A.getByRole('heading', { name: 'Assignments' }).waitFor();
  assert.equal(await A.getByText(/Daily quiz ·/).count(), 0, 'her own practice isn’t in the tutor’s list');
  // tapping an assignment offers edit, post or hide, hand-ins, duplicate and delete
  const firstCard = A.locator('section .work-card').first();
  const firstTitle = (await firstCard.locator('.strong').first().textContent()).trim();
  await firstCard.click();
  for (const b of ['Edit', 'Duplicate', 'Delete']) await A.getByRole('dialog').getByRole('button', { name: b, exact: true }).waitFor();
  await A.getByRole('dialog').getByRole('button', { name: 'Duplicate' }).click();
  await A.getByRole('heading', { name: `${firstTitle} (copy)` }).waitFor();
  await nav(A, 'Assignments').click();
  await A.getByRole('heading', { name: /Not posted yet/ }).waitFor();
  await A.locator('section .work-card', { hasText: `${firstTitle} (copy)` }).click();
  await A.getByRole('dialog').getByRole('button', { name: 'Post now' }).waitFor();
  await A.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await A.getByRole('dialog', { name: /^Delete “/ }).getByRole('button', { name: 'Delete' }).click();
  await A.getByText('Deleted', { exact: true }).waitFor();
  await A.locator('section .work-card', { hasText: `${firstTitle} (copy)` }).waitFor({ state: 'detached' });
  // marking shows who hasn't handed in yet
  await A.goto(web.url + '#/marking');
  await A.getByRole('button', { name: /^Not handed in \(\d+\)$/ }).click();
  await A.getByText(/Everyone has handed in|Not started|Started|Overdue/).first().waitFor();
  await A.goto(web.url + `#/learners/${(await lc.auth.getUser()).data.user.id}/study`);
  await A.getByText('Area of a circle').waitFor();
  await shot(A, 'tutor-learner-study');

  step('Weekly parent report: StudyBridge fills it in; the learner switches WhatsApp on; Prof only suggests a comment; the tutor approves');
  await nav(A, 'Learners').click();
  await A.getByRole('button', { name: 'Weekly reports', exact: true }).click();
  await A.locator('.report-row', { hasText: 'Anaya' }).getByRole('button', { name: 'View report' }).click();
  const early = A.getByRole('dialog', { name: 'Anaya’s report' });
  await early.getByText('This week so far, as of now').waitFor();
  await early.locator('.report-card', { hasText: 'Anaya' }).waitFor();
  await early.getByText(/has no parent linked yet/).waitFor();
  assert.equal(await early.getByRole('button', { name: /Approve/ }).count(), 0, 'nothing can go until there is a parent');
  await early.getByRole('button', { name: 'Close' }).click();
  await A.locator('.report-row', { hasText: 'Anaya' }).getByRole('button', { name: /^Ask Anaya/ }).click();
  await A.getByText('Asked Anaya').waitFor();
  await C.goto(web.url + '#/settings');
  await C.getByText('Send my parent a weekly report').click();
  await C.getByLabel('Their name').fill('Mum');
  await C.getByLabel('WhatsApp number').fill('+260 97 123 4567');
  await C.locator('#set-reports').getByRole('button', { name: 'Save', exact: true }).click();
  await C.getByText('Weekly reports are on').waitFor();
  await A.reload();
  await nav(A, 'Learners').click();
  await A.getByRole('button', { name: 'Weekly reports', exact: true }).click();
  await A.getByText(/Mum by WhatsApp/).waitFor();
  await A.locator('.report-row', { hasText: 'Anaya' }).getByRole('button', { name: 'View report' }).click();
  const rep = A.getByRole('dialog', { name: 'Anaya’s report' });
  await rep.getByRole('button', { name: 'Prof, suggest a comment' }).click();
  await rep.locator('.mt-view', { hasText: /She worked hard/ }).first().waitFor(); // shown as finished text (click to edit)
  await rep.locator('.report-card', { hasText: 'Work this week' }).waitFor();
  await shot(A, 'parent-report');
  await A.context().route(/wa\.me|whatsapp\.com/, (r) => r.fulfill({ contentType: 'text/html', body: '<p>WhatsApp</p>' }));
  const [wa] = await Promise.all([A.waitForEvent('popup'), rep.getByRole('button', { name: 'Approve and send on WhatsApp' }).click()]);
  assert.match(wa.url(), /^https:\/\/(wa\.me|api\.whatsapp\.com)\/.*260971234567/);
  assert.match(decodeURIComponent(wa.url()), /Weekly report: Anaya/);
  assert.match(decodeURIComponent(wa.url()), /She worked hard/);
  await wa.close();
  await A.locator('.toast .t', { hasText: 'Approved' }).waitFor();
  const sentRep = (await tc.from('parent_reports').select('*').eq('status', 'sent').single()).data;
  assert.equal(sentRep.sent_via, 'whatsapp');
  assert.match(sentRep.comment, /She worked hard/);
  await C.reload();
  await C.getByText('Reports sent so far (1)').click();
  await C.locator('.report-card', { hasText: 'She worked hard' }).waitFor();

  step('Parent account: the tutor makes a parent invite; Dad joins and sees the approved report, read-only; Anaya sees him');
  const anayaId = (await lc.auth.getUser()).data.user.id;
  await A.goto(web.url + `#/learners/${anayaId}/parents`);
  await A.getByLabel('Parent’s name').fill('Dad');
  await A.getByRole('button', { name: 'Make an invite' }).click();
  const pinv = A.getByRole('dialog', { name: 'Parent invite for Anaya' });
  const ptoken = ((await pinv.locator('pre').textContent()).match(/SB1-[A-Za-z0-9_-]+/) || [])[0];
  assert.ok(ptoken, 'the invite message has the parent invite');
  await pinv.getByRole('button', { name: 'Close' }).click();
  const P = await (await browser.newContext({ viewport: { width: 1200, height: 860 }, timezoneId: 'Africa/Lusaka' })).newPage();
  watch(P, 'parent');
  await P.goto(web.url);
  await P.getByText('I’m a parent').click();
  await P.getByText('I have a parent code').click();
  await P.getByLabel('Your parent code').fill(ptoken);
  await P.getByRole('button', { name: 'Next' }).click();
  await P.getByLabel('Your name').fill('Dad');
  await P.getByLabel('Email').fill('dad@example.com');
  await P.getByLabel('Password').fill('secret123');
  await P.getByRole('button', { name: 'Create account' }).click();
  await P.getByRole('heading', { name: 'Anaya', level: 1 }).waitFor();
  await P.locator('.report-card', { hasText: 'She worked hard' }).waitFor();
  assert.equal(await nav(P, 'Messages').count(), 1, 'parents write to their child’s teachers (6 Nov 2026)');
  assert.equal(await nav(P, 'Prof').count(), 0);
  await shot(P, 'parent-home', true);
  await C.goto(web.url + '#/settings');
  await C.reload();
  await C.getByText('Parents who can see your progress').waitFor();
  await C.locator('#set-parents').getByText('Dad').waitFor();
  await A.reload();
  await nav(A, 'Learners').click();
  await A.getByRole('button', { name: 'Weekly reports', exact: true }).click();
  await A.locator('.report-row', { hasText: 'Anaya' }).getByText(/1 parent account/).waitFor();
  await P.close();
  await C.close();

  step('Admin pauses the other tutor: she can’t sign in, nothing is deleted');
  await nav(ADM, 'Tutors').click();
  await ADM.locator('.tutor-row', { hasText: 'Maria Banda' }).getByRole('button', { name: 'Pause' }).click();
  await ADM.getByRole('dialog').getByRole('button', { name: 'Pause' }).click();
  await ADM.getByText('Maria Banda paused', { exact: true }).waitFor();
  await B.reload();
  await B.getByText('Your account is paused').waitFor();
  await B.getByRole('button', { name: 'Sign out' }).click();
  await B.getByText('I already have an account: sign in').click().catch(() => {});
  await B.getByLabel('Email').fill('maria@example.com');
  await B.getByLabel('Password').fill('secret123');
  await B.getByRole('button', { name: 'Sign in' }).click();
  await B.getByText(/This account is paused/).waitFor();
  await nav(ADM, 'What’s been done').click();
  await ADM.locator('.item', { hasText: 'maria@example.com' }).filter({ hasText: 'Paused' }).waitFor();
  await shot(ADM, 'admin-log');

  step('Admin overview, a tutor’s message and the reply, an announcement, a crash report');
  await nav(A, 'Learners').waitFor();
  await A.goto(web.url + '#/settings?s=contact');
  await A.getByLabel('Your message').fill('Could learners get flashcards?');
  await A.getByRole('button', { name: 'Idea' }).click();
  await A.getByRole('button', { name: 'Send', exact: true }).click();
  await A.getByText('Waiting for a reply').waitFor();
  await nav(ADM, 'Inbox').click();
  await ADM.locator('#main-content').getByText('Could learners get flashcards?').waitFor(); // (a pop-up may say it too)
  await ADM.getByPlaceholder('Your reply (optional)').fill('Yes, they are coming in 1.4.');
  await ADM.getByRole('button', { name: 'Send reply' }).click();
  await ADM.getByText('Reply sent').waitFor();
  await A.reload();
  await A.getByText('StudyBridge:').waitFor();
  await nav(ADM, 'Announcements').click();
  await ADM.getByLabel('Title').fill('New update tonight');
  await ADM.getByRole('button', { name: 'Post announcement' }).click();
  await ADM.getByText('Announcement is live').waitFor();
  await A.reload();
  await A.locator('.announce', { hasText: 'New update tonight' }).waitFor();
  await shot(A, 'tutor-announcement');
  await A.locator('.announce').getByRole('button', { name: 'Close' }).click();
  await A.locator('.announce').waitFor({ state: 'detached' });
  await tc.rpc('report_error', { p_message: 'TypeError: cannot read things of undefined', p_stack: 'at Thing (index-abcdefgh.js:1:2)', p_screen: '#/library', p_version: '1.1.99', p_platform: 'desktop Windows' });
  await nav(ADM, 'Problems').click();
  await ADM.getByText('TypeError: cannot read things of undefined').waitFor();
  await shot(ADM, 'admin-problems');
  await nav(ADM, 'Overview').click();
  await ADM.getByRole('heading', { name: 'System health' }).waitFor();
  await shot(ADM, 'admin-overview');
  // Prof: spending, who used it, and the Claude credit counting down
  await nav(ADM, 'Prof').click();
  await ADM.getByRole('heading', { name: 'Claude credit' }).waitFor();
  await ADM.getByRole('heading', { name: 'Who used it this month' }).waitFor();
  await ADM.locator('table', { hasText: 'Aaryan Chouhan' }).waitFor();
  await ADM.getByLabel('Credit on your Claude key now ($)').fill('25.40');
  await ADM.getByRole('button', { name: 'Save', exact: true }).click();
  await ADM.getByText(/You entered \$25\.40/).waitFor();
  await shot(ADM, 'admin-prof');
  await nav(ADM, 'Overview').click();
  await ADM.locator('.stat', { hasText: 'Prof credit left' }).getByText('$25.40').waitFor();
  await nav(ADM, 'Tutors').click();
  await ADM.locator('.tutor-row a', { hasText: 'Aaryan Chouhan' }).click();
  await ADM.getByRole('heading', { name: 'Your notes' }).waitFor();
  await shot(ADM, 'admin-tutor');

  step('A learner joins with an 8-digit code: the tutor’s message has a link that fills it in');
  await nav(A, 'Learners').click();
  await A.getByRole('button', { name: 'Invite a learner' }).first().click();
  await A.getByLabel('Learner’s name').fill('Zara');
  await A.getByRole('button', { name: 'Create invite' }).click();
  await A.locator('.invite-code b').waitFor();
  const zcode = (await A.locator('.invite-code b').innerText()).replace(/\s/g, '');
  assert.match(zcode, /^\d{8}$/, 'the tutor sees an 8-digit code');
  const zmsg = await A.locator('.code-box').first().innerText();
  assert.ok(zmsg.includes(`#join=${zcode}`) && !/SB1-/.test(zmsg), 'the message has a link and the code, no long invite');
  await shot(A, 'learner-code');
  await A.keyboard.press('Escape');
  const Z = await (await browser.newContext({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true })).newPage();
  watch(Z, 'learner (code)');
  await Z.goto(web.url + '#join=' + zcode);
  assert.equal((await Z.getByLabel('Your code').inputValue()).replace(/\s/g, ''), zcode, 'the link fills in the code');
  await shot(Z, 'learner-code-filled');
  await Z.getByRole('button', { name: 'Next' }).click();
  await Z.getByLabel('Your name').fill('Zara');
  await Z.getByLabel('Email').fill('zara@example.com');
  await Z.getByLabel('Password').fill('secret123');
  await Z.getByRole('button', { name: 'Create account' }).click();
  await Z.getByText(/, Zara!/).waitFor();

  step('Every tutor’s Timetable (she’s on her own): a lesson in person with its register, then Attendance and Behaviour');
  await nav(A, 'Timetable').click();
  await A.getByRole('heading', { name: 'Timetable' }).waitFor();
  await A.getByRole('button', { name: 'Add a lesson', exact: true }).click();
  const inPerson = A.getByRole('dialog', { name: 'Schedule a lesson' });
  await inPerson.getByLabel('Title').fill('Algebra at home');
  assert.equal(await inPerson.getByRole('button', { name: 'In person' }).getAttribute('aria-pressed'), 'true', 'from Timetable a lesson starts in person');
  await inPerson.getByLabel('Where (optional)').fill('At Anaya’s');
  await shot(A, 'lesson-in-person');
  await inPerson.getByRole('button', { name: 'Save' }).click();
  await inPerson.waitFor({ state: 'detached' });
  const ip = await srv.db.query(`select in_person, location from public.sessions where title = 'Algebra at home'`);
  assert.deepEqual(ip.rows, [{ in_person: true, location: 'At Anaya’s' }]);
  // it starts in a minute (a register can be taken from 15 minutes before)
  await srv.db.query(`update public.sessions set starts_at = now() + interval '1 minute' where title = 'Algebra at home'`);
  await A.reload();
  const ipCard = A.locator('.tt-day.today .tt-lesson', { hasText: 'Algebra at home' });
  await ipCard.getByText('At Anaya’s').waitFor();
  await shot(A, 'timetable-tutor-week');
  await ipCard.getByRole('button', { name: 'Take the register' }).click();
  await A.getByRole('heading', { name: 'Algebra at home' }).waitFor();
  const anayaRow = A.locator('.reg-row', { has: A.getByRole('group', { name: /^Anaya.*present, late, absent or excused/ }) });
  await anayaRow.getByRole('button', { name: 'Late' }).click();
  await anayaRow.getByLabel(/minutes late/).fill('10');
  // (greyed out when Anaya is the only one on it)
  const everyoneElse = A.getByRole('button', { name: 'Everyone else is here' });
  if (await everyoneElse.isEnabled()) await everyoneElse.click();
  await A.getByRole('button', { name: 'Save the register' }).click();
  await A.getByText(/^Register saved/).waitFor();
  // Timetable → Attendance: each learner, and the latest lates
  await nav(A, 'Timetable').click();
  await A.getByRole('button', { name: 'Attendance', exact: true }).click();
  const lates = A.locator('.card', { has: A.getByRole('heading', { name: 'Latest absences and lates' }) });
  await lates.getByText('10 min late').waitFor();
  await shot(A, 'timetable-tutor-attendance');
  await a11y(A, 'Timetable → Attendance');
  // Timetable → Behaviour: her own list of positives and concerns, and a point for Anaya
  await A.getByRole('button', { name: 'Behaviour', exact: true }).click();
  await A.getByRole('heading', { name: 'Your positives and concerns' }).waitFor();
  await A.getByRole('button', { name: 'Give points' }).click();
  const giveIp = A.getByRole('dialog');
  await giveIp.getByRole('button', { name: '+1 Effort' }).click();
  if (await giveIp.getByRole('group', { name: 'Learners' }).count()) await giveIp.getByRole('group', { name: 'Learners' }).getByRole('button', { name: /^Anaya/ }).click();
  await giveIp.getByLabel('A word for them').fill('Great focus today');
  await giveIp.getByRole('button', { name: 'Give it' }).click();
  await A.getByText(/^Effort: given to Anaya/).waitFor();
  await A.getByText('“Great focus today”').waitFor();
  await shot(A, 'timetable-tutor-behaviour');
  await a11y(A, 'Timetable → Behaviour');

  step('Classes and a tuition centre: work for a class reaches whoever is in it, joining later too; the tutor makes hers a centre and another tutor joins with its code');
  await nav(A, 'Learners').click();
  await A.getByRole('button', { name: 'Classes', exact: true }).click();
  await A.getByText('No classes yet').waitFor();
  await A.getByRole('button', { name: 'New class' }).first().click();
  const cf = A.getByRole('dialog');
  await cf.getByLabel('Name').fill('Year 10 maths');
  await cf.getByLabel('Subject (optional)').selectOption({ label: 'Mathematics' });
  await cf.getByRole('checkbox', { name: /Anaya/ }).check();
  await cf.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Class made. Anyone you add is told.').waitFor();
  await A.locator('.card', { hasText: 'Year 10 maths' }).getByText('1 learner', { exact: true }).waitFor();
  // homework for the class: Anaya has it, Zara (not in the class) doesn't
  const klass = (await tc.from('classes').select('*').eq('name', 'Year 10 maths').single()).data;
  const chw = (await tc.from('assignments').insert({ title: 'Class homework: fractions', kind: 'homework', subject_id: maths.id, class_id: klass.id, visibility: 'visible', due_at: new Date(Date.now() + 3 * 86400000).toISOString() }).select().single()).data;
  assert.deepEqual(chw.learner_ids.length, 1, 'for whoever is in the class');
  await A.goto(web.url + '#/assignments/' + chw.id);
  assert.equal(await A.getByLabel('Class', { exact: true }).inputValue(), klass.id, 'the editor shows it’s for the class');
  await A.getByText('For Anaya, and anyone who joins the class later.').waitFor();
  await Z.goto(web.url + '#/work');
  await Z.getByRole('heading', { name: 'My work' }).waitFor();
  assert.equal(await Z.getByText('Class homework: fractions').count(), 0, 'not in the class');
  // Zara joins the class: she gets its homework, and is told
  await nav(A, 'Learners').click();
  await A.getByRole('button', { name: 'Classes', exact: true }).click();
  await A.getByRole('button', { name: 'Edit Year 10 maths' }).click();
  await A.getByRole('dialog').getByRole('checkbox', { name: /Zara/ }).check();
  await A.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await A.getByText('Class saved').waitFor();
  await A.locator('.card', { hasText: 'Year 10 maths' }).getByText('2 learners', { exact: true }).waitFor();
  await shot(A, 'tutor-classes');
  await a11y(A, 'Learners → Classes');
  await Z.reload();
  await Z.getByText('Class homework: fractions').waitFor();
  // the class's page: its classwork by topic, a gradebook, and a whole class list at once
  await A.getByRole('link', { name: 'Open Year 10 maths' }).click();
  await A.getByRole('button', { name: 'Stream', exact: true }).waitFor(); // a class opens on its stream
  await A.getByRole('button', { name: 'Classwork', exact: true }).click();
  await A.getByText('Class homework: fractions').waitFor();
  await shot(A, 'class-classwork');
  await A.getByRole('button', { name: 'Gradebook', exact: true }).click();
  const gb = A.locator('table.gradebook');
  await gb.getByText('Zara', { exact: true }).waitFor();
  await gb.getByText('Class average').waitFor();
  await A.getByRole('button', { name: /Download \(spreadsheet\)/ }).waitFor();
  await shot(A, 'class-gradebook');
  await A.getByRole('button', { name: 'People', exact: true }).click();
  await A.getByRole('button', { name: 'Add a class list' }).click();
  const cl = A.getByRole('dialog');
  await cl.getByLabel('One name per line').fill('Lungu Mwale\nGrace Zulu');
  await cl.getByRole('button', { name: 'Make 2 codes' }).click();
  await cl.locator('.code-show').nth(1).waitFor(); // (the names are in the box already: wait for the codes themselves)
  assert.equal(await cl.locator('.code-show').count(), 2, 'a code for each learner');
  await cl.locator('.item', { hasText: 'Grace Zulu' }).waitFor();
  await shot(A, 'class-list-codes');
  await A.keyboard.press('Escape');
  await tc.from('invites').update({ revoked: true }).in('name', ['Lungu Mwale', 'Grace Zulu']);
  // a rubric to mark a written answer with: the question is worth the rubric's marks
  await A.goto(web.url + '#/assignments/' + chw.id);
  await A.getByRole('button', { name: /Written answer/ }).first().click();
  await A.getByLabel('Question 1', { exact: true }).fill('Explain how to add $\\frac{1}{2}$ and $\\frac{1}{3}$.');
  await A.getByLabel('Mark with a rubric').selectOption('new');
  const re = A.getByRole('dialog');
  await re.getByLabel('Name').fill('Short answer');
  await re.getByRole('button', { name: 'Save rubric' }).click();
  await A.getByText('Saved Short answer').waitFor();
  assert.equal(await A.getByLabel('Marks for question 1').inputValue(), '4', 'worth the rubric’s top marks');
  await A.getByRole('group', { name: 'Rubric: Short answer' }).waitFor();
  await shot(A, 'rubric-in-editor');
  await A.getByRole('button', { name: /Save changes/ }).click();
  await A.getByText('Changes saved. Learners see the new version.').waitFor();
  assert.ok((await tc.from('questions').select('rubric_id').eq('assignment_id', chw.id)).data.some((x) => x.rubric_id), 'the question keeps its rubric');
  // the class stream: a post whose replies the class sees, Zara replies, the tutor answers her; Anaya's dad sees the post, never the replies
  await A.goto(web.url + '#/learners/classes/' + klass.id);
  await A.locator('.stream-work', { hasText: 'Class homework: fractions' }).waitFor(); // set for the class, so it's in its stream
  await A.getByRole('button', { name: /^Post to Year 10 maths/ }).click();
  const pe = A.getByRole('dialog');
  await pe.getByLabel('What do you want to say?').fill('Test on Friday: bring a calculator. Any questions?');
  await pe.getByRole('radio', { name: /see each other’s replies/ }).check();
  await shot(A, 'stream-new-post');
  await pe.getByRole('button', { name: 'Post', exact: true }).click();
  await A.getByText('Posted to Year 10 maths').waitFor();
  await A.locator('.stream-post', { hasText: 'bring a calculator' }).waitFor();
  await Z.goto(web.url + '#/');
  await Z.reload();
  await Z.getByText('New in your classes').waitFor();
  await Z.goto(web.url + '#/classes');
  await Z.getByRole('link', { name: 'Open Year 10 maths' }).click();
  const zp = Z.locator('.stream-post', { hasText: 'bring a calculator' });
  await zp.getByText('Everyone in the class sees replies, with names.').waitFor();
  await zp.getByLabel(/^Reply to .*’s post$/).fill('Can we use a graphing calculator?');
  await zp.getByRole('button', { name: 'Reply', exact: true }).click();
  await zp.locator('.stream-reply', { hasText: 'Can we use a graphing calculator?' }).waitFor(); // saved, not just typed
  await shot(Z, 'stream-learner');
  await A.reload();
  const ap = A.locator('.stream-post', { hasText: 'bring a calculator' });
  await ap.locator('.stream-reply', { hasText: 'Can we use a graphing calculator?' }).waitFor();
  await ap.getByRole('button', { name: 'Answer', exact: true }).click();
  await ap.getByText('Answering Zara').waitFor();
  await ap.getByLabel(/^Reply to .*’s post$/).fill('Yes, any calculator is fine.');
  await ap.getByRole('button', { name: 'Reply', exact: true }).click();
  await ap.locator('.stream-reply', { hasText: 'Yes, any calculator is fine.' }).waitFor();
  await shot(A, 'stream-tutor');
  await a11y(A, 'A class’s stream');
  const PD = await (await browser.newContext({ viewport: { width: 1200, height: 860 }, timezoneId: 'Africa/Lusaka' })).newPage();
  watch(PD, 'parent (class posts)');
  await (await import('./sweep.mjs')).signIn(PD, web.url, 'dad@example.com');
  await PD.getByText('From Anaya’s classes').waitFor();
  await PD.getByText(/bring a calculator/).waitFor();
  assert.equal(await PD.getByText('Can we use a graphing calculator?').count(), 0, 'parents never see replies');
  await shot(PD, 'stream-parent');
  await PD.close();
  // access arrangements and the exam room: Zara gets 25% extra time; a 20-minute class test gives her 5 more minutes; the
  // tutor watches the room, adds time for her, messages everyone, and ends it for everyone
  const zid = (await tc.from('profiles').select('id').eq('display_name', 'Zara').eq('role', 'learner').single()).data.id;
  await A.goto(web.url + '#/learners/' + zid);
  await A.getByRole('button', { name: 'Give Zara access arrangements' }).click();
  const acc = A.getByRole('dialog', { name: 'Zara’s access arrangements' });
  await acc.getByLabel('Extra time on timed work').selectOption('25');
  await acc.getByLabel('Extra days on deadlines').fill('2');
  await acc.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Access arrangements: 25% extra time · 2 extra days on deadlines').waitFor();
  const ctest = (await tc.from('assignments').insert({ title: 'Class test: fractions', kind: 'test', time_limit_min: 20, class_id: klass.id, visibility: 'visible' }).select().single()).data;
  await tc.from('questions').insert({ assignment_id: ctest.id, type: 'numeric', prompt_md: 'What is $\\frac{1}{2} + \\frac{1}{4}$ as a decimal?', marks: 1 });
  await Z.goto(web.url + '#/work/' + ctest.id);
  await Z.getByRole('button', { name: /^Start/ }).first().click();
  const ready = Z.getByRole('dialog', { name: 'Ready?' });
  await ready.waitFor({ timeout: 4000 }).then(() => ready.getByRole('button', { name: /^Start/ }).click(), () => {});
  await Z.getByText('You have 5 extra minutes on this.').waitFor();
  await A.goto(web.url + '#/exam/' + ctest.id);
  await A.getByRole('heading', { name: 'Exam room: Class test: fractions' }).waitFor();
  const ztile = A.locator('.exam-tile', { hasText: 'Zara' });
  await ztile.getByText('Doing it').waitFor();
  await ztile.locator('.meta').getByText('+5 min').waitFor(); // her 25% of 20 minutes
  await ztile.getByRole('button', { name: 'Add 5 minutes for Zara' }).click();
  await A.getByText('5 more minutes for Zara').waitFor();
  await A.getByLabel('Message everyone').fill('Ten minutes left. Check your working.');
  await A.getByRole('button', { name: 'Message everyone' }).click();
  await A.getByText('Sent to everyone doing it').waitFor();
  await shot(A, 'exam-room');
  await a11y(A, 'The exam room');
  await Z.getByText('Ten minutes left. Check your working.').waitFor({ timeout: 40000 });
  await Z.getByText('You have 10 extra minutes on this.').waitFor();
  await shot(Z, 'exam-message');
  await A.getByRole('button', { name: 'End for everyone' }).click();
  await A.getByRole('dialog', { name: /End Class test: fractions for everyone/ }).getByRole('button', { name: 'End it for everyone' }).click();
  await A.getByText(/Ended: 1 handed in/).waitFor();
  await ztile.getByText('Handed in').first().waitFor();
  await Z.goto(web.url + '#/settings?s=access');
  await Z.getByRole('heading', { name: 'Extra time and deadlines' }).waitFor();
  await tc.rpc('set_access', { p_learner: zid, p_extra_time: 0, p_extra_days: 0 });
  await nav(A, 'Learners').click();
  // a live lesson for the class
  await nav(A, 'Live').click();
  await A.getByRole('button', { name: 'Schedule' }).click();
  const lf = A.getByRole('dialog');
  await lf.getByLabel('Title').fill('Fractions together');
  await lf.getByLabel('Who').selectOption({ label: 'Year 10 maths (2 learners)' });
  await lf.getByText('Anaya, Zara, and anyone who joins the class later.').waitFor();
  await lf.getByRole('button', { name: /Schedule|Save/ }).last().click();
  await A.getByText(/Year 10 maths: Anaya.*Zara/).first().waitFor(); // each learner's own time shows when it differs
  assert.equal((await tc.from('sessions').select('class_id').eq('title', 'Fractions together').single()).data.class_id, klass.id);

  // the new Home: what needs her, this week (the class's homework, with a reminder for whoever hasn't handed it in), a card per learner
  await nav(A, 'Home').click();
  await A.getByRole('heading', { name: 'Needs you' }).waitFor();
  await A.getByRole('heading', { name: 'Today and this week' }).waitFor();
  await A.getByRole('heading', { name: 'Your learners' }).waitFor();
  const dueRow = A.locator('.home-row', { hasText: 'Class homework: fractions' });
  await dueRow.getByText(/Year 10 maths/).waitFor();
  await dueRow.getByRole('button', { name: 'Nudge' }).click();
  await A.getByText(/Reminder sent to 2 learners/).waitFor();
  for (const b of ['Set work', 'Ask Prof', 'Book a lesson', 'Invite']) await A.getByRole('button', { name: b, exact: true }).waitFor();
  await shot(A, 'tutor-new-home');
  await a11y(A, 'the new Home');

  // See it as Anaya: her own screens, as she sees them now (hidden work isn't there), and nothing can be pressed
  await tc.from('assignments').insert({ title: 'Not posted yet: algebra test', kind: 'test', subject_id: maths.id, visibility: 'hidden' });
  await nav(A, 'Learners').click();
  await A.locator('a.card', { hasText: 'Anaya' }).first().click();
  await A.getByRole('button', { name: 'See it as Anaya' }).click();
  await A.getByText('You’re seeing StudyBridge as Anaya sees it right now').waitFor();
  await A.getByText(/Good (morning|afternoon|evening), Anaya!/).waitFor();
  await A.getByRole('button', { name: 'My work', exact: true }).click();
  await A.getByText('Class homework: fractions').first().waitFor();
  assert.equal(await A.getByText('Not posted yet: algebra test').count(), 0, 'hidden work isn’t there');
  await A.getByText('Class homework: fractions').first().click();
  await A.locator('.see-as-page button').first().click();
  await A.getByText('This is how Anaya sees it: you can’t press things here.').waitFor();
  await shot(A, 'tutor-see-as');
  await a11y(A, 'See it as a learner');
  await A.getByRole('link', { name: 'Back to Anaya’s page' }).click();
  await A.getByRole('button', { name: 'See it as Anaya' }).waitFor();

  // her own organisation becomes a tuition centre; Tom signs up, is approved and joins with its code
  await A.goto(web.url + '#/settings?s=org');
  const org = A.locator('#set-org');
  await org.getByRole('heading', { name: 'Your organisation' }).waitFor();
  await org.getByText('Aaryan Chouhan’s tutoring').first().waitFor();
  await org.getByRole('button', { name: 'Make it a tuition centre' }).click();
  await A.getByText('Aaryan Chouhan’s tutoring is a tuition centre now').waitFor();
  await org.getByLabel('Name').fill('Bright Minds Centre');
  await org.getByRole('button', { name: 'Save', exact: true }).click();
  await A.getByText('Name saved').waitFor();
  const ccode = (await org.locator('.code-show').innerText()).replace(/\s/g, '');
  assert.match(ccode, /^\d{8}$/, 'an 8-digit code for tutors to join');
  await shot(A, 'tutor-centre-code');
  const T3 = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'Africa/Lusaka' })).newPage();
  watch(T3, 'tutor (joins the centre)');
  await signUpTutor(T3, 'Tom Phiri', 'tom@example.com');
  await T3.getByText('Waiting for approval', { exact: true }).waitFor();
  await nav(ADM, 'Tutors').click();
  await ADM.getByRole('heading', { name: 'Waiting for approval' }).waitFor();
  await ADM.getByRole('button', { name: 'Approve' }).click();
  await ADM.getByText('Tom Phiri approved').waitFor();
  // (the page also checks by itself every 15 seconds, so it may already have moved on)
  await T3.getByRole('button', { name: 'Check again' }).click({ timeout: 5000 }).catch(() => {});
  await nav(T3, 'Learners').waitFor();
  assert.equal(await nav(T3, 'Centre').count(), 0, 'only a centre’s managers have Centre');
  await T3.goto(web.url + '#/settings?s=org');
  const torg = T3.locator('#set-org');
  await torg.getByLabel('Code from the centre').fill('1111 2222');
  await torg.getByRole('button', { name: 'Join the centre' }).click();
  await T3.getByText(/That code isn’t right/).waitFor();
  await torg.getByLabel('Code from the centre').fill(ccode.slice(0, 4) + ' ' + ccode.slice(4));
  await torg.getByRole('button', { name: 'Join the centre' }).click();
  await T3.getByText('You’re in Bright Minds Centre now').waitFor();
  await torg.getByRole('heading', { name: 'Tutors in the centre' }).waitFor();
  await torg.getByText('Aaryan Chouhan', { exact: true }).waitFor();
  assert.equal(await torg.getByRole('button', { name: 'Take out of the centre' }).count(), 0, 'only managers take tutors out');
  await a11y(T3, 'Settings → Your organisation');
  // the centre pays for everyone in it at the school price (by invoice); Tom doesn't pay as well; the Owner sets it up
  await org.getByText(/The centre pays for everyone in it: \$15 per learner a year/).waitFor();
  await T3.goto(web.url + '#/settings?s=plan');
  await T3.reload();
  const tplan = T3.locator('#set-plan');
  await tplan.getByText(/Bright Minds Centre pays for StudyBridge for everyone in it/).waitFor();
  await tplan.getByText('Your centre’s manager looks after paying.').waitFor();
  assert.equal(await tplan.getByRole('button', { name: /Ask for|Pay by card|Mobile money/ }).count(), 0, 'only the manager asks for an invoice');
  await shot(T3, 'tutor-centre-pays');
  await nav(ADM, 'Tutors').click();
  await ADM.locator('.tutor-row', { hasText: 'Tom Phiri' }).getByRole('button', { name: 'Plan & Prof' }).click();
  await ADM.getByRole('dialog').getByText(/Bright Minds Centre pays for everyone in it/).waitFor();
  await ADM.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await A.goto(web.url + '#/settings?s=plan');
  const cplan = A.locator('#set-plan');
  await cplan.getByText('$15', { exact: true }).waitFor();
  await cplan.getByLabel('Learners to pay for').fill('40');
  await cplan.getByRole('button', { name: 'Ask for an invoice' }).click();
  await A.getByText('StudyBridge will send you an invoice').waitFor();
  await cplan.getByText(/You asked for an invoice on/).waitFor();
  await shot(A, 'centre-plan');
  await nav(ADM, 'Schools and centres').click();
  const crow = ADM.locator('.item', { hasText: 'Bright Minds Centre' });
  await crow.getByText(/Asked for an invoice/).waitFor();
  await crow.getByRole('button', { name: 'Set up Bright Minds Centre' }).click();
  const setup = ADM.getByRole('dialog');
  const nextYear = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  await setup.getByLabel('Paid up to').fill(nextYear);
  await setup.getByLabel('Learners paid for').fill('40');
  await setup.getByText(/The invoice for a year: \$600/).waitFor();
  await setup.getByRole('button', { name: 'Save' }).click();
  await ADM.getByText('Bright Minds Centre saved').waitFor();
  await crow.getByText(/for 40 learners/).waitFor();
  await shot(ADM, 'admin-schools');
  await A.reload();
  await cplan.getByText(/Paid up to .* for 40 learners/).waitFor();
  // the manager's Centre page: every tutor and learner, read-only
  await A.reload();
  await nav(A, 'Centre').click();
  await A.getByRole('heading', { name: 'Centre' }).first().waitFor();
  await A.getByText('Tom Phiri').first().waitFor();
  await A.getByText('Anaya').first().waitFor();
  await A.getByText('Zara').first().waitFor();
  await A.getByLabel('Find a learner').fill('Zara');
  assert.equal(await A.getByText('Anaya', { exact: true }).count(), 0, 'the search narrows the learners');
  await shot(A, 'tutor-centre');
  await a11y(A, 'Centre');
  await nav(ADM, 'Tutors').click();
  await ADM.locator('.tutor-row', { hasText: 'Aaryan Chouhan' }).getByText('Bright Minds Centre').waitFor();

  // classes with teachers: as the centre's manager she makes a class taught by Tom, with one of her learners; Tom
  // teaches Anaya there but can't run her account; Zara joins Tom's own class with its code and can message either
  await nav(A, 'Learners').click();
  await A.getByRole('button', { name: 'Classes', exact: true }).click();
  await A.getByText('All the classes in Bright Minds Centre').waitFor();
  await A.getByRole('button', { name: 'New class' }).first().click();
  const mf = A.getByRole('dialog');
  await mf.getByLabel('Name').fill('Chemistry club');
  await mf.getByRole('checkbox', { name: /Tom Phiri/ }).check();
  await mf.getByRole('checkbox', { name: /Aaryan Chouhan/ }).uncheck();
  await mf.getByRole('checkbox', { name: /Anaya/ }).check();
  await mf.getByRole('button', { name: 'Save' }).click();
  await A.locator('.card', { hasText: 'Chemistry club' }).getByText('Taught by Tom Phiri').waitFor();
  await T3.getByText('You teach Chemistry club now').first().waitFor({ timeout: 45000 }); // (told, and his lists refresh)
  await T3.goto(web.url + '#/learners');
  await T3.locator('a.card', { hasText: 'Anaya' }).getByText('In your class').waitFor();
  await T3.locator('a.card', { hasText: 'Anaya' }).click();
  await T3.getByText(/Anaya is Aaryan Chouhan’s learner\. You teach them in Chemistry club\./).waitFor();
  assert.equal(await T3.getByRole('button', { name: 'Account' }).count(), 0, 'only her own tutor runs her account');
  await T3.goto(web.url + '#/learners/classes');
  await T3.getByRole('button', { name: 'New class' }).first().click();
  await T3.getByRole('dialog').getByLabel('Name').fill('Tom’s revision group');
  await T3.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await T3.getByRole('button', { name: 'Class code for Tom’s revision group' }).click();
  const tcode = (await T3.locator('.code-show').first().innerText()).replace(/\s/g, '');
  assert.match(tcode, /^\d{8}$/);
  await shot(T3, 'teacher-class-code');
  await Z.goto(web.url + '#/settings?s=places');
  const places = Z.locator('#set-places');
  await places.getByLabel('Code from a school, class or tutor').fill(tcode);
  await places.getByRole('button', { name: 'Add', exact: true }).click();
  await Z.getByText('Added', { exact: true }).waitFor();
  await Z.goto(web.url + '#/messages');
  await Z.getByRole('group', { name: 'Who to message' }).getByRole('button', { name: /Tom Phiri/ }).click();
  await Z.getByPlaceholder('Message Tom Phiri…').waitFor();
  await shot(Z, 'learner-two-teachers');
  // a private tutor outside the centre: Zara adds him with his code (one login); his work is labelled, she shares her
  // progress with him, and he sees only what's his
  const pt = createClient(srv.url, srv.anonKey, { auth: { persistSession: false } });
  await pt.auth.signUp({ email: 'banda@example.com', password: 'secret123' });
  await pt.rpc('become_tutor', { p_name: 'Mr Banda', p_timezone: 'Africa/Lusaka' });
  await srv.db.query(`update public.profiles set status = 'active' where email = 'banda@example.com'`);
  const bcode = (await pt.from('invites').insert({ name: 'Zara' }).select().single()).data.code;
  await pt.from('assignments').insert({ title: 'Banda’s practice sheet', kind: 'homework', visibility: 'visible' });
  await Z.goto(web.url + '#/settings?s=places');
  await places.getByLabel('Code from a school, class or tutor').fill(bcode);
  await places.getByRole('button', { name: 'Add', exact: true }).click();
  await places.getByText('Mr Banda', { exact: true }).waitFor();
  await places.getByRole('switch', { name: 'Share marks and progress with Mr Banda' }).click();
  await Z.getByText('Mr Banda can see marks and progress from everywhere').waitFor();
  await shot(Z, 'learner-places');
  await Z.goto(web.url + '#/work');
  await Z.locator('.work-card', { hasText: 'Banda’s practice sheet' }).locator('.from-place', { hasText: 'Mr Banda' }).waitFor();
  const bview = (await pt.from('assignments').select('title')).data.map((x) => x.title);
  assert.deepEqual(bview, ['Banda’s practice sheet'], 'he sees only his own work');
  await T3.close();

  // school email: StudyBridge adds the centre's email ending; a student signs up with it (a 6-digit code by email) and
  // waits on "New from your school" until a teacher adds her to a class; the centre's spreadsheet makes another learner's
  // account with a starting password, which she changes; a teacher who signs up with the school email waits for the manager
  await nav(ADM, 'Schools and centres').click();
  await ADM.locator('.item', { hasText: 'Bright Minds Centre' }).getByRole('button', { name: 'Set up Bright Minds Centre' }).click();
  await ADM.getByRole('dialog').getByLabel('School email endings').fill('brightminds.test');
  await ADM.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
  await ADM.getByText('Bright Minds Centre saved').waitFor();
  await ADM.locator('.item', { hasText: 'Bright Minds Centre' }).getByText('@brightminds.test').waitFor();
  await srv.db.query(`update public.platform_secrets set resend_key = 're_test' where id = 1`); // email on (the code waits in the queue)
  await srv.db.query(`update public.app_config set email_from = 'StudyBridge <hello@gostudybridge.com>' where id = 1`);
  const SS = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true })).newPage();
  watch(SS, 'school student');
  await SS.goto(web.url + '#start=school');
  await SS.getByLabel('Your name').fill('Mutale Phiri');
  await SS.getByLabel('Your school email').fill('mutale@brightminds.test');
  await SS.getByLabel('Password').fill('secret123');
  await SS.getByLabel('Your year').selectOption({ label: 'Grade 9 (Year 10)' });
  await SS.getByRole('button', { name: 'Create account' }).click();
  await SS.getByRole('heading', { name: 'You’re in Bright Minds Centre' }).waitFor();
  const smail = (await srv.db.query(`select subject from public.outgoing_emails where to_addr = 'mutale@brightminds.test' order by created_at desc limit 1`)).rows[0];
  await SS.getByLabel('6-digit code').fill(smail.subject.match(/\d{6}/)[0]);
  await SS.getByRole('button', { name: 'Confirm', exact: true }).click();
  await SS.getByText('Thanks! You’re in Bright Minds Centre.').waitFor();
  await shot(SS, 'school-waiting');
  await A.goto(web.url + '#/learners/school');
  await A.reload();
  await A.getByRole('heading', { name: 'Grade 9 (Year 10)' }).waitFor();
  await A.getByLabel('Choose Mutale Phiri').check();
  await A.getByLabel('Class to add them to').selectOption({ label: 'Year 10 maths' });
  await shot(A, 'school-new');
  await a11y(A, 'Learners → New from your school');
  await A.getByRole('button', { name: 'Add to class' }).click();
  await A.getByText('1 added to Year 10 maths').waitFor();
  await A.getByText('Nobody waiting').waitFor();
  await SS.reload();
  await SS.getByText(/, Mutale!/).waitFor(); // in a class: StudyBridge opens
  await SS.close();
  // the centre's spreadsheet: Ama's account is made in advance; she signs in with the starting password and chooses her own
  await A.getByRole('button', { name: 'Add a spreadsheet' }).click();
  const sp = A.getByRole('dialog');
  await sp.getByLabel('Paste from your spreadsheet').fill('Email\tName\tYear\tClasses\nama@brightminds.test\tAma Mensah\tYear 10\tYear 10 maths');
  await sp.getByText('1 learner found').waitFor();
  await sp.getByRole('button', { name: 'Save 1 learner' }).click();
  await A.getByText('Saved 1 learner').waitFor();
  await A.getByRole('button', { name: 'Make accounts for 1' }).click();
  await A.getByRole('dialog', { name: /Make accounts for 1 learner/ }).getByRole('button', { name: 'Make the accounts' }).click();
  const slips = A.getByRole('dialog', { name: '1 account made' });
  const startPw = (await slips.locator('.slip .code-show').innerText()).trim();
  assert.match(startPw, /^[a-z]{4}-\d{4}$/);
  await shot(A, 'school-slips');
  await slips.getByRole('button', { name: 'Close' }).click();
  const AM = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true })).newPage();
  watch(AM, 'school account made in advance');
  await AM.goto(web.url);
  await AM.getByText(/already have an account|Sign in/).first().click();
  await AM.getByLabel('Email').fill('ama@brightminds.test');
  await AM.getByLabel('Password').fill(startPw);
  await AM.getByRole('button', { name: 'Sign in' }).click();
  await AM.getByRole('heading', { name: 'Choose your own password' }).waitFor();
  await AM.getByLabel('New password').fill('amas-own-1');
  await AM.getByRole('button', { name: 'Save and continue' }).click();
  await AM.getByText(/, Ama!/).waitFor();
  await AM.close();
  // a teacher with the school email waits for the manager, who lets him in
  const kt = createClient(srv.url, srv.anonKey, { auth: { persistSession: false } });
  await kt.auth.signUp({ email: 'kunda@brightminds.test', password: 'secret123' });
  await kt.rpc('become_tutor', { p_name: 'Kunda Sakala', p_timezone: 'Africa/Lusaka' });
  await A.goto(web.url + '#/settings?s=org');
  await A.reload();
  await A.getByRole('heading', { name: 'Teachers waiting for you' }).waitFor();
  await shot(A, 'school-teacher-waiting');
  await A.getByRole('button', { name: 'Let Kunda Sakala in as a teacher' }).click();
  await A.getByText('Kunda Sakala is in').waitFor();
  assert.equal((await srv.db.query(`select status from public.profiles where email = 'kunda@brightminds.test'`)).rows[0].status, 'active');
  await srv.db.query(`update public.platform_secrets set resend_key = null where id = 1`);
  await srv.db.query(`update public.app_config set email_from = null where id = 1`);

  step('Running a school: the manager sets out the day and a lesson today, takes the register (Anaya absent, so her dad hears today) and gives a point; Anaya sees her lesson and the point, her dad the absence');
  await A.goto(web.url + '#/centre/timetable');
  await A.getByRole('heading', { name: 'The school day' }).waitFor();
  await A.getByRole('button', { name: 'Start with a usual day' }).click();
  // the first period has already started, whatever time this runs (the school's clock is the manager's, New York)
  await A.getByLabel('Period 1 starts').fill('00:00');
  await A.getByLabel('Period 1 ends').fill('00:40');
  await A.getByRole('button', { name: 'Save the school day' }).click();
  await A.getByText('The school day is saved').waitFor();
  await A.getByRole('heading', { name: 'The week’s lessons' }).waitFor();
  await shot(A, 'school-day');
  const todayName = new Date().toLocaleDateString('en-US', { weekday: 'long', timeZone: 'America/New_York' });
  await A.getByRole('button', { name: 'Add a lesson on Monday, Period 1' }).click();
  const lessonForm = A.getByRole('dialog', { name: 'Add a lesson' });
  await lessonForm.getByLabel('Class').selectOption({ label: 'Year 10 maths' });
  await lessonForm.getByLabel('Day').selectOption({ label: todayName });
  await lessonForm.getByLabel('Room').fill('12');
  await lessonForm.getByRole('button', { name: 'Save' }).click();
  await A.getByText('The lesson is saved').waitFor();
  await A.getByRole('button', { name: new RegExp(`^Year 10 maths, ${todayName} Period 1`) }).waitFor();
  // My timetable: today's lesson, with its register to take
  await nav(A, 'Timetable').click();
  await A.getByRole('heading', { name: 'Timetable' }).waitFor();
  await shot(A, 'timetable-week');
  await A.locator('.tt-day.today .tt-lesson', { hasText: 'Period 1' }).getByRole('button', { name: 'Take the register' }).click();
  await A.getByRole('heading', { name: 'Year 10 maths' }).waitFor();
  await A.getByRole('group', { name: /^Anaya.*present, late, absent or excused/ }).getByRole('button', { name: 'Absent' }).click();
  await A.getByRole('button', { name: 'Everyone else is here' }).click();
  await shot(A, 'register');
  await a11y(A, 'A register');
  await A.getByRole('button', { name: 'Save the register' }).click();
  await A.getByText('Register saved. Parents of anyone absent hear about it today.').waitFor();
  const dadTold = await srv.db.query(`select n.title from public.notifications n join public.profiles p on p.id = n.user_id where p.email = 'dad@example.com' and n.kind = 'absence'`);
  assert.deepEqual(dadTold.rows.map((r) => r.title), ["Anaya was marked absent today"]);
  // a point for Anaya from the register: she and her dad are told
  await A.getByRole('button', { name: /^Give Anaya a point/ }).click();
  const giveForm = A.getByRole('dialog');
  await giveForm.getByRole('button', { name: '+1 Great work' }).click();
  await giveForm.getByLabel('A word for them').fill('Lovely working out');
  await giveForm.getByRole('button', { name: 'Give it' }).click();
  await A.getByText(/^Great work: given to Anaya/).waitFor();
  await nav(A, 'Timetable').click();
  await A.locator('.tt-day.today .tt-lesson', { hasText: 'Period 1' }).getByText('Register taken').waitFor();
  // the whole school's attendance and behaviour, for the manager
  await A.goto(web.url + '#/centre/attendance');
  await A.getByRole('heading', { name: 'Below 90%' }).waitFor();
  await shot(A, 'centre-attendance');
  await A.goto(web.url + '#/centre/behaviour');
  await A.getByRole('heading', { name: 'Your positives and concerns' }).waitFor();
  await A.getByText('Lovely working out').waitFor();
  // Anaya: today's lesson on Today, and her attendance and the point on Progress
  const AN = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true, timezoneId: 'America/New_York' })).newPage();
  watch(AN, 'learner (timetable)');
  await (await import('./sweep.mjs')).signIn(AN, web.url, 'anaya@example.com');
  await AN.getByRole('heading', { name: 'Today’s lessons' }).waitFor();
  await AN.getByText('Room 12').first().waitFor();
  await shot(AN, 'learner-today-lessons');
  await AN.goto(web.url + '#/progress');
  await AN.getByRole('heading', { name: 'Attendance' }).waitFor();
  await AN.getByText('+1 Great work').waitFor();
  await AN.getByText('“Lovely working out”').waitFor();
  await AN.close();
  // her dad: the absence, and the point
  const PA = await (await browser.newContext({ viewport: { width: 1200, height: 860 }, timezoneId: 'America/New_York' })).newPage();
  watch(PA, 'parent (attendance)');
  await (await import('./sweep.mjs')).signIn(PA, web.url, 'dad@example.com');
  await PA.getByRole('heading', { name: 'Attendance' }).waitFor();
  await PA.locator('.card', { hasText: 'Attendance' }).getByText('Absent', { exact: true }).first().waitFor();
  await PA.getByText('+1 Great work').waitFor();
  await shot(PA, 'parent-attendance');
  await PA.close();

  step('Running a school, part 2: a two-week timetable, cover while the teacher is away (Tom takes the register), and a planner; Anaya sees what her class is learning and a note on her lesson');
  // one week or two (back to one: nothing was set for Week B)
  await A.goto(web.url + '#/centre/timetable');
  await A.getByRole('heading', { name: 'One week or two' }).waitFor();
  await A.getByRole('button', { name: 'Week A and Week B' }).click();
  await A.getByText('This week is Week A').first().waitFor();
  await A.getByRole('group', { name: 'Which week' }).getByRole('button', { name: 'Week B' }).waitFor();
  await shot(A, 'timetable-two-weeks');
  await A.getByRole('button', { name: 'The same every week' }).click();
  await A.getByText('The same lessons every week').waitFor();
  // she's away today: Tom covers her lesson, in another room, with a note
  await A.goto(web.url + '#/centre/cover');
  await A.getByRole('heading', { name: 'Who’s away' }).waitFor();
  await A.getByRole('button', { name: 'Someone’s away' }).click();
  const awayForm = A.getByRole('dialog', { name: 'Someone’s away' });
  await awayForm.getByLabel('Who').selectOption({ label: 'Aaryan Chouhan' });
  await awayForm.getByLabel('Note').fill('On a course');
  await awayForm.getByRole('button', { name: 'Save' }).click();
  await A.getByText('1 need cover').waitFor();
  await A.getByRole('button', { name: 'Change Year 10 maths, Period 1' }).click();
  const coverForm = A.getByRole('dialog', { name: 'Year 10 maths · Period 1' });
  await coverForm.getByLabel('Who covers').selectOption({ label: 'Tom Phiri' });
  await coverForm.getByLabel('Another room').fill('14');
  await coverForm.getByLabel('Note').fill('Worksheet 3 is on the desk');
  await coverForm.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Tom Phiri covers').waitFor();
  await shot(A, 'centre-cover');
  await a11y(A, 'Centre → Cover');
  const moved = await srv.db.query(`select n.title from public.notifications n join public.profiles p on p.id = n.user_id where p.email = 'anaya@example.com' and n.kind = 'timetable_change'`);
  assert.deepEqual(moved.rows.map((r) => r.title), ['Year 10 maths is in Room 14'], 'the class hears it moved');
  await nav(A, 'Timetable').click();
  await A.locator('.tt-day.today .tt-lesson', { hasText: 'Period 1' }).getByText('Covered by Tom Phiri').waitFor();
  // Tom: the lesson's on his timetable with the note, and he takes its register
  const TC = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(TC, 'tutor (covers a lesson)');
  await (await import('./sweep.mjs')).signIn(TC, web.url, 'tom@example.com');
  await TC.goto(web.url + '#/timetable');
  const tomLesson = TC.locator('.tt-day.today .tt-lesson', { hasText: 'Period 1' });
  await tomLesson.getByText('You’re covering').waitFor();
  await tomLesson.getByRole('button', { name: 'Year 10 maths' }).click();
  await TC.getByRole('dialog').getByText('Worksheet 3 is on the desk').waitFor();
  await shot(TC, 'cover-lesson');
  await TC.getByRole('dialog').getByRole('button', { name: /(Open|Take) the register/ }).click();
  await TC.getByRole('heading', { name: 'Year 10 maths' }).waitFor();
  // (she took it before going: he adds a note for staff)
  await TC.getByRole('button', { name: 'A note about Anaya (staff only)' }).click();
  await TC.getByLabel('A note about Anaya, only staff see it').fill('Taken by Tom (cover)');
  await TC.getByRole('button', { name: 'Save changes' }).click();
  await TC.getByText(/^Register saved/).waitFor();
  await TC.close();
  // back to normal
  await A.goto(web.url + '#/centre/cover');
  await A.getByRole('button', { name: 'Change Year 10 maths, Period 1' }).click();
  await A.getByRole('dialog').getByRole('button', { name: 'Back to normal' }).click();
  await A.getByRole('dialog').waitFor({ state: 'detached' });
  await A.getByRole('button', { name: 'They’re in after all' }).click();
  await A.getByText('Nobody is away that day.').waitFor();
  // the class's planner: an IB unit that's on now, shared with the class (never the reflection)
  const nyDay = (n) => new Date(Date.parse(new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) + 'T12:00Z') + n * 86400000).toISOString().slice(0, 10);
  const k10 = (await tc.from('classes').select('id').eq('name', 'Year 10 maths').single()).data;
  await A.goto(web.url + '#/learners/classes/' + k10.id + '/planner');
  await A.getByRole('button', { name: 'New unit' }).click();
  const unitForm = A.getByRole('dialog', { name: 'New unit' });
  await unitForm.getByLabel('Title').fill('Linear equations');
  await unitForm.getByLabel('Starts').fill(nyDay(-3));
  await unitForm.getByLabel('Ends').fill(nyDay(20));
  await unitForm.getByRole('button', { name: 'IB MYP unit' }).click();
  await unitForm.getByLabel('Statement of inquiry').fill('Balancing both sides helps us find what we don’t know.');
  await unitForm.getByLabel('Key concept').selectOption('Relationships');
  await unitForm.getByLabel('What it’s about').fill('Solving equations with one unknown.');
  await unitForm.getByLabel('Reflection').fill('Only for teachers to read');
  await unitForm.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Unit added').waitFor();
  await A.locator('.unit-card', { hasText: 'Linear equations' }).getByText('Now', { exact: true }).waitFor();
  await shot(A, 'class-planner');
  await a11y(A, 'A class’s planner');
  // today's lesson's plan, from the timetable: it falls in that unit; a note for the learners
  await nav(A, 'Timetable').click();
  await A.locator('.tt-day.today .tt-lesson', { hasText: 'Period 1' }).getByRole('button', { name: 'Year 10 maths' }).click();
  await A.getByRole('dialog').getByRole('button', { name: 'Plan this lesson' }).click();
  await A.getByRole('heading', { name: 'Lesson plan' }).waitFor();
  assert.match(await A.getByLabel('Unit').locator('option:checked').innerText(), /^Linear equations/, 'filed under the unit it falls in');
  await A.getByLabel('What they’ll learn').fill('Solve equations with brackets');
  await A.getByLabel('For the learners').fill('Bring a calculator');
  await A.getByRole('button', { name: 'Save the plan' }).click();
  await A.getByText('The plan is saved').waitFor();
  await shot(A, 'lesson-plan');
  await a11y(A, 'A lesson plan');
  await nav(A, 'Timetable').click();
  await A.locator('.tt-day.today .tt-lesson', { hasText: 'Period 1' }).getByText('Planned').waitFor();
  // Anaya: the note on her lesson, and what her class is learning
  const AU = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true, timezoneId: 'America/New_York' })).newPage();
  watch(AU, 'learner (planner)');
  await (await import('./sweep.mjs')).signIn(AU, web.url, 'anaya@example.com');
  await AU.goto(web.url + '#/timetable');
  await AU.getByText('Bring a calculator').first().waitFor();
  await AU.goto(web.url + '#/classes/' + k10.id);
  await AU.getByRole('heading', { name: 'What we’re learning' }).waitFor();
  await AU.getByText('Balancing both sides helps us find what we don’t know.').waitFor();
  assert.equal(await AU.getByText('Only for teachers to read').count(), 0, 'never the teacher’s reflection');
  await shot(AU, 'learner-class-units');
  await AU.close();

  step('IB MYP criteria and a term report: maths is an MYP subject, a piece of work is assessed on criteria A and C, the teacher writes Anaya’s term report and sends it out; her dad reads it');
  // an MYP subject, and work assessed on two of its criteria
  const inv2 = (await tc.from('assignments').insert({ title: 'Patterns investigation', kind: 'homework', subject_id: maths.id, class_id: k10.id, visibility: 'visible', criteria: ['A', 'C'] }).select().single()).data;
  const iq = (await tc.from('questions').insert({ assignment_id: inv2.id, type: 'short', prompt_md: 'Describe the pattern and explain it.', marks: 10 }).select().single()).data;
  await A.goto(web.url + '#/assignments/' + inv2.id);
  // the teacher says which MYP subject group maths is in, right in the editor
  await A.getByRole('button', { name: 'An IB MYP subject? Assess it on its criteria' }).click();
  await A.getByLabel('MYP subject group').selectOption('mathematics');
  await A.getByRole('button', { name: 'A: Knowing and understanding' }).waitFor();
  await shot(A, 'editor-myp-criteria');
  assert.equal(await A.getByRole('button', { name: 'A: Knowing and understanding' }).getAttribute('aria-pressed'), 'true');
  assert.equal(await A.getByRole('button', { name: 'B: Investigating patterns' }).getAttribute('aria-pressed'), 'false');
  const it = (await lc.rpc('start_attempt', { p_assignment: inv2.id, p_client: 'browser' })).data;
  await lc.rpc('save_response', { p_attempt: it.id, p_question: iq.id, p_answer: { text: 'It goes up by 3 each time, so 3n + 1.' } });
  await lc.rpc('submit_attempt', { p_attempt: it.id });
  // marking: a level for each criterion, as well as marks
  await A.goto(web.url + '#/marking/' + it.id);
  await A.getByRole('heading', { name: 'IB MYP criteria' }).waitFor();
  await A.getByLabel('A: Knowing and understanding').selectOption('6');
  await A.getByLabel('C: Communicating').selectOption('5');
  await A.getByLabel('Mark for question 1').fill('8');
  await shot(A, 'marking-myp-criteria');
  await A.getByRole('button', { name: 'Return marks' }).click();
  await A.getByText('Marks returned').waitFor();
  const back = (await lc.rpc('attempt_detail', { p_attempt: it.id })).data;
  assert.deepEqual(back.attempt.criteria, { A: 6, C: 5 }, 'she sees the levels with her marks');
  // a term report: set up, Anaya's maths part written (the levels given are a hint), an overall comment, sent out
  await nav(A, 'Learners').click();
  await A.getByRole('button', { name: 'Term reports', exact: true }).click();
  await A.getByRole('button', { name: 'New term report' }).click();
  const rf = A.getByRole('dialog', { name: 'New term report' });
  await rf.getByLabel('Name').fill('Term 1 report');
  await rf.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Term report set up. Each class’s teachers can write their part now.').waitFor();
  await A.locator('.card', { hasText: 'Term 1 report' }).locator('.item', { hasText: 'Year 10 maths' }).getByRole('button', { name: 'Write' }).click();
  // (everyone in the class has a card; Anaya's is the one with the levels she was given)
  const anayaCard = A.locator('.term-entry').filter({ has: A.getByRole('heading', { name: 'Anaya' }) });
  await anayaCard.getByText(/Levels given: A6 · C5/).waitFor();
  for (const [k, n] of [['A: Knowing and understanding', '6'], ['B: Investigating patterns', '5'], ['C: Communicating', '5'], ['D: Applying mathematics in real-life contexts', '4']]) {
    await anayaCard.getByLabel(k).selectOption(n);
  }
  await anayaCard.locator('.term-myp-grade').getByText('5').waitFor();
  await anayaCard.getByLabel('Effort').selectOption({ label: 'Excellent' });
  await anayaCard.getByLabel('Comment').fill('Anaya explains her thinking clearly and checks her work.');
  await shot(A, 'term-report-write');
  await a11y(A, 'Writing a term report');
  await anayaCard.getByRole('button', { name: 'Save and finish' }).click();
  await A.getByText('Anaya’s part is finished').waitFor();
  await A.getByRole('link', { name: 'Term reports' }).click();
  await A.getByRole('button', { name: 'Overall comments and sending' }).click();
  await A.getByLabel('Overall comment for Anaya').fill('A strong first term. Keep asking questions.');
  await A.getByRole('button', { name: 'Save the comment' }).click();
  await A.getByText('Saved').first().waitFor();
  await A.getByRole('button', { name: 'Send it out' }).click();
  await A.getByRole('dialog').getByRole('button', { name: 'Send it out' }).click();
  await A.getByText(/^Sent out to \d+ learners? and their parents/).waitFor();
  await shot(A, 'term-report-sent');
  // her dad: a note on Marks, and the report itself, ready to print
  const PT = await (await browser.newContext({ viewport: { width: 1200, height: 860 }, timezoneId: 'America/New_York' })).newPage();
  watch(PT, 'parent (term report)');
  await (await import('./sweep.mjs')).signIn(PT, web.url, 'dad@example.com');
  await PT.goto(web.url + '#/marks');
  await PT.getByRole('heading', { name: 'Term reports' }).waitFor();
  await PT.getByRole('link', { name: /Term 1 report/ }).click();
  await PT.getByText('A strong first term. Keep asking questions.').waitFor();
  await PT.getByText('Criterion A: Knowing and understanding').waitFor();
  await PT.getByRole('button', { name: 'Print or save as PDF' }).waitFor();
  await shot(PT, 'parent-term-report');
  await a11y(PT, 'A term report');
  await PT.close();

  step('IB core and the PYP: the coordinator starts CAS with Tom as Anaya’s adviser; she adds an experience on her phone, Tom approves it and writes up an interview, her dad sees progress (never what she wrote); a PYP unit shows on the programme of inquiry; a Learner Profile note reaches Anaya');
  // the coordinator (the centre's manager) starts a CAS cohort and adds Anaya, with Tom as her adviser
  await A.goto(web.url + '#/projects/cohorts');
  await A.reload();
  await nav(A, 'Projects').waitFor();
  await A.getByRole('button', { name: 'Start a cohort' }).click();
  const cohortForm = A.getByRole('dialog', { name: 'Start a cohort' });
  await cohortForm.getByLabel('Name', { exact: true }).fill('CAS, class of 2027');
  await cohortForm.getByLabel('First interview: date').fill(nyDay(20));
  await cohortForm.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Cohort started. Add its learners next.').waitFor();
  await A.getByRole('checkbox', { name: /^Anaya/ }).check();
  await A.getByLabel('CAS adviser').selectOption({ label: 'Tom Phiri' });
  await A.getByRole('button', { name: /^Add 1 learner/ }).click();
  await A.getByText('1 added. They’ve been told.').waitFor();
  await shot(A, 'cas-cohort');
  await a11y(A, 'A CAS cohort');
  // Anaya, on her phone: an experience, with its strand and a learning outcome
  const AC = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true, timezoneId: 'America/New_York' })).newPage();
  watch(AC, 'learner (CAS)');
  await (await import('./sweep.mjs')).signIn(AC, web.url, 'anaya@example.com');
  await AC.goto(web.url + '#/projects');
  await AC.getByRole('heading', { name: 'Projects', exact: true }).waitFor();
  const casLink = AC.getByRole('link', { name: /Creativity, activity, service/ });
  if (!(await casLink.waitFor({ timeout: 10000 }).then(() => true, () => false))) {
    await shot(AC, 'learner-projects-missing');
    console.log('  (Anaya’s Projects page says:', (await AC.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 400) + ')');
  }
  await casLink.click();
  await AC.getByRole('button', { name: 'Add an experience' }).click();
  const expForm = AC.getByRole('dialog', { name: 'Add an experience' });
  await expForm.getByLabel('What it is').fill('Tutoring younger pupils in maths');
  await expForm.getByRole('button', { name: 'Service', exact: true }).click();
  await expForm.getByRole('button', { name: /^5\. Working with others/ }).click();
  await expForm.getByLabel('What you did and what it meant').fill('Every Wednesday I help two Year 7s with fractions.');
  await expForm.getByRole('button', { name: 'Save and send' }).click();
  await AC.getByText('Saved. Your CAS adviser can look at it now.').waitFor();
  await shot(AC, 'learner-cas');
  await AC.close();
  // Tom approves it and writes up her first interview
  const TP = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(TP, 'tutor (CAS adviser)');
  await (await import('./sweep.mjs')).signIn(TP, web.url, 'tom@example.com');
  await TP.goto(web.url + '#/projects');
  await TP.getByRole('link', { name: /^Anaya/ }).click();
  await TP.getByRole('button', { name: 'Approve' }).click();
  await TP.getByText('Approved', { exact: true }).first().waitFor();
  await TP.getByRole('button', { name: 'Write up an interview' }).click();
  const interview = TP.getByRole('dialog', { name: 'Write up an interview' });
  await interview.getByLabel('How long (minutes)').fill('15');
  await interview.getByLabel('It’s for').selectOption('d1');
  await interview.getByLabel('What you talked about').fill('Talked about her tutoring and an idea for her CAS project.');
  await interview.getByRole('button', { name: 'Save' }).click();
  await TP.getByText('1 of 3 interviews').first().waitFor();
  await TP.locator('.outcome-row.done', { hasText: 'Working with others' }).waitFor();
  await shot(TP, 'cas-adviser');
  await a11y(TP, 'A CAS project');
  await TP.close();
  // her dad: how it's going, never what she wrote
  const PJ = await (await browser.newContext({ viewport: { width: 1200, height: 860 }, timezoneId: 'America/New_York' })).newPage();
  watch(PJ, 'parent (projects)');
  await (await import('./sweep.mjs')).signIn(PJ, web.url, 'dad@example.com');
  await PJ.getByRole('heading', { name: 'Anaya’s projects' }).waitFor();
  await PJ.getByText(/1 of 7 outcomes/).waitFor();
  assert.equal(await PJ.getByText(/fractions|Tutoring younger/).count(), 0, 'never what she wrote');
  await PJ.close();
  // a PYP unit of inquiry, and the programme of inquiry it shows on
  await A.goto(web.url + '#/learners/classes/' + k10.id + '/planner');
  await A.getByRole('button', { name: 'New unit' }).click();
  const pypForm = A.getByRole('dialog', { name: 'New unit' });
  await pypForm.getByLabel('Title').fill('How we share water');
  await pypForm.getByRole('button', { name: 'PYP unit of inquiry' }).click();
  await pypForm.getByLabel('Transdisciplinary theme').selectOption('planet');
  await pypForm.getByLabel('Central idea').fill('Our choices affect the water we share.');
  await pypForm.getByRole('button', { name: 'Responsibility' }).click();
  await pypForm.getByRole('button', { name: 'Caring', exact: true }).click();
  await pypForm.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Unit added').waitFor();
  await A.getByRole('button', { name: 'Programme of inquiry' }).click();
  await A.getByRole('heading', { name: 'Programme of inquiry' }).waitFor();
  await A.getByRole('link', { name: 'How we share water' }).waitFor();
  await shot(A, 'programme-of-inquiry');
  await a11y(A, 'The programme of inquiry');
  // a Learner Profile note from the class's People tab reaches Anaya
  await A.goto(web.url + '#/learners/classes/' + k10.id + '/people');
  await A.getByRole('button', { name: 'Learner Profile' }).click();
  const lpForm = A.getByRole('dialog', { name: 'Learner Profile' });
  await lpForm.getByRole('button', { name: /^Anaya/ }).click();
  await lpForm.getByRole('button', { name: 'Risk-takers' }).click();
  await lpForm.getByLabel('A word for them').fill('Tried the hardest question first');
  await lpForm.getByRole('button', { name: 'Note it' }).click();
  await A.getByText(/^Risk-takers: noted for Anaya/).waitFor();
  const lpTold = await srv.db.query(`select n.title from public.notifications n join public.profiles p on p.id = n.user_id where p.email = 'anaya@example.com' and n.kind = 'profile'`);
  assert.deepEqual(lpTold.rows.map((r) => r.title), ['Learner Profile: Risk-takers']);

  step('Gradebook depth: the teacher weights Year 10 maths (tests 60%, homework 40%), makes the investigation summative homework, gives Anaya a predicted grade and shares it; two tests on one day show as a clash on the assessment calendar, and the editor warns before a third; Anaya and her dad see the predicted grade');
  await A.goto(web.url + '#/learners/classes/' + k10.id + '/gradebook');
  await A.getByRole('button', { name: 'Set up', exact: true }).click();
  const gs = A.getByRole('dialog', { name: 'Set up the gradebook' });
  await gs.getByRole('button', { name: 'Start with tests 60% and homework 40%' }).click();
  await gs.getByText(/MYP class: its suggested grade comes from the levels/).waitFor(); // (maths is an MYP subject now)
  await gs.getByRole('button', { name: 'Summative work only' }).click();
  await shot(A, 'gradebook-setup');
  await a11y(A, 'Setting up a gradebook');
  await gs.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Gradebook set up').waitFor();
  const gbook = A.locator('table.gradebook');
  await gbook.getByRole('columnheader', { name: /Tests/ }).waitFor();
  // the investigation: homework (formative), so it doesn't count yet; made summative and put in Homework, it does
  await A.getByRole('button', { name: 'How Patterns investigation counts' }).click();
  const wg = A.getByRole('dialog', { name: 'Patterns investigation' });
  await wg.getByRole('button', { name: 'Summative', exact: true }).click();
  await wg.getByLabel('Category').selectOption({ label: 'Homework (40%)' });
  await wg.getByRole('button', { name: 'Save' }).click();
  await wg.waitFor({ state: 'detached' });
  const gbAnaya = gbook.locator('tr', { has: A.getByRole('rowheader', { name: 'Anaya' }) });
  await gbAnaya.locator('td.gb-sum', { hasText: '80%' }).first().waitFor(); // 8 out of 10, the only work that counts
  // her predicted grade, shared with her and her parents (the note stays with teachers)
  await A.getByRole('button', { name: 'Predicted grade for Anaya' }).click();
  const pd = A.getByRole('dialog', { name: 'Anaya: predicted grade' });
  await pd.getByLabel('Predicted grade').fill('6');
  await pd.getByLabel('Note for teachers').fill('Strong on patterns; more practice with algebraic proof.');
  await pd.getByRole('switch', { name: /Share it with Anaya/ }).click();
  await pd.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Saved, and shared with Anaya').waitFor();
  await gbAnaya.getByRole('button', { name: 'Predicted grade for Anaya' }).getByText('6').waitFor();
  await shot(A, 'gradebook-weighted');
  await a11y(A, 'A weighted gradebook');
  const told = await srv.db.query(`select p.email from public.notifications n join public.profiles p on p.id = n.user_id where n.kind = 'predicted' order by p.email`);
  assert.deepEqual(told.rows.map((r) => r.email), ['anaya@example.com', 'dad@example.com'], 'Anaya and her dad are told');
  // two tests on one day next week: a clash for everyone in the class
  const testDay = nyDay(8) + 'T12:00:00-05:00';
  for (const title of ['Unit test: sequences', 'Mental maths test']) {
    await tc.from('assignments').insert({ title, kind: 'test', subject_id: maths.id, class_id: k10.id, visibility: 'visible', due_at: testDay });
  }
  await A.goto(web.url + '#/timetable/assessments');
  await A.locator('.ac-item', { hasText: 'Unit test: sequences' }).waitFor();
  await A.locator('.ac-clash').first().waitFor();
  await shot(A, 'assessment-calendar');
  await a11y(A, 'The assessment calendar');
  // a third, planned for the same day: the editor warns before it's saved
  const third = (await tc.from('assignments').insert({ title: 'Quiz on circles', kind: 'test', subject_id: maths.id, class_id: k10.id, visibility: 'hidden' }).select().single()).data;
  await A.goto(web.url + '#/assignments/' + third.id);
  await A.getByLabel('Due', { exact: true }).fill(nyDay(8) + 'T09:00');
  await A.getByText(/A clash that day:/).waitFor();
  await A.getByText(/Unit test: sequences/).first().waitFor();
  await shot(A, 'editor-clash');
  await A.getByRole('button', { name: 'Save draft' }).click();
  await A.getByText('All changes saved').waitFor(); // (not a "Saved" pop-up: an earlier one can still be showing)
  // the centre's managers see every class's tests and exams
  await A.goto(web.url + '#/centre/assessments');
  await A.locator('.ac-item', { hasText: 'Quiz on circles' }).waitFor();
  // Anaya sees her predicted grade on My progress (never the note); her dad on Marks
  const AP = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true, timezoneId: 'America/New_York' })).newPage();
  watch(AP, 'learner (predicted grade)');
  await (await import('./sweep.mjs')).signIn(AP, web.url, 'anaya@example.com');
  await AP.goto(web.url + '#/progress');
  await AP.getByRole('heading', { name: 'Predicted grades' }).waitFor();
  await AP.locator('.predicted-grade', { hasText: '6' }).waitFor();
  assert.equal(await AP.getByText(/algebraic proof/).count(), 0, 'never the teacher’s note');
  await shot(AP, 'learner-predicted');
  await AP.close();
  const PG = await (await browser.newContext({ viewport: { width: 1200, height: 860 }, timezoneId: 'America/New_York' })).newPage();
  watch(PG, 'parent (predicted grade)');
  await (await import('./sweep.mjs')).signIn(PG, web.url, 'dad@example.com');
  await PG.goto(web.url + '#/marks');
  await PG.getByRole('heading', { name: 'Predicted grades' }).waitFor();
  await PG.locator('.predicted-grade', { hasText: '6' }).waitFor();
  await PG.close();

  step('Report polish: the manager gives reports the centre’s look (logo, colour, the head’s name) and sets up a proofread Term 2 report in a grid; a comment naming Zara is flagged and sent back, fixed and checked, then sent out; Anaya’s dad reads it and her transcript');
  await A.goto(web.url + '#/learners/terms');
  await A.getByRole('button', { name: 'How reports look' }).click();
  const be = A.getByRole('dialog', { name: 'How reports look' });
  const logoPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mNk+M/wn4GBgYGJAQoAAAD//wMAEggCBNkVhVcAAAAASUVORK5CYII=', 'base64');
  await be.getByLabel('Logo').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: logoPng });
  await be.locator('img.term-logo').waitFor();
  await be.getByRole('button', { name: 'Navy' }).click();
  await be.getByLabel('Address').fill('12 Hill Street');
  await be.getByLabel('The head’s name').fill('Ms Okafor');
  await be.getByLabel('Their title').fill('Head of centre');
  await shot(A, 'report-look');
  await a11y(A, 'How reports look');
  await be.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Saved. Every report and transcript from here looks like this.').waitFor();
  // a Term 2 report: a grid of grades, proofread before it goes out
  await A.getByRole('button', { name: 'New term report' }).click();
  const t2f = A.getByRole('dialog', { name: 'New term report' });
  await t2f.getByLabel('Name').fill('Term 2 report');
  await t2f.getByRole('button', { name: 'Grid: a table of grades, then comments' }).click();
  await t2f.getByRole('switch', { name: 'Proofread before it goes out' }).click();
  await t2f.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Term report set up. Each class’s teachers can write their part now.').waitFor();
  // Anaya's part names Zara (copied from someone else's?): the writing page flags it, and it's finished anyway
  await A.locator('.card', { hasText: 'Term 2 report' }).locator('.item', { hasText: 'Year 10 maths' }).getByRole('button', { name: 'Write' }).click();
  const a2 = A.locator('.term-entry').filter({ has: A.getByRole('heading', { name: 'Anaya' }) });
  for (const [k, n] of [['A: Knowing and understanding', '6'], ['B: Investigating patterns', '6'], ['C: Communicating', '5'], ['D: Applying mathematics in real-life contexts', '5']]) {
    await a2.getByLabel(k).selectOption(n);
  }
  await a2.getByLabel('Comment').fill('Zara explains her thinking clearly and checks her answers');
  await a2.getByText('Mentions Zara: is this the right learner?').waitFor();
  await a2.getByText('No full stop at the end').waitFor();
  await shot(A, 'term-writing-checks');
  await a2.getByRole('button', { name: 'Save and finish' }).click();
  await a2.getByText('Finished', { exact: true }).waitFor(); // (not the pop-up: an earlier one can still be showing)
  // the proofreader (the manager here) sends it back with a note
  await A.goto(web.url + '#/learners/terms');
  await A.locator('.card', { hasText: 'Term 2 report' }).getByRole('button', { name: /^Proofread/ }).click();
  await A.getByRole('heading', { name: 'Proofreading' }).waitFor();
  const pp = A.locator('.proof-part', { has: A.getByRole('heading', { name: 'Anaya' }) });
  await pp.getByText('Mentions Zara: is this the right learner?').waitFor();
  await shot(A, 'proofreading');
  await a11y(A, 'Proofreading');
  await pp.getByRole('button', { name: 'Send back', exact: true }).click();
  await pp.getByLabel('What should they change?').fill('It says Zara: is this Anaya’s comment?');
  await pp.getByRole('button', { name: 'Send it back' }).click();
  await A.getByText(/^Sent back to/).waitFor();
  // the teacher sees why, fixes it (and the small things), and finishes it again
  await A.goto(web.url + '#/learners/terms');
  await A.locator('.card', { hasText: 'Term 2 report' }).locator('.item', { hasText: 'Year 10 maths' }).getByRole('button', { name: 'Write' }).click();
  await a2.getByText('It says Zara: is this Anaya’s comment?').waitFor();
  await a2.getByLabel('Comment').fill('anaya explains her thinking clearly and checks her answers');
  await a2.getByRole('button', { name: 'Fix the small things' }).click();
  assert.equal(await a2.getByLabel('Comment').inputValue(), 'Anaya explains her thinking clearly and checks her answers.');
  await a2.getByRole('button', { name: 'Save and finish' }).click();
  await a2.getByText('Finished', { exact: true }).waitFor(); // (not the pop-up: an earlier one can still be showing)
  // checked, then sent out
  await A.goto(web.url + '#/learners/terms');
  await A.locator('.card', { hasText: 'Term 2 report' }).getByRole('button', { name: /^Proofread/ }).click();
  await pp.getByRole('button', { name: 'Looks good' }).click();
  await A.getByText(/is checked$/).waitFor();
  await A.goto(web.url + '#/learners/terms');
  await A.locator('.card', { hasText: 'Term 2 report' }).getByRole('button', { name: 'Overall comments and sending' }).click();
  await A.getByRole('button', { name: 'Send it out' }).click();
  await A.getByRole('dialog').getByRole('button', { name: 'Send it out' }).click();
  await A.getByText(/^Sent out to \d+ learners? and their parents/).waitFor();
  // her dad: the centre's look and the head's signature line, then every term together on her transcript
  const PB = await (await browser.newContext({ viewport: { width: 1200, height: 900 }, timezoneId: 'America/New_York' })).newPage();
  watch(PB, 'parent (report polish)');
  await (await import('./sweep.mjs')).signIn(PB, web.url, 'dad@example.com');
  await PB.goto(web.url + '#/marks');
  await PB.getByRole('link', { name: /Term 2 report/ }).click();
  await PB.locator('.term-card img.term-logo').waitFor();
  await PB.getByText('Ms Okafor').waitFor();
  await PB.getByText('Anaya explains her thinking clearly and checks her answers.').waitFor();
  await shot(PB, 'report-branded');
  await a11y(PB, 'A report with the centre’s look');
  await PB.goto(web.url + '#/marks');
  await PB.getByRole('link', { name: /Their transcript/ }).click();
  await PB.getByRole('heading', { name: 'Transcript' }).waitFor();
  await PB.getByRole('columnheader', { name: /Term 1 report/ }).waitFor();
  await PB.getByRole('columnheader', { name: /Term 2 report/ }).waitFor();
  await shot(PB, 'transcript');
  await a11y(PB, 'A transcript');
  await PB.close();

  step('School office basics: the manager makes Tom head of Anaya’s year and Year 10 maths a homeroom; her dad says she’ll be away this morning, so the morning register starts her as excused and nobody tells him she’s missing; the office accepts it, keeps her details, and her dad adds to them');
  await srv.db.query(`update public.profiles set grade = 9 where email = 'anaya@example.com' and grade is null`);
  const anayaGrade = (await srv.db.query(`select grade from public.profiles where email = 'anaya@example.com'`)).rows[0].grade;
  const gradeName = `Grade ${anayaGrade} (Year ${anayaGrade + 1})`;
  await A.goto(web.url + '#/settings?s=org');
  await A.locator('#set-org .item', { hasText: 'Tom Phiri' }).getByRole('button', { name: 'Tom Phiri’s role' }).click();
  const roleBox = A.getByRole('dialog', { name: 'Tom Phiri’s role' });
  await roleBox.getByRole('button', { name: gradeName }).click();
  await shot(A, 'staff-role');
  await a11y(A, 'A staff member’s role');
  await roleBox.getByRole('button', { name: 'Save' }).click();
  await A.locator('#set-org .item', { hasText: 'Tom Phiri' }).getByText(`Head of ${gradeName}`).waitFor();
  // Year 10 maths takes the daily register now
  await nav(A, 'Office').click();
  await A.getByRole('heading', { name: 'Office' }).waitFor();
  await A.getByRole('button', { name: 'Homerooms' }).click();
  await A.getByRole('switch', { name: 'Year 10 maths', exact: true }).click();
  await A.getByText('Year 10 maths takes the daily register now').waitFor();
  // her dad: she has a temperature, so she'll be in later
  const PO = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true, timezoneId: 'America/New_York' })).newPage();
  watch(PO, 'parent (absence)');
  await (await import('./sweep.mjs')).signIn(PO, web.url, 'dad@example.com');
  await PO.getByRole('button', { name: 'Tell them Anaya will be away' }).click();
  const away = PO.getByRole('dialog', { name: 'Anaya will be away' });
  await away.getByRole('button', { name: 'The morning' }).click();
  await away.getByLabel('Why').selectOption('ill');
  await away.getByLabel('Anything they should know').fill('A temperature this morning');
  await shot(PO, 'report-absence');
  await a11y(PO, 'Telling them she’ll be away');
  await away.getByRole('button', { name: 'Send' }).click();
  await PO.locator('.absence-item', { hasText: 'A temperature this morning' }).getByText('Waiting').waitFor();
  const centreName = (await srv.db.query(`select o.name from public.organisations o join public.org_members m on m.org_id = o.id join public.profiles p on p.id = m.user_id where p.email = 'aaryan@example.com'`)).rows[0].name;
  const dadAbsent = async () => (await srv.db.query(`select count(*)::int n from public.notifications n join public.profiles p on p.id = n.user_id where p.email = 'dad@example.com' and n.kind = 'absence'`)).rows[0].n;
  const toldBefore = await dadAbsent();
  // the morning register: Anaya starts as excused, with what her dad said
  await nav(A, 'Home').click();
  await A.getByRole('heading', { name: 'Homeroom registers' }).waitFor();
  await A.locator('.card', { hasText: 'Homeroom registers' }).getByRole('button', { name: /^Morning register/ }).click();
  await A.getByRole('heading', { name: 'Year 10 maths' }).waitFor();
  const hrAnaya = A.locator('.reg-row', { hasText: 'Anaya' });
  await hrAnaya.getByText('Dad: Ill (the morning)').waitFor();
  assert.equal(await hrAnaya.getByRole('button', { name: 'Excused' }).getAttribute('aria-pressed'), 'true');
  await A.getByRole('button', { name: 'Everyone else is here' }).click();
  await shot(A, 'homeroom-register');
  await a11y(A, 'A homeroom register');
  await A.getByRole('button', { name: 'Save the register' }).click();
  await A.getByRole('button', { name: 'Save changes' }).waitFor();
  assert.equal(await dadAbsent(), toldBefore, 'he told them about this morning, so nobody tells him');
  // the office's day, then the absence: accepted, and her dad hears
  await nav(A, 'Office').click();
  await A.getByRole('heading', { name: 'Not in' }).waitFor();
  await A.locator('.card', { hasText: 'Families told us about today' }).getByText('A temperature this morning').waitFor();
  await shot(A, 'office-today');
  await a11y(A, 'The office’s day');
  await A.getByRole('button', { name: 'Absences' }).click();
  await A.getByRole('button', { name: /^Accept Anaya/ }).click();
  const decide = A.getByRole('dialog');
  await decide.getByLabel('A reply (if you like)').fill('Get well soon, Anaya.');
  await decide.getByRole('button', { name: 'Accept', exact: true }).click();
  await A.locator('.absence-item', { hasText: 'A temperature this morning' }).getByText('Accepted').waitFor();
  const replied = await srv.db.query(`select n.title from public.notifications n join public.profiles p on p.id = n.user_id where p.email = 'dad@example.com' and n.kind = 'absence_reply'`);
  assert.equal(replied.rows.length, 1);
  // her details: the office adds an allergy and a contact; teachers see what they need to know
  await A.getByRole('button', { name: 'Students' }).click();
  await A.getByRole('link', { name: /Anaya/ }).first().click();
  await A.getByRole('button', { name: 'Change details' }).click();
  const det = A.getByRole('dialog');
  await det.getByLabel('Allergies').fill('Peanuts');
  await det.getByRole('button', { name: 'Add a contact' }).click();
  await det.getByRole('group', { name: 'Contact 1' }).getByLabel('Name').fill('Dad');
  await det.getByRole('group', { name: 'Contact 1' }).getByLabel('Phone').fill('+1 555 0100');
  await det.getByLabel('Office note').fill('Spare inhaler in the office');
  await shot(A, 'student-details');
  await a11y(A, 'A learner’s details');
  await det.getByRole('button', { name: 'Save' }).click();
  await A.getByText('Spare inhaler in the office').waitFor();
  await shot(A, 'student-page');
  await a11y(A, 'A student’s page');
  // her dad checks them and adds how she gets home; the office never shows him its own note
  await PO.reload();
  await PO.getByRole('heading', { name: 'Anaya’s details' }).waitFor();
  await PO.locator('.card', { hasText: 'Anaya’s details' }).getByText('Peanuts').waitFor();
  assert.equal(await PO.getByText('Spare inhaler in the office').count(), 0);
  await PO.locator('.rec-place', { hasText: centreName }).getByRole('button', { name: 'Check and update' }).click();
  await PO.getByRole('dialog').getByLabel('Going home').fill('Collected by her dad');
  await PO.getByRole('dialog').getByRole('button', { name: 'Send' }).click();
  await PO.locator('.card', { hasText: 'Anaya’s details' }).getByText('Collected by her dad').waitFor();
  await shot(PO, 'parent-details');
  await PO.close();
  const heard = await srv.db.query(`select n.body from public.notifications n join public.profiles p on p.id = n.user_id where p.email = 'aaryan@example.com' and n.kind = 'record'`);
  assert.deepEqual(heard.rows.map((r) => r.body), ['Changed: going home.']);
  // Tom, head of her year, finds Office in his menu with his year in it
  const TO = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(TO, 'head of year');
  await (await import('./sweep.mjs')).signIn(TO, web.url, 'tom@example.com');
  await nav(TO, 'Office').click();
  await TO.getByRole('button', { name: 'Students' }).click();
  await TO.getByRole('link', { name: /Anaya/ }).first().waitFor();
  await TO.close();

  step('Parents, more: her dad writes to Tom and Tom answers (the email never has the words); the manager sets up parents’ meetings and opens them; her dad books a time with Tom; Anaya puts a poster in her portfolio, Tom comments, and her dad sees the poster but never the comment');
  const signInAs = async (page, email) => (await import('./sweep.mjs')).signIn(page, web.url, email);
  const PM = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true, timezoneId: 'America/New_York' })).newPage();
  watch(PM, 'parent (messages)');
  await signInAs(PM, 'dad@example.com');
  await PM.goto(web.url + '#/messages');
  await PM.getByRole('heading', { name: 'Messages', level: 1 }).waitFor();
  await PM.getByRole('button', { name: 'New message' }).click();
  const nm = PM.getByRole('dialog', { name: 'New message' });
  await nm.getByRole('radio', { name: /Tom Phiri/ }).check();
  await nm.getByLabel('Message').fill('Is Anaya keeping up in chemistry club?');
  await shot(PM, 'family-new-message');
  await a11y(PM, 'Writing to a teacher');
  await nm.getByRole('button', { name: 'Send' }).click();
  await PM.locator('.bubble.mine', { hasText: 'keeping up in chemistry club' }).waitFor();
  const tomTold = await srv.db.query(`select n.title, n.body from public.notifications n join public.profiles p on p.id = n.user_id where p.email = 'tom@example.com' and n.kind = 'family_message'`);
  assert.equal(tomTold.rows.length, 1);
  assert.ok(!/chemistry/.test(tomTold.rows[0].title + tomTold.rows[0].body), 'what he wrote stays in StudyBridge');
  // Tom answers from Messages → Families
  const TM = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(TM, 'teacher (families)');
  await signInAs(TM, 'tom@example.com');
  await nav(TM, 'Messages').click();
  await TM.getByRole('button', { name: /^Families/ }).click();
  await TM.locator('.people button', { hasText: 'Dad' }).click();
  await TM.locator('.bubble', { hasText: 'keeping up in chemistry club' }).waitFor();
  await TM.getByLabel('Message', { exact: true }).fill('Yes, she’s doing really well. She led the experiment on Tuesday.');
  await TM.getByRole('button', { name: 'Send', exact: true }).click();
  await TM.locator('.bubble.mine', { hasText: 'led the experiment' }).waitFor();
  await shot(TM, 'family-thread-teacher');
  await a11y(TM, 'A conversation with a parent');
  await PM.reload();
  await PM.locator('.bubble', { hasText: 'led the experiment' }).waitFor();
  await shot(PM, 'family-thread-parent');
  await a11y(PM, 'A parent’s conversation');
  const dadMail = await srv.db.query(`select body from public.outgoing_emails where to_addr = 'dad@example.com' and subject like 'Tom Phiri sent you a message%'`);
  assert.equal(dadMail.rows.length, 1);
  assert.ok(!/experiment/.test(dadMail.rows[0].body));
  // the manager sets up parents' meetings for everyone at the centre, and opens them
  await nav(A, 'Timetable').click();
  await A.getByRole('button', { name: 'Parents’ meetings' }).click();
  await A.getByRole('button', { name: 'Set up meetings' }).click();
  const meetSetup = A.getByRole('dialog', { name: 'Set up parents’ meetings' });
  await meetSetup.getByLabel('Name', { exact: true }).fill('Term 1 parents’ evening');
  await meetSetup.getByRole('button', { name: 'The family chooses' }).click();
  await shot(A, 'meetings-setup');
  await a11y(A, 'Setting up parents’ meetings');
  await meetSetup.getByRole('button', { name: 'Set up', exact: true }).click();
  await A.getByRole('heading', { name: 'Term 1 parents’ evening' }).waitFor();
  await A.getByRole('button', { name: 'Open for booking' }).click();
  await A.getByRole('button', { name: 'Close booking' }).waitFor();
  await shot(A, 'meetings-page');
  await a11y(A, 'A set of parents’ meetings');
  // her dad books a time with Tom, in person
  await PM.goto(web.url + '#/coming');
  await PM.getByRole('button', { name: 'Book times' }).first().click();
  await PM.getByRole('heading', { name: 'Term 1 parents’ evening' }).waitFor();
  await PM.getByRole('group', { name: 'Times with Tom Phiri' }).getByRole('button').first().click();
  await PM.locator('.meet-pick', { hasText: 'Tom Phiri' }).getByText(/^Your time/).waitFor();
  await shot(PM, 'meetings-book');
  await a11y(PM, 'Booking parents’ meetings');
  await PM.goto(web.url + '#/coming');
  await PM.locator('.card', { hasText: 'Parents’ meetings' }).getByText('Tom Phiri').first().waitFor();
  // Tom sees it on his schedule
  await nav(TM, 'Timetable').click();
  await TM.getByRole('button', { name: 'Parents’ meetings' }).click();
  await TM.getByRole('button', { name: /Term 1 parents’ evening/ }).click();
  await TM.locator('.meet-booking', { hasText: 'Anaya' }).waitFor();
  await shot(TM, 'meetings-teacher');
  // Anaya's portfolio: a poster, shown to her teachers at the centre
  const folioPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mNk+M/wn4GBgYGJAQoAAAD//wMAEggCBNkVhVcAAAAASUVORK5CYII=', 'base64');
  const AF = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(AF, 'learner (portfolio)');
  await signInAs(AF, 'anaya@example.com');
  await nav(AF, 'Portfolio').click();
  await AF.getByRole('heading', { name: 'My portfolio' }).waitFor();
  await AF.getByRole('button', { name: 'Add a piece' }).click();
  const folioEd = AF.getByRole('dialog', { name: 'Add to my portfolio' });
  await folioEd.getByLabel('Title').fill('My chemistry poster');
  await folioEd.getByLabel('About it').fill('How we split water into hydrogen and oxygen.');
  await folioEd.getByLabel('Add pictures or files').setInputFiles({ name: 'poster.png', mimeType: 'image/png', buffer: folioPng });
  await folioEd.getByText('poster.png').waitFor();
  await shot(AF, 'portfolio-add');
  await a11y(AF, 'Adding to a portfolio');
  await folioEd.getByRole('button', { name: 'Add', exact: true }).click();
  await AF.locator('.folio-card', { hasText: 'My chemistry poster' }).waitFor();
  await shot(AF, 'portfolio');
  await a11y(AF, 'A learner’s portfolio');
  // Tom comments on it from her page
  const anayaPid = (await srv.db.query(`select id from public.profiles where email = 'anaya@example.com'`)).rows[0].id;
  await TM.goto(web.url + `#/learners/${anayaPid}/portfolio`);
  await TM.getByRole('button', { name: 'Open My chemistry poster' }).click();
  const folioTom = TM.getByRole('dialog', { name: 'My chemistry poster' });
  await folioTom.locator('.stream-pic img').waitFor();
  await folioTom.getByLabel('Comment', { exact: true }).fill('Brilliant poster, Anaya!');
  await folioTom.getByRole('button', { name: 'Send comment' }).click();
  await folioTom.locator('.folio-comment', { hasText: 'Brilliant poster' }).waitFor();
  await shot(TM, 'portfolio-teacher');
  await a11y(TM, 'A piece in a learner’s portfolio');
  await AF.reload();
  await AF.getByRole('button', { name: 'Open My chemistry poster' }).click();
  await AF.getByRole('dialog', { name: 'My chemistry poster' }).locator('.folio-comment', { hasText: 'Brilliant poster' }).waitFor();
  // her dad sees the poster (its picture too), never the comment
  await PM.goto(web.url + '#/portfolio');
  await PM.getByRole('button', { name: 'Open My chemistry poster' }).click();
  const dv = PM.getByRole('dialog', { name: 'My chemistry poster' });
  await dv.getByText('How we split water').waitFor();
  await dv.locator('.stream-pic img').waitFor();
  assert.equal(await PM.getByText('Brilliant poster').count(), 0, 'comments stay between Anaya and her teachers');
  await shot(PM, 'portfolio-parent');
  await a11y(PM, 'A child’s portfolio piece');
  await PM.close();
  await TM.close();
  await AF.close();

  step('Classroom gaps: the teacher writes fill-in-the-blanks, matching, ordering, a written and a recorded question, adds a Google Doc as a copy for each learner and switches on peer review; Anaya answers and records her voice; marking shows similar answers and takes recorded feedback; classmates review each other and the teacher passes it on');
  // a second browser with a pretend microphone and camera, for recordings
  mediaBrowser = await chromium.launch({
    executablePath: process.env.CHROMIUM || (existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const signInMedia = async (page, email) => (await import('./sweep.mjs')).signIn(page, web.url, email);
  // Google Drive is set up (public ids only). Google's sign-in, its picker and Drive itself are stand-ins here.
  await srv.db.query(`update public.app_config set drive_google = $1 where id = 1`, [{ client_id: 'test.apps.googleusercontent.com', api_key: 'AIzaTESTKEY', app_id: '1234567' }]);
  const driveCalls = [];
  const fakeGoogle = async (page) => {
    await page.route('https://accounts.google.com/gsi/client', (r) =>
      r.fulfill({ contentType: 'text/javascript', body: `window.google = window.google || {}; google.accounts = { oauth2: { initTokenClient: (c) => ({ requestAccessToken: () => setTimeout(() => c.callback({ access_token: 'test-token', expires_in: 3600 }), 20) }) } };` }),
    );
    await page.route('https://apis.google.com/js/api.js', (r) =>
      r.fulfill({
        contentType: 'text/javascript',
        body: `window.gapi = { load: (n, cb) => cb() }; window.google = window.google || {};
          class B { addView() { return this; } setOAuthToken() { return this; } setDeveloperKey() { return this; } setAppId() { return this; } enableFeature() { return this; } setTitle() { return this; }
            setCallback(cb) { this.cb = cb; return this; }
            build() { const cb = this.cb; return { setVisible: () => setTimeout(() => cb({ action: 'picked', docs: [{ id: 'doc123', name: 'Essay template', url: 'https://docs.google.com/document/d/doc123/edit', mimeType: 'application/vnd.google-apps.document' }] }), 20) }; } }
          class V { setIncludeFolders() { return this; } setSelectFolderEnabled() { return this; } }
          google.picker = { PickerBuilder: B, DocsView: V, ViewId: { DOCS: 'all' }, Feature: { MULTISELECT_ENABLED: 'multi' }, Response: { ACTION: 'action', DOCUMENTS: 'docs' }, Action: { PICKED: 'picked', CANCEL: 'cancel' }, Document: { ID: 'id', NAME: 'name', URL: 'url', MIME_TYPE: 'mimeType' } };`,
      }),
    );
    let copies = 0;
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS' };
    await page.route('https://www.googleapis.com/drive/v3/**', async (r) => {
      const req = r.request();
      const m = req.method();
      if (m === 'OPTIONS') return r.fulfill({ status: 204, headers: cors });
      const path = new URL(req.url()).pathname.replace('/drive/v3/', '');
      driveCalls.push(`${m} ${path}`);
      const json = (o) => r.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(o) });
      // signed in with the centre's own Google account (a school with email domains needs it)
      if (path === 'about') return json({ user: { emailAddress: 'aaryan@brightminds.test' } });
      if (m === 'POST' && path.endsWith('/copy')) {
        copies++;
        return json({ id: `copy${copies}`, name: JSON.parse(req.postData() || '{}').name, webViewLink: `https://docs.google.com/document/d/copy${copies}/edit` });
      }
      if (m === 'POST' && path.endsWith('/permissions')) return json({ id: `perm-${path.split('/')[1]}` });
      if (m === 'PATCH') return json({});
      return json({ webViewLink: `https://docs.google.com/document/d/${path.split('/')[1]}/edit?usp=sharing` });
    });
  };
  const MA = await (await mediaBrowser.newContext({ viewport: { width: 1400, height: 900 }, timezoneId: 'America/New_York' })).newPage();
  watch(MA, 'teacher (classroom gaps)');
  mediaPage = MA;
  await fakeGoogle(MA);
  await signInMedia(MA, 'aaryan@example.com');
  const k10c = (await tc.from('classes').select('id').eq('name', 'Year 10 maths').single()).data;
  const cw = (await tc.from('assignments').insert({ title: 'Persuasive writing', kind: 'homework', class_id: k10c.id, visibility: 'hidden', release_mode: 'manual' }).select().single()).data;
  await MA.goto(web.url + '#/assignments/' + cw.id);
  await MA.getByRole('button', { name: /^Fill in the blanks/ }).click();
  await MA.getByLabel('Text with blanks').fill('The capital of France is [[Paris]] and water boils at [[100]] °C. A noun is a [[thing|doing word|describing word]].');
  await MA.getByRole('button', { name: /^Matching/ }).click();
  await MA.getByLabel('Question 2', { exact: true }).fill('Match each animal to its group.');
  for (const [i, [item, m]] of [['Lion', 'Mammal'], ['Shark', 'Fish'], ['Whale', 'Mammal']].entries()) {
    await MA.getByLabel(`Item ${i + 1}`, { exact: true }).fill(item);
    await MA.getByLabel(`Match for item ${i + 1}`, { exact: true }).fill(m);
  }
  await MA.getByRole('button', { name: /^Put in order/ }).click();
  await MA.getByLabel('Question 3', { exact: true }).fill('Put these in order, smallest first.');
  for (const [i, x] of ['ant', 'cat', 'horse'].entries()) await MA.getByLabel(`Line ${i + 1}`, { exact: true }).fill(x);
  await MA.getByRole('button', { name: /^Written answer/ }).click();
  await MA.getByLabel('Question 4', { exact: true }).fill('Should school start later? Explain your view.');
  await MA.getByRole('button', { name: /^Record an answer/ }).click();
  await MA.getByLabel('Question 5', { exact: true }).fill('Read your first sentence aloud.');
  // a Google Doc, a copy for each learner (sharing by link happens straight away; the copies once it's posted)
  await MA.getByRole('button', { name: 'Add from Google Drive' }).click();
  await MA.locator('.link-row', { hasText: 'Essay template' }).waitFor();
  await MA.getByLabel('Who gets Essay template').selectOption('copy');
  // peer review: one review each, given out by the teacher
  await MA.getByRole('switch', { name: 'Classmates review each other’s work' }).click();
  await MA.getByLabel('Reviews each').selectOption('1');
  await MA.getByLabel('Reviews start').selectOption('hand');
  await shot(MA, 'editor-new-question-types');
  await a11y(MA, 'Writing new kinds of question');
  await MA.getByRole('button', { name: 'Post', exact: true }).click();
  await MA.getByRole('heading', { name: 'Assignments', level: 1 }).waitFor();
  const cwQs = (await tc.from('questions').select('id,type,prompt_md,options,position').eq('assignment_id', cw.id).order('position')).data;
  assert.deepEqual(cwQs.map((q) => q.type), ['cloze', 'match', 'order', 'short', 'record']);
  assert.ok(!/Paris/.test(cwQs[0].prompt_md) && /\[\[1\]\]/.test(cwQs[0].prompt_md), 'the answers stay out of what learners read');
  // the copies: one for everyone in Year 10 maths (Anaya, Zara and the school's learners), from the teacher's browser
  await MA.goto(web.url + '#/assignments/' + cw.id);
  await MA.getByRole('button', { name: 'Share with learners' }).click();
  const shareDlg = MA.getByRole('dialog', { name: 'Copies for each learner' });
  const makeBtn = shareDlg.getByRole('button', { name: /^Make \d+ cop/ });
  await makeBtn.waitFor();
  const nCopies = Number((await makeBtn.innerText()).match(/\d+/)[0]);
  assert.ok(nCopies >= 2, `copies for ${nCopies}`);
  await makeBtn.click();
  await shareDlg.getByText('Has a copy').nth(nCopies - 1).waitFor();
  await shot(MA, 'drive-copies');
  await a11y(MA, 'Making each learner’s copy');
  await shareDlg.locator('.foot').getByRole('button', { name: 'Close' }).click();
  assert.equal(driveCalls.filter((c) => c.endsWith('/copy')).length, nCopies);
  // Anaya: her own copy, then the new kinds of question, and a recording of her voice
  const ML = await (await mediaBrowser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(ML, 'learner (classroom gaps)');
  await signInMedia(ML, 'anaya@example.com');
  await ML.goto(web.url + '#/work/' + cw.id);
  await ML.getByRole('link', { name: /Your copy: Essay template/ }).waitFor();
  await ML.getByRole('button', { name: 'Start', exact: true }).click();
  await ML.getByLabel('Blank 1', { exact: true }).fill('paris');
  await ML.getByLabel('Blank 2', { exact: true }).fill('100');
  await ML.getByLabel('Blank 3', { exact: true }).selectOption({ label: 'thing' });
  await ML.getByLabel('Match for Lion').selectOption({ label: 'Mammal' });
  await ML.getByLabel('Match for Shark').selectOption({ label: 'Fish' });
  await ML.getByLabel('Match for Whale').selectOption({ label: 'Fish' }); // one wrong
  const orderQ = ML.locator('.qcard').filter({ hasText: 'Put these in order' });
  for (const [i, x] of ['ant', 'cat', 'horse'].entries()) {
    let pos = (await orderQ.locator('.order-row').allInnerTexts()).findIndex((t) => t.includes(x));
    while (pos > i) {
      await orderQ.getByRole('button', { name: `Move “${x}” up` }).click();
      pos--;
    }
  }
  if (await orderQ.getByRole('button', { name: 'This order is my answer' }).count()) await orderQ.getByRole('button', { name: 'This order is my answer' }).click();
  const essay6 = 'I think school should start later because teenagers need more sleep and their body clocks shift later in the evening so a later start would help them concentrate learn more and feel healthier during the long school day ahead of them every week';
  await ML.getByLabel('Your answer').fill(essay6);
  await shot(ML, 'attempt-new-question-types');
  await a11y(ML, 'Answering new kinds of question');
  await ML.getByRole('button', { name: 'Record voice' }).click();
  const recDlg = ML.getByRole('dialog', { name: 'Record voice' });
  await recDlg.getByRole('button', { name: 'Start recording' }).click();
  await recDlg.getByText(/^Recording 0:0[1-9]/).waitFor();
  await recDlg.getByRole('button', { name: 'Stop' }).click();
  await recDlg.getByRole('button', { name: 'Use this recording' }).click();
  await ML.locator('.qcard', { hasText: 'Read your first sentence aloud' }).locator('.rec-row audio').waitFor();
  await ML.getByRole('button', { name: 'Hand in', exact: true }).first().click();
  await ML.getByRole('dialog', { name: 'Hand in now?' }).getByRole('button', { name: 'Hand in' }).click();
  await ML.getByText('Handed in. Well done!').waitFor();
  const anayaCw = (await lc.from('attempts').select('id').eq('assignment_id', cw.id)).data?.[0]?.id || (await srv.db.query(`select t.id from public.attempts t join public.profiles p on p.id = t.learner_id where t.assignment_id = $1 and p.email = 'anaya@example.com'`, [cw.id])).rows[0].id;
  const autoMarks = (await srv.db.query(`select q.type, r.auto_marks::float m from public.responses r join public.questions q on q.id = r.question_id where r.attempt_id = $1`, [anayaCw])).rows;
  assert.deepEqual(Object.fromEntries(autoMarks.filter((x) => x.m != null).map((x) => [x.type, x.m])), { cloze: 2, match: 2, order: 2 }, 'marked part by part');
  // Zara hands in almost the same essay
  const zc = createClient(srv.url, srv.anonKey, { auth: { persistSession: false } });
  await zc.auth.signInWithPassword({ email: 'zara@example.com', password: 'secret123' });
  const zt = (await zc.rpc('start_attempt', { p_assignment: cw.id, p_client: 'browser' })).data;
  await zc.rpc('save_response', { p_attempt: zt.id, p_question: cwQs[3].id, p_answer: { text: essay6.replace('I think', 'In my view') } });
  await zc.rpc('submit_attempt', { p_attempt: zt.id });
  // marking: similar answers under her essay, and recorded feedback
  await MA.goto(web.url + '#/marking/' + anayaCw);
  const simLine = MA.locator('.sim-line', { hasText: 'Zara’s answer' });
  await simLine.waitFor();
  await simLine.getByRole('button', { name: 'Compare' }).click();
  const cmp = MA.getByRole('dialog', { name: 'Similar answers' });
  await cmp.locator('.sim-text mark').first().waitFor();
  await shot(MA, 'similar-answers');
  await a11y(MA, 'Similar answers');
  await cmp.getByRole('button', { name: 'Close' }).click();
  await MA.locator('.mark-total').getByRole('button', { name: 'Record voice' }).click();
  const fbDlg = MA.getByRole('dialog', { name: 'Record voice' });
  await fbDlg.getByRole('button', { name: 'Start recording' }).click();
  await fbDlg.getByText(/^Recording 0:0[1-9]/).waitFor();
  await fbDlg.getByRole('button', { name: 'Stop' }).click();
  await fbDlg.getByRole('button', { name: 'Use this recording' }).click();
  await MA.locator('.mark-total .rec-row audio').waitFor();
  await MA.getByLabel('Mark for question 4', { exact: true }).fill('1');
  await MA.getByLabel('Mark for question 5', { exact: true }).fill('4');
  await shot(MA, 'marking-recorded-feedback');
  await MA.getByRole('button', { name: 'Return marks' }).click();
  await MA.waitForFunction((zid) => location.hash.includes(zid), zt.id); // on to Zara's, the next to mark
  await ML.goto(web.url + '#/results/' + anayaCw);
  await ML.locator('.feedback .rec-row audio').waitFor();
  await shot(ML, 'results-recorded-feedback');
  // once handed in, the copies stop changing (they can still comment)
  await MA.goto(web.url + '#/marking?a=' + cw.id);
  await MA.getByRole('button', { name: /^Stop 2 handed-in copies changing/ }).click();
  await MA.getByRole('button', { name: /^Stop .* handed-in cop/ }).waitFor({ state: 'detached' });
  assert.equal(driveCalls.filter((c) => c.startsWith('PATCH')).length, 2);
  // peer review: the teacher gives them out, Anaya reviews Zara's essay (no names), the teacher passes it on
  await MA.goto(web.url + '#/peer/' + cw.id);
  await MA.getByRole('button', { name: 'Give out reviews now' }).click();
  await MA.locator('table tbody tr').nth(1).waitFor();
  await ML.goto(web.url + '#/work');
  await ML.getByRole('button', { name: /Review a classmate’s work: Persuasive writing/ }).click();
  await ML.getByText('A classmate’s work (no names)').waitFor();
  assert.equal(await ML.getByText('Zara').count(), 0, 'no names');
  await ML.getByLabel('Your comment on question 4').fill('Your reasons are clear and the opening is strong.');
  await ML.getByLabel('What went well?').fill('Good reasons about sleep.');
  await ML.getByLabel('One thing that would make it better').fill('Add a fact or a source.');
  await shot(ML, 'peer-review-write');
  await a11y(ML, 'Writing a peer review');
  await ML.getByRole('button', { name: 'Send my review' }).click();
  await ML.getByRole('dialog', { name: 'Send your review?' }).getByRole('button', { name: 'Send it' }).click();
  await ML.getByRole('heading', { name: 'My work', level: 1 }).waitFor();
  await MA.reload();
  await MA.getByRole('heading', { name: 'To check (1)' }).waitFor();
  await shot(MA, 'peer-review-check');
  await a11y(MA, 'Checking peer reviews');
  await MA.getByRole('button', { name: 'Pass it on' }).click();
  await MA.getByRole('heading', { name: 'To check (0)' }).waitFor();
  const zr = (await zc.rpc('peer_received', { p_attempt: zt.id })).data;
  assert.deepEqual([zr.reviews.length, zr.reviews[0].by, zr.reviews[0].answers[1]], [1, null, 'Add a fact or a source.']);
  await MA.close();
  await ML.close();
  await mediaBrowser.close();
  mediaBrowser = null;
  // the rest of the run (and the button sweep) has no Google Drive: its stand-ins live only in that browser
  await srv.db.query(`update public.app_config set drive_google = null where id = 1`);

  step('Canvas gaps: the teacher sets Year 10 maths out in steps; Anaya sees the next one locked until she hands in the first, and the teacher opens it early for Zara; results by question; group work counts for the group; the class is copied for next year and the office moves everyone up a year (then undoes it)');
  const cgClass = (await tc.from('classes').select('id').eq('name', 'Year 10 maths').single()).data;
  const [cgTRatio, cgTSeq] = (await tc.from('topics').insert([{ subject_id: maths.id, name: 'Ratio', position: 90 }, { subject_id: maths.id, name: 'Sequences', position: 91 }]).select()).data.sort((x, y) => x.position - y.position);
  const cgWork = async (title, topic) => {
    const w = (await tc.from('assignments').insert({ title, kind: 'homework', subject_id: maths.id, topic_id: topic, class_id: cgClass.id, visibility: 'visible', release_mode: 'on_submit' }).select().single()).data;
    const q = (await tc.from('questions').insert({ assignment_id: w.id, type: 'numeric', prompt_md: 'Share 12 in the ratio 1 : 2. How big is the smaller part?', marks: 1 }).select().single()).data;
    await tc.from('question_keys').insert({ question_id: q.id, answer: { value: '4', tolerance: '0' } });
    return { ...w, q: q.id };
  };
  const cgRatio = await cgWork('Ratio warm-up', cgTRatio.id);
  const cgSeq = await cgWork('Sequences check', cgTSeq.id);
  await A.goto(web.url + '#/learners/classes/' + cgClass.id + '/classwork');
  await A.getByRole('button', { name: 'Set out in steps' }).click();
  const cgSteps = A.getByRole('dialog', { name: 'Steps' });
  await cgSteps.getByLabel('Add a topic as the next step').selectOption({ label: 'Ratio (1 thing set)' });
  await cgSteps.getByLabel('Add a topic as the next step').selectOption({ label: 'Sequences (1 thing set)' });
  await cgSteps.getByLabel('How Sequences opens').selectOption('handed_in');
  await shot(A, 'steps-editor');
  await a11y(A, 'Setting out steps');
  await cgSteps.getByRole('button', { name: 'Save steps' }).click();
  await A.getByText('Opens once they’ve handed in everything in the step before').waitFor();
  await A.getByRole('heading', { name: 'Step 2: Sequences' }).waitFor();
  // Anaya: Sequences shows, but can't be started until Ratio is handed in
  const CW = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(CW, 'learner (steps)');
  await (await import('./sweep.mjs')).signIn(CW, web.url, 'anaya@example.com');
  await CW.goto(web.url + '#/work');
  await CW.locator('.work-card', { hasText: 'Sequences check' }).getByText('Opens when you finish “Ratio”').waitFor();
  await shot(CW, 'work-step-locked');
  await CW.goto(web.url + '#/work/' + cgSeq.id);
  await CW.getByText(/Opens when you finish “Ratio” first/).waitFor();
  assert.equal(await CW.getByRole('button', { name: 'Start', exact: true }).count(), 0, 'no Start while its step is shut');
  await CW.goto(web.url + '#/classes/' + cgClass.id);
  await CW.getByRole('heading', { name: 'Steps' }).waitFor();
  await shot(CW, 'class-steps-learner');
  await a11y(CW, 'A class’s steps');
  const cgTry = (await lc.rpc('start_attempt', { p_assignment: cgRatio.id, p_client: 'browser' })).data;
  await lc.rpc('save_response', { p_attempt: cgTry.id, p_question: cgRatio.q, p_answer: { value: '4' } });
  await lc.rpc('submit_attempt', { p_attempt: cgTry.id });
  await CW.goto(web.url + '#/work/' + cgSeq.id);
  await CW.getByRole('button', { name: 'Start', exact: true }).waitFor();
  // the teacher opens Sequences early for Zara, from Where everyone is
  await A.reload();
  await A.getByRole('button', { name: 'Where everyone is' }).click();
  await A.getByRole('button', { name: 'Open Sequences early for Zara' }).click();
  await A.getByText('“Sequences” is open for Zara').waitFor();
  await shot(A, 'steps-progress');
  const cgZs = (await zc.rpc('my_steps')).data.find((c) => c.class_id === cgClass.id);
  assert.equal(cgZs.steps.find((s) => s.title === 'Sequences').open, true);
  // results question by question
  await A.goto(web.url + '#/work-results/' + cgRatio.id);
  await A.getByRole('heading', { name: 'Results by question' }).waitFor();
  await A.getByText('Full marks').first().waitFor();
  await shot(A, 'results-by-question');
  await a11y(A, 'Results by question');
  // group work: Anaya and Zara are a group; Zara hands it in and it counts for Anaya too
  const cgPoster = (await tc.from('assignments').insert({ title: 'Poster project', kind: 'homework', subject_id: maths.id, class_id: cgClass.id, visibility: 'visible', groups: true }).select().single()).data;
  const cgPq = (await tc.from('questions').insert({ assignment_id: cgPoster.id, type: 'short', prompt_md: 'What is your cgPoster about?', marks: 3 }).select().single()).data;
  await A.goto(web.url + '#/assignments/' + cgPoster.id);
  await A.getByRole('button', { name: 'Set the groups' }).click();
  const cgGroups = A.getByRole('dialog', { name: 'Groups' });
  await cgGroups.getByRole('button', { name: 'Add a group' }).click();
  await cgGroups.getByLabel('Anaya’s group').selectOption({ label: 'Group 1' });
  await cgGroups.getByLabel('Zara’s group').selectOption({ label: 'Group 1' });
  await shot(A, 'groups');
  await a11y(A, 'Setting groups');
  await cgGroups.getByRole('button', { name: 'Save groups' }).click();
  await A.getByText(/Group 1: .*Anaya/).waitFor();
  const cgZp = (await zc.rpc('start_attempt', { p_assignment: cgPoster.id, p_client: 'browser' })).data;
  await zc.rpc('save_response', { p_attempt: cgZp.id, p_question: cgPq.id, p_answer: { text: 'Fractions in cooking' } });
  await zc.rpc('submit_attempt', { p_attempt: cgZp.id });
  await CW.goto(web.url + '#/work/' + cgPoster.id);
  await CW.getByText(/by Zara for your group/).waitFor();
  await shot(CW, 'group-work-learner');
  await A.goto(web.url + '#/marking?a=' + cgPoster.id);
  await A.getByText(/for their group, with Anaya/).waitFor();
  await CW.close();
  // copied for next year: its work and steps, nobody in it
  await A.goto(web.url + '#/learners/classes/' + cgClass.id + '/classwork');
  await A.getByRole('button', { name: 'Copy for next year' }).click();
  const cgCopy = A.getByRole('dialog', { name: 'Copy Year 10 maths for next year' });
  await cgCopy.getByLabel('New class name').fill('Year 11 maths');
  await a11y(A, 'Copying a class');
  await cgCopy.getByRole('button', { name: 'Copy the class' }).click();
  await A.getByRole('heading', { name: 'Year 11 maths', level: 1 }).waitFor();
  await A.getByRole('heading', { name: 'Step 1: Ratio' }).waitFor();
  const cgK11 = (await tc.from('classes').select('id').eq('name', 'Year 11 maths').single()).data;
  assert.equal((await srv.db.query(`select count(*)::int n from public.class_members where class_id = $1`, [cgK11.id])).rows[0].n, 0);
  assert.ok((await srv.db.query(`select bool_and(visibility = 'hidden') ok from public.assignments where class_id = $1`, [cgK11.id])).rows[0].ok, 'nothing posted');
  // the office moves everyone up a year (keeping this year's classes), and undoes it
  const cgGradeOf = async () => (await srv.db.query(`select grade from public.profiles where email = 'anaya@example.com'`)).rows[0].grade;
  const cgG0 = await cgGradeOf();
  await A.goto(web.url + '#/office/students');
  await A.getByRole('heading', { name: 'A new school year' }).waitFor();
  await A.getByRole('checkbox', { name: /Put away this year’s classes/ }).uncheck();
  await shot(A, 'new-school-year');
  await a11y(A, 'A new school year');
  await A.getByRole('button', { name: 'Move everyone up a year' }).click();
  await A.getByRole('dialog', { name: 'Move everyone up a year?' }).getByRole('button', { name: 'Move everyone up' }).click();
  await A.getByText(/moved up a year/).first().waitFor();
  assert.equal(await cgGradeOf(), cgG0 + 1);
  await A.getByRole('button', { name: 'Undo the last move' }).click();
  await A.getByRole('dialog', { name: 'Undo moving everyone up?' }).getByRole('button', { name: 'Undo it' }).click();
  await A.getByText(/back where they were/).waitFor();
  assert.equal(await cgGradeOf(), cgG0);

  step('Canvas gaps, part 2: a number question with each learner’s own numbers and a reading passage; Tom second-marks it without names and the teacher agrees the marks; Anaya sees her running grade, a final grade and “what if”; office hours she books');
  // the editor: a passage, a number question with random numbers (the answer from a formula), and a written question on the passage
  const p2Work = (await tc.from('assignments').insert({ title: 'Garden measures', kind: 'homework', subject_id: maths.id, class_id: cgClass.id, visibility: 'hidden', release_mode: 'manual' }).select().single()).data;
  await A.goto(web.url + '#/assignments/' + p2Work.id);
  await A.getByRole('button', { name: 'Add a passage' }).click();
  const p2Pass = A.getByRole('dialog', { name: 'A reading passage' });
  await p2Pass.getByLabel('Title').fill('The school garden');
  await p2Pass.getByLabel('The passage').fill('The school garden is a rectangle. Two pupils measured it in metres, each with their own tape.');
  await p2Pass.getByRole('button', { name: 'Save passage' }).click();
  await p2Pass.waitFor({ state: 'detached' });
  await A.getByRole('button', { name: /^Number answer/ }).click();
  await A.getByLabel('Question 1', { exact: true }).fill('The garden is {a} m by {b} m. What is its area in m²?');
  await A.getByRole('switch', { name: 'Different numbers for each learner' }).click();
  await A.getByRole('button', { name: '+ Add a letter' }).click();
  await A.getByLabel('Answer formula').fill('a*b');
  await A.getByText(/For example, with a = \d+, b = \d+: /).waitFor();
  await A.getByLabel('Reading passage for question 1').selectOption({ label: 'Passage: The school garden' });
  await A.getByRole('button', { name: /^Written answer/ }).click();
  await A.getByLabel('Question 2', { exact: true }).fill('Why might the two pupils get different areas?');
  await A.getByLabel('Reading passage for question 2').selectOption({ label: 'Passage: The school garden' });
  await shot(A, 'editor-random-numbers');
  await a11y(A, 'Random numbers and a passage');
  await A.getByRole('button', { name: 'Post', exact: true }).click();
  await A.getByRole('heading', { name: 'Assignments', level: 1 }).waitFor();
  const p2Qs = (await tc.from('questions').select('id,type,options,passage_id,marks').eq('assignment_id', p2Work.id).order('position')).data;
  assert.deepEqual(p2Qs.map((q) => q.type), ['numeric', 'short']);
  assert.equal(p2Qs[0].options.vars.length, 2);
  assert.ok(p2Qs[0].passage_id && p2Qs[0].passage_id === p2Qs[1].passage_id, 'both questions share the passage');
  assert.equal((await tc.from('question_keys').select('answer').eq('question_id', p2Qs[0].id).single()).data.answer.formula, 'a*b');
  // it counts in the gradebook as a summative test
  const p2Tests = (await srv.db.query(`select id from public.grade_categories where class_id = $1 and name = 'Tests'`, [cgClass.id])).rows[0];
  await tc.rpc('set_work_grading', { p_assignment: p2Work.id, p_category: p2Tests.id, p_assessment: 'summative' });
  // Anaya: her own numbers in the question, the passage above it
  const P2L = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(P2L, 'learner (canvas part 2)');
  await (await import('./sweep.mjs')).signIn(P2L, web.url, 'anaya@example.com');
  await P2L.goto(web.url + '#/work/' + p2Work.id);
  await P2L.getByRole('button', { name: 'Start', exact: true }).click();
  await P2L.getByText('The school garden', { exact: true }).waitFor();
  await P2L.getByText(/The garden is \d+ m by \d+ m\./).waitFor();
  assert.equal(await P2L.getByText(/\{a\}/).count(), 0, 'no letters left for the learner');
  await shot(P2L, 'learner-random-numbers');
  await a11y(P2L, 'A question with her own numbers');
  await P2L.goto(web.url + '#/work'); // (her answers go in from here, not the open page)
  const p2Try = (await srv.db.query(`select t.id, t.vars from public.attempts t join public.profiles p on p.id = t.learner_id where t.assignment_id = $1 and p.email = 'anaya@example.com'`, [p2Work.id])).rows[0];
  const p2V = p2Try.vars[p2Qs[0].id];
  await lc.rpc('save_response', { p_attempt: p2Try.id, p_question: p2Qs[0].id, p_answer: { value: String(p2V.a * p2V.b) } });
  await lc.rpc('save_response', { p_attempt: p2Try.id, p_question: p2Qs[1].id, p_answer: { text: 'Their tapes might stretch, and they might round differently.' } });
  for (const r of [await lc.rpc('submit_attempt', { p_attempt: p2Try.id })]) assert.ok(!r.error, r.error?.message);
  assert.equal(Number((await srv.db.query(`select auto_marks from public.responses where attempt_id = $1 and question_id = $2`, [p2Try.id, p2Qs[0].id])).rows[0].auto_marks), Number(p2Qs[0].marks), 'her own answer is right for her numbers');
  // second marking: the teacher asks Tom, who marks it without a name or the first marks
  await A.goto(web.url + '#/marking?a=' + p2Work.id);
  await A.getByRole('button', { name: 'Second marking' }).click();
  const p2Ask = A.getByRole('dialog', { name: 'Second marking' });
  await p2Ask.getByLabel('Who marks them').selectOption({ label: 'Tom Phiri' });
  await a11y(A, 'Asking for second marking');
  await p2Ask.getByRole('button', { name: 'Ask for second marking' }).click();
  await A.getByText('With Tom Phiri to second-mark').waitFor();
  const P2T = await (await browser.newContext({ viewport: { width: 1280, height: 820 }, timezoneId: 'America/New_York' })).newPage();
  watch(P2T, 'second marker');
  await (await import('./sweep.mjs')).signIn(P2T, web.url, 'tom@example.com');
  await P2T.goto(web.url + '#/marking?tab=second');
  await P2T.getByRole('link', { name: /^Hand-in / }).click();
  await P2T.getByText(/no names and no first marks/).waitFor();
  assert.equal(await P2T.locator('main').getByText('Anaya').count(), 0, 'no name for the second marker');
  await P2T.getByLabel('Second mark for question 2').fill('1');
  await shot(P2T, 'second-marking');
  await a11y(P2T, 'Second marking a hand-in');
  await P2T.getByRole('button', { name: 'Send my marks' }).click();
  await P2T.getByText('Done (you can still change it)').waitFor();
  await P2T.close();
  // the teacher sees both side by side, keeps Tom's mark for question 2 and gives the marks back
  await A.goto(web.url + '#/marking/' + p2Try.id);
  await A.getByText(/Tom Phiri: \d+ marks · you:/).waitFor();
  await A.getByLabel('Which mark to keep for question 2').selectOption({ label: 'Tom Phiri’s' });
  await shot(A, 'second-marks-agree');
  await A.getByRole('button', { name: 'Agree these marks' }).click();
  await A.getByText('Second marking agreed with Tom Phiri.').waitFor();
  await A.getByRole('button', { name: 'Return marks', exact: true }).click();
  let p2Done;
  for (let i = 0; i < 75; i++) {
    p2Done = (await srv.db.query(`select score, released from public.attempts where id = $1`, [p2Try.id])).rows[0];
    if (p2Done.released) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.equal(Number(p2Done.score), Number(p2Qs[0].marks) + 1);
  assert.equal(p2Done.released, true);
  // her running grade: switched on for the class, with a final grade the teacher sets
  await A.goto(web.url + '#/learners/classes/' + cgClass.id + '/gradebook');
  await A.getByRole('button', { name: 'Set up', exact: true }).click();
  const p2Gs = A.getByRole('dialog', { name: 'Set up the gradebook' });
  await p2Gs.getByRole('switch', { name: 'Show learners their running grade' }).click();
  await p2Gs.getByRole('button', { name: 'Save' }).click();
  await p2Gs.waitFor({ state: 'detached' });
  await A.getByRole('button', { name: 'Final grade for Anaya' }).click();
  const p2Fg = A.getByRole('dialog', { name: 'Anaya’s final grade' });
  await p2Fg.getByLabel('Grade', { exact: true }).fill('7');
  await p2Fg.getByLabel('Why (for you and other teachers)').fill('Moderated with Tom');
  await p2Fg.getByRole('button', { name: 'Save' }).click();
  await A.getByRole('button', { name: 'Final grade for Anaya' }).getByText('7').waitFor();
  await shot(A, 'gradebook-final-grade');
  await P2L.goto(web.url + '#/progress');
  await P2L.getByRole('heading', { name: 'Year 10 maths: your grade so far' }).waitFor();
  await P2L.getByText('Grade 7', { exact: true }).waitFor();
  assert.equal(await P2L.getByText(/Moderated with Tom/).count(), 0, 'never the teacher’s note');
  await P2L.getByRole('button', { name: 'What if…? Try a mark and see' }).click();
  await P2L.getByLabel('Try a mark for Garden measures').fill('50');
  await P2L.getByText(/With those marks your overall would be/).waitFor();
  await shot(P2L, 'learner-running-grade');
  await a11y(P2L, 'Her running grade and what if');
  // office hours: the teacher sets a weekly time; Anaya books a slot, and it's a lesson just for her
  await A.goto(web.url + '#/timetable/office');
  await A.getByRole('button', { name: 'Add a time' }).click();
  await A.getByLabel('Where, office hours 1').fill('Room 4');
  await A.getByRole('button', { name: 'Save office hours' }).click();
  await A.getByText('Nobody has booked yet.').waitFor();
  assert.equal((await srv.db.query(`select count(*)::int n from public.office_hours oh join public.profiles p on p.id = oh.teacher_id where p.email = 'aaryan@example.com'`)).rows[0].n, 1);
  await a11y(A, 'Office hours');
  await P2L.goto(web.url + '#/office-hours');
  await P2L.getByRole('button', { name: /^Book / }).first().click();
  const p2Book = P2L.getByRole('dialog', { name: /^Book / });
  await p2Book.getByLabel('How').selectOption('in_person');
  await p2Book.getByLabel('What would you like help with? (optional)').fill('Question 2 of Garden measures');
  await p2Book.getByRole('button', { name: 'Book it' }).click();
  await P2L.getByRole('heading', { name: 'Your times' }).waitFor();
  await shot(P2L, 'office-hours-booked');
  await a11y(P2L, 'Booking office hours');
  const p2Lesson = (await srv.db.query(`select s.in_person, s.location, s.learner_ids from public.office_bookings b join public.sessions s on s.id = b.session_id where b.status = 'booked'`)).rows;
  assert.equal(p2Lesson.length, 1);
  assert.equal(p2Lesson[0].in_person, true);
  assert.equal(p2Lesson[0].location, 'Room 4');
  await A.reload();
  await A.getByRole('button', { name: /^Cancel Anaya.*office hours$/ }).waitFor();
  await shot(A, 'office-hours-teacher');
  await P2L.close();

  step('Deleting at a school: Anaya asks her school to delete her account (she can’t just delete it there); the manager keeps it for now and tells her why');
  // for this step the centre is a school, then a centre again for the rest
  const delOrg = (await srv.db.query(`select o.id, o.kind, o.name from public.organisations o join public.org_members m on m.org_id = o.id join public.profiles p on p.id = m.user_id where p.email = 'aaryan@example.com'`)).rows[0];
  await srv.db.query(`update public.organisations set kind = 'school' where id = $1`, [delOrg.id]);
  const DL = await (await browser.newContext({ viewport: { width: 1280, height: 820 } })).newPage();
  watch(DL, 'learner (deleting at a school)');
  await (await import('./sweep.mjs')).signIn(DL, web.url, 'anaya@example.com');
  await DL.goto(web.url + '#/settings?s=data');
  await DL.getByRole('button', { name: 'Ask to delete my account' }).click();
  await DL.getByLabel('Anything your school should know').fill('We’re moving away at the end of term.');
  await DL.getByRole('button', { name: `Ask ${delOrg.name} to delete my account` }).click();
  await DL.getByText(/^You asked .*hasn’t decided yet\.$/).waitFor();
  await shot(DL, 'learner-asks-school-to-delete');
  await a11y(DL, 'Asking her school to delete her account');
  await A.goto(web.url + '#/office/students');
  await A.getByRole('heading', { name: 'Asked to delete their account' }).waitFor();
  await A.getByText('“We’re moving away at the end of term.”').waitFor();
  await A.getByRole('button', { name: 'Keep the account' }).click();
  const delKeep = A.getByRole('dialog', { name: /^Keep Anaya’s account/ });
  await delKeep.getByLabel('Tell Anaya why').fill('We keep school records until the end of term. Ask us again then.');
  await delKeep.getByRole('button', { name: 'Send' }).click();
  await delKeep.waitFor({ state: 'detached' });
  await A.getByText(/^Kept by .*: We keep school records/).waitFor();
  await shot(A, 'office-delete-request-kept');
  await a11y(A, 'Requests to delete an account');
  await DL.reload();
  await DL.getByRole('button', { name: 'Ask to delete my account' }).click();
  await DL.getByText('“We keep school records until the end of term. Ask us again then.”').waitFor();
  assert.equal((await srv.db.query(`select count(*)::int n from auth.users where email = 'anaya@example.com'`)).rows[0].n, 1, 'nothing deleted');
  await DL.close();
  await srv.db.query(`update public.organisations set kind = $2 where id = $1`, [delOrg.id, delOrg.kind]);

  step('Students on their own: the Owner picks the content account and adds every subject; the content account opens 0607');
  const cc = createClient(srv.url, srv.anonKey, { auth: { persistSession: false } });
  await cc.auth.signUp({ email: 'content@example.com', password: 'secret123' });
  await cc.rpc('become_tutor', { p_name: 'StudyBridge', p_timezone: 'UTC' });
  await nav(ADM, 'Students').click();
  await ADM.getByLabel('Content account’s email').fill('content@example.com');
  await ADM.getByRole('button', { name: 'Use this account' }).click();
  await ADM.getByText('Content account set').waitFor();
  await ADM.getByRole('button', { name: /Add every subject/ }).click();
  await ADM.getByText(/^Added \d+ subjects$/).waitFor();
  // students can sign up as soon as a subject is open (there's no switch: opening a subject is what opens sign-up)
  assert.equal(await ADM.getByRole('switch', { name: 'Students can sign up' }).count(), 0);
  await ADM.getByText(/Students can sign up as soon as a subject is open/).waitFor();
  // the content account opens 0607 and sets out its syllabus
  const sub0607 = (await cc.from('subjects').select('id').eq('catalogue', 'cambridge:igcse:0607').single()).data;
  assert.ok(sub0607, 'every subject is in the content account');
  await cc.from('subjects').update({ live: true }).eq('id', sub0607.id);
  await cc.from('topics').insert(['Number', 'Algebra', 'Functions', 'Geometry', 'Statistics'].map((name, position) => ({ subject_id: sub0607.id, name, position })));

  step('One StudyBridge library: the content account makes 0607 questions and a practice paper, each checked twice; the tutor finds the questions in her bank and copies the paper into a test');
  // what Claude Desktop does through the connector, signed in as the content account
  const libQs = (
    await cc.rpc('content_add_questions', {
      p_subject: sub0607.id,
      p_items: [
        { topic: 'Algebra', type: 'numeric', prompt: 'Solve $x + 5 = 12$.', answer: { value: '7', tolerance: '0' }, hint: 'Take 5 from both sides.', solution: '$x = 12 - 5 = 7$' },
        { topic: 'Algebra', type: 'numeric', prompt: 'Solve $3x = 21$.', answer: { value: '7', tolerance: '0' }, hint: 'Divide both sides by 3.', solution: '$x = 21 \\div 3 = 7$' },
      ],
    })
  ).data;
  assert.equal(libQs.waiting_for_check, 2);
  const libPaper = (
    await cc.rpc('content_add_paper', {
      p_subject: sub0607.id,
      p_title: 'StudyBridge practice paper 1',
      p_minutes: 45,
      p_instructions: 'Answer all the questions.',
      p_items: [
        { topic: 'Number', type: 'numeric', prompt: 'Work out $15 \\times 4$.', answer: { value: '60' }, solution: '$15 \\times 4 = 60$', mark_scheme: 'B1 60', marks: 1 },
        { topic: 'Algebra', type: 'steps', prompt: 'Solve $3x - 2 = 10$, showing your working.', answer: { final: 'x = 4' }, solution: '$3x = 12$ so $x = 4$', mark_scheme: 'M1 add 2 to both sides, A1 x = 4', marks: 2 },
      ],
    })
  ).data;
  assert.equal(libPaper.waiting_for_check, 2);
  // the second check, in a fresh chat that never sees the answers: all four agree, so they go up
  const libWaiting = (await cc.rpc('content_to_check', { p_limit: 10 })).data.questions;
  assert.equal(libWaiting.length, 4);
  const solved = (x) => (/x \+ 5/.test(x.prompt) || /3x = 21/.test(x.prompt) ? { value: '7' } : /15 \\times 4/.test(x.prompt) ? { value: '60' } : { final: 'x=4' });
  const libChecked = (await cc.rpc('content_submit_checks', { p_items: libWaiting.map((x) => ({ kind: x.kind, id: x.id, answer: solved(x) })) })).data;
  assert.deepEqual([libChecked.passed, libChecked.failed], [4, 0]);
  // the tutor (her Mathematics is for 0607): StudyBridge's checked questions are in her question bank, to use, not to change
  await nav(A, 'Library').click();
  await A.getByRole('button', { name: 'Question bank' }).click();
  const sbQs = A.locator('.bank-q', { has: A.locator('.pill', { hasText: /^StudyBridge$/ }) });
  await sbQs.first().waitFor();
  assert.equal(await sbQs.count(), 2, 'StudyBridge’s two checked 0607 questions');
  assert.equal(await sbQs.getByRole('button', { name: 'Edit' }).count(), 0, 'hers to use, not to change');
  await sbQs.first().locator('.grow').first().click();
  await sbQs.first().getByText(/Checked twice/).waitFor();
  await shot(A, 'tutor-bank-studybridge');
  // ...and its practice paper is in Past papers: she looks through it and copies it into a test of her own
  await A.getByRole('button', { name: 'Past papers' }).click();
  await A.locator('.sb-shelf').getByRole('button', { name: 'Open StudyBridge practice paper 1' }).click();
  const pv = A.getByRole('dialog', { name: 'StudyBridge practice paper 1' });
  await pv.getByText('Answer all the questions.').waitFor();
  await pv.getByText(/Not affiliated with or endorsed by Cambridge/).waitFor();
  await pv.getByLabel('Show answers and mark schemes').check();
  await pv.getByText('M1 add 2 to both sides, A1 x = 4').waitFor();
  await shot(A, 'tutor-sb-paper');
  await pv.getByRole('button', { name: 'Copy into a test' }).click();
  await A.getByText('A StudyBridge practice paper, copied for you').waitFor();
  await shot(A, 'tutor-sb-paper-copied');
  const copied = (await tc.from('assignments').select('*').eq('source', 'studybridge').single()).data;
  assert.deepEqual([copied.kind, copied.draft, copied.visibility], ['test', true, 'hidden']);
  assert.match(copied.instructions_md, /Not affiliated with or endorsed by Cambridge/);
  assert.equal((await tc.from('questions').select('id').eq('assignment_id', copied.id)).data.length, 2);
  assert.deepEqual((await tc.from('question_keys').select('answer').in('question_id', (await tc.from('questions').select('id').eq('assignment_id', copied.id)).data.map((x) => x.id))).data.map((k) => k.answer).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))), [{ final: 'x = 4' }, { value: '60' }]);
  await A.getByText('All changes saved').waitFor();
  await nav(A, 'Library').click();

  step('A student on their own signs up, sets up and gets a plan; the Owner records their payment');
  const SL = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true, timezoneId: 'Africa/Lusaka' })).newPage();
  watch(SL, 'student');
  await SL.goto(web.url);
  await SL.getByText('I’m studying on my own').click();
  await SL.getByLabel('Your name').fill('Tendai');
  await SL.getByLabel('Email').fill('tendai@example.com');
  await SL.getByLabel('Password').fill('secret123');
  await SL.getByLabel('Your grade').selectOption('10');
  await SL.getByLabel('Country').fill('Zambia');
  await SL.getByRole('button', { name: 'Create account' }).click();
  await SL.getByText('Let’s set up your plan').waitFor();
  await SL.getByRole('button', { name: /^Cambridge/ }).click();
  await SL.getByRole('button', { name: /^IGCSE/ }).click();
  assert.equal(await SL.getByRole('button', { name: /Physics/ }).count(), 0, 'only subjects open to students are shown');
  await SL.getByRole('button', { name: /International Mathematics/ }).click();
  await shot(SL, 'student-subjects');
  await SL.getByRole('button', { name: 'Next' }).click();
  await SL.getByRole('button', { name: /weeks away/ }).first().click();
  await SL.getByRole('button', { name: 'Next' }).click();
  await SL.getByRole('button', { name: '6 hours' }).click();
  await SL.getByRole('button', { name: 'Make my plan' }).click();
  // straight after the setup: the starting check (0607 already has StudyBridge's checked practice questions); it can wait
  await SL.getByRole('heading', { name: 'A quick starting check' }).waitFor();
  await shot(SL, 'student-starting-check-offer');
  await SL.getByRole('button', { name: 'Skip for now' }).click();
  await SL.getByRole('heading', { name: 'Your plan', exact: true }).waitFor();
  await SL.locator('.plan-row', { hasText: 'International Mathematics (0607)' }).getByText(/Week 1 of \d+/).waitFor();
  assert.equal(await SL.locator('.plan-row').count(), 1, 'the plan shows only the subjects they chose');
  await SL.locator('.plan-row').getByText('Number').waitFor();
  await SL.getByText(/Free trial:/).waitFor();
  await shot(SL, 'student-plan');
  // the Owner sees them, trial running, and records an exam pass paid by hand
  await nav(ADM, 'Overview').click();
  await nav(ADM, 'Students').click();
  const srow = ADM.locator('.student-row', { hasText: 'tendai@example.com' });
  await srow.getByText(/Free trial: 7 days left/).waitFor();
  await srow.getByRole('button', { name: 'Mark as paid' }).click();
  await srow.getByRole('button', { name: 'Exam pass' }).click();
  await srow.getByRole('button', { name: 'Save' }).click();
  await srow.getByText(/Exam pass, paid until/).waitFor();
  await shot(ADM, 'admin-students');

  step('StudyBridge content: made and checked twice (the calls Claude Desktop makes); the student practises with a hint and reports a problem; the Owner sorts it in Admin → Content and adds pay-by-card links');
  // what Claude Desktop does through the connector, signed in as the content account
  const sbMade = (
    await cc.rpc('content_add_questions', {
      p_subject: sub0607.id,
      p_items: [
        { topic: 'Number', type: 'numeric', prompt: 'Work out $6 \\times 7$.', answer: { value: '42', tolerance: '0' }, hint: 'Six lots of seven.', solution: '$6 \\times 7 = 42$' },
        { topic: 'Number', type: 'numeric', prompt: 'Work out $9 \\times 8$.', answer: { value: '71', tolerance: '0' }, hint: 'Nine lots of eight.', solution: '$9 \\times 8 = 72$' },
      ],
    })
  ).data;
  assert.equal(sbMade.waiting_for_check, 2);
  const sbWaiting = (await cc.rpc('content_to_check', { p_limit: 10 })).data.questions;
  assert.ok(!JSON.stringify(sbWaiting).includes('lots of'), 'the check never sees hints or answers');
  const sixSeven = sbWaiting.find((x) => /6 \\times 7/.test(x.prompt));
  const nineEight = sbWaiting.find((x) => /9 \\times 8/.test(x.prompt));
  const checked = (
    await cc.rpc('content_submit_checks', {
      p_items: [
        { kind: 'question', id: sixSeven.id, answer: { value: '42' } },
        { kind: 'question', id: nineEight.id, answer: { value: '72' } },
      ],
    })
  ).data;
  assert.deepEqual([checked.passed, checked.failed], [1, 1], 'the wrong answer key is caught');
  await cc.rpc('content_add_lesson', { p_subject: sub0607.id, p_topic: 'Number', p_title: 'Times tables', p_body: 'Multiplying is adding the same number again and again. '.repeat(6) + 'So $6 \\times 7 = 42$.' });
  // the student practises this week's topic from the plan: a hint, and a report about the question
  await SL.locator('.plan-row').getByRole('link', { name: 'Practise Number' }).click();
  await SL.getByRole('button', { name: 'Practise this topic' }).click();
  await SL.getByRole('button', { name: 'Start', exact: true }).click();
  await SL.getByRole('button', { name: 'Show a hint' }).click();
  await SL.getByText('Six lots of seven.').waitFor();
  assert.equal(await SL.getByText('Leave a note for your tutor').count(), 0, 'students on their own have no tutor to write to');
  await SL.getByRole('button', { name: 'Report a problem' }).click();
  await SL.getByRole('dialog', { name: 'Report a problem' }).getByLabel('What’s wrong').fill('I think the answer to this one is wrong');
  await SL.getByRole('dialog', { name: 'Report a problem' }).getByRole('button', { name: 'Send' }).click();
  await SL.getByText('Thanks for telling us').waitFor();
  await shot(SL, 'student-hint-report');
  await SL.getByLabel('Your answer').first().fill('42');
  await SL.getByRole('button', { name: 'Hand in', exact: true }).first().click();
  await SL.getByRole('dialog', { name: 'Hand in now?' }).getByRole('button', { name: 'Hand in' }).click();
  await SL.getByText('1 / 1 · 100%').waitFor({ timeout: 20000 });
  await SL.evaluate(() => (location.hash = '#/library'));
  await SL.getByRole('link', { name: /^Times tables/ }).click();
  await SL.getByRole('button', { name: 'Report a problem with this lesson' }).waitFor();
  // the Owner: the report (it stays up for the student) and the question whose check disagreed
  await nav(ADM, 'Content').click();
  const report = ADM.locator('.content-row', { hasText: 'I think the answer to this one is wrong' });
  await report.getByLabel('Reply to the student').fill('Thanks! It’s right: 6 × 7 = 42.');
  await report.getByRole('button', { name: 'Mark as sorted' }).click();
  await ADM.getByText('Sorted, and your reply was sent').waitFor();
  const flagged = ADM.locator('.content-row', { hasText: 'Second check’s answer' });
  await flagged.getByText('The second solve got a different answer.').waitFor();
  await shot(ADM, 'admin-content');
  await flagged.getByRole('button', { name: 'Fix' }).click();
  await flagged.getByLabel('Answer', { exact: true }).fill('72');
  await flagged.getByRole('button', { name: 'Save and put it up' }).click();
  await ADM.getByText('Fixed. It’s up for students now.').waitFor();
  await ADM.getByRole('heading', { name: 'Didn’t pass its checks (0)' }).waitFor();
  // paying by card: the Owner's Stripe links show on the student's plan
  await nav(ADM, 'Students').click();
  await ADM.getByLabel('Monthly link').fill('https://buy.stripe.com/test_monthly');
  await ADM.getByLabel('Exam pass link').fill('https://buy.stripe.com/test_pass');
  await ADM.getByRole('button', { name: 'Save links' }).click();
  await ADM.getByText('Payment links saved').waitFor();
  await SL.evaluate(() => (location.hash = '#/settings?s=plan'));
  await SL.getByRole('button', { name: 'Pay $11 a month by card' }).waitFor();
  await SL.getByText(/^Exam pass: paid until/).waitFor(); // the payment the Owner recorded shows straight away
  await SL.getByRole('button', { name: /^Exam pass by card: \$\d+ for \d+ months?$/ }).waitFor();
  await SL.getByRole('heading', { name: 'Contact StudyBridge' }).waitFor();
  await shot(SL, 'student-pay');

  step('Launch 1: the starting check finds what to work on first; a parent sets up a young student with a code and follows them; the Owner tries it as a test student; accessibility basics');
  // the starting check they skipped after the setup: taken now from its page
  await SL.evaluate(() => (location.hash = '#/'));
  await SL.getByRole('heading', { name: 'Your plan', exact: true }).waitFor();
  await a11y(SL, 'the student’s Today');
  await SL.evaluate(() => (location.hash = '#/check'));
  await SL.getByRole('button', { name: 'Start the check' }).click();
  await SL.getByText(/^Starting check: /).first().waitFor();
  for (const box of await SL.getByLabel('Your answer').all()) await box.fill('1');
  await SL.getByRole('button', { name: 'Hand in', exact: true }).first().click();
  await SL.getByRole('dialog', { name: 'Hand in now?' }).getByRole('button', { name: 'Hand in' }).click();
  await SL.getByRole('button', { name: 'See my answers' }).waitFor({ timeout: 20000 });
  await SL.evaluate(() => (location.hash = '#/'));
  await SL.locator('.plan-row .work-on').getByRole('link', { name: 'Number' }).waitFor();
  assert.equal(await SL.getByText('Take your starting check').count(), 0, 'done: no nudge');
  await shot(SL, 'student-starting-check');
  // a student on their own gives a parent a code
  await SL.evaluate(() => (location.hash = '#/settings'));
  await SL.getByLabel('Parent’s name').fill('Mum');
  await SL.getByRole('button', { name: 'Make a parent code' }).click();
  await SL.locator('#set-parent-codes .code-show').waitFor();
  await a11y(SL, 'the student’s Settings');

  // a parent sets up a child below grade 8: their free parent account makes the code the child signs up with
  const PP = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true })).newPage();
  watch(PP, 'parent of a young student');
  await PP.goto(web.url);
  await PP.getByText('I’m a parent').click();
  await PP.getByText('Set up my child to study on their own').click();
  await PP.getByLabel('Your name').fill('Chipo');
  await PP.getByLabel('Email').fill('chipo@example.com');
  await PP.getByLabel('Password').fill('secret123');
  await PP.getByRole('button', { name: 'Create account' }).click();
  await PP.getByRole('heading', { name: 'Set up your child to study on their own' }).waitFor();
  await PP.getByLabel('Your child’s first name').fill('Mapalo');
  await PP.getByLabel('Their grade').selectOption('6');
  await PP.getByRole('button', { name: 'Make a code' }).click();
  const kidCode = (await PP.locator('.code-show').first().textContent()).trim();
  assert.match(kidCode, /^\d{4} \d{4}$/);
  await a11y(PP, 'the parent’s first screen');
  await shot(PP, 'parent-sets-up-child');
  const KID = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true })).newPage();
  watch(KID, 'young student');
  await KID.goto(web.url);
  await KID.getByText('I’m studying on my own').click();
  await KID.getByLabel('Your name').fill('Mapalo');
  await KID.getByLabel('Email').fill('mapalo@example.com');
  await KID.getByLabel('Password').fill('secret123');
  await KID.getByLabel('Your grade').selectOption('6');
  await KID.getByLabel('Country').fill('Zambia');
  await KID.getByLabel('Code from your parent').fill('1111 2222');
  await KID.getByRole('button', { name: 'Create account' }).click();
  await KID.getByText('That code from your parent isn’t right').waitFor();
  await KID.getByLabel('Code from your parent').fill(kidCode);
  await KID.getByRole('button', { name: 'Create account' }).click();
  await KID.getByText('Let’s set up your plan').waitFor();
  await PP.reload();
  await PP.getByText('Studying on their own with StudyBridge.').waitFor();
  await PP.getByRole('heading', { name: 'Mapalo’s plan' }).waitFor();
  await PP.getByText(/Free week: 7 days left/).waitFor();
  await shot(PP, 'parent-follows-young-student');
  await KID.close();
  await PP.close();

  // the Owner tries StudyBridge as a test student, and sees subjects that aren't open yet
  await nav(ADM, 'Students').click();
  await ADM.getByLabel('Test student’s email').fill('aaryan+student@example.com');
  await ADM.locator('#test-students').getByRole('button', { name: 'Add' }).click();
  await ADM.locator('#test-students').getByText('aaryan+student@example.com').waitFor();
  await a11y(ADM, 'Admin → Students');
  const TS = await (await browser.newContext({ viewport: { width: 1280, height: 820 } })).newPage();
  watch(TS, 'test student');
  await TS.goto(web.url + '#start=student-test');
  await TS.getByText(/^Test student:/).waitFor();
  await TS.getByLabel('Your name').fill('Aaryan');
  await TS.getByLabel('Email').fill('aaryan+student@example.com');
  await TS.getByLabel('Password').fill('secret123');
  await TS.getByLabel('Your grade').selectOption('10');
  await TS.getByRole('button', { name: 'Create account' }).click();
  await TS.getByText('Let’s set up your plan').waitFor();
  await TS.getByRole('button', { name: /^Cambridge/ }).click();
  await TS.getByRole('button', { name: /^IGCSE/ }).click();
  await TS.getByRole('button', { name: /Physics.*not open yet/ }).first().waitFor();
  await TS.close();

  // back from "Continue with Google": the new account becomes what they chose before they left (here a student in
  // grade 10; the same happens for a tutor or a parent). Google itself can't run in a test, so the account is made
  // without a role and the choice is waiting on the device, exactly as after Google's redirect.
  const gc = createClient(srv.url, srv.anonKey, { auth: { persistSession: false } });
  await gc.auth.signUp({ email: 'googler@example.com', password: 'secret123', options: { data: { name: 'Gloria Mwale' } } });
  const GS = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true })).newPage();
  watch(GS, 'student from Google');
  await GS.goto(web.url);
  await GS.evaluate(() => localStorage.setItem('sb.pendingSetup', JSON.stringify({ role: 'student', grade: 10, country: 'Zambia', at: Date.now() })));
  await GS.getByText(/already have an account|Sign in/).first().click().catch(() => {});
  await GS.getByLabel('Email').fill('googler@example.com');
  await GS.getByLabel('Password').fill('secret123');
  await GS.getByRole('button', { name: 'Sign in' }).click();
  await GS.getByText('Let’s set up your plan').waitFor();
  assert.equal(await GS.evaluate(() => localStorage.getItem('sb.pendingSetup')), null, 'used once');
  await GS.close();
  // someone who used Google on the sign-in page with no account yet chooses on "Almost there"
  await gc.auth.signUp({ email: 'newparent@example.com', password: 'secret123', options: { data: { name: 'Neo' } } });
  const NP = await (await browser.newContext({ viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true })).newPage();
  watch(NP, 'parent from Google');
  await NP.goto(web.url);
  await NP.getByText(/already have an account|Sign in/).first().click().catch(() => {});
  await NP.getByLabel('Email').fill('newparent@example.com');
  await NP.getByLabel('Password').fill('secret123');
  await NP.getByRole('button', { name: 'Sign in' }).click();
  await NP.getByRole('heading', { name: 'Almost there' }).waitFor();
  await NP.getByRole('heading', { name: 'I’m studying on my own' }).waitFor();
  await NP.getByRole('button', { name: 'Set up a parent account' }).click();
  await NP.getByRole('heading', { name: 'Set up your child to study on their own' }).waitFor();
  await NP.close();
  // the tutor's main screens pass the same accessibility basics
  for (const [hash, where] of [['#/', 'the tutor’s Home'], ['#/assignments', 'Assignments'], ['#/marking', 'Marking'], ['#/learners', 'Learners'], ['#/settings', 'the tutor’s Settings']]) {
    await A.evaluate((h) => (location.hash = h), hash);
    await A.waitForTimeout(600);
    await a11y(A, where);
  }

  step('The demo: the Owner makes a pretend school, opens it as the head (with her tour), the office and a parent on a phone, comes back, and removes it');
  await nav(ADM, 'Demo').click();
  await ADM.getByRole('heading', { name: 'Make the demo' }).waitFor();
  await ADM.getByRole('button', { name: 'Make the demo' }).click();
  await ADM.getByText('The demo is ready').waitFor({ timeout: 120000 });
  await ADM.getByRole('heading', { name: 'Open as…' }).waitFor();
  assert.equal(await ADM.locator('.item').filter({ has: ADM.getByRole('button', { name: /^Open as / }) }).count(), 20, 'twenty demo accounts');
  for (const g of ['Staff', 'Learners', 'Parents', 'On their own']) await ADM.getByRole('heading', { name: g, exact: true }).waitFor();
  await shot(ADM, 'admin-demo');
  await a11y(ADM, 'Admin → Demo');
  await ADM.getByRole('button', { name: 'Open as Grace' }).click();
  await ADM.getByText(/Demo: you’re Grace Mwansa, the head of school/).waitFor();
  // her tour opens by itself; Next goes to the Centre page
  const tour = ADM.getByRole('region', { name: 'Demo tour' });
  await tour.getByText('Tour · 1 of 8').waitFor();
  await shot(ADM, 'demo-head');
  await tour.getByRole('button', { name: 'Next' }).click();
  await tour.getByText('Tour · 2 of 8').waitFor();
  await ADM.getByText('Mopane Ridge International School (demo)').first().waitFor();
  for (const n of ['Chipo Banda', 'Mapalo Banda', 'Aisha Patel', 'Amara Phiri', 'Kabwe Zulu', 'Mercy Tembo', 'Daniel Okafor', 'Priya Nair', 'Thandiwe Mbewe']) await ADM.getByText(n).first().waitFor();
  await shot(ADM, 'demo-centre');
  await tour.getByRole('button', { name: 'Hide' }).click();
  await ADM.getByRole('button', { name: 'Tour' }).waitFor();
  await ADM.getByRole('button', { name: 'Back to my account' }).click();
  // the office: who isn't in, notes from families, records
  await nav(ADM, 'Demo').click();
  await ADM.getByRole('button', { name: 'Open as Esther' }).click();
  await ADM.getByText(/Demo: you’re Esther Mulenga, the school office/).waitFor();
  await ADM.goto(web.url + '#/office/absences');
  await ADM.getByText('Mapalo Banda').first().waitFor();
  await shot(ADM, 'demo-office');
  await ADM.getByRole('button', { name: 'Back to my account' }).click();
  // a parent, on a phone: both children, and the tour fits
  await nav(ADM, 'Demo').click();
  await ADM.getByRole('button', { name: 'Open as Ruth' }).click();
  await ADM.getByText(/Demo: you’re Ruth Banda, a parent/).waitFor();
  const wide = ADM.viewportSize();
  await ADM.setViewportSize({ width: 390, height: 844 });
  await ADM.getByText(/Chipo|Mapalo/).first().waitFor();
  await ADM.getByRole('region', { name: 'Demo tour' }).getByText('Tour · 1 of 5').waitFor();
  await shot(ADM, 'demo-parent-phone');
  await ADM.setViewportSize(wide);
  await ADM.getByRole('button', { name: 'Back to my account' }).click();
  // the demo's staff never show in Admin → Tutors
  await nav(ADM, 'Tutors').click();
  await ADM.locator('.tutor-row').first().waitFor();
  assert.equal(await ADM.locator('.tutor-row', { hasText: 'Grace Mwansa' }).count(), 0, 'not in Admin’s tutors');
  await nav(ADM, 'Demo').click();
  await ADM.getByRole('button', { name: 'Remove the demo' }).click();
  await ADM.getByRole('dialog').getByRole('button', { name: 'Remove the demo' }).click();
  await ADM.getByText('The demo is removed').waitFor();
  await ADM.getByRole('heading', { name: 'Make the demo' }).waitFor();

  step('Watched mode on a phone, pausing a learner, and Change this part with Prof');
  const zaraId = (await tc.from('profiles').select('id').eq('display_name', 'Zara').eq('role', 'learner').single()).data.id;
  // a locked-down test the tutor allows on any device: Zara does it on her phone; leaving the page is a strike
  const wt = (await tc.from('assignments').insert({ title: 'Watched quiz', kind: 'test', subject_id: maths.id, learner_ids: [zaraId], lockdown: true, watched: true, leave_warnings: 1, visibility: 'visible' }).select().single()).data;
  await tc.from('questions').insert({ assignment_id: wt.id, type: 'numeric', prompt_md: 'What is $5 + 5$?', marks: 1 });
  await Z.goto(web.url + '#/work/' + wt.id);
  await Z.getByText(/Watched mode: stay on this page until you hand in|Watched mode: this goes full screen/).first().waitFor();
  await Z.getByRole('button', { name: /^Start/ }).first().click();
  await Z.getByRole('dialog', { name: 'Ready?' }).getByRole('button', { name: /^Start/ }).click();
  await Z.getByText(/Watched mode: stay on this page until you hand in/).first().waitFor();
  await Z.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await Z.getByRole('alertdialog').getByText('You can’t leave this test').waitFor();
  await shot(Z, 'learner-watched-warning');
  // the tutor sees which device (the test phone is Edge on Windows underneath, so it says "browser")
  const client = (await tc.from('attempts').select('client').eq('assignment_id', wt.id).single()).data.client;
  assert.ok(client && client !== 'desktop', `the tutor sees which device (${client})`);
  // the tutor pauses Zara: she sees it, keeps her work, and can't start anything new
  await A.goto(web.url + '#/learners/' + zaraId);
  await A.getByRole('button', { name: 'Pause', exact: true }).click();
  await A.getByRole('dialog').getByRole('button', { name: 'Pause', exact: true }).click();
  await A.getByText(/^Zara is paused \(since/).waitFor();
  await Z.goto(web.url + '#/');
  await Z.reload();
  await Z.getByText(/Your StudyBridge is paused for now/).waitFor();
  await shot(Z, 'learner-paused');
  await A.getByRole('button', { name: 'Unpause', exact: true }).click();
  await A.getByText('Zara is back on').waitFor();
  // Change this part: Prof changes one question of a hidden test, and it waits as a draft for her to check
  const ct = (await tc.from('assignments').insert({ title: 'Times tables check', kind: 'quiz', subject_id: maths.id, visibility: 'hidden' }).select().single()).data;
  const cq = (await tc.from('questions').insert({ assignment_id: ct.id, type: 'numeric', prompt_md: 'Work out $3 \\times 7$.', marks: 1 }).select().single()).data;
  await tc.from('question_keys').insert({ question_id: cq.id, answer: { value: '21' } });
  await A.goto(web.url + '#/assignments/' + ct.id);
  await A.getByRole('button', { name: 'Change question 1 with Prof' }).click();
  await A.getByRole('dialog').getByLabel('What should Prof change?').fill('Make it a bit harder');
  await A.getByRole('dialog').getByRole('button', { name: 'Ask Prof' }).click();
  await A.getByText('Prof changed question 1').waitFor({ timeout: 90000 });
  const q1 = A.getByRole('textbox', { name: 'Question 1', exact: true });
  await q1.waitFor();
  assert.equal(await q1.inputValue(), 'Work out $6 \\times 7$.');
  assert.equal((await tc.from('assignments').select('draft').eq('id', ct.id).single()).data.draft, true, 'a draft until she checks it');
  await shot(A, 'tutor-change-with-prof');

  step('Selling: plans are free for now; the tutor sees her plan, can pay with mobile money once the Owner adds the keys, and downloads her data; admin sees the selling switches');
  await nav(ADM, 'Selling').click();
  await ADM.getByRole('heading', { name: 'Card payments (Stripe)' }).waitFor();
  assert.equal(await ADM.getByRole('switch', { name: 'Enforce plan limits' }).getAttribute('aria-checked'), 'false', 'plan limits start off');
  await ADM.getByLabel(/^Secret key/).last().fill('FLWSECK_TEST-e2e');
  await ADM.getByLabel(/^Secret hash/).fill('e2e-hash');
  await ADM.getByRole('button', { name: 'Save mobile money' }).click();
  await ADM.getByText('Mobile money saved').waitFor();
  await ADM.getByText('Secret hash (saved)').waitFor();
  await shot(ADM, 'admin-selling');
  // a tutor on their own (not in a centre) pays the tutor price
  const SOLO = await (await browser.newContext({ viewport: { width: 1400, height: 900 }, timezoneId: 'Africa/Lusaka' })).newPage();
  watch(SOLO, 'tutor (on their own)');
  await signUpTutor(SOLO, 'Mary Mulenga', 'mary@example.com');
  await SOLO.getByText('Waiting for approval', { exact: true }).waitFor();
  await srv.db.query(`update public.profiles set status = 'active' where email = 'mary@example.com'`);
  await SOLO.goto(web.url + '#/settings');
  await SOLO.reload();
  const plan = SOLO.locator('#set-plan');
  await plan.getByText(/Essentials from \$5 and Plus from \$8 per learner/).waitFor();
  await plan.getByText(/Plan limits aren’t switched on yet/).waitFor();
  await plan.getByText('Plus is on').first().waitFor(); // (Essentials or Plus: everything is on until plan limits are)
  await plan.locator('.level-card').last().getByRole('button', { name: 'Mobile money' }).click();
  const mm = SOLO.getByRole('dialog');
  await mm.getByLabel('How long').selectOption('12');
  await mm.getByLabel('Currency').selectOption('ZMW');
  await mm.getByRole('button', { name: /^Pay ZMW [\d,]+$/ }).waitFor();
  await shot(SOLO, 'tutor-mobile-money');
  await mm.getByRole('button', { name: 'Cancel' }).click();
  await SOLO.close();
  await A.goto(web.url + '#/settings');
  await srv.db.query(`update public.platform_secrets set flw_secret = null, flw_hash = null where id = 1`);
  // (the message is watched for from the click on: it can come and go while the download is being caught)
  const [zip] = await Promise.all([
    A.waitForEvent('download'),
    A.getByText('Your data is downloaded').waitFor(),
    A.locator('#set-data').getByRole('button', { name: /Download my data/ }).click(),
  ]);
  assert.match(zip.suggestedFilename(), /^studybridge-data-\d{4}-\d{2}-\d{2}\.zip$/);
  await A.locator('#set-data').getByRole('button', { name: 'Delete my account' }).click();
  assert.ok(await A.locator('#set-data').getByRole('button', { name: 'Delete my account' }).last().isDisabled(), 'nothing is deleted until DELETE is typed');

  step('The Owner’s laptop: switch between accounts; signing out of the admin account keeps switching there; tutors see no live-video keys or Claude Desktop, the content account sees Claude Desktop');
  const menu = async (pg) => {
    await pg.locator('.acct-side .me').click();
    return pg.getByRole('menu');
  };
  const signInHere = async (pg, email) => {
    await pg.getByText(/already have an account|Sign in/).first().click().catch(() => {});
    await pg.getByLabel('Email').fill(email);
    await pg.getByLabel('Password').fill('secret123');
    await pg.getByRole('button', { name: 'Sign in' }).click();
  };
  await (await menu(ADM)).getByRole('menuitem', { name: 'Add another account' }).click();
  await signInHere(ADM, 'content@example.com');
  await ADM.goto(web.url + '#/settings');
  await ADM.getByRole('heading', { name: 'Claude Desktop (StudyBridge content)' }).waitFor();
  assert.equal(await ADM.getByRole('heading', { name: 'Live video' }).count(), 0, 'no live-video keys to set up');
  await (await menu(ADM)).getByRole('menuitem', { name: /Switch to Aaryan \(admin\)/ }).click();
  await nav(ADM, 'Students').waitFor();
  // signing out of the admin account doesn't take switching away on this laptop
  await (await menu(ADM)).getByRole('menuitem', { name: 'Sign out' }).click();
  await ADM.getByRole('dialog').getByRole('button', { name: 'Sign out' }).click();
  await signInHere(ADM, 'content@example.com');
  await nav(ADM, 'Home').waitFor();
  await (await menu(ADM)).getByRole('menuitem', { name: 'Add another account' }).waitFor();
  await ADM.keyboard.press('Escape');
  // an ordinary tutor's Settings: no live-video keys, no Claude Desktop
  await A.goto(web.url + '#/settings');
  await A.locator('#set-data').waitFor();
  assert.equal(await A.getByRole('heading', { name: /Claude Desktop/ }).count(), 0, 'tutors use Prof, not Claude Desktop');
  assert.equal(await A.getByRole('heading', { name: 'Live video' }).count(), 0, 'StudyBridge provides live video');

  step('A new version on the server: an open tab notices, and reloads itself, but never while something is typed');
  await A.route(/\?fresh=/, (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><script type="module" crossorigin src="./assets/index-NEW.js"></script>' }));
  // something typed in Settings; the tutor comes back to the tab six minutes later: the bar shows, no reload
  await A.locator('.content input[type="text"]:visible, .content input:not([type]):visible').first().fill('Half a sentence');
  await A.evaluate(() => {
    const real = Date.now.bind(Date);
    Date.now = () => real() + 6 * 60 * 1000;
    window.sameTab = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await A.getByText('A new version of StudyBridge is ready.').waitFor();
  // putting the tab in the background doesn't reload it either
  await A.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await A.waitForTimeout(1000);
  assert.equal(await A.evaluate(() => window.sameTab), true, 'no reload while something is typed');
  // on another page with nothing typed, it reloads by itself and stays on that page
  const reloaded = A.waitForEvent('load');
  await A.evaluate(() => (location.hash = '#/learners'));
  await A.waitForTimeout(300);
  await A.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await reloaded;
  assert.equal(await A.evaluate(() => window.sameTab), undefined, 'the tab reloaded');
  assert.match(A.url(), /#\/learners/);
  await A.unroute(/\?fresh=/);

  step('The desktop app: it looks for updates as you come back, and restarts into a new one when that’s safe, on the same page');
  // the desktop shell, played by the page: it "downloads" 1.1.71 when asked to check, and counts restarts
  const D = await (await browser.newContext({ viewport: { width: 1300, height: 860 } })).newPage();
  watch(D, 'desktop');
  await D.addInitScript(() => {
    const u = (window.upd = { st: { state: 'up-to-date', current: '1.1.70', checkedAt: Date.now() - 20 * 60 * 1000 }, subs: [], checks: 0, restarts: 0, next: null, oks: 0, retries: 0 });
    const tell = () => u.subs.forEach((f) => f(u.st));
    const known = {
      version: '1.1.0',
      platform: 'win32',
      desktop: true,
      updatesOn: true,
      restart: async () => (u.restarts++, { ok: true }),
      updates: {
        get: async () => u.st,
        check: async (opts) => {
          u.checks++;
          if (opts?.retry) u.retries++;
          u.st = u.next ? { ...u.st, state: 'ready', kind: 'restart', version: u.next, checkedAt: Date.now() } : { ...u.st, state: 'up-to-date', checkedAt: Date.now() };
          tell();
          return u.st;
        },
        apply: async () => ({ ok: true }),
        ok: async () => {
          u.oks++;
        },
        onStatus: (cb) => (u.subs.push(cb), () => {}),
      },
      lockdown: { enter: async () => true, exit: async () => true, onEvent: () => () => {} },
    };
    window.studybridge = new Proxy(known, { get: (t, k) => (k in t || typeof k === 'symbol' || k === 'then' ? t[k] : async () => null) });
    // the window going to the tray and coming back
    window.vis = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.vis });
    document.hasFocus = () => window.vis === 'visible';
    window.trayAndBack = () => {
      window.vis = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      window.vis = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    };
  });
  await D.goto(web.url);
  // it tells the desktop app it started as soon as the screen is up, before anyone signs in (28 Oct 2026: waiting
  // for the sign-in check let a closed app set a good update aside)
  await D.waitForFunction(() => window.upd.oks >= 1);
  await D.getByText(/already have an account|Sign in/).first().click().catch(() => {});
  await D.getByLabel('Email').fill('aaryan@example.com');
  await D.getByLabel('Password').fill('secret123');
  await D.getByRole('button', { name: 'Sign in' }).click();
  await nav(D, 'Learners').click();
  await D.waitForFunction(() => location.hash === '#/learners');
  // 1.1.71 is out; coming back to the app looks for it (last look was 20 minutes ago)
  await D.evaluate(() => {
    window.upd.next = '1.1.71';
    window.trayAndBack();
  });
  await D.getByText('A new version of StudyBridge is ready. It switches by itself').waitFor();
  await shot(D, 'desktop-update-ready');
  assert.ok((await D.evaluate(() => window.upd.checks)) >= 1);
  // something typed in Settings: to the tray and back doesn't restart
  await D.evaluate(() => (location.hash = '#/settings'));
  await D.locator('#set-data').waitFor();
  await D.locator('.content input[type="text"]:visible, .content input:not([type]):visible, .content textarea:visible').first().fill('Half a sentence');
  await D.evaluate(() => window.trayAndBack());
  await D.waitForTimeout(1500);
  assert.equal(await D.evaluate(() => window.upd.restarts), 0, 'no restart while something is typed');
  // another page, nothing typed: back from the tray, it restarts by itself
  await nav(D, 'Assignments').click();
  await D.getByRole('heading', { name: 'Assignments' }).waitFor();
  await D.evaluate(() => window.trayAndBack());
  await D.getByText('Updating StudyBridge…').waitFor();
  await shot(D, 'desktop-updating');
  await D.waitForFunction(() => window.upd.restarts === 1);
  // the new version opens on the same page
  await D.goto(web.url);
  await D.getByRole('heading', { name: 'Assignments' }).waitFor();
  assert.match(D.url(), /#\/assignments/);
  // a version that didn't start properly here: About says so, and Check now gives it another go
  await D.evaluate(() => {
    window.upd.next = null;
    window.upd.st = { state: 'up-to-date', current: '1.1.71', skipped: '1.1.72', checkedAt: Date.now() };
    window.upd.subs.forEach((f) => f(window.upd.st));
    location.hash = '#/settings';
  });
  await D.getByText('Version 1.1.72 didn’t start properly on this computer').waitFor();
  await D.getByRole('button', { name: 'Check now', exact: true }).click();
  await D.waitForFunction(() => window.upd.retries === 1);
  await D.close();

  // SWEEP=1: every screen and button, for each kind of account (test/sweep.mjs); the report goes next to the screenshots
  if (process.env.SWEEP) {
    step('The button sweep: every screen and every button, for each kind of account');
    const { sweep, signIn, writeReport } = await import('./sweep.mjs');
    const reports = [];
    for (const [who, email, phone] of [
      ['Tutor', 'aaryan@example.com'],
      ['Learner with a tutor', 'anaya@example.com'],
      ['Parent', 'dad@example.com'],
      ['Student on their own', 'tendai@example.com'],
      ['Parent of a student on their own', 'chipo@example.com'],
      ['Admin', 'aaryan+admin@example.com'],
      ['Content account', 'content@example.com'],
      ['Student on their own, on a phone', 'tendai@example.com', true],
      ['Parent, on a phone', 'dad@example.com', true],
    ]) {
      const pg = await (await browser.newContext(phone ? { viewport: { width: 390, height: 820 }, isMobile: true, hasTouch: true } : { viewport: { width: 1300, height: 860 } })).newPage();
      // like many browsers (and the build robot's), refuse the newer clipboard: copying must still work, quietly
      await pg.addInitScript(() => {
        if (navigator.clipboard) navigator.clipboard.writeText = () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'));
      });
      await signIn(pg, web.url, email);
      reports.push(await sweep(pg, who));
      console.log(`  ${who}: ${reports.at(-1).routes.length} screens, ${reports.at(-1).clicked} buttons, ${reports.at(-1).inPopups} in pop-ups, ${reports.at(-1).failures.length} broke`);
      await pg.context().close();
    }
    console.log(writeReport(reports, SHOTS));
    const broke = reports.flatMap((r) => r.failures.map((f) => `${r.who} · ${f.where}: ${f.what} ${(f.errors || []).join(' / ').slice(0, 200)}`));
    if (broke.length) throw new Error('The button sweep found something broken:\n' + broke.join('\n'));
  }

  if (errors.length) throw new Error('Errors in the page:\n' + errors.join('\n'));
  console.log('\nProduct walkthrough passed.');
} catch (e) {
  await A.screenshot({ path: join(SHOTS, 'product-fail-tutor.png') }).catch(() => {});
  await ADM.screenshot({ path: join(SHOTS, 'product-fail-admin.png') }).catch(() => {});
  await B.screenshot({ path: join(SHOTS, 'product-fail-tutor2.png') }).catch(() => {});
  await mediaPage?.screenshot({ path: join(SHOTS, 'product-fail-media.png') }).catch(() => {});
  console.error('\nProduct walkthrough FAILED:', e.message);
  if (errors.length) console.error(errors.join('\n'));
  process.exitCode = 1;
} finally {
  await mediaBrowser?.close().catch(() => {});
  await browser.close();
  web.close();
  await srv.close();
  await claude.close();
}
