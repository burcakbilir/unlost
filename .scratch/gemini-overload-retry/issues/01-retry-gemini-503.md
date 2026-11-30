# Retry Gemini calls briefly when the model is overloaded

Status: ready-for-human

## Problem

Gemini sometimes answers `503 UNAVAILABLE` ("This model is currently experiencing high
demand... Please try again later."). It's temporary and usually clears within a minute or two.
Seen on 2026-11-26: two "Answer with AI" clicks in a row failed this way while Search itself
kept working (the embedding model was fine).

Today `callGemini` in `src/lib/gemini.ts` makes one request and throws on any non-OK status.
Only 429 (quota) and 401/403/invalid key get their own error classes; a 503 becomes a generic
error, so the user sees "Couldn't write an answer right now. Your matches are still listed."
(`src/app/api/search/answer/route.ts`). The same single-shot call is behind Search's
embedding and Enrichment, so they can hit the same short outages.

## Idea

Retry a 503 (and maybe 500/504) once or twice with a short wait before giving up, so
short overloads never reach the user. Don't retry 429 (quota): retrying spends the user's
quota for nothing. Don't retry 4xx key errors.

## Decisions (grilling, 2026-11-26)

- **Where**: the retry lives in `callGemini` in `src/lib/gemini.ts`, so Search's embedding,
  the Answer and Enrichment all get it. Each caller passes its own retry budget.
- **Which failures**: retry only 500, 503 and 504. Never retry 429 (spends the user's quota
  for nothing), 4xx key errors (won't change) or a timeout (the user has already waited
  10-20 s).
- **Budgets** (waits between tries, fixed, no jitter: each call runs on one user's own key,
  so there is no crowd of clients retrying in sync, and fixed waits keep tests simple). Each
  caller also gets a **deadline**: the most time the whole call may take, tries and waits
  included (revised 2026-11-30 after review, see below):

  | Caller | Retries | Waits | Deadline |
  |---|---|---|---|
  | Search (query embedding) | 1 | 1 s | 3 s |
  | Answer | 2 | 1 s, 3 s | 25 s |
  | Enrichment analysis (`analyzeItem`) | 3 | 2 s, 5 s, 15 s | 60 s |
  | Enrichment embedding | 3 | 2 s, 5 s, 15 s | 30 s |

  - **The deadline cuts the request in flight**, not only further retries: each try's timeout
    is the smaller of its usual timeout and the time left. Hitting the deadline throws
    `GeminiUnavailableError`. For Search this means word-only results within 3 s when Gemini
    hangs, instead of waiting out the 10 s embedding timeout.
  - **No retry is started** if its wait alone would pass the deadline.
  - **How the budget travels**: `callGemini` is private and reached through `embedText`,
    `analyzeItem` and `answerFromSources`, which are shared (Search and Enrichment both call
    `embedText`). Each takes the budget (retries, waits, deadline) as a **required** option,
    with no default, so no call site silently gets another caller's budget.
  - Search retries least: the user is waiting, and it already falls back to word-only matching.
  - Enrichment's worst case is 60 s + 30 s = 90 s, well inside Vercel's 300 s function limit
    for `after()` work.

  **Why these numbers** (measured 2026-11-30: each call 5 times from a dev Mac on a real key and
  real local Items; production runs from Vercel fra1 and is likely a bit faster):

  | Call | Median | Slowest |
  |---|---|---|
  | Query embedding (Search) | 0.40 s | 0.61 s |
  | Answer, 5 sources | 2.56 s | 5.54 s |
  | Analysis, text only | 3.05 s | 5.79 s |
  | Analysis, with a 217 KB image | 2.96 s | 3.64 s |
  | Item embedding | 0.39 s | 0.41 s |

  Each deadline fits every try at the slowest measured time plus all waits: Search
  0.6 × 2 + 1 ≈ 2.2 s ≤ 3 s; Answer 5.5 × 3 + 4 ≈ 20.6 s ≤ 25 s; analysis 5.8 × 4 + 22 ≈ 45 s
  ≤ 60 s; embedding 0.6 × 4 + 22 ≈ 24.4 s ≤ 30 s. The first draft's "~4 s" and "~80 s" worst
  cases counted only the waits, not the time each try takes (a 503 that arrives after 19 s is
  still retried); the deadlines fix that.
- **After the last retry**: 500/503/504 throw a new `GeminiUnavailableError` (next to
  `GeminiKeyError` and `GeminiQuotaError`). Messages:
  - Answer: "Gemini isn't available right now. Try again in a minute. Your matches are still listed."
  - Search notice: "Gemini isn't available right now, so this is a keyword search."
- **UI**: no new "retrying…" state. With the 25 s deadline the Answer's worst wait is only
  ~5 s longer than today's single 20 s timeout, so the existing loading state covers it.
- **Out of scope**: an Enrichment that still fails after retries leaves the Item without Tags
  or an embedding. Filed separately as `.scratch/failed-enrichment/issues/01-retry-failed-enrichment.md`.
- **Also out of scope**: `validateGeminiApiKey` (the Settings key check) doesn't go through
  `callGemini` and gets no retry, on purpose: the user is right there and can press Save again.

## Acceptance

- Unit tests in `src/lib/gemini.test.ts` (mocked `fetch`, waits and clock injected or faked so
  tests don't sleep):
  - a 503 then 200 succeeds;
  - 503 on every try throws `GeminiUnavailableError` after exactly retries + 1 requests;
  - 500 and 504 are retried the same way;
  - 429, 401/403 and a per-try timeout make exactly one request;
  - a call still running at its deadline is aborted and throws `GeminiUnavailableError`;
  - no retry starts when its wait would pass the deadline.
- Every call site passes its budget from the table explicitly (typecheck fails without one).
- The Answer route returns the Answer message above for `GeminiUnavailableError`.
- The Search route shows the Search notice above for `GeminiUnavailableError` only; other
  failures keep the existing "Smart search isn't available right now" notice.

## Comments

- 2026-11-30: Implemented test-first on `feat/gemini-retry`. Budgets live in
  `RETRY_BUDGETS` in `src/lib/gemini.ts`; all acceptance tests are in `gemini.test.ts` and
  `npm run check` passes. Not checked in the browser: a real 503 can't be produced on demand.
  Left for a human: review and merge.
