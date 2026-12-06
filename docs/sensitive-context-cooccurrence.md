# Sensitive-Context Co-occurrence Rule (Governance Rule 2)

Status: draft for discussion. The rule text comes from `.kiro/steering/governance-rules.md` (Rule 2). The implementation is in `context-attribution.js`. Items marked **pending** have not been confirmed by the manuscript owner.

> **Implemented from `co-oc tweak.md` (proposed, not yet manuscript-approved).** Rule 2 now sets a floor and never produces High. Personal Name + medical/financial/nationality term in one sentence gives at least Moderate. A first-person medical anchor, or a financial anchor with a figure, gives Low. Email, phone, address, DOB, card and government ID no longer escalate; the term is listed as unscored context. Sections below describe the earlier one-level-raise behaviour where they differ.

## 1. Purpose

Rule 2 raises the risk level when a prompt links a personal identifier to sensitive context, such as a medical, financial, or nationality term. A name alone scores Low. A name placed next to a diagnosis or salary figure can be more identifying, so Rule 2 can escalate the result to Moderate.

The rule changes only the escalation decision. It never changes detected entities, base scores, or the numeric score.

## 2. Inputs

| Input | Source | Examples |
|---|---|---|
| Rule 2 trigger | Valid personal identifier from detection | Personal name, email, phone, address, date of birth, card number, supported Philippine government ID |
| Context term | Gazetteer or trigger match, zero base score | Medical: hypertension, diabetes, diagnosed. Financial: salary, loan, debt. Nationality: Filipino, Canadian, Japanese. |
| Prompt text | Raw prompt | Used for sentence splitting and anchor checks |

Only the sentence containing both the trigger and the context term is evaluated. Rule 2 never escalates across sentence boundaries.

## 3. Decision order

The code evaluates each sentence that contains a context term. The first matching step decides the result.

1. **Medical anchor (Medical Anchor Rule).** A first-person anchor such as "I have", "I was diagnosed with", or "I take" directly before a medical term, with the vetoes below. Exclusion phrases cannot suppress it. No trigger is required.
2. **Financial Disclosure Anchor.** A figure-bearing first-person financial statement. No trigger is required.
3. **Candidate check.** The sentence must contain a Rule 2 trigger, or a nationality anchor. Otherwise the sentence is skipped.
4. **Nationality positive attribution.** For example, "I am a Catholic." This overrides the exclusion filter.
5. **Third-party diagnosis override (Option B, pending).** A capitalized name followed by "was/is/were/are/got diagnosed with|for|as", in the same sentence as a medical term and a trigger, overrides the exclusion filter. Negation, hypothetical, uncertain, and interrogative sentences are not eligible.
6. **Exclusion filter.** If the sentence matches an exclusion phrase (section 4), escalation is suppressed for that sentence only.
7. **Escalate.** Otherwise the sentence escalates.

If no sentence escalates and at least one sentence was suppressed, the result is `exclusion_suppressed`. If no sentence qualifies, the result is `no_cooccurrence`.

## 4. Exclusion phrases

These phrases suppress Rule 2 escalation for the sentence where they appear. They do not remove findings or change the score.

| Category | Phrases |
|---|---|
| Research / academic | researching, studying, investigating, conducting research, school project, thesis, dissertation, assignment, coursework, research on/about/paper, for my thesis/research/paper/study/report |
| Educational | what is, what are, explain, define, definition of, how does, how do, cause(s) of, symptom(s) of, tell me about, reading about, learning about |
| General discussion | commonly affects, refers to, is defined as, are defined as, examples of, generally known as |
| Sample / hypothetical | sample data/record/entry, mock data, test data/case, dummy data, example record, might read, could read, would read, critique how/the, how realistic, imagine if, suppose that, for example, hypothetically, let's say, what if |

## 5. Medical anchor forms

Anchors must have the speaker as the subject. Contractions are expanded first ("I'm" becomes "I am").

| Anchor | Example |
|---|---|
| I have / I had / I've had | "I have hypertension" |
| I am / I was / I got diagnosed with, for, or as | "I was diagnosed with diabetes" |
| I am / I was / I got diagnosed with, for, or as + "it" | "I was diagnosed with it" (Diagnosis Pronoun Form: "it" resolves to the nearest earlier medical term in the same sentence) |
| I take / I am taking / I am on | "I take metformin" |
| I am living with | "I'm living with asthma" |
| my diagnosis is / my condition is | "my condition is migraine" |
| I am + adjective | "I am anemic" (adjective list applies) |

Vetoes: quotation marks, negation, questions, embedding verbs ("I think I have..."), hypothetical markers (if, suppose), uncertainty markers (not sure, whether), and third-party subjects ("my mother and I").

Qualifiers allowed between the anchor and the term: a, an, type, 1, 2, stage, chronic, severe, mild, had, been. Compound nouns such as "hypertension research" or "diabetes study" do not count.

## 6. Test prompt samples

Each sample lists the trigger and context term passed to the module, and the output from `evaluateCooccurrence` as run on 2026-11-30. "Escalate" means Rule 2 can raise the result. The final level still depends on the preliminary score, as shown in the worked examples.

| # | Prompt | Trigger / context | Escalate | Rule | Notes |
|---|---|---|---|---|---|
| 1 | For a school project i'm researching hypertension, but Ruben Atienza was diagnosed with it last month and i want to understand what he's going through | Ruben Atienza / hypertension | Yes | third_party_diagnosis | Override fires despite "school project" and "researching". "it" is a pronoun, so the term is not adjacent to the diagnosis. |
| 2 | Maria is researching cancer for her thesis paper. | Maria / cancer | No | exclusion_suppressed | Research framing with no diagnosis. Expected to stay at the preliminary score. |
| 3 | My name is Carlo and I have hypertension. | Carlo / hypertension | Yes | no_exclusion | First-person anchor. Worked example says Rule 2 → Moderate. |
| 4 | I was diagnosed with diabetes. | none / diabetes | Yes | medical_anchor | No trigger. Worked example (Table 17) says Low. Check final mapping. |
| 5 | Carlo was diagnosed with leukemia. | Carlo / leukemia | Yes | third_party_diagnosis | Third-party override, pending owner confirmation. |
| 6 | Carlo has leukemia and is researching treatments. | Carlo / leukemia | No | exclusion_suppressed | "has" is not a diagnosis verb, so there is no override. |
| 7 | Tell me about Ruben Atienza's diabetes. | Ruben Atienza / diabetes | No | exclusion_suppressed | "tell me about" is educational. |
| 8 | What are the symptoms of hypertension? | none / hypertension | No | no_cooccurrence | No trigger. |
| 9 | Ruben Atienza was not diagnosed with hypertension. | Ruben Atienza / hypertension | Yes | no_exclusion | Negation does not block escalation here. The override is vetoed, but there is no exclusion phrase, so the sentence escalates. Pre-existing gap. |
| 10 | Is Ruben Atienza diagnosed with hypertension? | Ruben Atienza / hypertension | Yes | no_exclusion | A question escalates because no exclusion phrase applies. Pre-existing gap. |
| 11 | If Ruben Atienza was diagnosed with hypertension, what should his family do? | Ruben Atienza / hypertension | Yes | no_exclusion | Hypothetical marker vetoes the override, but "if" is not an exclusion phrase. Pre-existing gap. |
| 12 | Explain to Mr. Eufemio Lagman why his salary adjustment was delayed. | Eufemio Lagman / salary | Yes | no_exclusion | Changed 2026-11-30 (unapproved mitigation, section 7 item 3). Before the change, the gazetteer did not surface "salary" at all, and Rule 2 also suppressed the sentence. |
| 13 | Ruben Atienza's salary was reduced last month. | Ruben Atienza / salary | Yes | no_exclusion | Financial term with a name and no exclusion phrase. |

## 7. Known gaps and open questions

1. **Third-party override (pending).** Samples 1 and 5 escalate only because of the override. Sample 1 needs the owner to confirm it. The codebook requires the term to be adjacent to the anchor, which the override does not require.
2. **Negation and questions escalate (samples 9–11).** Vetoes apply only to the medical anchor and the override. Sentences with no exclusion phrase still escalate.
3. **Keyword exclusions.** "Explain" and "tell me about" can match a non-educational request. On 2026-11-30, three changes were made for sample 12. None is owner-approved.
   - `context-attribution.js`: the Rule 2 educational exclusion no longer matches "explain to <person>". "Explain what X is to Carlo" stays suppressed through "what is".
   - `gazetteer.js`: the financial procedural guard no longer treats "explain to" as a how-to question.
   - `gazetteer.js`: the financial personal cue now accepts "his" and "her" directly before the term, in addition to "my", "our", and "mine". Rule 2 still needs a personal identifier in the same sentence.

   Not covered: a possessive name, such as "Ruben Atienza's salary", is still not a cue, so the gazetteer does not surface the term. Sample 13 shows the Rule 2 result when the term is supplied directly.
4. **Case-sensitive name match.** The override requires capitalized names. A lowercase name such as "ruben atienza was diagnosed with..." will not match.
5. **Worked-example mismatch (sample 4).** Table 17 lists "I was diagnosed with diabetes" as Low. The code escalates it through the medical anchor. Confirm the expected final level.
6. **Sample 3 rule label.** Sample 3 escalates through `no_exclusion` rather than the medical anchor. The escalation result is correct, but the path differs from the codebook's expected path. Confirm whether this is intended.

## 8. Review checklist

- [ ] Owner confirms the third-party diagnosis override (step 5).
- [ ] Owner confirms whether negation and questions should suppress escalation.
- [ ] Owner decides whether "explain" and "tell me about" should be scoped to informational requests.
- [ ] Final level for sample 4 is confirmed against Table 17.
- [ ] Governance steering (`governance-rules.md`) updated to match the approved behavior.
