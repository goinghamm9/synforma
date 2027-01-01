This file is temporary: it is removed again before the pull request is merged.

# Name reader and gate, review round 1: the findings as the three reviewers reported them

The section "Decided on 1 January at 20:04 UTC, after the first attack" of the repair document (z-vocabulary.md, twelve
points) decides them, also against a suggested fix. All findings were demonstrated.

## Findings

### The reader of names

- **names-1, critical.** "Cancel" is a way out in "Cancel subscription?" as soon as the dialog has a second title such as
  "Summary". Cause: `ambiguousAnswer` reads the joined title as one, so a last word that proves a noun in one part excuses
  the instruction in the other. Input: button "Cancel" in "Cancel subscription? · Summary" (also Overview, Details, Status,
  History; "Close period · Summary"; one title: "Cancel order status"). Discovery clicks it, a run asks nothing.
- **names-2, critical.** Discovery clicks menu items whose listed instruction is cleared by another word. Cause:
  `verbPosition` takes a verb for a noun because of a last word, a word in front or "return and". Input: menu items "Archive
  report", "Trash report", "Pay report", "Transfer policy", "Run payroll report", "Update status", "Sign policy", "Place
  orders", "Complete requests", "Bulk update", "Mark complete", "Quick order", "Return and refund", "Return PO-1042 and
  refund". Looser than the base: "Return #42 and refund", "Back $5 and pay".
- **names-3, critical.** The way out counts as harmless where the title says cancel, end, keep or dismiss in a form the
  lists lack. Cause: short lists read the title, and a title they cannot read makes the way out safe. Input: "Cancel" in
  "Terminate membership?", "Termination of contract", "Abort the job?"; "Dismiss" in "Employee dismissal"; "Cancelar" in
  "¿Cancelas tu plan?"; "No" in "Leave your plan active?", "Renewal of your plan"; "Back" in "Return to the free plan?".
- **names-4, major.** The tail of "More options for …" is taken for a record's name when it holds an instruction or an
  agreement. Cause: `readsAsName` looks for reasons against a name instead of accounting for the tail. Input: "More options
  for Acme/delete", "… Acme • pay", "… Acme pay now", "… Acme transfer 50 to Bob", "… your order pay", "… removal of Acme",
  "… Acme deleteall", "… Acme löschen", "… Acme i agree", "… Acme 50 USD", "… transfer".
- **names-5, major.** Words that show are safe in a dialog whose title proposes exactly that act. Cause: only six of them
  are compared with the title, in one spelling. Input: "Show" in "Show salary to the team?", "Reload" in "Reload your
  card?", "Hide" in "Hiding your profile", "Edit" in "Edit live prices?", "Mostrar" in "¿Mostrar su salario?".
- **names-6, major.** Agreement is safe wherever the page does not mark the dialog with a role. Cause: an agreement is
  unknown only when the snapshot found a dialog. Input: a plain `<div>` with "By continuing you accept the new terms." and
  a button "I understand"; "Done for all", "OK to all".
- **names-7, major.** Words with a business meaning are left in the interface lists, and cancel or close in front of them is
  safe. Cause: the interface lists. Input: "Close tab", "Cancel changes", "Cancel section 12", "Cancel options", "Cancel
  selection", "Cancel list", "Cancel PO-1042 next", "Cerrar cambios".
- **names-8, major.** Texts in which somebody decides, evaluates, agrees or signs are routine, and the agent chooses the
  person. Cause: gaps in `JUDGMENT_WORDS`. Input: "Who makes the decision", "The manager decides", "Final decision",
  "Evaluated by", "Agreed by", "Accepted by", "Consent given", "Signed by the director", "Checked by", "Recommended by",
  "Go/no-go", "Sign it all off", "Sign - off", "Aprroved by", "Appr. by".
- **names-9, major.** A judgment word inside a name in camel case is not seen. Cause: `needsJudgment` matches the text as
  written. Input: "managerApproval", "isApproved", "signedOffBy", "QAReview", "L1Approval", "costBudget".
- **names-10, major.** Spanish requirement texts are routine. Cause: the list is English. Input: "Aprobado por",
  "Autorizado por", "Revisor", "Firmado por", "Visto bueno del jefe", "Decisión", "Evaluación", "Presupuesto aprobado".
- **names-11, minor.** Numbers with a mark between them, and combining marks, are passed over. Cause: only some separators
  make a figure; combining marks are dropped. Input: "Continue 12, 50", "Continue 49. 99", "Continue 12-50", "Continue
  1/2", "Continue ~20", "Continue ⑤", "OK" with U+20E3, "Next" with U+20E0, "Next PAY-20", "Next USD-50".
- **names-12, minor.** A control's hidden label is read and its visible text is not. Cause: the reader gets one name.
  Input: `<button aria-label="Close">Close account</button>`.

### Discovery, runs and Undo

- **flows-1, critical.** Discovery reads one control and clicks another. Cause: discovery clicks without a check on the live
  target, and the driver re-grounds on the nearest name. Input: "Continue" renamed "Continue and pay $49.99" once a field is
  filled; "Next" renamed on a validation retry; `restore()` replaying the link "Orders" on a page that has only "Cancel
  order"; menu item "Duplicate project" gone and "Delete project" taken; a checkbox that replaces itself.
- **flows-2, critical.** A run flips a switch outside a form without asking. Cause: a check is a draft by its kind alone.
  Input: a switch "Publish site" outside any form, next to a form with "Headline" and "Save site"; "Send invoices
  automatically"; "Cancel subscription at renewal".
- **flows-3, major.** The runner takes "Next PO-1043" for the forward step. Cause: `WIZARD_NAV_RE` plus "safe" is enough.
  Input: a planned "Next" that is gone while "Next PO-1043" is there; a pager in front of the form's own "Next".
- **flows-4, major.** Discovery changes values that are items of a menu. Cause: only `commit` is looked at for a menu item.
  Input: menuitemradio "Public to customers", menuitemcheckbox "Customer notifications".
- **flows-5, minor.** Stored approvals keep a dialog's title and a hash of its text. Cause: only `dialogText` is removed.
  Input: a dialog 'Continue with "Merger with Northwind"', where a person had typed that title.
- **flows-6, minor.** Undo can leave the form it restores. Cause: "Back to …" is safe as a click. Input: "Back to results",
  "Back to list", "Back to home".
- **flows-7, minor.** `aria-expanded` or `aria-haspopup` lifts an unknown name to routine, also for an agreement and an
  amount. Cause: the evidence counts for every unknown. Input: "OK" with `aria-haspopup` in "New terms"; "Continue -
  $49.99" with `aria-expanded="false"`.

### The gate

- **parity-1, major.** The gate proceeds on judgment fields and first-person statements. Cause: parity is checked against
  the classifier and not against what Synforma does. Input: type or select "Approved by", "Reviewer", "Decision maker";
  check "I agree to the terms", "I certify that the data is correct".
- **parity-2, major.** A control described with its name is not judged when the kind is navigate or wait. Cause: `comesTo`
  leaves the two out. Input: navigate, link "Delete account", url "/x/9"; wait, button "Delete account".
- **parity-3, major.** A link with an unknown name of four words or more proceeds although its address repeats the name.
  Cause: an exception by length in `addressVouches`. Input: "Upgrade to the business plan" at
  /upgrade-to-the-business-plan; "Konto jetzt endgültig löschen".
- **parity-4, major.** The same cause as names-3, seen at the gate. Input: "No" in "Maintain your plan?"; "Cancel" in "Abort
  PO-1042?", "Call off the meeting?", "Beëindigen?".
- **parity-5, major.** British spellings and "finalize" are missing from the commit words. Cause: one spelling per verb.
  Input: menu item and checkbox "Authorise payment"; /orders/7/authorise; "Finalise setup"; /orders/7/finalize.
- **parity-6, minor.** A link that stays on the page is judged by the words of the address the agent is already on. Cause:
  the resolved address is read whole. Input: "Next" at "#details" or "?page=2" while on /approve/requests.
- **parity-7, minor.** The rule named is "kind" when another rule decided. Cause: the nested judgement's rule is lost.
  Input: check, button "Next", dialog "Are you sure?".
- **parity-8, minor.** Published principles about addresses, amounts and numbered records are not true as written. Cause:
  hand-written sentences beside chosen examples. Input: /orders/create, /pedidos/7/pagado, "Proceed for 99", "Cancel PO
  1042".
- **parity-9, minor.** Names of secrets next to the listed ones proceed. Cause: fixed phrases. Input: "SMS code",
  "Confirmation code", "Passkey", "Seed words", "Credit card", "Código SMS", "Passwörter".
- **parity-10, minor.** One allowed request blocks the server for about a second. Cause: overlapping stretches of an address
  are classified, several times per action, without a bound. Input: 20 actions with a url of 1,999 characters.

## Too strict

- Practice applications: three answers changed and none breaks a run ("I understand" in "Data quality reminder", intended;
  "More options for order_items" and "More options for Release notes summarizer", which open without a question).
- After a word that only reads: "Edit PO-1042", "Refresh PO-1042", "View #42", "View 1.2.3", "Show 20%".
- Decoration taken for a symbol: "Done ✓", "OK ✔", "Close ❌", "Search 🔍", "Next 🡒".
- Agreement in "Information", "Keyboard shortcuts" and the like: decided, one question each.
- 244 of 402 ordinary names are unknown on a button ("View invoice", "Search customers", "Sort by name", "Load more"), as
  before this work. "Clear search" and "Clear filters" are commits, "Reset filters" and "Remove filter" destructive.
- Judgment words flagged without a person's call in them: "Order confirmation number", "Confirm password", "Verification
  code", "Validation rule", "Budget code", "Buyer email", "Sponsor ID", "GPS accuracy" and the like.
- The gate: paging and in-page links on /approve/requests (parity-6); /orders/7/cancel-policy and the like are person_only;
  "Close this" asks; Cancel and Close ask in "Closing balance".

## Rules no spec held

Changed in a private copy without a failure:

- Words: `NOUN_HEADS` gained table and record; `KEEPING`, `KEEPING_TOO` and `CANCEL_ELSEWHERE` lost entries; `ALSO_WORK` lost
  its plurals; `SMALL_WORDS` gained your, with, me; `DECORATION` gained pictographs; `ENDS_A_NAME` lost dashes and the pipe;
  `DESTRUCTIVE_PHRASES` lost "empty bin" and "throw away"; `DESTRUCTIVE` lost disburse, remit, kill and ban; `RUN_VERBS`
  lost execute and release; `COMMIT` lost merge and restore.
- No check covers a dialog with two titles, or "a listed instruction plus any word is at least a commit".
- explorer.ts: `!a.commit` for the menu buttons it opens; `a.commit` for the disclosures it expands. ledger.ts: the live
  check on Undo's Back click. runner.ts: `!a.commit` in `wayThrough`; disclosure semantics inside a dialog.
- No spec changes a control between discovery's reading and its click.
- The gate: principle texts can be turned into their opposite; an own rule's `because` and several reasons can be replaced;
  "respuesta de seguridad" can go from the secrets; a press with an empty key is not held.

## Checked and found sound

- Identifiers after cancel, close, end and stop; invisible, full-width, circled and mathematical letters; look-alikes and
  other scripts are unknown; words run together; currency signs, percentages, decimals and numbered references.
- All links, forward steps and ways out of the five practice applications. Discovery's measured lists are the same as the
  builder's before and after, and all ten default runs complete 5 of 5.
- The assistant's reviewer field: an agent never entered a value. The dialog's text in a request shows no field value and is
  not in the browser's storage.
- Over 150,000 generated descriptions the gate was never looser than `classifyAction` or `readAddress`, never stricter
  without a rule, never threw and never repeated the caller's own word.
- The endpoint: tokens, origins, methods, content types, sizes, batches, slow bodies and rate limits.

## What was done, by cause

- A word beside another, or a title, excused a control (names-1, 2, 3, 4, 5, 7, 11, parity-4): nothing in a dialog is safe by
  its name, and a listed word counts wherever it stands. The functions that excused one are gone. Held by generated names,
  titles and second titles in `verify/names.spec.ts`.
- An agreement counted as navigation outside a marked dialog, and evidence spoke for any name (names-6, flows-7): agreement is
  safe nowhere, and evidence speaks only for a name the reader has nothing against.
- The verdict did not belong to the control that was clicked (flows-1, names-12): discovery checks every click and entry on the
  live target, and what a control shows is read beside its hidden label.
- An entry was a draft by its kind (flows-2, 4): one function says whether it is, for discovery, runs, Undo and the gate.
- Each place had its own pattern for a step of the form (flows-3, 6): one reader.
- A dialog's words were stored (flows-5): neither the text, nor a print of it, nor the title, nor the section and key that
  repeat the title.
- The gate compared itself with the classifier and not with a run (parity-1, 2, 3, 6, 7, 8, 10): it reads judgment fields and
  statements as a run does, and generated checks repeat each published principle word for word.
- Lists with one spelling, one language or one word order (names-8, 9, 10, parity-5, 9): completed. They only add care.
