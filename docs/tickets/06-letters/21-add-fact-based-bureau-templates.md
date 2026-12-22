# 21: Add fact-based bureau templates and choose them from recorded facts

Spec: [06-client-voice-and-letter-templates.md](../../specs/06-client-voice-and-letter-templates.md)
Blocked by: 20
Size: medium

## Goal

Six bureau templates (first dispute, method of verification, missed deadline, new evidence, reply to a frivolous notice, obsolete item) replace the one generic bureau letter, and the server picks among them from recorded facts.

## Done when

- [ ] Carried from ticket 20: an earlier CFPB complaint is never listed or counted as a dispute with a bureau, and the bureau and rewrite prompts tell the AI to write no enclosure list.
- [ ] A pure function takes recorded facts and returns a template or the missing fact. It has a test for every row of the spec's table, including refusals.
- [ ] Follow-ups print the earlier dispute's date, and its tracking number only when recorded.
- [ ] Missed deadline is refused until the recorded deadline has passed, including 45- and 50-day clocks.
- [ ] Staff can enter a wrong field with its reported and accurate values, and the bureau's stated reason for calling a dispute frivolous. Both are stored encrypted, without a migration.
- [ ] Combined letters state each item's own facts.
- [ ] No template can print a blank or a placeholder.
- [ ] The old generic bureau wording is removed from the code.
- [ ] Tests go from the screen to the finished letter, `verify-live` and `ui-check` pass, and the full check suite passes.
