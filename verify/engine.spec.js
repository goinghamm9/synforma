// End-to-end engine test. Run: npm run dev (port 3000) then: node verify/engine.spec.js
// Set CHROMIUM_PATH if Playwright's bundled Chromium is not installed (npx playwright install chromium).
// Set SKIP_V2=1 to skip the vendor-UI-update self-healing pass.
const { chromium } = require('playwright');
const { CRM_BASICS, CRM_PERSON, crmPersonForAll } = require('./fixtures/judgment');
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`); if (!ok) failed += 1; };
const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await page.goto(`${process.env.BASE_URL || 'http://localhost:3000'}/dev/engine`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__synforma));
  await page.evaluate(async () => { await window.__synforma.driver.goto('/sandbox/crm/settings?ui=v1'); localStorage.removeItem('meridian-crm-db'); });
  await page.evaluate(() => window.__synforma.discover());
  await page.evaluate(() => window.__synforma.plan());
  const records = () => page.evaluate(() => (JSON.parse(localStorage.getItem('meridian-crm-db') || '{}').opportunities || []).length);
  // Judgment fields. Without a person an agent run chooses nothing and submits nothing; with one it asks once and completes.
  for (const [version, names] of [['v1', ['Decision-maker', 'Funding stage']], ...(process.env.SKIP_V2 ? [] : [['v2', ['Economic buyer', 'Budget confirmation']]])]) {
    await page.evaluate((v) => window.__synforma.vendorUpdate(v), version);
    const before = await records();
    const nobody = await page.evaluate(() => window.__synforma.act());
    check(`${version}, nobody to ask: nothing is made up on the first screen either, and the run ends there and names its fields`, nobody.result.outcome === 'abandoned' && ['Amount', 'Expected close date'].every((n) => nobody.result.error.includes(n)) && !nobody.ledger.some((e) => e.after) && (await records()) === before, JSON.stringify(nobody.result));
    const alone = await page.evaluate((answers) => window.__synforma.act(undefined, true, { answers }), CRM_BASICS);
    check(`${version}, with the first screen answered only: the run stops in front of the commit and names both fields`, alone.result.outcome === 'abandoned' && names.every((n) => alone.result.error.includes(n)) && alone.result.leftForYou.map((l) => l.name).join() === names.join(), JSON.stringify(alone.result));
    check(`${version}, with the first screen answered only: no approval for the commit, no record, nothing entered in either field`, !alone.approvals.some((a) => a.commit) && (await records()) === before && !alone.ledger.some((e) => names.includes(e.action.targetName)), JSON.stringify(alone.approvals));
    // A model may flag every requirement: the question holds what is on the screen, and the run still completes.
    const all = await page.evaluate(async (answers) => {
      const requirements = window.__synforma.parsed.requirements;
      const flags = requirements.map((r) => r.judgment);
      requirements.forEach((r) => { r.judgment = true; });
      const r = await window.__synforma.act(undefined, true, { answers });
      requirements.forEach((q, i) => { q.judgment = flags[i]; });
      return r;
    }, crmPersonForAll());
    check(`${version}, every requirement flagged: one question per screen holds what is on it and the run completes`, all.questions.map((q) => q.fields.length).join() === '2,9' && all.result.outcome === 'completed' && all.result.requirementsMet.length === 5, JSON.stringify({ result: all.result, questions: all.questions.map((q) => q.fields.map((f) => f.name)) }));
    check(`${version}, every requirement flagged: no answer is in an event`, !/Helen|Marsh|walkthrough/i.test(JSON.stringify(all.events)));
  }
  // A choice the application disabled is not offered, and the driver does not select it.
  await page.evaluate(() => window.__synforma.vendorUpdate('v1'));
  const disabled = await page.evaluate(async (person) => {
    const { driver } = window.__synforma;
    const r = await window.__synforma.act(undefined, true, { answers: (field) => person[field.name] ?? person[field.requirements[0]?.id] });
    await window.__synforma.snapshot('/sandbox/crm/leads/L-1001');
    driver.doc.body.insertAdjacentHTML('beforeend', '<label>Approval state <select><option>Open</option><option disabled>Granted</option><optgroup label="Old" disabled><option>Waived</option></optgroup></select></label>');
    const field = driver.snapshot().page.fields.find((f) => f.name.startsWith('Approval state'));
    const selected = await driver.perform({ kind: 'select', target: field.key, targetName: field.name, targetRole: 'combobox', value: 'Granted', label: 'Select' });
    return { outcome: r.result.outcome, options: field.options, disabled: field.disabledOptions, ok: selected.ok, value: driver.doc.querySelector('body > label:last-child select').value };
  }, CRM_PERSON);
  check('a disabled option is marked in the snapshot and refused by the driver', disabled.disabled?.join() === 'Granted,Waived' && disabled.options.includes('Granted') && disabled.ok === false && disabled.value === 'Open', JSON.stringify(disabled));
  // What a dialog says goes to the person who is asked about it; what somebody entered in it does not.
  const said = await page.evaluate(async () => {
    const { driver } = window.__synforma;
    await window.__synforma.snapshot('/sandbox/crm/leads/L-1001');
    const show = (inner, attrs = 'aria-labelledby="t1"') => { driver.doc.querySelector('#dlg')?.remove(); driver.doc.body.insertAdjacentHTML('beforeend', `<div id="dlg" role="dialog" ${attrs}>${inner}<button>Got it</button></div>`); return driver.locate({ kind: 'click', targetName: 'Got it', targetRole: 'button', label: 'x' }); };
    const first = show('<h2 id="t1">Before you go on</h2><p>Two checks are open.</p><p>Ask <b>finance</b> first.</p><p hidden>HIDDEN</p><div style="display:none">HIDDEN</div><label>Reason <input value="TYPED"></label><textarea>TYPED</textarea><select><option selected>CHOSEN</option></select><div contenteditable>TYPED</div><div role="combobox">CHOSEN</div><button>CHOSEN</button><output>TYPED</output>');
    const result = { text: first.dialogText, name: first.model.dialogName };
    const nameless = show('<p>Everything is shared.</p>', '');
    Object.assign(result, { nameless: nameless.model.dialogName, namelessText: nameless.dialogText, long: show(`<p>${'word '.repeat(400)}</p>`, '').dialogText.length, none: driver.locate({ kind: 'click', targetName: 'Actions', targetRole: 'button', label: 'x' })?.dialogText ?? null });
    driver.doc.querySelector('#dlg').remove();
    return result;
  });
  check("a dialog's text is read without its title, what is hidden and what its fields hold", said.text === 'Two checks are open. Ask finance first. Reason' && said.name === 'Before you go on', JSON.stringify(said));
  check('a dialog without a name is still a dialog, a long text is cut, and a control outside has none', said.nameless === 'Dialog' && said.namelessText === 'Everything is shared.' && said.long <= 602 && said.long > 500 && said.none === null, JSON.stringify(said));
  if (!process.env.SKIP_V2) {
  await page.evaluate(async () => { await window.__synforma.driver.goto('/sandbox/crm/settings?ui=v2'); });
  const act2 = await page.evaluate((answers) => window.__synforma.act(undefined, true, { answers }), CRM_PERSON);
  console.log('ACT V2', JSON.stringify(act2.result), 'regrounded:', act2.events.filter(e => e.type==='action_regrounded').map(e => e.message).join(' | '));
  await page.evaluate(async () => { await window.__synforma.driver.goto('/sandbox/crm/settings?ui=v1'); });
  }
  // Observer: start at the lead record, then act like a human
  await page.evaluate(async () => { await window.__synforma.driver.goto('/sandbox/crm/leads/L-1001'); window.__signals = []; window.__observer = window.__synforma.observe((s) => window.__signals.push(s)); });
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Actions' }).click();
  await frame.getByRole('menuitem', { name: 'Convert to opportunity' }).click();
  await page.waitForTimeout(1200);
  await frame.getByLabel('Amount').fill('52000');
  await frame.getByLabel('Expected close date').fill(inDays(60));
  await frame.getByRole('button', { name: 'Next', exact: true }).click();
  await page.waitForTimeout(1200);
  // hesitate on step 2 (threshold 3000ms in harness)
  await page.waitForTimeout(4200);
  await frame.getByLabel('Decision-maker').selectOption({ label: 'Helen Marsh — VP Operations' });
  await frame.getByLabel('Funding stage').selectOption({ label: 'Approved' });
  await frame.getByLabel('Decision timeline').selectOption({ label: 'This quarter' });
  await frame.getByRole('button', { name: 'Advanced qualification' }).click();
  await frame.getByLabel('None identified').check();
  await frame.getByLabel('Next step', { exact: true }).fill('Discovery call');
  await page.waitForTimeout(2500); // the text part is met before its date companion: the checklist must not stick
  await frame.getByLabel('Next step date').fill('11/20/2026');
  await frame.getByRole('button', { name: 'Next', exact: true }).click();
  await page.waitForTimeout(1200);
  await frame.getByLabel('Next step date').fill(inDays(7));
  await frame.getByRole('button', { name: 'Next', exact: true }).click();
  await page.waitForTimeout(1200);
  await frame.getByRole('button', { name: 'I understand' }).click();
  await frame.getByRole('button', { name: 'Create opportunity' }).click();
  await page.waitForTimeout(2500);
  const out = await page.evaluate(() => ({ events: window.__synforma.events, signals: window.__signals }));
  for (const e of out.events) console.log('  ev', e.type, e.stepId ?? '', e.message ?? '', e.type === 'run_completed' ? JSON.stringify(e.data) : '');
  console.log('SIGNALS', JSON.stringify(out.signals));
  const checklist = await page.evaluate(() => window.__synforma.checklist);
  console.log('CHECKLIST', JSON.stringify(checklist.map((c) => `${c.requirementId}:${c.met ? 'met' : 'unmet'}`)));
  console.log(failed ? `\n${failed} check(s) failed` : '\nALL PASS');
  process.exitCode = failed ? 1 : 0;
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
