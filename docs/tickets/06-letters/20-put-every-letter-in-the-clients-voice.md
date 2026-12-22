# 20: Put every letter in the client's voice and share only what it must

Spec: [06-client-voice-and-letter-templates.md](../../specs/06-client-voice-and-letter-templates.md)
Blocked by: none
Size: small

## Goal

No letter names the company, speaks about the client in the third person, prints internal labels, or gives a creditor or collector data it does not need.

## Done when

- [x] Both AI prompts and the rewrite prompt require the client's first person and forbid naming or speaking for a company. Proof: `client-voice-letters.test.ts` "require the client’s own voice".
- [x] A block-level lint refuses a letter that names the company or says "my client", "our client", "on behalf of" the client, "our firm" and the like, on generation, manual save and rewrite. A creditor's own name never triggers it. Proof: `client-voice-letters.test.ts` "the company voice lint"; `letter-rewrite.test.ts` "refuses to save a rewrite or a manual edit in the company’s voice".
- [x] A letter is signed once: an extra signature line written by the AI does not survive. Proof: `client-voice-letters.test.ts` "one signature".
- [x] No letter prints "Dispute Round". Proof: `client-voice-letters.test.ts` "leaves the dispute round off templates and AI drafts".
- [x] The CFPB narrative is in the first person. Proof: `client-voice-letters.test.ts` "the CFPB narrative".
- [x] Company letters (creditor, furnisher, collector) print no birth date and no SSN digits, through the wizard, quick form and AI paths. Bureau letters still print both. Proof: `client-voice-letters.test.ts` "what a company is told"; `recipientStrategies.test.tsx` "makes a letter only for the items it suits"; `quickFormLetters.test.tsx`.
- [x] Company letters list only attached documents, and print no Enclosures section when there are none. Bureau letters are unchanged. Proof: `client-voice-letters.test.ts` "lists only what staff attached" and "drops an enclosure list the AI wrote itself".
- [x] The `no_validation` reason no longer says the FDCPA sets a 30-day deadline for a collector to validate. Impersonal or accusatory reason texts read as the client's own statement. Proof: `client-voice-letters.test.ts` "reason texts".
- [x] "15 U.S.C. § 1692g" no longer raises the "outside the allowlist: 15" warning, and a really unlisted statute still does. Proof: `client-voice-letters.test.ts` "statute check".
- [x] In the wizard, choosing Template-Based with an item that has no reason tells staff which item needs one and offers the way back, before Generate. Proof: `templateReason.test.tsx`.
- [x] Tests go from the request or screen to the finished letter, and the full check suite passes. (2026-12-22, `f0ea2cc`: 5,322 tests, lint, typecheck and build passed; checked in a browser on a throwaway database.)

## Notes

- Existing saved letters are not changed. Editing one runs the new lint.
- Wizard message: design mode INHERIT, the existing validation messages of the wizard.
