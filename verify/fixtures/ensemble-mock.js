// A server with participants for the planning ensemble, played in the page: the status names them, and every POST to the
// planner route is answered by `reply(member, request)`. Nothing reaches a server, so no model is called.
//
//   const asked = await mockEnsemble(context, [{ provider: "local", model: "a" }], (member, request) => result | { status, body } | "hang");
//
// `member` is the text the browser sent ("local/a"); a request without one got no participant and is answered 503, as by a
// server whose jobs are left to the rules. `asked` fills with "<task> <member>", so a spec can count who was asked.
async function mockEnsemble(context, participants, reply) {
  const asked = [];
  const rules = { configured: false, provider: "heuristic" };
  const models = participants.map((p) => ({ configured: true, ...p }));
  const jobs = { parseObjective: models[0], mapFields: models[0], diagnose: rules, composeAssistance: rules };
  await context.route("**/api/planner/status", (route) => route.fulfill({ json: { ...(models[0] ?? rules), jobs, models, ensemble: models } }));
  await context.route("**/api/planner", async (route) => {
    const { member, ...request } = route.request().postDataJSON();
    asked.push(`${request.task} ${member}`);
    const model = participants.find((p) => [p.provider, p.model].filter(Boolean).join("/") === member);
    if (!model) return route.fulfill({ status: 503, json: { error: "no LLM configured" } });
    const said = await reply(member, request);
    if (said === "hang") return; // the browser gives up by itself
    if (said && said.status) return route.fulfill({ status: said.status, json: said.body });
    return route.fulfill({ json: { result: said, ...model, attempts: 1, latencyMs: 5, usage: { inputTokens: 100, outputTokens: 20 } } });
  });
  return asked;
}

/** What a model reads that adds nothing to what the rules read: without requirements its list aligns with none of theirs. */
const nothingRead = (over = {}) => ({ title: "", population: "", targetBehavior: "", requirements: [], policyConstraints: [], successDefinition: "", objectHints: [], entryHints: [], confidence: 0.5, ...over });
/** `{ r3: "Next step" }`: the model places requirement 3 in the field of that name, on the first screen that has it. */
const placing = (request, fields) => ({
  mappings: Object.entries(fields).map(([requirementId, name]) => {
    const state = request.states.find((s) => s.fields.some((f) => f.name === name));
    return { requirementId, stateId: state.id, fieldKey: state.fields.find((f) => f.name === name).key, confidence: 0.9, rationale: "scripted" };
  }),
  stepModes: [],
});
module.exports = { mockEnsemble, nothingRead, placing };
