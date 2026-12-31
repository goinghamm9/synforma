// The person of the browser specs: what somebody who knows the deal answers for the judgment fields. Specs pass it openly
// (`act(ctx, true, { answers })`); nothing in the product or in the engine knows these values.

/** The two requirements of the CRM's default objective that the rules flag, on both interface versions. */
const CRM_PERSON = { r1: "Helen Marsh — VP Operations", r2: "Approved" };

const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

/** Answers for every field of the CRM form when a model flags all five requirements. The first name is the current release's, the second the update's. */
const crmPersonForAll = () => ({
  ...CRM_PERSON,
  r3: "This quarter",
  "Northwind Systems": "false",
  "Contoso Cloud": "false",
  Fabrikam: "false",
  "None identified": "true",
  "Next step": "Site walkthrough",
  "Next action": "Site walkthrough",
  "Next step date": inDays(5),
  "Next action date": inDays(5),
  "Follow-up date": inDays(5),
});

module.exports = { CRM_PERSON, crmPersonForAll, inDays };
