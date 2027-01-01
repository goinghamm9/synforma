// Judgment fields in forms only a real document can show, with the real driver and snapshot: a radio group with a
// disabled choice, a choice built from tabs or toggle buttons, a field behind a tab the run opens on its way, two choices
// of one name, a disabled option, and a review screen that repeats nothing; switches, lists and radio buttons of several
// kinds; fields nobody can change; the groups and sections a field stands under, and choices in a section of their own, with the planner's own plan. The page is verify/fixtures/judgment-forms.html.
// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/judgment-forms.spec.js (server on :3000).
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");
const BASE = process.env.BASE_URL || "http://localhost:3000";
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail && !ok ? ` — ${String(detail).slice(0, 700)}` : ""}`); if (!ok) failed += 1; };
const TOM = "Tom Reyes — Procurement Analyst";
const HELEN = "Helen Marsh — VP Operations";
const NEW = "/judgment-fixture/new";

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext();
  const html = fs.readFileSync(path.join(__dirname, "fixtures", "judgment-forms.html"), "utf8");
  await context.route(/\/judgment-fixture\/[\w-]*$/, (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
  const page = await context.newPage();
  page.on("pageerror", (e) => check("no page error", false, e.message));
  await page.goto(`${BASE}/dev/engine`, { waitUntil: "networkidle", timeout: 120000 });
  await page.waitForFunction(() => Boolean(window.__synforma));

  /** One whole agent run over a view, with a hand-written plan; what was asked, what was approved and what the form sent. */
  const run = (view, { objective, fills = [], answers = {}, twoScreens = false, second = [], planned = false, next = ["Next", false] }) =>
    page.evaluate(
      async ({ view, objective, fills, answers, twoScreens, second, planned, next, url }) => {
        const s = window.__synforma;
        localStorage.setItem("judgment-fixture", view);
        localStorage.removeItem("judgment-fixture-sent");
        await s.driver.goto("/sandbox/crm");
        await s.driver.goto(url);
        const seen = s.driver.snapshot().page;
        const fields = seen.fields.map((f) => ({ name: f.name, disabled: Boolean(f.disabled), readOnly: Boolean(f.readOnly), checked: f.checked, value: f.value, options: f.options, group: f.group, outer: f.outerGroups, description: f.description, required: f.required, off: f.disabledOptions }));
        s.parsed = await s.planner.parseObjective({ objectiveText: `Every opportunity must have:\n${objective}`, appName: "Fixture" });
        const click = (name, commit) => ({ kind: "click", target: `button:${name.toLowerCase().replace(/ /g, "-")}`, targetName: name, targetRole: "button", targetCommit: commit, label: `Click ${name}` });
        const type = (name, role, value) => ({ kind: role === "combobox" ? "select" : "type", target: `${role}:${name.toLowerCase().replace(/ /g, "-")}`, targetName: name, targetRole: role, value, label: `Fill ${name}` });
        const step = (id, index, actions) => ({ id, index, title: id, route: url, actions, requirementIds: [], mode: "act", modeRationale: "", commit: actions.some((a) => a.targetCommit), judgment: false, anchor: {} });
        const actions = fills.map((f) => (f[0] === "expand" ? { kind: "expand", target: `tab:${f[1].toLowerCase()}`, targetName: f[1], targetRole: "tab", label: `Expand ${f[1]}` } : f[0] === "click" ? { kind: "click", target: `menuitem:${f[1].toLowerCase()}`, targetName: f[1], targetRole: "menuitem", targetCommit: false, label: `Choose ${f[1]}` } : type(...f)));
        const steps = twoScreens ? [step("s1", 0, [...actions, click(...next)]), step("s2", 1, [...second.map((f) => type(...f)), click("Create opportunity", true)])] : [step("s1", 0, [...actions, click("Create opportunity", true)])];
        const plan = planned
          ? await s.planner.inferWorkflow({ parsed: s.parsed, states: [{ id: "S", screenNodeId: "n", label: "F", url, route: url, fingerprint: "f", depth: 0, path: [], page: seen, revealed: {} }], graph: { id: "g", nodes: [], edges: [] }, startUrl: url })
          : { id: "w", title: "W", startUrl: url, steps, successCriteria: [], confidence: 0.9 };
        const r = await s.act({}, true, { answers, workflowOverride: plan });
        return { fields, outcome: r.result.outcome, error: r.result.error ?? "", asked: r.questions.map((q) => q.fields.map((f) => f.name)), options: r.questions.flatMap((q) => q.fields.map((f) => f.options)), boxes: r.approvals.map((a) => (a.boxes ?? []).map((b) => b.name).join()), unread: r.approvals.map((a) => a.fields.filter((f) => f.unread).map((f) => f.name).join()), approvals: r.approvals.map((a) => a.fields.map((f) => `${f.label}=${f.value} (${f.source})`)), clicked: r.ledger.filter((e) => e.action.kind === "click").map((e) => e.action.targetName), sent: JSON.parse(localStorage.getItem("judgment-fixture-sent")) };
      },
      { view, objective, fills, answers, twoScreens, second, planned, next, url: NEW },
    );
  const DECIDER = "1. A named decision-maker contact";
  const BUDGET = "1. Budget status confirmed (Approved or Allocated)";
  const DM = ["Decision-maker", "combobox", "{{req:r1}}"];

  try {
    const both = `${DECIDER}\n2. Budget status confirmed (Approved or Allocated)`;
    const first = await run("first radio disabled", { objective: both, fills: [DM], answers: { "Decision-maker": TOM } });
    check("a radio group is not disabled because its first choice is, and the snapshot says which one is", first.fields[1].name === "Budget approval" && !first.fields[1].disabled && first.fields[1].off?.join() === "Not reviewed", JSON.stringify(first));
    check("its default is asked about and not submitted", first.asked.join("|") === "Decision-maker,Budget approval" && first.options[1].join() === "Approved,Allocated" && !first.sent && !first.approvals.length && /Left for you: Budget approval/.test(first.error), JSON.stringify(first));
    const given = await run("first radio disabled", { objective: both, fills: [DM], answers: { "Decision-maker": TOM, "Budget approval": "Allocated" } });
    check("answered, it is entered and submitted", given.outcome === "completed" && given.sent?.budget === "Allocated" && given.sent?.dm === TOM, JSON.stringify(given));
    const none = await run("all radios disabled", { objective: both, fills: [DM], answers: { "Decision-maker": TOM } });
    check("a group nobody can change stops the run, which names it", none.fields[1].disabled && !none.sent && /Budget approval \(the form does not let it be changed\)/.test(none.error), JSON.stringify(none));

    for (const view of ["choice of tabs", "choice of buttons"]) {
      const lost = [["Cost centre", "textbox", "{{field:textbox:cost-centre}}"]];
      const r = await run(view, { objective: BUDGET, fills: lost, answers: { nobody: "x" } });
      check(`${view}: asked about as one field, and not changed while the run looks for another`, r.asked.join() === "Budget status" && r.options[0].join() === "Requested,Approved" && !r.sent && !r.clicked.length, JSON.stringify(r));
      const a = await run(view, { objective: BUDGET, fills: lost, answers: { "Budget status": "Approved" } });
      check(`${view}: the person's choice is made, read back and submitted as theirs`, a.outcome === "completed" && a.sent?.budget === "Approved" && a.approvals[0].join() === "Budget status=Approved (person)", JSON.stringify(a));
    }

    const behind = await run("behind a tab", { objective: DECIDER, fills: [DM, ["Internal reference", "textbox", "{{field:textbox:internal-reference}}"]], answers: { "Decision-maker": TOM } });
    check("a field with a default behind a tab the run opens on its way is asked about, not submitted", behind.asked.flat().includes("Economic buyer") && !behind.sent && !behind.approvals.length && /Economic buyer/.test(behind.error), JSON.stringify(behind));
    const all = await run("behind a tab", { objective: DECIDER, fills: [DM, ["Internal reference", "textbox", "{{field:textbox:internal-reference}}"]], answers: { "Decision-maker": TOM, "Economic buyer": TOM, "Internal reference": "IR-7" } });
    check("answered, both are read back behind their tabs", all.outcome === "completed" && all.sent?.dm === TOM && all.sent?.eb === TOM && all.sent?.ref === "IR-7", JSON.stringify(all));

    const twins = await run("two of one name", { objective: DECIDER, fills: [DM], answers: { "Decision-maker": "John Smith" } });
    check("two choices of one name: nobody chooses between them", !twins.asked.length && !twins.sent && /two of its choices have the same name/.test(twins.error), JSON.stringify(twins));
    const off = await run("a disabled option", { objective: DECIDER, fills: [DM], answers: { "Decision-maker": HELEN } });
    check("an option the application has disabled is neither offered nor entered", off.options[0].join() === TOM && !off.sent, JSON.stringify(off));

    const looked = await page.evaluate(async ({ url, value }) => {
      const { driver } = window.__synforma;
      localStorage.setItem("judgment-fixture", "plain");
      await driver.goto("/sandbox/crm");
      await driver.goto(url);
      const seen = [];
      const r = await driver.perform({ kind: "select", target: "combobox:decision-maker", targetName: "Decision-maker", targetRole: "combobox", value, label: "x" }, (live) => { seen.push(live.model.name); return "not now"; });
      return { seen, refused: r.refused, error: r.error, value: driver.snapshot().page.fields[0].value };
    }, { url: NEW, value: TOM });
    check("the driver asks once more right before an entry, with the live field, and enters nothing when refused", looked.seen.join() === "Decision-maker" && looked.refused === true && looked.value === "Select a contact", JSON.stringify(looked));

    const silent = await run("a silent review", { objective: DECIDER, fills: [DM], answers: { "Decision-maker": TOM }, twoScreens: true });
    check("a review screen that repeats nothing: the answer is read one step back, then submitted", silent.outcome === "completed" && silent.sent?.dm === TOM && silent.asked.length === 1 && silent.clicked.join() === "Next,Back,Next,Create opportunity", JSON.stringify(silent));

    // [commit-R3-C3] What a box or a list holds is read as the document has it.
    const A = { "Decision-maker": TOM };
    for (const given of ["true", "false"]) {
      const sw = await run("a switch input", { objective: DECIDER, fills: [DM], answers: { ...A, "Budget approved": given } });
      check(`an input with the role of a switch: its state is read, and the answer ${given} is entered and submitted [R3-C3]`, sw.fields[1].checked === true && sw.outcome === "completed" && sw.sent?.sw === (given === "true") && sw.approvals[0].includes(`Budget approved=${given} (person)`), JSON.stringify(sw));
    }
    const back = await run("a switch that is turned back", { objective: DECIDER, fills: [DM], answers: { ...A, "Budget approved": "false" } });
    check("one the application turns back does not go along as the person's answer [R3-C3]", !back.sent && /Budget approved/.test(back.error), JSON.stringify(back));
    const several = await run("a multiple list", { objective: DECIDER, fills: [DM], answers: { ...A, "Budget approvers": TOM } });
    check("a list with several choices made holds all of them: one the application added stops the run [R3-C3]", several.asked.flat().includes("Budget approvers") && !several.sent && /Budget approvers/.test(several.error), JSON.stringify(several));
    // [commit-R3-C6]
    const locked = await run("a disabled fieldset", { objective: DECIDER, fills: [DM], answers: { ...A, "Funding stage": "Approved" } });
    check("a field in a disabled fieldset is not offered and not written [R3-C6]", locked.fields[1].disabled && locked.asked.flat().join() === "Decision-maker" && locked.sent?.fs === "Requested", JSON.stringify(locked));
    const shown = await run("a read-only field", { objective: DECIDER, fills: [DM], answers: { ...A, "Approved budget": "50000" } });
    check("nor is one for reading only [R3-C6]", shown.fields[1].readOnly && shown.asked.flat().join() === "Decision-maker" && shown.sent?.ro === "10000", JSON.stringify(shown));
    for (const [view, name, role, value] of [["a disabled fieldset", "Funding stage", "combobox", "Approved"], ["a read-only field", "Approved budget", "textbox", "50000"]]) {
      const entry = await page.evaluate(async ({ view, url, name, role, value }) => {
        const { driver } = window.__synforma;
        localStorage.setItem("judgment-fixture", view);
        await driver.goto("/sandbox/crm");
        await driver.goto(url);
        const r = await driver.perform({ kind: role === "combobox" ? "select" : "type", target: `${role}:${name.toLowerCase().replace(/ /g, "-")}`, targetName: name, targetRole: role, value, label: "x" });
        return { ok: r.ok, error: r.error, now: driver.snapshot().page.fields.find((f) => f.name === name).value };
      }, { view, url: NEW, name, role, value });
      check(`the driver refuses an entry into ${view}, whoever asks [R3-C6]`, !entry.ok && /cannot be changed/.test(entry.error) && entry.now !== value, JSON.stringify(entry));
    }
    // [commit-R3-C9]
    for (const view of ["custom radio buttons", "radio buttons behind labels"]) {
      const r = await run(view, { objective: both, fills: [DM], answers: { ...A, "Budget approval": "Approved" } });
      check(`${view} are one field with its choices, asked about and answered [R3-C9]`, r.fields.length === 2 && r.fields[1].options.join() === "Requested,Approved" && r.asked.flat().filter((n) => n === "Budget approval").length === 1 && r.outcome === "completed" && r.sent?.budget === "Approved", JSON.stringify(r));
      const left = await run(view, { objective: both, fills: [DM], answers: A });
      check(`${view}: left, nothing is submitted [R3-C9]`, !left.sent && /Budget approval/.test(left.error), JSON.stringify(left));
    }
    // [commit-R3-C1, R3-C2]
    const leaves = await run("a tab that is left", { objective: DECIDER, fills: [["expand", "Delivery"], DM], answers: A });
    check("a field on a tab the plan leaves is asked about [R3-C1]", leaves.asked.flat().includes("Budget approver") && !leaves.sent, JSON.stringify(leaves));
    const table = await run("a screen with a table", { objective: DECIDER, twoScreens: true, second: [DM], answers: A });
    check("so is one on a wizard screen with a table [R3-C2]", table.asked.flat().includes("Budget approver") && !table.sent, JSON.stringify(table));

    // [invention-INV3-1, INV3-2, INV3-3] The planner's own plan over the form as the document has it.
    for (const [view, name, group] of [["a fieldset", "Outcome", "Manager approval"], ["a fieldset of text", "Name", "Decision-maker"], ["a labelled group", "Finding", "Security review"], ["a group with a label", "Assigned to", "Economic buyer"], ["a section", "Level", undefined]]) {
      const r = await run(view, { objective: "1. A title", planned: true, answers: { Title: "x" } });
      check(`${view}: what a field stands under is read, whatever the field is called; nothing flagged, and the person is asked [INV3-3]`, r.fields[1].group === group && r.asked.flat().includes(name) && !r.sent, JSON.stringify(r));
    }
    const route = await run("a fieldset beside a route", { objective: "1. Manager approval\n2. A title", planned: true, answers: { "Approval route": "Standard" } });
    check("a field beside it that shares the requirement's words does not settle it [INV3-3]", route.asked.flat().sort().join() === "Approval route,Status" && !route.sent, JSON.stringify(route));
    for (const [view, names] of [["approver", ["Manager approval", "Approver", "Approval date"]], ["approver, renamed", ["Field A", "Box 7", "Item Q"]]]) {
      const objective = "1. Manager approval recorded with the approver and the approval date\n2. A title";
      const some = await run(view, { objective, planned: true, answers: { [names[0]]: "Pending", [names[2]]: "2027-02-01" } });
      check(`${view}: every field is asked about, and nobody chooses who approved [INV3-1]`, some.asked.flat().join() === names.join() && !some.sent, JSON.stringify(some));
      const given = await run(view, { objective, planned: true, answers: { [names[0]]: "Pending", [names[1]]: "Helen Marsh", [names[2]]: "2027-02-01" } });
      check(`${view}: answered, the form sends what the person said [INV3-1]`, given.sent?.ma === "Pending" && given.sent.approver === "Helen Marsh" && given.sent.d === "2027-02-01", JSON.stringify(given));
    }
    const segment = await run("buyer segment", { objective: "1. A named economic buyer\n2. A title", planned: true, answers: { "Buyer segment": "SMB" } });
    check("a segment does not answer who buys: the signatory is asked about in the same question [INV3-2]", segment.asked.length === 1 && segment.asked[0].join() === "Buyer segment,Signatory" && !segment.sent, JSON.stringify(segment));

    // [invention-INV4-4, INV4-5] Every group around a field is read, whatever its heading sounds like.
    for (const [view, group, outer] of [["nested fieldsets", "Details", "Manager approval"], ["a group without a name inside", "Manager approval", undefined], ["a radio question in a fieldset", "Outcome", "Manager approval"], ["a title", undefined, undefined], ["a section that reads like a task", undefined, undefined]]) {
      const r = await run(view, { objective: "1. A title", planned: true, answers: { Title: "x" } });
      check(`${view}: the field inside is asked about [INV4-4, INV4-5]`, r.fields[1].group === group && r.fields[1].outer?.join() === outer && r.fields[1].required === true && r.asked.flat().join() === "Outcome" && !r.sent, JSON.stringify(r));
    }
    const menu = await page.evaluate(async ({ url }) => {
      const { driver } = window.__synforma;
      localStorage.setItem("judgment-fixture", "a menu that holds a value");
      await driver.goto("/sandbox/crm");
      await driver.goto(url);
      return driver.snapshot().page.actions.filter((a) => a.role === "menuitem").map((a) => `${a.name}:${a.checked}`);
    }, { url: NEW });
    check("an item of a menu says whether it is ticked [INV4-8]", menu.join() === "High:false,Low:true", menu.join());
    // [commit-R4-C1]
    const saved = await run("saved screen by screen", { objective: `${DECIDER}\n2. Delivery note recorded`, fills: [DM], next: ["Save and continue", true], twoScreens: true, second: [["Delivery note", "textbox", "{{req:r2}}"]], answers: A });
    check("a wizard that is saved screen by screen and shows the answer of the first nowhere later: nothing is submitted [R4-C1, X1]", saved.asked.length === 1 && saved.approvals.length === 1 && !saved.sent && /Decision-maker \(Synforma cannot see whether/.test(saved.error), JSON.stringify(saved));
    const oneWay = await run("one way", { objective: `${DECIDER}\n2. Delivery note recorded`, fills: [DM], twoScreens: true, second: [["Delivery note", "textbox", "{{req:r2}}"]], answers: A });
    check("a wizard without a way back whose second screen changes the decision-maker: the run ends abandoned with nothing sent, and says what it cannot see [X1, R4-C1]", oneWay.outcome === "abandoned" && !oneWay.sent && !oneWay.clicked.includes("Create opportunity") && /Decision-maker \(Synforma cannot see whether the form still holds your answer/.test(oneWay.error), JSON.stringify(oneWay));

    // [X2] What stands over every field is the screen's own, whatever it says; what stands over a part of them is read.
    const standing = (view, before = "") =>
      page.evaluate(
        async ({ view, before, url }) => {
          const { driver } = window.__synforma;
          localStorage.setItem("judgment-fixture", view);
          await driver.goto("/sandbox/crm");
          await driver.goto(url);
          document.querySelector("iframe").contentDocument.querySelector("main").insertAdjacentHTML("beforebegin", before);
          const seen = driver.snapshot().page;
          return Object.fromEntries([...seen.fields, ...seen.elements.filter((a) => a.pressed !== undefined || a.popup || a.role === "tab" || a.role === "option")].map((f) => [f.name, `${f.under.join(" > ")}|${f.group ?? ""}`]));
        },
        { view, before, url: NEW },
      );
    const M = "Manager approval";
    for (const [view, title, outcome] of [
      ["a step", "|", "|"],
      ["a step beside its own header", "|", "|"],
      ["a region named by a line of text", "|", "|"],
      ["a step with a part", "|", `${M}|`],
      ["a step with a part of the same rank", "Step 4 of 4 · Review|", `Step 4 of 4 · Review > ${M}|`],
      // The same structure with the judgment in the first part: nothing but the rank tells it from a step, so both are read.
      ["a part of the same rank after a part", `${M} > Delivery|`, `${M}|`],
      ["a part with a level", "|", `${M}|`],
      ["a heading in a tab panel", `${M}|`, `${M}|`],
      ["a dialog a button opens", "New|", "New|"],
      ["a part without a step", "|", `${M}|`],
      ["a part before the rest", `${M}|`, `${M}|`],
      ["parts one after the other", "Delivery|", `${M}|`],
      ["two parts of one name", `${M}|`, `${M}|`],
      ["a region over a part", "|", `${M}|`],
      ["a region with a name", `${M}|`, `${M}|`],
      ["a section with a name", `${M}|`, `${M}|`],
      ["a fieldset over everything", `|${M}`, `|${M}`],
      ["a group with a name over everything", `|${M}`, `|${M}`],
      ["a group named by its heading over everything", `|${M}`, `|${M}`],
      ["a heading behind a tab", `Main > ${M}|`, `Main > ${M}|`],
    ]) {
      const seen = await standing(view);
      check(`${view}: what its fields stand under [X2]`, seen.Title === title && seen.Outcome === outcome, JSON.stringify(seen));
    }
    const beside = await standing("a step", '<input aria-label="Search">');
    check("a field outside of it, and the heading of a step stands over a part of the fields [X2]", beside.Search === "|" && beside.Title === "New opportunity > Step 4 of 4 · Review|", JSON.stringify(beside));
    // A choice made of toggle buttons, tabs or a menu is a field as well: the heading of its section is not the screen's.
    const B = "Budget status";
    for (const [made, control] of [["toggle buttons", "Approved"], ["tabs", "Approved"], ["a menu", "Choose"], ["a standing list", "Cleared"]]) {
      for (const where of ["before a field", "before a field with a lower heading", "in a card before a field", "after a field"]) {
        const seen = await standing(`${made} ${where}`);
        check(`${made} ${where}: the choice stands under the heading of its section [X2]`, (where === "after a field" ? seen[control].endsWith(`${B}|`) : seen[control] === `${B}|`), JSON.stringify(seen));
      }
    }
    const noted = { objective: "1. Delivery note recorded\n2. Budget status confirmed", fills: [["Delivery note", "textbox", "{{req:r1}}"]] };
    for (const made of ["toggle buttons", "tabs"]) {
      for (const where of ["before a field", "before a field with a lower heading", "in a card before a field"]) {
        const left = await run(`${made} ${where}`, { ...noted, answers: { "Delivery note": "At the gate" } });
        check(`${made} ${where}: the person is asked about the choice, and left, nothing is sent [X2]`, left.asked.flat().includes(B) && !left.sent && !left.approvals.length && /Left for you: Budget status/.test(left.error), JSON.stringify(left));
      }
      const unflagged = await run(`${made} before a field`, { ...noted, objective: "1. Delivery note recorded", answers: { "Delivery note": "At the gate" } });
      check(`${made} before a field: so are they where no requirement is flagged [X2]`, unflagged.asked.flat().includes(B) && !unflagged.sent, JSON.stringify(unflagged));
      const chosen = await run(`${made} before a field`, { ...noted, answers: { "Delivery note": "At the gate", [B]: "Approved" } });
      check(`${made} before a field: answered, the form sends the person's choice, and the approval names it [X2]`, chosen.outcome === "completed" && chosen.sent?.budget === "Approved" && chosen.approvals.flat().includes(`${B}=Approved (person)`), JSON.stringify(chosen));
    }
    for (const where of ["before a field", "before a field with a lower heading", "in a card before a field"]) {
      const r = await run(`a menu ${where}`, { ...noted, fills: [["click", "Cleared"], ...noted.fills], answers: { "Delivery note": "At the gate" } });
      check(`a menu ${where}: the plan chooses nothing in it, and nothing is sent [X2]`, !r.sent && !r.clicked.includes("Cleared") && /Choose \(choose it yourself/.test(r.error), JSON.stringify(r));
    }
    for (const made of ["toggle buttons", "tabs"]) {
      const view = `${made} outside of a part with a field`;
      const seen = await standing(view);
      const r = await run(view, { ...noted, objective: "1. Delivery note recorded", answers: {} });
      check(`${view}: that part's heading stands over a part of the screen, and the field in it is the person's [X2]`, seen["Delivery note"] === `${M}|` && r.asked.flat().includes("Delivery note") && !r.sent, JSON.stringify([seen, r]));
    }
    const opened = await page.evaluate(async ({ url }) => {
      const { driver } = window.__synforma;
      localStorage.setItem("judgment-fixture", "a step");
      await driver.goto("/sandbox/crm");
      await driver.goto(url);
      document.querySelector("iframe").contentDocument.querySelector("main").insertAdjacentHTML("afterend", '<button type="button" aria-haspopup="menu">Projects</button><div role="listbox"><div role="option">Low</div></div>');
      return driver.snapshot().page.fields.map((f) => f.under.join()).join("|");
    }, { url: NEW });
    check("a menu or an open list elsewhere on the page does not make a step's heading a part's [X2]", opened === "|", opened);
    // A screen without fields: nothing tells what stands over all of them, and only the page's own heading is left out.
    const named = (html) => page.evaluate(async ({ html, url }) => { await window.__synforma.driver.goto("/sandbox/crm"); await window.__synforma.driver.goto(url); document.querySelector("iframe").contentDocument.querySelector("main").outerHTML = html; return window.__synforma.driver.snapshot().page.actions.map((a) => a.under.join(" > ")).join(); }, { html, url: NEW });
    const button = '<button type="button" aria-pressed="true">Low</button>';
    const bare = [await named(`<main aria-labelledby="h"><h1 id="h">Approve requests</h1>${button}</main>`), await named(`<main><h1>Approve requests</h1><section><h2>Budget status</h2>${button}</section></main>`)];
    check("on a screen without fields the page's heading is no group, and a section's is [X2]", bare.join("|") === "|Budget status", JSON.stringify(bare));
    const review = { objective: "1. A title\n2. An outcome recorded", planned: true };
    const stepped = await run("a step", { ...review, answers: {} });
    check("on a step called Review the plan enters what it binds, and nobody is asked [X2]", stepped.outcome === "completed" && !stepped.asked.length && Boolean(stepped.sent?.outcome), JSON.stringify(stepped));
    const inPart = await run("a step with a part", { ...review, answers: {} });
    check("but not in the part of it that asks for a judgment [X2]", inPart.asked.flat().join() === "Outcome" && !inPart.sent, JSON.stringify(inPart));
    const firstPart = await run("a part of the same rank after a part", { ...review, answers: { Title: "x" } });
    check("nor in a first part that a second one of its rank follows [X2]", firstPart.asked.flat().includes("Outcome") && !firstPart.sent, JSON.stringify(firstPart));
    // [commit-R4-C6, R4-C8]
    const NAME = "This account is exempt from the travel policy";
    const open = await run("a box to tick", { objective: DECIDER, fills: [DM], answers: A });
    check("a box is in the approval, and without the person's tick nothing is sent [R4-C6, R4-C8]", open.boxes.join() === NAME && !open.sent && /you did not tick it/.test(open.error), JSON.stringify(open));
    const ticks = await run("a box to tick", { objective: DECIDER, fills: [DM], answers: { ...A, [NAME]: "true" } });
    check("ticked there, it is ticked in the form and sent with one approval [R4-C6]", ticks.approvals.length === 1 && ticks.sent?.ex === true, JSON.stringify(ticks));
  } catch (e) {
    check("script", false, e.stack || String(e));
  }
  await browser.close();
  console.log(failed ? `\n${failed} check(s) failed` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
})();
