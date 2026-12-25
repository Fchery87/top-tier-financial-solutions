# 21: Add fact-based bureau templates and choose them from recorded facts

Spec: [06-client-voice-and-letter-templates.md](../../specs/06-client-voice-and-letter-templates.md)
Blocked by: 20
Size: medium

## Goal

Six bureau templates (first dispute, method of verification, missed deadline, new evidence, reply to a frivolous notice, obsolete item) replace the one generic bureau letter, and the server picks among them from recorded facts.

## Done when

- [x] Carried from ticket 20: an earlier CFPB complaint is never listed or counted as a dispute with a bureau, and the bureau and rewrite prompts tell the AI to write no enclosure list. Proof: `bureau-letter-facts.test.ts` ("a CFPB complaint"); `client-voice-letters.test.ts` for the enclosure instruction; `letter-rewrite.test.ts` "keeps the enclosure list of a bureau letter as it was".
- [x] A pure function takes recorded facts and returns a template or the missing fact. It has a test for every row of the spec's table, including refusals. Proof: `bureau-letter-templates.test.ts` "chooseBureauLetterTemplate".
- [x] Follow-ups print the earlier dispute's date, and its tracking number only when recorded. Proof: `bureau-letter-templates.test.ts` "prints the tracking number only when recorded" and "lets the latest earlier dispute decide both the template and the printed date".
- [x] Missed deadline is refused until the recorded deadline has passed, including 45- and 50-day clocks. Proof: `bureau-letter-templates.test.ts` "refuses while the earlier dispute is unanswered"; `dispute-automation.test.ts` "uses 45/50 days for annual disclosures" sets the recorded deadline it reads.
- [x] Staff can enter a wrong field with its reported and accurate values, and the bureau's stated reason for calling a dispute frivolous. Both are stored encrypted, without a migration. Proof: `bureau-letter-screen-to-letter.test.ts` "writes each account from its own recorded history and typed facts"; `encryption-rotation.test.ts` for the stored facts. No migration was added.
- [x] Combined letters state each item's own facts. Proof: `bureau-letter-screen-to-letter.test.ts`; `bureau-letter-review-fixes.test.ts` "a combined letter prints each reason with its own item".
- [x] No template can print a blank or a placeholder. Proof: `bureau-letter-templates.test.ts` "with nothing internal or blank".
- [x] The old generic bureau wording is removed from the code. Proof: code review of #101 and #109.
- [x] Tests go from the screen to the finished letter, `verify-live` and `ui-check` pass, and the full check suite passes. Proof: `bureau-letter-screen-to-letter.test.ts` and `bureau-letter-follow-up-routes.test.ts`; browser check on a throwaway database and green CI, recorded in #109.

## Notes

- Merged in two parts: #101 (templates) and #109 (staff facts, matching after a new import, review fixes).
- Tying a staff answer about an earlier dispute to the dispute it describes is issue #110.
