# 22: Make templates the default and AI a choice

Spec: [06-client-voice-and-letter-templates.md](../../specs/06-client-voice-and-letter-templates.md)
Blocked by: 21
Size: small

## Goal

The wizard, the quick form and automatic drafts use the fixed template unless staff choose AI.

## Done when

- [x] With no choice made, no AI provider is called from the wizard, the quick form, next-round drafts or automatic escalation drafts. Proof: `letter-template-mode.test.ts` "with no generation method"; `quickFormLetters.test.tsx` "with no AI provider"; `bureau-letter-follow-up-routes.test.ts` for next-round and escalation drafts.
- [x] Staff can still choose AI in the wizard, and the letter's stored source says which was used. Proof: `templateDefault.test.tsx`; `letter-template-mode.test.ts` for AI mode; `dispute-draft-generator.test.ts` for the stored `generatedByAi`.
- [x] The collector validation template asks for the owner's fuller list: an itemized amount, the original creditor's name and address, and authority to collect. It says nothing about where the 30-day window stands. Proof: `template-default-content.test.ts` "the collector validation template".
- [x] Saved and sent letters are unchanged. Proof: no migration and no code that rewrites stored letters, confirmed in review.
- [x] Tests go from the screen to the finished letter, and the full check suite passes. Proof: `letter-template-mode.test.ts` "writes the wizard's untouched request from the template"; full local run at `311b608`: 5,675 tests, lint, typecheck and build passed.

## Notes

- Issue #94 is fixed here too: a letter that is refused stays listed on the Review step with its reason.
- Checked in a browser on a throwaway database, except AI mode, which needs a live provider.
