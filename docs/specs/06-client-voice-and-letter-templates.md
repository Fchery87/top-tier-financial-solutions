# Spec: Letters in the client's voice, with fixed templates as the default

Status: agreed (owner, 2026-12-22). Open questions are listed at the end.
Related: [CONTEXT.md](../../CONTEXT.md), [ADR 0001](../adr/0001-ai-renders-deterministic-dispute-policy.md), [ADR 0004](../adr/0004-no-default-direct-disputes-to-furnishers.md), [spec 05](./05-pdf-packets-mail-connector-and-dispute-parity.md)

## Problem

The built-in letters are generic: they ask a bureau to "verify" without saying what is wrong, and follow-ups do not mention the earlier dispute. Some text reads as if the company wrote it, and nothing stops the AI writing that way. Letters to a creditor or collector carry the client's birth date and SSN digits, and list ID copies that are not enclosed.

## Goal

Every letter reads as the client's own and states only verified facts. Fixed templates, adapted from the owner's reviewed set, are the default. AI writing is a choice.

## User stories and acceptance criteria

### 1. As an owner, I want every letter to come from the client

- Given any letter, template or AI, when it is generated or edited, then it is in the client's first person and signed once, by the client.
- Given a letter that names the company, or speaks for "my client" or "our client", when it is generated or saved, then it is refused with a message saying why.
- Given a letter, when it is printed, then it carries no internal label such as "Dispute Round: 2".
- Given a CFPB packet, when it is assembled, then its narrative is in the client's first person, because the client files it.

### 2. As a client, I want letters to share only what they must

- Given a letter to a creditor, furnisher or collector, when it is generated, then it has no birth date and no SSN digits. Bureau letters keep both, because bureaus use them to find the file.
- Given any letter, when it lists enclosures, then it lists only what goes with it. Bureau letters list the ID and proof of address that the mail packet always attaches. Company letters list only documents staff attached.

### 3. As staff, I want the right template chosen for me

- Given a bureau dispute, when the letter is generated, then the server picks the template from recorded facts:

| Template | Used when | Refused when |
|---|---|---|
| First dispute | No earlier dispute of this item with this bureau | Never, but staff are warned when no specific error is named |
| Method of verification | The bureau answered Verified | There is no recorded response |
| Missed deadline | The bureau did not answer | The recorded deadline has not passed |
| New evidence | Verified, and there are facts no earlier letter cited | There are no new facts |
| Reply to a frivolous notice | The bureau called the dispute frivolous | The bureau's stated reason has not been entered |
| Obsolete item | The reporting period has ended | Only the report date is known |

- Given a follow-up, when it is printed, then it cites the earlier dispute's date, and its tracking number when one is recorded.
- Given a known wrong field, when a first dispute is printed, then it says "[field] is reported as [X]. The accurate information is [Y]."
- Given a missing required fact, when staff generate, then the server refuses and names the fact. It never prints a blank or a bracketed placeholder.

### 4. As staff, I want templates by default and AI when I choose it

- Given the wizard, the quick form and automatic drafts, when no choice is made, then the template is used and no AI provider is called.
- Given template mode, when an item has no reason, then the wizard asks for one before Generate.
- Given a saved or sent letter, when this ships, then it is unchanged.

## Decisions that constrain the build

- Template wording may be public. The source repository stays private.
- Not adopted: the three FCRA 623 furnisher letters (ADR 0004), the pre-complaint threat letter, and the claim that a dispute was "submitted directly by me".
- The warning that more than 30 days have passed since a collection notice is for staff only.
- Our goodwill, pay-for-delete, stop-contact, courtesy, freeze and opt-out letters stay.
- Existing gates, lint rules and high-risk claim confirmations still apply to every template.
- No migration: letter facts are kept in the existing `letter_context_snapshot` and `disputed_fields` columns, encrypted like the letter itself.

## Out of scope

- Mortgage error, billing error, identity theft block and medical templates. They are a later ticket.
- Rewriting saved letters.

## Open questions

- Should a client have to approve a letter before it is sent? Approvals are recorded today and never checked. Not changed by this spec.
- An attorney should review the final wording before the first real mailing.
