# An Item whose Enrichment failed stays un-enriched for good

Status: needs-triage

## Problem

Enrichment runs once, in the background, right after an Item is saved
(`scheduleEnrichment` → `enrichLibraryItem` in `src/lib/library-enrichment.ts`). If the
analysis or the embedding call fails, the error is only logged, and nothing tries again
unless the user edits the Item's title, description or image.

The two calls fail independently, so an Item can end up in either half-state:
- **analysis failed, embedding written**: no Tags or Search keywords, and an embedding built
  from the title and description alone;
- **analysis worked, embedding failed**: Tags and Search keywords, but no embedding.

An edit makes it worse: before Enrichment runs again, the edit clears the Item's embedding
and Search keywords (`src/app/api/library-items/[id]/route.ts`). If that Enrichment then
fails, an Item that used to be found by meaning no longer is.

The user gets no sign of this. Search still finds the Item by its words (the keyword half of
Search covers Items without an embedding), but not by meaning, and it has no Tags.

The Gemini retry (`.scratch/gemini-overload-retry/issues/01-retry-gemini-503.md`) hides short
outages, but a longer outage, a used-up quota or a key error still leaves Items like this.

## Open questions

- How does the app know an Item still needs Enrichment: a stored state, or a signal read
  from the data? "Has no embedding" alone would miss the "analysis failed, embedding
  written" half-state, so the signal must catch both halves.
- When does it try again: on a schedule (cron), on the next Search or page load, or when the
  user adds or fixes their Gemini key?
- Should the user see it ("not enriched yet"), and can they start it themselves?
- Same question for Items saved before the user added a Gemini key at all.

## Comments
