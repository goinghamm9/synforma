// A stand-in for a language-model planner that is configured and too slow: every call waits and then answers the
// route's own 504. Used by the specs that check what a person sees while Synforma waits for a model.
async function mockSlowPlanner(context, delayMs, log = []) {
  await context.route("**/api/planner/status", (route) => route.fulfill({ json: { configured: true, provider: "claude", model: "claude-opus-5-6" } }));
  await context.route("**/api/planner", async (route) => {
    log.push(route.request().postDataJSON().task);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    await route.fulfill({ status: 504, json: { error: "planner timed out", provider: "claude", model: "claude-opus-5-6", attempts: 1, latencyMs: delayMs } }).catch(() => {});
  });
}
module.exports = { mockSlowPlanner };
