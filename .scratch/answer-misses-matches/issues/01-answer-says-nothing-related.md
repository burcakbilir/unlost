# Answer says nothing is related while Search shows matches

Status: ready-for-human

## Problem

Reported 2026-11-30: Searching `arayüz geliştirme` lists 2 matches, but "Answer with AI"
replies "Arayüz geliştirme ile ilgili kayıtlı öğe bulunmamaktadır." ("there are no saved
items about interface development"). The user sees matches right above an Answer that says
there are none.

## What we know

- Only **Strong** matches are sent to the Answer (`strongMatches` in
  `src/features/library/hooks/use-ask.ts`). The 2 visible matches may include Possible ones
  that the model never saw.
- Each source sent to the model is only its title, description and image caption
  (`src/app/api/search/answer/route.ts`). An Item's Tags and Search keywords (e.g.
  "frontend", "arayüz") are left out, yet they are often why Search matched it. So the
  model can be handed an Item whose visible text never says "arayüz geliştirme" and decide
  it's unrelated, as its prompt tells it to ("If none are related, say so").

Neither cause is confirmed yet.

## To find out

- Which of the 2 matches are Strong, and what the request to `/api/search/answer` sent.
- Whether the same happens for other queries that match mainly through keywords or Tags.

## Comments
- 2026-11-30: The `/api/search` response for `arayüz geliştirme` shows **both** matches as
  Strong, so both were sent to the Answer; the first cause is ruled out.
  - "Ekran görüntüsü testi" (image, similarity 0.63): empty description, so the model saw
    only the title and its image caption. Tags: next.js, web security, csp, frontend.
  - "React useEffect" (link, similarity 0.64): the description is about when effects run.
    Tags: react, hooks, javascript, frontend.
  Neither title nor description says "arayüz" or "interface"; the link to the query is the
  `frontend` Tag (and likely Search keywords), which the Answer never receives. This fits
  the second cause. Also worth deciding: is 0.63-0.64 really "Strong" for a two-word query?
- 2026-11-30: Fix on `fix/answer-sends-tags`: each source sent to the Answer now carries its
  Tags, and the prompt says Tags describe the item as much as its text does. Search
  keywords stay out on purpose: 10-15 loose terms per item would invite the model to claim
  things the item doesn't say. The Strong threshold is left as is: it was tuned on real
  searches, and 0.63-0.64 is within its measured "related" range. Left for a human: retry
  `arayüz geliştirme` in the running app, then review and merge.

