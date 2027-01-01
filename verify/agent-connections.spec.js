// Settings → Agent connections (production server on :3000, or BASE_URL).
// Run from synforma/: CHROMIUM_PATH=/path/to/chrome node verify/agent-connections.spec.js
// The server runs without SYNFORMA_MCP_TOKEN: the endpoint is off and the section says how to turn it on. Then the same
// section with a status served by the browser (on, and missing as in the static export), the command to copy, the
// gate tried by hand, that nothing entered there is sent or stored, and mobile width.
const { chromium } = require("playwright");
const BASE = process.env.BASE_URL || "http://localhost:3000";
let failed = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); if (!ok) failed += 1; };

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE).origin });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const section = page.locator("#agents");
  const status = page.getByTestId("agents-status");
  const verdict = page.getByTestId("gate-verdict");
  const result = page.getByTestId("gate-result");
  const open = async () => { await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" }); await status.waitFor({ timeout: 20000 }); };

  // ── The endpoint without a token ──
  const answer = await page.request.get(`${BASE}/api/mcp/status`);
  check("status route: not configured, and nothing else", (await answer.text()) === '{"configured":false}');
  const off = await page.request.post(`${BASE}/api/mcp`, { data: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  check("POST /api/mcp without a token on the server → 404", off.status() === 404, String(off.status()));

  // ── The section ──
  await open();
  check("the section renders", await section.getByRole("heading", { name: "Agent connections", exact: true }).isVisible());
  const contents = await page.getByRole("navigation", { name: "Contents" }).getByRole("link").evaluateAll((links) => links.map((a) => a.getAttribute("href")));
  check("the contents list it after Decisions", contents.indexOf("#agents") === contents.indexOf("#decisions") + 1 && contents.includes("#agents"), contents.join(" "));
  const statusText = await status.innerText();
  check("status: off, names the variable and its minimum length", (await status.getAttribute("data-configured")) === "false" && /SYNFORMA_MCP_TOKEN/.test(statusText) && /at least 32 characters/.test(statusText));
  check("it says that the gate does not control the agent", await section.getByText("The gate judges what an agent tells it. It does not control the agent.").isVisible());

  const expected = `claude mcp add --transport http synforma ${new URL(BASE).origin}/api/mcp --header "Authorization: Bearer YOUR_TOKEN"`;
  check("the command has this site's address and a placeholder", (await page.getByTestId("agents-command").innerText()).trim() === expected);
  await section.getByRole("button", { name: "Copy command" }).click();
  await section.getByText("Copied.").waitFor({ timeout: 5000 });
  check("Copy puts the command on the clipboard", (await page.evaluate(() => navigator.clipboard.readText())) === expected);

  // ── The gate ──
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  const stored = () => page.evaluate(async () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, (await indexedDB.databases()).map((d) => d.name), await caches.keys()]));
  const before = await stored();
  const tryGate = async ({ name = "", role = "button", dialog = "", kind = "click", form = "" }) => {
    await page.getByTestId("gate-kind").selectOption(kind);
    await page.getByTestId("gate-role").selectOption(role);
    await page.getByTestId("gate-name").fill(name);
    await page.getByTestId("gate-dialog").fill(dialog);
    await page.getByTestId("gate-form").selectOption(form);
    return { verdict: await verdict.getAttribute("data-verdict"), text: await result.innerText() };
  };
  for (const [label, action, want, says] of [
    ["Delete account", { name: "Delete account" }, "person_only", /D: External or destructive[\s\S]*the word “delete”[\s\S]*Do not perform it/],
    ["Next", { name: "Next" }, "proceed", /A: Read \/ navigate[\s\S]*the word “next”[\s\S]*Perform it/],
    ["Create order", { name: "Create order" }, "ask_person", /C: Consequential write[\s\S]*the word “create”[\s\S]*Show a person/],
    ["Delete order", { name: "Delete order" }, "person_only", /the word “delete”/],
    ["Frobnicate, a name nothing recognises", { name: "Frobnicate" }, "ask_person", /nothing in its name says what it does/i],
    ["no name", { name: "" }, "ask_person", /has no name/],
    ["Continue in \"Delete all records?\"", { name: "Continue", dialog: "Delete all records?" }, "person_only", /The dialog's name, the word “delete”/],
    ["OK in \"Are you sure?\"", { name: "OK", dialog: "Are you sure?" }, "ask_person", /nothing in the dialog's name says what going ahead does/i],
    ["Cancel PO-1042", { name: "Cancel PO-1042" }, "person_only", /the word “cancel”/],
    ["Continue - $49.99", { name: "Continue - $49.99" }, "ask_person", /holds an amount, a percentage or a numbered reference/],
    ["switch Dark mode", { name: "Dark mode", role: "switch" }, "ask_person", /takes effect at once[\s\S]*The control's role/],
    ["checkbox Newsletter", { name: "Newsletter", role: "checkbox", kind: "check", form: "yes" }, "proceed", /as long as it is in a form that is not sent yet/],
    ["checkbox Newsletter, nobody says where", { name: "Newsletter", role: "checkbox", kind: "check" }, "ask_person", /nothing says whether the control stands in a form/i],
    ["checkbox Newsletter outside a form", { name: "Newsletter", role: "checkbox", kind: "check", form: "no" }, "ask_person", /may take effect at once/],
    ["type in Approved by", { name: "Approved by", role: "textbox", kind: "type", form: "yes" }, "person_only", /own words ask for a person's judgment/],
    ["Cancel in \"Terminate membership?\"", { name: "Cancel", dialog: "Terminate membership?" }, "ask_person", /answer to what the dialog proposes/],
    ["link Löschen", { name: "Löschen", role: "link" }, "ask_person", /nothing in its name says where it leads/i],
    ["expand a button Löschen", { name: "Löschen", kind: "expand" }, "ask_person", /nothing in its name says what it does/i],
    ["type in Password", { name: "Password", role: "textbox", kind: "type", form: "yes" }, "ask_person", /a person decides whether a secret is entered/i],
    ["tab Delete all", { name: "Delete all", role: "tab" }, "person_only", /D: [\s\S]*the word “delete”/],
    ["View PO-1042", { name: "View PO-1042" }, "proceed", /the word “view”/],
    ["Done in \"Settings\"", { name: "Done", dialog: "Settings" }, "ask_person", /nothing in the dialog's name says what going ahead does/i],
    ["Create order with no known role", { name: "Create order", role: "" }, "ask_person", /C: /],
    ["type in Amount", { name: "Amount", role: "textbox", kind: "type", form: "yes" }, "proceed", /B: Reversible write/],
    ["a script", { name: "Next", kind: "script" }, "person_only", /D: External or destructive/],
  ]) {
    const got = await tryGate(action);
    check(`gate: ${label} → ${want}`, got.verdict === want && got.text.includes(want) && says.test(got.text), got.text.replace(/\s*\n\s*/g, " | "));
  }
  check("nothing entered is sent", requests.length === 0, requests.join(" "));
  check("nothing entered is stored", (await stored()) === before);

  // ── Other answers of the status route, served by the browser ──
  await context.route("**/api/mcp/status", (route) => route.fulfill({ json: { configured: true } }));
  await open();
  check("status: on", (await status.getAttribute("data-configured")) === "true" && /^On\b/.test(await status.innerText()));
  for (const [label, reply] of [["missing, as in the static export", { status: 404, contentType: "text/html", body: "<h1>404</h1>" }], ["a page instead of an answer", { status: 200, contentType: "text/html", body: "<h1>Synforma</h1>" }]]) {
    await context.unroute("**/api/mcp/status");
    await context.route("**/api/mcp/status", (route) => route.fulfill(reply));
    await open();
    check(`status ${label}: not available in this build, and no command`, /Not available in this build/.test(await status.innerText()) && (await page.getByTestId("agents-command").count()) === 0);
    check(`status ${label}: the gate still answers`, (await tryGate({ name: "Delete account" })).verdict === "person_only");
  }
  await context.unroute("**/api/mcp/status");

  // ── Mobile width ──
  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  await section.scrollIntoViewIfNeeded();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("390 px: no sideways scrolling", overflow <= 0, `${overflow} px`);
  // Whatever is entered, and whatever the answer repeats: one word without a place to break must not widen the page.
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const [label, action] of [["a dialog's title", { name: "OK", dialog: `Cancel ${"x".repeat(293)}` }], ["a name", { name: "x".repeat(300) }], ["a hash in a title", { name: "OK", dialog: "Cancel 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b?" }]]) {
      await tryGate(action);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`${width} px: no sideways scrolling with ${label} in one long word`, wide <= 0, `${wide} px`);
    }
    // The answer's own layout, with a word longer than the gate repeats today.
    const inner = await result.evaluate((box) => { box.querySelector("p").textContent = "x".repeat(300); box.querySelectorAll("dd").forEach((dd) => { dd.textContent = "x".repeat(300); }); return document.documentElement.scrollWidth - document.documentElement.clientWidth; });
    check(`${width} px: the answer breaks a long word`, inner <= 0, `${inner} px`);
    await open();
  }
  check("no page errors", errors.length === 0, errors.join(" | "));

  console.log(failed ? `\nFAIL ${failed}` : "\nALL PASS");
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
