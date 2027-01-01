/**
 * The recorded discovery states (verify/fixtures/discovered) are usable: each loads, the rules read its objective, and
 * the rules plan a workflow that ends in a commit step from its states.
 * Run: npx tsx verify/discovered.spec.ts
 */
import { createGraph } from "../lib/synforma/graph/work-graph";
import { HeuristicPlanner } from "../lib/synforma/planner/heuristic";
import { TARGET_APPS } from "../lib/synforma/targets";
import { DISCOVERED_TARGETS, loadDiscovered } from "./fixtures/discovered";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failed += 1;
}

(async () => {
  check("there is a recording for every target", JSON.stringify([...DISCOVERED_TARGETS].sort()) === JSON.stringify(TARGET_APPS.map((t) => t.id).sort()));
  const planner = new HeuristicPlanner();
  for (const id of DISCOVERED_TARGETS) {
    const fixture = loadDiscovered(id);
    const { appName, startUrl, objective, states } = fixture;
    const target = TARGET_APPS.find((t) => t.id === id);
    const ids = new Set(states.map((s) => s.id));
    check(`${id}: the fixture loads`, fixture.target === id && states.length > 0 && states.every((s) => Array.isArray(s.page.fields) && Array.isArray(s.page.actions)), `${states.length} states`);
    check(`${id}: state ids are unique and every parent is in the recording`, ids.size === states.length && states.every((s) => !s.parentId || ids.has(s.parentId)));
    check(`${id}: name and objective are the target's own`, appName === target?.name && objective === target?.objective);
    // The registry adds the base path of a sub-path deployment; the recording has none.
    check(`${id}: addresses are relative to the site`, Boolean(target?.baseUrl.endsWith(startUrl)) && states.every((s) => s.url.startsWith(startUrl)) && !/https?:\/\/|localhost|127\.0\.0\.1/.test(JSON.stringify(fixture)));

    const parsed = await planner.parseObjective({ objectiveText: objective, appName });
    check(`${id}: the rules find requirements in the objective`, parsed.requirements.length >= 1, `${parsed.requirements.length}`);
    const { steps } = await planner.inferWorkflow({ parsed, states, graph: createGraph(`g_${id}`), startUrl });
    check(`${id}: the rules plan a workflow that ends in its only commit step`, steps.filter((s) => s.commit).length === 1 && steps[steps.length - 1].commit, `${steps.length} steps`);
    check(`${id}: a requirement is placed on a step`, steps.some((s) => s.requirementIds.length > 0));
  }
  console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
  process.exit(failed ? 1 : 0);
})();
