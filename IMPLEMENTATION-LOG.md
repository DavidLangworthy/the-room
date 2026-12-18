# Implementation log: Room of Models, version 2

Every judgment call made while building the à la carte room, one or two lines each,
written as the work went. The design is David's design doc ("À la carte room:
requirements and design proposal", revision 61). Where this log and the doc disagree,
the doc wins and the disagreement is a bug.

## Release 1: the conversation engine (requirements A1–A13, B1–B5, D12)

### How it ships
- **Behind a flag.** Version 2 lives at `/v2/`. `site/boot.js` sends `/?version=2` there;
  without the flag it does nothing. Version 1 is unchanged apart from that one script tag.
- **One address.** On the default Azure hostname, the v2 page redirects to
  `roomofmodels.site` (doc: "One address"), so browser storage never splits across two
  origins once history ships. Version 1 is not redirected. The `www` certificate error needs
  an Azure change and is left to David.
- **Shared files.** v2 uses `/styles.css` plus `v2/v2.css`, and the same diagram file. The
  How it works figure and caption are copied verbatim; the SVG is untouched.

### The engine
- **One record, derived message lists.** `site/v2/engine.js` has no DOM. Each turn stores a
  frame: the prompt it used and the ids of every item its message contained. The exact text
  sent is rebuilt from that, so nothing is stored twice and a reopened conversation sends
  exactly what a live one would (tested by rebuilding from JSON).
- **Templates now, editing later.** The built-in instructions are already templates with
  named placeholders (`{question}`, `{other answers}`, `{who else was}`, ...), so release 2
  edits wording without touching the engine. `test/prompts.mjs` proves each expansion equals
  the v1 function, for one to four other models.
- **Directed's step names are v1's round names** (Independent, Critique, Reconsider,
  Exchange), so its synthesis transcript, and every request, is byte-identical to v1.

### Defaults taken where the spec is silent (handoff §7), with what was decided
1. **Revise wording**: the doc's draft, verbatim, after a new lead-in: "Here is what the
   others have said since you last heard from them:".
2. **Revise as the first sight of the room**: a model not yet shown another answer gets
   the critique's reveal sentence, then the Revise instruction (`revise, first sight`).
3. **Catch-up block**: answers in v1's form (`--- Claude (Anthropic) said ---`). The user's
   own messages are labelled `--- The person who asked the question said, to the whole room ---`
   and `--- ... said, to Claude (Anthropic) alone ---`.
4. **Labels after the reveal**: "Said to the whole room:" and "Said to you alone, not to the
   whole room:". Before the reveal a message goes exactly as typed (A6, B5).
5. **A model that never saw the question** gets v1's restatement ("The question put to the
   room was: ...") at its first successful step of any kind, follow-ups and replies included.
6. **Synthesis transcript**: every step in record order, each under v1's `===== ROUND: name =====`
   header, with user messages and replies labelled. *Changed from the handoff's "page order":*
   record order is the order things were said, which is what "the entire conversation, in
   order" in the synthesis prompt claims. Earlier syntheses are never included, and are never
   shown to a seated model.
7. **Who may synthesize**: seated models only. Default GPT when seated, else the first seat.
   The pick is remembered in this browser (`clock.synthesizer`), beside `clock.team`.
8. **Highlight**: after Ask or a follow-up, Cross review; then Revise; then Synthesize; none
   after a synthesis. A reply does not move it. If the highlighted step is not available the
   next one along the path is highlighted.
9. **Stop**: finished answers are kept; answers in flight are stopped failures (A7 applies).
10. **Directed's exits**: fewer than two answering goes straight to the synthesis, as in v1.
    *Corrected:* v1 checked "fewer than two" before "every seat failed", so an all-failed first
    round went on to synthesize nothing; and an all-failed last round stopped without a
    synthesis even when earlier rounds had answers. v2 stops only when no model has answered
    anything, which is what v1's own notice ("rather than synthesizing nothing") intends.

### Judgment calls of my own
- **Who sits a cross review out**: a model with nothing unread. A model not yet shown the
  room also needs another model's answer to read, since the step that reveals the room is
  about the others' answers; once revealed, an unread message from the user is enough.
  *(Changed after review F2: at first an unread user message never counted.)*
- **Revise asks every seated model** (A10). One with nothing new gets the draft sentence
  alone (`revise, nothing new`). The only one left out is a model not yet shown the room with
  no other answer to see. Revise is offered whenever two models have answered.
  *(Changed after review F3: at first it skipped models with nothing new or no answer.)*
- **Cross review wording per model**: Critique until that model has seen the room, then
  Reconsider. A "closing word" link runs Exchange (Critique for anyone not yet revealed).
- **One step at a time.** While a step runs, the step buttons and Reply are disabled.
- **The turn count** in the ledger counts usable answers, syntheses included. Money counts
  every billed turn, as in v1.

### Cross-vendor review, round 1 (GPT-6.3 Astra via Codex, read-only)
15 findings: 2 blockers, 5 major, 8 minor. All fixed in one commit, each with a test that
fails on the reviewed code (except F8, which strengthened a test of behaviour that was right).
- **F1** (blocker) The restatement "The question put to the room was" reached a model before
  the reveal, through a follow-up or reply after it failed Ask. Before the reveal it now reads
  "The question was: ..." (`restate, blind`).
- **F6** (blocker, inherited from v1) A stream ending in `finish_reason: "error"` or
  `"content_filter"` with no separate error counted as a whole answer. Both are failures now.
  Version 1 still has this; it is not changed here because version 1 is the live default.
- **F10** Each step now records the wording of every template it sent (`step.sent`), so a
  reread conversation uses the words actually sent, not the current built-ins. This also
  carries release 2's edited instructions.
- **F2, F3** participation rules, above. **F4** Directed's synthesizer is chosen on the ask
  page before the run. **F5** reply drafts survive other steps and printing.
- **F7, F8** the blindness and Stop tests now cover a failed Ask followed by a follow-up, and a
  partial answer streamed before Stop.
- **F9, F14** error codes and usage figures from responses are coerced or ignored unless they
  are what they claim to be. **F11** the user's own words are escaped, not formatted, in the
  download, as on the page. **F12** the download numbers steps as the page does and claims an
  argument only if one ran. **F13** only the synthesis's last line is its confidence.
  **F15** Save as PDF and Download work for any conversation with a step in it.

### Cross-vendor review, round 2: verifying the repair
Astra re-checked every fix: 14 of 15 FIXED, F12 PARTLY FIXED, and three regressions.
- **F12** finished: the download claims an argument only for cross reviews or revises that
  produced answers ("round after round" only for more than one).
- **R1** (major) a synthesizer picked during a conversation was not the one the ask page showed
  for the next Directed run. Both pickers now show one remembered choice.
- **R3** an all-failed conversation, now downloadable, said every model answered. It now says
  each model was asked.
- **R2** records written by the pre-repair engine (with `step.instructions` or
  `conv.defaults`) would replay with the built-in wording. Not fixed: that engine was never
  deployed, so no such record exists; the format number stays 1.

### Open decisions built to the doc's recommendation (release 1)
- Other models read a reply thread at the next cross review or revise (B4).
- One instruction per step, the same for every model.
- A follow-up to the room is answered by each model alone (A4).

## Release 2: instructions (requirements C1–C9)

- **Where it lives.** An "Instructions" link on the ask page and on the next step bar opens a
  panel to edit the wording before a step (C4, C5). Every finished step has its own link, and
  every reply its "What it was sent", which open the same panel read-only (C2, C3).
- **Three levels, in order:** an edit for the next step, then the user's saved default, then the
  built-in text. "Use for the next step" applies once and is cleared when that step is sent;
  "Save as my default" keeps it in this browser (`clock.instructions`; release 3 moves it into
  history's settings). "Reset to original" is per wording and takes effect at once (C6); "Reset
  all to original" clears every edit and default.
- **What is editable.** The step instructions, the standing instructions (blind and room), the
  note's introduction, and the small print (restatements, the after-reveal labels). The
  question and the user's messages are not instructions and are always sent as typed.
- **Placeholders** show as `{other answers}` etc. Removing one gives a warning under the box,
  not a block (C4). A placeholder is filled only with what that step may show, so a blind
  wording that asks for `{other answers}` gets the braces back as typed (C8).
- **Notes (C9).** Text in the box sent with Cross review, Revise, Closing word or Synthesize is
  added after that step's instruction as "A note from the person who asked the question, for
  this step only: ...". Sent with "Send to the room" it is the follow-up itself. A hint under
  the box says so whenever it has text.
- **Edited mark (C7).** A step whose recorded wording differs from the built-in text carries an
  "edited instructions" mark on the page and in the download; a saved default counts as edited,
  because the built-in text is what the page promises by default.
- **Directed** uses saved defaults and any edit made for the next step, on every round.

### Cross-vendor review of release 2 (GPT-6.3 Astra, read-only)
22 findings: 1 blocker, 12 major, 9 minor. All four suites passed despite them. Two rules
came out of the review and now govern every wording the user can change:
- **The other answers go only where `{other answers}` is.** A cross review or revise whose
  wording drops it shows a model nothing, so it reveals nothing (blind system prompt, no
  `{who else was}`), and nothing in it counts as read (F1, F14 — the blocker).
- **The user's own words are always sent.** A wording that drops `{question}`, `{message}`
  or `{note}` gets the user's words added after it, so nothing typed is lost and the seen
  rule stays true (F7, F8, F20).
- **An edit for the next step is used by the first step that sends that wording**, and only
  if the step's requests actually left the page. So in Directed it goes to one round, not all
  (F4); Closing word cannot use up its edit by running as a first cross review, and is
  offered only once a model has seen the room (F11); a step that failed inside the page keeps
  the edit and the note (F21). The panel's copy says "used once, by the next step that needs it".
- **A user writing another model's name into a blind wording** is the user telling it; the
  page cannot unsay the user's words. It now warns, under the field, before anything is sent
  (F6). C8 holds for everything the page itself inserts.
- Also: Ask, and follow-ups and replies before the reveal, have editors (F9); an edit for the
  next step does not follow into a new conversation (F10), and shows on the ask page; edited
  replies and failed syntheses are marked in the download (F2, F3); a refused save says so
  (F12); the per-model view includes answers still arriving (F13); keys with characters a
  header cannot carry are refused at entry (F21); the dialog is named, warnings are tied to
  their fields and announced, long blocks are keyboard-scrollable (F17, F18); step headers
  wrap on a phone (F19); the hint names Closing word (F22); and the tests that missed these
  now cover them (F14–F16).

### Verifying the release 2 repair: Astra said hold — and three rules replaced the patches
Astra's verification found 15 of 22 fixed, 7 partly, 7 regressions (one an A6 blocker:
a cross review with no answers kept "Something you were not told ... other models" while the
system prompt stayed blind) and 5 defects missed before. Most came from bookkeeping I had added
to keep edge cases apart — a branch that showed nothing, and guessing whether a request "went
out". Rather than patch each, that bookkeeping is gone and three rules replace it:
1. **What a step exists to carry is always sent**: the user's own words, the other answers in a
   cross review or revise, the question and the conversation in a synthesis. A wording that
   drops the placeholder gets the material added after it. A cross review therefore always
   shows what it reveals, so the room is never half-revealed (R1, R2, F1, N1, F14).
2. **One action, one use.** An edit for the next step goes with the next thing the user starts
   (a step, or a whole Directed run) and is cleared as it starts. If no model answers, the note
   and the edits are given back. A one-off edit belongs to the conversation it was made in and
   is dropped on leaving it by any route; edits made on the ask page go with the next question
   (R3–R5, R7, F4, F10, F21). Changed from the round-1 repair, which tried to hold an edit until
   the step that "used" it.
3. **A message no model received is not part of the conversation.** A follow-up or reply that
   every recipient failed is not shown to anyone later and not given to the synthesizer; the
   page keeps its text to resend (R6, N2).
Also: Closing word goes only to models that have seen the room, and is offered only when one
has something to read (F11); a note is always its own paragraph (N5); a data event that is not
JSON fails the answer instead of being skipped (N3, v2 only); a key with characters a header
cannot carry is refused at entry, at dialog close, and when found in storage (N4, F21); a panel
group holding any non-built-in wording opens and shows a count, so "Save as my default" never
saves something hidden (R5). F6 stands as decided: the page never inserts another model's name
or words before the reveal; text the user writes is theirs, and the panel says so and warns on
the obvious cases. The warning is a courtesy, not a guarantee.

### Third pass on release 2: rule 1 confirmed; rules 2 and 3 narrowed
Astra judged rule 1 sound and found rules 2 and 3 too broad in places (14 open: 8 major, 6
minor, three of them test gaps). Changes:
- **Rule 2, narrowed to C4's words, "that step alone".** An edit for the next step is used by
  the step it went with, whatever happens; it is not given back after a failure (that let it
  land on a different step, or follow into another conversation). The note is the user's own
  text and stays in the box after a step nobody answered, where they can see it, resend it or
  delete it. In Directed an edit goes to the first round that sends that wording; the rounds
  after it use the saved defaults.
- **Rule 3, narrowed to evidence.** A message was received if a model answered it or began to
  (some of its answer came back). A correction a model started to answer before being cut off
  is part of the thread the others and the synthesizer read. A message no model received is
  marked "not received" on the page and in the download, and does not move the highlight.
- **Closing word**'s filter (only models that have seen the room) applies to the Closing word
  button only; Directed's Exchange round includes a model catching up, as v1 does.
- **Saving defaults** changes only wordings touched in the panel or waiting for the next step;
  a group counts every wording that is not plain built-in.
- **The finished-step panel** says a step with no answer "may not have reached OpenRouter"
  rather than calling it sent; the download's footer counts answers, not turns, as API calls.
- **A bare `{note}`** keeps the built-in label, so a note always says it is the user's.
- **Forget key** clears the stale-key warning.
- Tests: first-sight Revise without `{other answers}`, the note body and the edited marks'
  places in the download, Directed's middle rounds with saved defaults, a cut-off reply counted
  as received, and Directed's Exchange with a recovering model (21 requests, as v1).
Not changed: saved-default handling is tested in the browser, not by the node suites (they have
no DOM); the name warning for blind wordings remains a courtesy (F6, as decided).

### Fourth (narrow) pass on release 2
Astra confirmed A6, A7 and the byte-for-byte Directed match, resolved or accepted 11 of 14, and
found one leak and two regressions. Fixed:
- **Edits are tied to where they were made** (`pendingFor`): a conversation, or the ask page
  for the next question. An edit made for one is never sent in the other, by any route (How it
  works → Back no longer carries an ask-page edit into an old conversation).
- **A follow-up a model received empties the box**, so it cannot go out a second time as a note.
- **Received** also counts OpenRouter reporting it processed the request (a 200 with usage),
  and the page and download now say what was observed — "no model answered; left out of the
  conversation" — rather than claiming nothing arrived. The per-model view says when nothing
  came back and the request may not have reached OpenRouter.
- The panel says an edit in Directed goes with the first round that uses that wording.
- Tests: every answer in a first-sight Revise without `{other answers}`; a failed reveal stays
  blind for the next message; the blind test fills `{absent}`, `{date}` and `{note}` too.
Release 2 merges after this pass; Astra's four passes are recorded above.
## Release 3: history (requirements D1–D11)

- **Where.** One IndexedDB database (`room-of-models`) with two stores: conversations and
  settings. The settings store holds the saved instruction defaults, the chosen synthesizer and
  the Private switch; release 2 kept the first two in `localStorage`, and they are moved over
  (then removed there) the first time the page opens. The OpenRouter key and the seated team
  stay in `localStorage`, shared with version 1, and the key never enters an export.
- **When.** After each step starts, after every completed answer, and when a step ends. Writes
  are queued so they land in order. A closed tab loses at most the answer in flight, which
  reopens as "interrupted" and counts as a failure (A7).
- **Reopening (D3, D4).** A saved conversation goes through the same checks as an imported
  file before it is drawn, then continues with any step, exactly as a live one. Tested in the
  browser: after a reload, a revise sent Claude its full history rebuilt from the database.
- **The list (D2, D6).** Newest first, titled from the first 60 characters of the question, no
  model call spent on naming. Rename in place; Delete asks first and says it cannot be undone;
  Delete all likewise. A deleted conversation leaves a marker of id, revision and time only.
- **Private (D11).** A switch in the panel, remembered. A conversation started with it on is
  marked private, never written, and has a "Save it to history" control. If the browser keeps
  nothing (a private window), every conversation behaves as private and the panel says so.
- **Export and import (D7, D10).** Export is a zip built in the page: per conversation the
  transcript as a script-free page, the same as text, and `conversation.json`; Export all adds
  `settings.json`. Import reads only the data files, rebuilds each conversation field by field
  and refuses one it cannot rebuild whole. Where a conversation is already here, the copy with
  the higher revision wins. Imported defaults are adopted only if none are set here.
- **Model changes (D5).** Reopening a conversation whose seat now holds a different model says
  so at the top; each turn keeps the model that wrote it.
- **Wording (D9).** The ask page now says conversations are kept in this browser and nowhere
  else ("Everything happens in this tab" stopped being true). "Where your data goes" has a fourth
  claim: history stays in this browser, never uploaded, does not follow you to other devices,
  and anyone using this browser profile can open it.
- **Layout.** The panel is on the left and always visible at 1280px and wider; narrower, it is a
  drawer opened from History in the header. The run header's Download became Export (a zip that
  includes the same HTML file).
- **Saving is on by default** (open decision, built to the recommendation), with one line in
  the panel saying where history is kept and that Private keeps one out.
- **The address.** v2 already redirects the default Azure hostname to roomofmodels.site, so
  history has one home. The `www` name still needs an Azure change (not made: David's call).

### Cross-vendor review of release 3 (GPT-6.3 Astra, read-only)
24 findings: 1 blocker, 14 major, 8 minor, 1 nit. Fixed:
- **Private at start-up (blocker, F8).** Asking waits for the saved settings; if the Private
  switch cannot be read, it is taken as on.
- **Two tabs (F1).** A save reads and writes in one transaction, on top of the revision it was
  read from. If another tab has since continued or deleted the conversation, nothing is
  written, the page says this copy is no longer being saved, and the history keeps the other
  tab's version.
- **Import (F2–F7, F13–F18).** Revisions and dates are kept, so order and "which copy is newer"
  survive a move (F7, F18); importing is how a deleted conversation comes back. Every frame is
  checked against what its kind of step could have sent (an Ask shows only its question, a
  cross review only earlier items, never the model's own answers) (F3); a turn is answered only
  with the same evidence the live page requires (F4); seats and wordings are own properties
  only (F5); limits are far above anything the page writes, and a value over one refuses the
  file rather than shortening it (F6); the id counter comes from the ids (F14); repeated
  references are dropped and the whole import is bounded (F15); the file size limit is 1 GB
  (F16); each entry's checksum and length are checked (F17); export folder names use only a
  checked date (F2). Saved instructions in an imported file are offered, listed, and applied
  only on the user's say-so (F13).
- **The open conversation (F9, F11).** Deleting it clears the page and the question box; a
  private question is cleared on New question. A late history read cannot replace a run that
  started meanwhile, and a step's callbacks only draw into the conversation they belong to.
- **Saving (F10, F12, F22).** "Your move" appears once the save has landed ("saving…" until
  then); closing the page mid-answer or mid-save asks first. A failed save is reported per
  conversation; Save keeps the private mark until the write commits. Bulk import and delete
  report what was done and refresh the list even on failure.
- **Errors (F19, F24).** A key echoed in a provider's error is cut out before anything is
  stored or exported; failure details survive reopening for Copy diagnostics.
- **Wording (F20).** "Where your data goes" says that continuing a conversation sends its earlier
  answers to OpenRouter again, and that Private and a private window keep nothing.
- **Drawer (F21), download (F23).** The page behind the drawer is inert while it is open and
  focus returns to History; Escape while renaming cancels the rename only. The downloaded file
  no longer leaves room for a history panel it does not have.

### Narrow check of release 3's fixes: frames are worked out again, never trusted
Astra's narrow check said hold: 10 resolved, 14 not, five regressions, and it reproduced A6/A7
breaches with crafted import files plus a start-up privacy gap. The import breaches all came
from trusting a file's record of what each model was shown. So that record is no longer read
from a file at all: **on import and on every reopen, each turn's frame is worked out again by
the same planning the live page uses** (`recheckFrames`, with `planStep` taking the record's own
step ids). A genuine record comes back exactly as it was (tested); a tampered one is corrected,
or refused if a turn could not have happened (a reply answered by two models). Also:
- A turn counts as answered only with the live page's evidence, a finish reason included.
- Ids up to nine digits; a file whose counter leaves no room is refused; revisions are bounded.
- A wording too long, or repeating a placeholder more than three times, refuses the file.
- The key is cut out of an error body before it is shortened, so no part of it survives.
- The Private switch is disabled until the saved setting is read.
- Opening a conversation never writes (another tab may still be answering it).
- A failed save is retried at the next answer, not given up on; only a conflict with another
  tab stops saving. "Your move" waits until nothing is left to save.
- Deleting a conversation, or Delete all, takes its question out of the ask box; Delete all
  forgets only the conversation open when it was confirmed.
- Imported defaults that this browser will not keep are not used; a fresh profile takes the
  file's synthesizer. The panel no longer says "never uploaded" without qualification.
Accepted, recorded: restoring a deleted conversation from an older backup gives it a revision
above the deletion, so a later edit made elsewhere at a lower revision is not preferred over it
(F7 edge); Export all has no cap below Import's 20,000 conversations (F16 edge).

### Focused check of release 3: where the guarantees end for an imported file
Astra's focused check confirmed the start-up privacy fix (no private conversation written) and
reproduced three ways a hand-made file could still break A6/A7. Closed: a turn's model must come
from its seat's company, so answers cannot be moved between seats; the date the models are told is
worked out from the checked creation time, never read as text from the file; Ask steps carry no
note; an empty finish reason, or leftover error details, means the answer failed. The Private
switch shows "unknown" while loading and "on" where the browser keeps nothing.

**The boundary, stated once:** an imported file is taken as the record of the conversation, and
its author controls every word in it, the question included. The page guarantees that it applies
the same rules to that record as to a live one — it re-plans what every model was shown, never
adds a model's words or name the record does not attribute to it, and never treats a turn as an
answer without the live page's evidence. It cannot verify who really wrote a passage in a file
someone made by hand. Import is for moving your own history between your own browsers (D7).
## Release 4: install and polish

- **Installable.** `site/v2/manifest.webmanifest` with icons rendered from the Tandem Works mark
  (192, 512, a maskable 512 and an Apple touch icon), and one added policy line,
  `manifest-src 'self'`, as the design says. The policy line applies to version 1 too; it
  allows only a manifest from this site. No service worker (the design makes it optional).
  The history panel suggests adding the app to the Dock or Home Screen when it runs in a tab,
  because browsers keep an installed app's storage longer.
- **Persistent storage** is requested once, after the first conversation is saved.
- **Connect with OpenRouter** follows OpenRouter's documented PKCE flow, checked against its
  page on 2026-12-15: `https://openrouter.ai/auth` with `callback_url`, `code_challenge`
  (S256), `state`, `key_label` and `limit` (prefilled at $10, editable there and here); the
  code is swapped at `https://openrouter.ai/api/v1/auth/keys`. Both are on openrouter.ai, which
  the policy already allows. The verifier waits in `sessionStorage` (the docs' own suggestion)
  and the code is removed from the address at once. The key is kept in this browser when "Stay
  connected on this device" is ticked, now the default for a new key: that is against
  OpenRouter's advice and is the trade-off the design accepted and David confirmed ("Yes, keep
  it"). Tested with a stubbed OpenRouter only — the real sign-in needs David's account, and
  creating a key is his to do. The challenge matches RFC 7636's own test vector.
- **Cost estimate on each next step.** Each step button shows "about $x": for each model, the
  tokens it would be sent, plus its average extra per request beyond the page's own text
  (OpenRouter's web search adds results to every prompt), plus its average answer, at the price
  per token it has been charged so far. "or more" when some model has no price history yet.
- **Try again on one model.** A failed answer in the latest step can be retried alone; it is
  sent exactly what it was sent the first time and takes the failed answer's place. What the
  failed attempt cost stays on the ledger, and survives save and reopen. Only the latest step,
  because nothing after it can have been built on the gap.

### Cross-vendor review of release 4 (GPT-6.3 Astra, read-only)
13 findings, all medium or low. Fixed:
- **Connect** asks for a spending limit of at least $1 before leaving (a missing or invalid one
  opens sign-in uncapped) (F1); keeps the question being written across the trip, and asks
  before leaving a conversation that exists only in this tab (F2); takes the code out of the
  address before anything else, says when this browser blocks the storage it needs, and says
  when the key could not be kept (F11).
- **Try again** redraws only the one answer, so drafts and notices stay (F4); an earlier attempt
  that showed a message arrived still counts after a failed retry, and after reopening (F3); a
  note or message kept in the box for a failed step leaves it once a retry of that step
  succeeds (F6); up to 1,000 attempts are kept with their cost (F8).
- **Estimates** use the same inputs as sending, the note in the box included; they refresh after
  a retry and after edits, wait for typing to pause, and Send to the room and the closing word
  have them too (F5, F9, F10).
- Persistent storage is also asked for after an import (F12). The install tip says the
  installed app starts empty: export, import, connect again (F13).
- F7 (retry trusting an imported prompt) is closed by release 3's frame recheck.

## After release: the connect dialog, made a clear choice (David's request)
"Clarify the connect to open router flow. Call the button Connect to OpenRouter or something.
Make the choice between logging in or adding a key clear. Converse does not need the 'you
choose each step' words."
- The dialog is titled "Connect to OpenRouter" and offers two numbered ways, with "or" between
  them: **1 Sign in to OpenRouter** (marked easiest; spending limit and a "Connect to
  OpenRouter" button, focused on opening) and **2 Paste a key you already have** (the key box
  and a quieter "Use this key" button). "Stay connected on this device" sits below both, since
  it applies to either. A status line at the top says whether this browser is connected.
- The header button reads "Connect", then "Connected". "Forget key" became "Disconnect", shown
  only when there is a key. "Use this key" with an empty box asks for a key instead of quietly
  forgetting the current one. Messages that asked to "add your key" now say "Connect to
  OpenRouter first".
- The Converse mode button has no sub-label; Directed keeps "4 rounds".
- Astra's short review (4 findings) — fixed: Enter in the spending limit starts sign-in instead of
  submitting the paste option (which could replace or remove a saved key); Disconnect also shows
  for a stored key that cannot be used, so it can be removed; the dialog is described by its
  status line and, once connected, opens with Close focused; two error messages named the old
  button.

## After release: connecting, second pass (David's request)
"Make the ask the room greyed out or something until there is a connection. Make the default
something reasonable like $20. The 1 2 look like steps not alternates. Maybe make this a flow
where a user makes the choice then sees the rest."
- **Ask the room** is disabled (greyed) until this browser is connected. Below the controls a
  short panel says why and carries the **Connect to OpenRouter** button; it disappears once
  connected and comes back on Disconnect.
- **The spending limit** for signing in defaults to $20.
- **The dialog is a choice, then the rest.** It opens on "How would you like to connect?" with
  two cards, "Sign in with my OpenRouter account" (easiest) and "Paste a key I already have".
  Choosing one shows only that way, with "Other ways to connect" to go back. "Stay connected
  on this device" appears in either way. Enter in the limit signs in; Enter in the key box uses
  the key.
- The preview's header wraps to two rows below 1100px: with five items its Preview tag
  overlapped the logo at laptop widths.
- Astra's short review (7 findings) — fixed: the dialog does its own checking (`novalidate`), so
  a spending limit left invalid in the hidden sign-in stage no longer blocks pasting a key or
  closing; a pasted key must look like an OpenRouter key and is checked with OpenRouter
  (`GET /api/v1/key`, on openrouter.ai) before it replaces anything — if OpenRouter cannot be
  reached it is used unchecked and the dialog says so; Disconnect stops a step or Directed run
  still going on the old key, and Ask re-checks for a key after the settings load; the enabled
  Ask is no longer described by the hidden "connect first" panel; focus moves to Ask when the
  button that opened the dialog disappears; sign-in errors open on the sign-in stage; the panel
  only promises "once on this device" with Stay connected on.

## Money running out (PR #21)

David asked what happens when the credits run out. OpenRouter refuses each request before it
reaches a model and says why in `error.metadata.limit_source` (openrouter_credits,
openrouter_key_limit, openrouter_in_flight_budget, or another budget). Its docs disagree on
whether a key's own limit is a 402 or a 403, so the page reads the reason, not the status; a
bare 402 counts as no credit. Judgment calls:

- There is no top-up flow to build: OpenRouter documents no way for another site to start a
  purchase. The notice links to openrouter.ai/settings/credits (credits) or settings/keys
  (raising a key's limit), and for a key limit offers "Connect again with a higher limit",
  which opens sign-in with twice the old limit filled in (at least $20).
- One Try again retries every failed answer in the step together, so topping up and carrying
  on is one press, not five.
- "Left on this key" comes from `GET /api/v1/key`, which any key can call (CORS allows it).
  The account balance needs a management key, so it is not shown. It is asked for at start,
  after connecting and after every step; if the ask fails nothing is shown, never a guess.
  Step estimates say when they exceed what is left.
- A stray "}" left in v2.css by PR #20 silently dropped the first rule after it; removed, and
  test/css.mjs now checks every stylesheet's braces balance.
- David found the step choices messy: three boxes of different widths, ragged on the right,
  the Synthesize picker bolted on, and the price (later also a warning) appended to each
  description. They are now an even row of three cards (one column below 720px): name,
  description, and the price on its own last line, level across the row; the Synthesize
  picker sits in its card's bottom corner. Warnings no longer repeat on every card: one small
  panel above the steps says when the key is used up or nearly so, with Raise the limit.
  Round notices put their words first and their actions (Add credits / Raise the limit, Try
  them all again, Copy diagnostics) in one row of buttons.
- Astra's short review (11 findings, hold) — fixed: retrying the refused answers now clears the
  kept note and the "left out" mark once a model has the message (a follow-up could otherwise
  go out twice); only the latest ask for the key's figures paints, a failed or unclear answer
  shows nothing, and a figure belongs to the key it was asked for (no stale figure after a key
  change or Disconnect); a 402 without a stated reason is "account credits or this key's
  limit", not assumed to be credits; a 403 counts only if it says "budget", and a stream's own
  error code counts; notices count and retry only the answers turned away for money, are
  worded in the past tense (true when reopened), and lose their buttons once a newer step
  starts; Raise the limit says sign-in leaves the page, and the sign-in return now reopens the
  saved conversation (a private one is warned instead); "nothing left" only at zero, small
  amounts read "less than $0.01"; imported odd shapes cannot throw; long provider text wraps.

## Four plain buttons, cost guesses out of sight, Claude writes the synthesis (PR #22)

David: "I want 4 buttons that just say 'Cross review', 'Revise', 'Synthesize', and 'Send'.
Send can open a text box or something. The cost info is interesting but does not need to be in
your face. Also it's a 'guesstimate'. This can be wildly wrong and a big source of dsat. It
really depends on how much the user asks for. Also I like Claude as the default author."

- The bar is four equal buttons (2×2 on phones). Send opens the text box with Send to the
  room; pressed again on an empty box it closes; words in the box keep it open (a note kept
  after nobody answered opens it); sending closes it.
- What each does and the cost guess are in each button's tooltip, said as a rough guess that
  depends on how long the answers are. Guesses no longer drive any warning: the money panel
  shows only when the key is used up. What OpenRouter actually billed stays in the cost line.
- "Synthesis by" and the closing word sit on one quiet line under the buttons.
- DEFAULT_SYNTHESIZER is now Claude ('opus'). A pick the user made is still remembered, so
  a browser where GPT was once chosen keeps GPT until Claude is chosen. v1 keeps GPT; the
  tests comparing Directed with v1 now name GPT explicitly.
- Astra's short review (8 findings + 2 older ones reproduced on main, hold) — fixed: the box
  hint names the closing word again (it also takes the draft as a note); a remembered pick
  (from an import) shows on the bar at once; closing the box after sending puts focus on Send;
  the box closes when a retry clears its words, and a new or reopened conversation starts with
  it closed and nothing kept; the synthesis byline is just "Synthesized by <model>." (it had
  claimed the default was "deliberately not the model that wrote this page", now untrue);
  "Synthesis [by Claude]" instead of "Synthesis by by Claude"; How it works no longer quotes
  "around six dollars". Older ones: a kept note now leaves the box once any model received it
  (a cut-short answer counts), so it cannot go out twice; a kept note is tied to its
  conversation, so a retry elsewhere cannot clear a fresh draft.
- Not changed: the How it works diagram (site/how-it-works.svg, shared with v1) still shows
  GPT writing the Directed synthesis. David asked that the diagram be left alone for now.

## No closing word on the bar (PR #23)

David: "Drop the closing word and deploy this still under the v2 flag." Then, on seeing that
the closing word shares its wording with Directed's Exchange round: "Are you changing the
directed flow? Don't do that yet." So only the bar's button went: engine.js, Directed's four
rounds, the 'exchange' wording and the Instructions editor (which still labels that wording
"Closing word") are unchanged, and Directed still matches v1 byte for byte. Conversations
that already hold a closing-word step still show it when reopened. No Astra pass: it removes
one button and touches nothing it reads or sends.

## No claim about who wrote the page (PR #24, v1)

David: "it's not correct that the summary is not written by the model that created the page.
Just get rid of that." The current site (v1) still said so in the synthesis byline and in How
it works. Both sentences removed; copy only, nothing a model is sent changes. Merged and
deployed straight away, since v1 is what everyone sees.

## Revise rewrites, and a pencil on each step (PR #25)

David: "The revise prompt seems off. The models are responding to feedback, not rewriting
their answer. The user should be able to modify this. It should be hidden under some glyph."

- Why it read as a reply: the standing instructions every model has once it has seen the
  room say "talk like a person in a good conversation" and "address the others directly by
  name". Revise then said "rewrite your answer … in light of what the others said … and say
  what you changed", which a model reasonably took as a turn in the conversation. Those
  standing instructions are v1's and Directed uses them, so they stay; Revise now says
  plainly that this time is different: a new, complete answer written for the person who
  asked, one that stands on its own, not addressed to the others and not a list of changes,
  then one short closing paragraph beginning "What changed:". All three Revise wordings
  (first sight, the usual one, nothing new) end with the same instruction.
- Older conversations recorded the old built-in wording. engine.js keeps the replaced
  wordings (FORMER), so those steps are not marked "edited instructions" when reopened.
- The pencil: Cross review, Revise and Synthesize each have one. It opens just that step's
  wording, with the version the step would use right now on top (worked out on a copy of the
  conversation: Revise says one thing to a model seeing the others for the first time and
  another to one that has) and the other versions folded underneath. Save keeps it as the
  user's default for every later step of that kind, here and in new conversations; Reset to
  original is one click; All instructions… opens the full panel. If the browser will not keep
  settings, Save still applies it until the tab closes, and says so. Send has no pencil: what
  it sends is the user's own words.
- Not changed: Directed, its wordings, the standing instructions, the per-step Instructions
  link on finished steps (it shows exactly what each model was sent), and the diagram.
- Astra's short review (11 findings, hold), all but F11 fixed:
  - F3: a model that never answered (its Ask failed) was told to say what changed from "your
    last answer", and the last turn could be a critique. Revise now says "write your answer
    afresh", compares with "your previous answer to the question", and says to leave the
    What changed paragraph out if there was none.
  - F4: an edit identical to a retired built-in wording looked built-in. Each step now
    records which wordings were edited when it was sent (step.edited, kept on import). The
    record can only add the mark: wording that matches no built-in, now or before, is
    always marked, so a file cannot hide an edit.
  - F1: edits waiting for the next question (made on the ask page) showed in a
    conversation's pencil and could be saved as defaults. Each panel now shows and changes
    only the edits made where it is open.
  - F2: All instructions… now carries what was typed into the full panel, not yet applied.
  - F5: the pencils wait while a step runs, like the buttons.
  - F6: saving cannot be pressed twice; anything typed while it saves stays on screen as
    not yet applied; a slow save no longer closes a panel opened after it.
  - F7: Reset updates the baseline, so pasting the old wording back and saving saves it.
  - F8: saving changes only the wordings it touched, read fresh from storage, so another
    tab's saved wordings survive.
  - F9: labels wrap rather than run under the pencil; two columns below 680px, one below 360px.
  - F10: the focus ring on the highlighted step's pencil uses the paper colour.
  - Not fixed, F11: a saved wording that drops {other answers} but keeps "Here is what it
    said:" reads oddly, because the answers are added after the instruction. The editor
    already warns that they will be added after it; this only happens when the user removes
    the placeholder themselves.
  - "What changed:" is a label, against the standing instructions' "no section labels"; the
    step's own instruction asks for it explicitly, so it stays.
