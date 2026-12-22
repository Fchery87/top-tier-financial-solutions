# 22: Make templates the default and AI a choice

Spec: [06-client-voice-and-letter-templates.md](../../specs/06-client-voice-and-letter-templates.md)
Blocked by: 21
Size: small

## Goal

The wizard, the quick form and automatic drafts use the fixed template unless staff choose AI.

## Done when

- [ ] With no choice made, no AI provider is called from the wizard, the quick form, next-round drafts or automatic escalation drafts.
- [ ] Staff can still choose AI in the wizard, and the letter's stored source says which was used.
- [ ] The collector validation template asks for the owner's fuller list: an itemized amount, the original creditor's name and address, and authority to collect. It says nothing about where the 30-day window stands.
- [ ] Saved and sent letters are unchanged.
- [ ] Tests go from the screen to the finished letter, and the full check suite passes.
