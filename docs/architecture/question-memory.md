# Follow-up question memory

Problem: `ask_followup_question` asked things that were already known from the user's original request, their earlier
replies, answers given in earlier tasks, or the project's own docs (README/AGENTS, steering, specs).

## Behaviour (on by default; setting "Remember answered questions")
Before the user is interrupted, `ask_followup_question` decides, deterministically and without a model:

1. **Reuse** - a question the user already answered in this project matches (token similarity, both sides >= 2
   content tokens, contained-question rule so "which test framework" matches "which test framework for the project";
   match threshold 0.75 — `MEMORY_MATCH_THRESHOLD` in `src/core/questions/QuestionMemory.ts`).
   The stored answer is returned to the model with its date, and the user sees one line saying it was reused. If the
   question came with suggested options, the stored answer is reused only if it still matches one of them
   (>= 60% token overlap either way — `answerFitsSuggestions` in `questionGate.ts`).
2. **Consult** - the original request, earlier replies in this conversation, or project docs overlap the question
   (>= 3 shared content tokens covering >= 60% of the question, or a short message that is mostly about it). The
   passages are returned to the model once, labelled with their source and line range, and the user is not asked yet.
3. **Ask** - otherwise, or when the same question is repeated in the same task. A repeat always reaches the user, so
   neither reuse nor consult can loop or trap the model.

Sources read (bounded to 40 files, 64 KB each, symlinks that leave the workspace ignored): README.md, AGENTS.md,
CLAUDE.md, CONTRIBUTING.md, `.kiro/steering/*.md`, `.roo/rules/*` (`.md`/`.txt`), `.kiro/specs/*/{requirements,design,tasks}.md`, plus
the task's first message and the user's later replies. Assistant text is never a source.

**Audit 2026-12-14:** the deterministic gate above lives in `src/core/questions/`
(`questionGate.ts`, `questionAssist.ts`, `questionText.ts`, `QuestionSources.ts`,
`QuestionMemory.ts`) and is wired in `src/core/tools/AskFollowupQuestionTool.ts`.
After the gate falls through to "ask", a **second, model-based stage** runs
(reader-assisted questions, setting "Ask a reader before asking me",
`readerAssistedQuestions`, on by default — `DEFAULT_READER_ASSISTED_QUESTIONS`):
`assistWithReader` (`questionAssist.ts` + `readerAnswer.ts`) selects up to 7 excerpts
from the original request, earlier replies, project docs **and design docs**
(`gatherDesignDocs`: `docs/*.md`, `docs/architecture`, `docs/design`, capped at
12 files — the original-request excerpt is included unless it looks like a
credential; ranked passages use a looser floor than the consult gate), then
tries two lanes in order: a low lane
(bounded, tool-less Granite JSON completion via the analysis route; citations
must reference a supplied excerpt id and its quote must appear verbatim in that
excerpt — an ungrounded or low-confidence answer escalates via
`readerEscalationDecision.decide` instead of being shown) and
a high lane (one tool-capable `project-reader` subtask on the `reader.deep` lane;
its answer must cite files that exist). A repeated question always reaches the user.
A reader answer resets the mistake counter and is announced to the user like the
reuse/consult lines. Both lanes fail soft to asking. See
`docs/architecture/granite-analysis-adr.md` for the Granite analysis route.

## What is remembered
Genuine answers only, in `.kiro/memory/questions.json` (machine state, newest first, max 200) with a generated
`answered-questions.md` projection (both written atomically via tmp+rename — `QuestionMemory.write`). Each entry carries the date and task. To forget an answer, delete its entry.
Not stored: answers that look like credentials, over-long answers (question > 400 or answer > 600 chars), empty answers, answers with images, and any answer
while follow-up auto-approval is on (the answer may be an auto-selected suggestion, not something the user said).
Memory I/O failures fall back to simply asking.

**Audit 2026-12-14:** each entry also carries `id` (sha256 of the normalized question, 16 hex chars — re-answering
the same question replaces the entry and preserves its `uses` count), `uses`, and `lastUsedAt`; reuse bumps them via
`markUsed`. There is a `forget(id)` API; nothing in the product calls it yet, so "delete its entry" is the user-facing
path.

## Measured matcher quality
`core/questions/__fixtures__/questionPairs.ts` holds 17 paraphrase pairs and 17 near-miss pairs (same topic, different thing
asked, e.g. "which database for sessions" vs "which cache for sessions"). On that set the reuse threshold (0.75) gives
**0 of 17 false matches** (worst near-miss scores 0.71, so the margin is thin) and **11 of 17 paraphrases recognized (65%)**.
The misses are genuine synonyms ("called" vs "name", "located" vs "live"); they fail safely, because the user is simply asked.
`matcher.measure.spec.ts` holds the floors (no false match, recall >= 65%, worst near-miss below the threshold). 34 hand-written
pairs is a small sample: treat the numbers as a regression guard, not a population estimate.

*(Audit 2026-12-14: recount over the current fixture — 17/17 pairs, 11 hits, 0 false matches, worst near-miss 0.71. The
previous "16 pairs / 69%" numbers predate the fixture growing to 17+17.)*

## Known limits
- Matching is lexical. It will miss a paraphrase with no shared content words and can bounce a question whose words
  overlap a doc that does not actually answer it; the cost of a false bounce is one extra model turn, never a wrong
  answer shown as the user's.
- A reused answer can be stale. The model is told it may re-ask, and re-asking reaches the user and replaces the entry.
- Memory is per workspace root, not per user or machine. `.kiro/memory` may be committed; do not put secrets in answers.
