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
- **Who sits a cross review out**: a model with no other model's answer to read. An unread
  user message alone does not seat it (it would be told about "other models" with none shown).
- **Revise is for models with an answer of their own and something new to read.** The doc
  says "every seated model"; a model that has never answered has nothing to rewrite, and one
  with nothing new would be asked to rewrite in light of nothing. Both sit it out. Revise is
  therefore offered when at least two models have answered and someone has something unread.
- **Cross review wording per model**: Critique until that model has seen the room, then
  Reconsider. A "closing word" link runs Exchange (Critique for anyone not yet revealed).
- **One step at a time.** While a step runs, the step buttons and Reply are disabled.
- **The turn count** in the ledger counts usable answers, syntheses included. Money counts
  every billed turn, as in v1.

### Open decisions built to the doc's recommendation
- Other models read a reply thread at the next cross review or revise (B4).
- One instruction per step, the same for every model.
- A follow-up to the room is answered by each model alone (A4).
