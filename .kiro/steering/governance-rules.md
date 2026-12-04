---
inclusion: auto
name: governance-rules
description: Use when implementing, modifying, debugging, reviewing, or testing TrustPrompt's privacy-disclosure risk scoring, preliminary classification, governance rules, or final risk mapping.
---

# TrustPrompt Governance and Risk Scoring

## Source of truth

The approved Capstone Manuscript, Chapter 3, "Risk Scoring and Data Masking Implementation" (Tables 10–18; pp. 128–140 in the current manuscript), is the primary source for scoring and governance decisions.

- Preserve the manuscript's terminology, scoring units, values, thresholds, rule conditions, and decision order.
- Do not silently introduce or change entity categories, weights, multipliers, thresholds, governance rules, or system responses.
- If implementation, older notes, or tests conflict with the current manuscript, identify the conflict and request/record an explicit decision. Do not silently merge versions.
- Exact operational values are researcher-defined parameters informed by NIST SP 800-122 and RA 10173; do not describe them as values prescribed by those sources.

## Engine position and input

Risk assessment runs after the Hybrid Detection Engine has validated, consolidated, reliability-filtered, and deduplicated findings.

The engine uses the consolidated findings to:
1. Assign base scores to distinct scoring units.
2. Apply the Distinct Entity-Type Multiplier.
3. Determine the preliminary classification.
4. Apply governance rules in the specified order.
5. Map the final classification to the user-facing response.

Context indicators are not scored. They are considered only by the Sensitive-Context Co-occurrence Rule.

## 1. Base entity scores — Manuscript Table 10

| Impact tier | Base score | Entity types |
|---|---:|---|
| High (Critical) | 10 | API keys, JWT tokens, credit/debit card numbers, the nine supported Philippine government-ID types (PhilID, UMID, Philippine Passport, PRC, Postal, PWD, Digital National Senior Citizen ID, SSS, PhilHealth) |
| Moderate (Significant) | 5 | Date of birth, email addresses, Philippine physical addresses, Philippine phone numbers |
| Low (Limited) | 2 | Personal names; personal attributes (age, blood type, eye color, height, sex, weight); department; job titles/roles; organizational name; religion; MAC address; IP address; source code |

Assign scores only to supported, validated findings. Do not assign an independent score to context indicators.

## 2. Scoring-unit grouping — Manuscript Table 11

Closely related fields are grouped to prevent score inflation. Detection remains field-specific, but each scoring unit contributes its base score only once per prompt.

| Scoring unit | Included fields | Base score | Counting rule |
|---|---|---:|---|
| Contact Information | Email address and/or phone number | 5 | Count once if either or both are detected. |
| Organizational Affiliation | Organizational name, job title/role, and department | 2 | Count once if one or more are detected. |
| Personal Attributes | Age, height, weight, eye color, blood type, and sex | 2 | Count once if one or more are detected. |

Every entity type not listed in Table 11 remains a separate scoring unit. Do not count grouped fields individually in the score, even though each detected field may still be displayed and explained separately.

Examples:
- Email + phone = one Contact Information unit, score 5.
- Organization + job title + department = one Organizational Affiliation unit, score 2.
- Age + height = one Personal Attributes unit, score 2.
- Personal name + email = two units: Personal Name (2) + Contact Information (5).
- The two personal-name detectors (`trigger_person_name` and `nlp_person_name`) are one Personal Name unit (base 2). When both find the same name, the prompt still counts 2, not 4. Both findings remain in the detection list for display.

### Scoring-eligibility gates (first-person attribution)

Table 11 groups fields into scoring units, but a unit contributes its base score only when at least one of its findings passes the eligibility gate below. A finding that fails its gate is still detected, shown, explained, and masked. It adds no base score, adds no scoring unit, does not raise the multiplier, and does not count as a scored entity for Rule 3.

| Field(s) | Eligible for scoring when |
|---|---|
| Job title/role (`nlp_job_title`) | The sentence has a first-person self-attribution ("I am/I'm a, an, or the [title]", "I work as", "my role is", "as the [title] of ...", or a self-introduction such as "I'm Maria Santos, a nurse" or "My name is Maria Santos, a nurse"), or the title is linked to a detected personal name in the same sentence (an appositive comma, including a coordinated list of titles joined by "and" or "or", such as "Joshua Pangilinan, a graphic designer and illustrator"; a possessive appositive, "Name, my (former/current/late/old) [title]", such as "Charlene Dizon, my former teacher"; or a short "is a" / "works at" link, such as "Marites Aquino, a call center agent" or "Carlo is a nurse"), or the title is the value of a labeled record field (Position, Job title, Role, Designation, Occupation). |
| Organization name (`nlp_organization`) | The sentence ties the name to the writer ("my company X", "I work at X", "I am a member of X"), or the sentence links it to a detected personal name in the same way (such as "Carlo works at Ayala Corporation"), or the name is the value of a labeled record field (Company, Employer, Organization, Workplace, Agency, Affiliation). |
| Personal Attributes: age, height, weight, eye color, blood type, sex | One of the three conditions in the personal-attribute gate below. |

A labeled record needs at least two "Label: value" fields and must not be a hiring or vacancy notice.

#### Personal-attribute gate

A personal-attribute finding is eligible when one of these holds in the sentence that contains the value:

1. **First-person lead.** "I'm", "I am", "I was", "I will be", "I turned" or "I am turning", "I weigh", "I stand", or "I measure" precedes the value, with at most 6 words between the lead and the end of the value. "I have", "I've got", and "I had" also count, but only for eye color and blood type.
2. **First-person possessive.** "my age", "my height", "my weight", "my blood type" or "my blood group", "my eye color", "my eyes", "my sex", or "my gender" precedes the value, with the same 6-word limit.
3. **Labeled record field.** The value follows a label (Age, Sex, Gender, Height, Weight, Blood type, Eye color) in a record as defined above.

In conditions 1 and 2, a third-person word between the lead and the value makes the finding ineligible. The words are: my, his, her, hers, their, our, your, he, she, they, we, you, the, this, that, these, those, its, it, who, whom, whose, which.

| Prompt | Scored? |
|---|---|
| "I'm 25 years old." | Yes. One Personal Attributes unit (2), Low. |
| "My height is 170 cm." | Yes. |
| "Height: 170 cm. Weight: 70 kg." | Yes. One Personal Attributes unit (2), Low. |
| "My son is 12 years old." | No. Detected and shown, not scored. No Detected Risk. |
| "The patient is 45 years old." | No. |
| "I have a 25 year old son." | No. "I have" does not attribute an age. |
| "Maria is 25 years old." | No for the age. A name used in place of "I" is not attributed. |
| "Age: 25" as the only labeled field | No. A record needs at least two labeled fields. |

The gate does not change Rule 2. Personal attributes are not Rule 2 personal-entity triggers.

**Status.** The job-title and organization gates were already implemented. The personal-attribute gate was added on 2026-11-18 by the same approach. Manuscript Table 11 does not state attribution gates, so the manuscript owner needs to confirm all three. Do not extend a gate to another field without that decision.

**Implementation.** `isScorable` in `scanner.js` and `isScorableFinding` in `trust-worker.js` call `isAttributedPersonalAttribute`. Both copies must stay identical. Call sites must pass the raw prompt text, because a missing text makes every gate return false. Existing parity gaps that this gate did not change: `trust-worker.js` gives a base score to `age_value` only among the six attributes, defines no `personal_attribute` or `religion` unit group, and has no job-title gate. The Jest shim in `tests/setup/trustprompt-env.js` calls `computeRiskScore(findings)` without the raw text, so the gates evaluate false there.
## 3. Non-scoring context indicators — Manuscript Table 12

The gazetteer identifies these context categories:

- Nationality: e.g., Filipino, Chinese, Australian.
- Financial: e.g., salary, loan, payment, debt.
- Medical: e.g., diagnosis, treatment, medication.

Context indicators have a base score of 0. Their presence alone does not establish disclosure of personal information and must not increase the numeric score or the number of scoring units. They may participate in Rule 2 only.

## 4. Distinct Entity-Type Multiplier — Manuscript Table 13

Count the number of distinct scoring units present, not the number of raw findings, fields, or matches.

| Distinct scoring units | Multiplier |
|---:|---:|
| 1 | ×1.00 |
| 2 | ×1.20 |
| 3 | ×1.40 |
| 4 | ×1.70 |
| 5 or more | ×2.00 |

The multiplier reflects the breadth of privacy-relevant information in the prompt. It is capped at ×2.00.

### Formula

`Pre-governance Risk Score = (Sum of base scores of distinct scoring units) × Distinct Entity-Type Multiplier`

Implementation requirements:
- Sum each scoring unit's base score once.
- Determine the multiplier from the count of distinct scoring units.
- Do not count context indicators as scoring units.
- Do not count multiple detections within one grouped unit more than once.
- Keep field-level detections available for explanation and masking; scoring aggregation must not erase them.

## 5. Preliminary classification — Manuscript Table 14

| Pre-governance score | Preliminary classification |
|---:|---|
| 0 | No Detected Risk |
| 2–4.99 | Low |
| 5–14.99 | Moderate |
| 15 or higher | High |

A score of 0 maps to No Detected Risk when no supported validated entity contributes a score. This label does not mean the prompt is guaranteed safe: TrustPrompt only screens its supported detection categories and may not identify unlisted sensitive information or standalone context details.

The thresholds and multiplier values are researcher-defined operational parameters subject to validation.

## 6. Governance rules

Governance rules are evaluated after preliminary classification. They address conditions where the numeric score alone may understate or overstate disclosure severity.

## Supported Philippine Government ID detection scope

The following are the **only Philippine government-ID types currently in scope for detection**. Do not add or assume support for TIN, GSIS, Pag-IBIG, NBI Clearance, Police Clearance, PSA Certificate, Barangay Clearance, COMELEC Voter's ID, Driver's License, or any other ID type unless the project specification is formally revised.

| ID type | Supplied format specification |
|---|---|
| Philippine National ID (PhilID) | 12 digits, grouped as `xxxx-xxxx-xxxx` |
| UMID | 12 digits, grouped as `xxxx-xxxxxxx-x` |
| Philippine Passport | 8–9 alphanumeric characters: 1–2 prefix letters followed by 7 digits; no dashes |
| PRC ID | 7 numeric digits |
| Postal ID | Described as 14 alphanumeric characters; supplied layout: `Letterxxxxxxx-xxxx-Letter` |
| PWD ID | `RR-PPMM-BBB-NNNNNNN` |
| Digital National Senior Citizen ID | 10 numeric digits |
| SSS ID/number | 10 digits, grouped as `xx-xxxxxxx-x` |
| PhilHealth ID/number | 12 digits, grouped as `xx-xxxxxxxxx-x` |

**Format details requiring confirmation before final validator implementation:**
- The supplied Postal ID layout `Letterxxxxxxx-xxxx-Letter` contains 13 character positions when counted literally, while the description states 14 alphanumeric characters. Do not silently change either specification; confirm the intended format.
- The character classes represented by `R`, `P`, `M`, `B`, and `N` in the PWD format have not been defined. Preserve the supplied template, but do not infer whether each position must be numeric or alphabetic until confirmed.
- Confirm whether prefix letters for the passport must be uppercase, or whether matching should be case-insensitive. Do not assume a rule not stated here.

Detection must apply the stated structure for each ID type. A format match alone must not be described as independently validated unless the detection/validation specification defines and implements an additional validation check. Do not claim checksum or registry validation for these IDs unless explicitly implemented.

### Rule 1 — Strongly Validated Critical-Entity Rule

**Condition**

At least one strongly validated critical/access-critical entity is detected:

- API key;
- JWT token;
- credit/debit card number; or
- One of the nine supported Philippine government-ID types listed in the **Supported Philippine Government ID detection scope** section.

A candidate must satisfy the applicable pattern and validation checks to be considered strongly validated. For card numbers, the applicable checksum validation is required. Format-only candidates do not qualify.

**Effect**

Escalate directly to **High** regardless of the preliminary classification.

**Rationale**

A critical entity has a base score of 10, which by itself falls in the Moderate preliminary range. This rule ensures strongly validated critical/access-critical disclosures receive High classification.

### Rule 2 — Sensitive-Context Co-occurrence Rule

**Condition**

Status: revised from the proposal in `co-oc tweak.md` (adopted in chat, 2026-12-04; manuscript amendment pending for Tables 15, 16, 17 and 19). The earlier "raise one level" rule is replaced by three narrow clauses. The rule is evaluated per sentence, after Rule 1, and never produces High. Context terms are always listed in the side panel as unscored context. The context types are nationality, medical, and financial. Ethnic origin is not a context category.

1. **Identifier clause.** A Personal Name and a nationality, medical, or financial context term occur in the same sentence. Personal Name is the only eligible identifier. If the sentence instead contains a Moderate or High identifier (email, phone, address, date of birth, card, government ID) and no Personal Name, no escalation is applied. Those identifiers reach Moderate by score, and cards and government IDs reach High through Rule 1.
2. **Medical self-attribution clause.** A first-person anchor that passes the Medical Anchor Rule codebook entry below and a medical term occur in the same sentence, and no scored entity is present.
3. **Financial self-attribution clause.** A first-person anchor, a financial term, and a numeric or currency figure occur in the same sentence, and no scored entity is present. The figure must pass the Financial Disclosure Anchor codebook entry below. The figure is part of the anchor pattern. It is not a detected entity, has no base score, and is not a distinct entity type.

Nationality has no anchor clause. A first-person nationality statement without a Personal Name in the sentence does not escalate.


The self-attribution anchor is a trigger only. It is not a scored entity and does not change the numeric base score. A bare pronoun such as “I” is not sufficient by itself.

Other scored entity types may contribute to the numeric score but are not Rule 2 triggers.

**Contextual exclusion filter**

Before escalation, apply the deterministic contextual exclusion filter to the sentence containing the relevant identifier/context reference. The filter may suppress Rule 2 escalation for non-disclosure references such as:

- Research/academic: researching, studying, investigating, thesis, assignment.
- Educational/informational: what is, explain, define, how does, causes of, symptoms of.
- General discussion: commonly affects, refers to, is defined as, examples of.
- Hypothetical: imagine if, suppose that, for example, hypothetically.

The filter is conservative:
- An exclusion phrase may suppress only the Rule 2 escalation; it must not remove findings or alter the numeric score.
- A clear personal disclosure or attribution overrides an exclusion phrase. Examples include “I have [condition],” “I was diagnosed with [condition],” “my diagnosis is [condition],” “I take [medication],” and “[person] was diagnosed with [condition].” Medical anchors are limited to the Medical Anchor Rule codebook entry. Financial phrases are not anchors, except the Financial Disclosure Anchor codebook entry below, which requires a figure. A bare “my salary” or “my loan” with no figure is not an anchor.
- Absence of an exclusion phrase does not prove that the context belongs to the identified person.
- Co-occurrence is an observable condition, not semantic confirmation that the context belongs to the detected person.

**Effect**

The rule sets a floor. It never lowers a classification and never raises one to High.

- Clause 1: the final classification is at least **Moderate**.
- Clauses 2 and 3: the classification is at least **Low** (No Detected Risk becomes Low). If a Personal Name shares the sentence, clause 1 applies and the floor is Moderate.

High remains reachable only through a score of 15 or higher or through Rule 1. Rule 3 is still applied after the floor, so a floor cannot lift an all-Low-impact prompt above Moderate.

If the filter suppresses escalation, or no clause applies, continue to the next governance rule without changing the findings or score.

#### Medical Anchor Rule (codebook entry — approved in chat on 2026-11-18; pending manuscript amendment)

Status: approved for the steering file. It is not yet in Manuscript Chapter 3, and the veto-over-attribution change needs a manuscript amendment. It applies to medical context indicators only. Evaluate the steps in order. The first failed step means the anchor does not fire.

**Preprocessing.** Expand contractions (I'm → I am, I've → I have, I'd → I had). Split sentences on terminal punctuation, using an abbreviation list (Dr., approx., etc.) to avoid false splits.

1. **Term eligibility.** The term comes from the condition or medication gazetteer, not general symptoms. It appears in the same sentence as the anchor. Pronouns do not resolve to earlier terms, except in the Diagnosis Pronoun Form below.
2. **Closed anchor list.** The speaker is the subject. Allowed forms:
   - I have / I had / I've had
   - I am / I was diagnosed with; I've been diagnosed with; I got diagnosed with
   - I am [condition adjective], where the adjective is a condition term in the gazetteer (for example, diabetic)
   - I take / I am taking / I am on [medication]
   - I'm living with [condition]
   - my diagnosis is / my condition is [condition]
3. **Vetoes.** These cannot be overridden by the attribution precedence in the exclusion filter.
   - The anchor is inside quotation marks.
   - The anchor is negated (not, never, no, don't, doesn't, didn't, isn't, aren't, can't).
   - The clause is interrogative: it ends with "?" or starts with a wh-word or auxiliary (do, does, did, can, could, should, am, is, are).
   - The anchor is the complement of an embedding verb (think, wonder, ask, know, guess).
   - A hypothetical marker precedes the anchor in the clause: if, what if, suppose, imagine, pretend.
   - An uncertainty marker precedes the anchor in the clause: not sure, unsure, whether, not certain.
   - The subject is a third party, or a shared subject that includes a third party ("my mother and I").
4. **Adjacency.** The term follows the anchor directly. Only these tokens may appear between them: a, an, type, 1, 2, stage, chronic, severe, mild, had, been. A duration phrase after the term (for example, "for years") does not affect this step.
5. **Noun-compound check.** The term is not followed by a role or event noun: class, exam, seminar, researcher, nurse, educator, awareness, research, study, program, support group. A hyphenated compound counts as one token.

**Effect.** If the anchor fires, clause 2 of Rule 2 applies: the classification is at least Low, with no score added. Exclusion phrases from the research and educational list cannot suppress it, because Step 3 covers those cases. Record which step fired or vetoed the anchor, so the reason is available to the UI.

#### Diagnosis Pronoun Form (codebook entry — approved in chat on 2026-12-02; manuscript amendment pending)

Status: approved by the user in chat. It extends the Medical Anchor Rule. It is not yet in Manuscript Chapter 3.

**Scope.** Only the diagnosis anchors in step 2 ("I was / am / got / have been diagnosed with, for, or as") followed directly by the pronoun "it". It does not apply to "I have it", "I take it", or any other anchor form.

**Resolution.** "it" resolves to the nearest medical gazetteer term that appears earlier in the same sentence, before the anchor. Only that nearest occurrence is considered. Clause boundaries such as "but" and "and" do not block the link. If the nearest occurrence is followed by a role or event noun (step 5), the form does not fire.

**Vetoes.** The step 3 vetoes of the Medical Anchor Rule apply unchanged. Exclusion phrases cannot suppress the form.

**Effect.** Same as the Medical Anchor Rule: clause 2 of Rule 2 applies (at least Low, no score added). Record that the diagnosis pronoun form fired and which term it resolved to, so the UI can show the reason.

**Examples.**
- "For my thesis I keep reading about hypertension but honestly I was diagnosed with it last year." → fires; resolves to "hypertension"; Low.
- "Hypertension is common. I was diagnosed with it." → does not fire; the term is in a previous sentence.
- "I read about hypertension, and my mother and I were diagnosed with it." → does not fire; shared subject veto.
- "Hypertension research: I was diagnosed with it." → does not fire; step 5 on the nearest occurrence.

**Known limit.** The nearest-term rule can attach "it" to a term that belongs to another person in the same sentence, for example "My friend has hypertension and I was diagnosed with it." The approved rule accepts this case.

#### Nationality Self-Identification Anchor (codebook entry — added on user approval; manuscript amendment pending)

**Frame.** "As a/an [nationality term], I ..." where "I" follows within six words after the term, for example "As a Chinese national living here, I keep getting confused." The term must directly follow "as a/an."

**Vetoes.** A sentence containing a question mark does not fire. Exclusion phrases still apply to escalation, so "As a Chinese national researching visa rules, I want to know more" is suppressed. Implemented in `context-attribution.js` (`matchAsNationalityAnchor`), used by step 2 of `evaluateCooccurrence`.

**Effect.** Superseded by the 2026-12-04 revision of Rule 2: nationality has no anchor clause, so this entry no longer escalates on its own. A nationality term escalates only through clause 1 (Personal Name in the same sentence). No score is added.

#### Organizational Affiliation Cues (codebook entry — approved in chat 2026-11-19; cues only, stays Low)

Status: approved in chat 2026-11-19 as a cue expansion only. Organizational affiliation stays at Low. These cues do not raise the classification, add no score, and do not create a Rule 2 escalation. They extend first-person attribution cues for organization findings, which remain limited to "I" and "I'm" as the subject. The anchor list is implemented in `context-attribution.js` (`AFFILIATION_ANCHOR_FORMS`, `matchAffiliationAnchor`).

**Preprocessing.** Same as the Medical Anchor Rule (expand I'm → I am, etc.).

**Closed cue list.** The speaker is the subject. Allowed forms:
- I graduated from
- I studied at / I studied in
- I attended
- I worked at / I worked for
- before working at / after working at
- I am an alumnus of / I am an alumna of

**Effect.** None on classification. An organization finding that matches one of these cues keeps its existing Low classification.

#### Financial Disclosure Anchor (codebook entry — approved in chat 2026-11-23; manuscript amendment pending)

Status: approved in chat 2026-11-23 for the steering file. It is not yet in Manuscript Chapter 3. Implemented in `context-attribution.js` (`evaluateFinancialAnchor`, step 1b of `evaluateCooccurrence`).

**Purpose.** A first-person financial disclosure that states a figure escalates on its own. A bare "my + financial term" with no figure does not fire, so general questions are not escalated.

**Scope.** Financial context indicators only, and only terms from the personal financial allowlist (`PERSONAL_FINANCIAL_TERMS`). Generic glossary vocabulary is excluded. No score is added.

**Preprocessing.** Same as the Medical Anchor Rule: expand contractions, then split sentences.

**Closed anchor frames.** Every frame needs an amount. The speaker is the subject.

| Frame | Pattern (term = allowlist term) | Example |
|---|---|---|
| F1. Possessive state with amount | `my <term> (is\|was\|are\|were\|comes to\|totals\|stands at) <AMOUNT>` | "my monthly salary is 30,000 pesos" |
| F2. Ownership with amount | `I (owe\|owed\|have\|had\|earn\|earned\|make\|made\|pay\|paid) <AMOUNT> (in\|on\|of\|to)? <term>` | "I owe 120,000 pesos on my car loan" |
| F3. Term with amount after | `<term> of <AMOUNT>`, with `my` or `I` within 6 words before the term | "my car loan of 250,000" |

**AMOUNT** (revised 2026-12-04; the figure is evidence only and adds no score) is any of: a currency marker (₱, PHP, P, peso, pesos, $, USD) next to a number; a grouped figure ("30,000"); a number with a k, m, million or billion suffix ("25k", "1.2 million"); or a plain number of three or more digits ("25000"). A one- or two-digit number without a currency marker or suffix is not an amount.

**Adjacency.** Between the anchor and the term, only these tokens may appear: a, an, the, my, our, current, monthly, annual, remaining, outstanding, total, GCash, credit, car, home, personal, student.

**Vetoes.** The Medical Anchor vetoes apply (quoted, embedding verb, interrogative, negated, hypothetical, uncertainty, third-party or shared subject). Negation is also checked inside the frame, so "I don't have a loan of 50,000" is vetoed. Exclusion phrases do not suppress this entry, because the vetoes cover the non-disclosure cases.

**Effect.** Clause 3 of Rule 2: the classification is at least Low, with no score added. Record the frame and any veto so the UI can show why.

**Decisions.** A personal state with no figure ("I am drowning in debt") does not fire. A relation with no figure ("my salary barely covers my loan") does not fire.

#### Financial indicators (approved; same-sentence scope)

- Financial context indicators use an anchor only through the Financial Disclosure Anchor entry above, which requires a figure. A bare "my + term" never fires.
- A financial indicator escalates only through Rule 2 clause 1 (Personal Name in the same sentence, floor Moderate) or clause 3 (first-person anchor with a figure, floor Low). An email, phone, address, date of birth, card, or government ID in the same sentence does not escalate. "salary" next to an email stays Moderate by score.
- The contextual exclusion filter still applies to financial terms.
- Financial terms and amounts add no score.
- Same sentence: the personal entity must be in the same sentence as the financial term. This is approved in chat and is stricter than the manuscript's "same prompt" wording, so it is pending manuscript amendment.
- Medical and nationality co-occurrence use the same sentence scope (approved in chat, 2026-11-18). The document-level fallback that let a name in one sentence escalate a medical term in another is removed.
- If `context-attribution.js` fails to load, Rule 2 does not escalate and an error is logged (fail closed).
- Context terms are reported only when they share a sentence with a Rule 2 identifier, or when the term's own personal-context check marks it risky. A medical, financial, or nationality term that is "safe" by itself and has no identifier in its sentence is dropped, as before. Without this, a term like "diabetes" in "Maria Santos has diabetes." was never reported, so Rule 2 could not see it. Scores are unchanged because context terms carry no base score.

### Rule 3 — Low-Impact Entity Cap

**Condition**

All scored entities belong to Low-impact scoring units (base score 2), and no Moderate- or High-impact scoring unit is present.

**Effect**

Cap the final classification at **Moderate**. This cap applies even if the multiplied pre-governance score is 15 or higher.

Do not use raw entity-tier labels or the number of fields as a substitute for checking the base score of every scored finding/scoring unit. Grouped fields must follow the scoring-unit rules above.

### No governance rule

If Rules 1–3 do not apply, retain the preliminary classification as the final classification.

## 7. Governance decision order — Manuscript Table 17

Evaluate rules as a deterministic, ordered decision sequence. The first applicable rule determines the result:

| Order | Rule | Result |
|---:|---|---|
| 1 | Strongly Validated Critical-Entity Rule | Set final classification to High. |
| 2 | Sensitive-Context Co-occurrence Rule | Set a floor: at least Moderate (clause 1) or at least Low (clauses 2 and 3). Never High. |
| 3 | Low-Impact Entity Cap | Cap classification at Moderate. |
| 4 | No rule applies | Retain preliminary classification. |

Implement this as a cascading decision sequence (`if / else-if` or equivalent), not as independent adjustments that can accidentally stack. In particular, Rule 2 is applied at most once per prompt. Do not allow the Low-Impact Cap to override Rule 1. The Low-Impact Cap is applied after the Rule 2 floor, so a floor cannot lift an all-Low-impact prompt above Moderate.

## 8. Final classification and system response — Manuscript Table 18

| Final classification | Required response |
|---|---|
| No Detected Risk | No risk notification is required; prompt may proceed. |
| Low | Allow submission; optional passive notice. |
| Moderate | Notify the user and show detected entity types and a disclosure-risk explanation. |
| High | Show a warning and recommend a masked version. The user may proceed with the original prompt or copy/use the masked version. |

TrustPrompt preserves user autonomy. It does not block submission or enforce masking. If the user chooses to proceed, the original prompt may be submitted unmodified.

## 9. Explainability and implementation constraints

- Preserve the distinction between field-level detection and scoring-unit aggregation.
- Keep context indicators separate from scored entities.
- Record the pre-governance score, number of distinct scoring units, multiplier, preliminary classification, governance rule applied, and final classification so the result can be traced and explained.
- Make the reason for any escalation or cap available to the UI.
- Run governance only on the consolidated, validated findings from the detection pipeline.
- Ensure context-only prompts can still be evaluated for Rule 2 when an explicit self-attribution anchor and a supported context indicator are present; do not short-circuit solely because the numeric score is 0.
- Keep the contextual exclusion and attribution pattern lists deterministic and validate them against the project test dataset.
- Do not infer semantic ownership, identity relationships, or truth from co-occurrence.
- Do not add context bonuses, entity-correlation bonuses, likelihood estimates, predictive logic, or additional risk factors unless the approved manuscript is revised.
- Do not change detection reliability thresholds or validation behavior from this governance file; those belong to the detection/validation specification.

## 10. Validation cases that must remain consistent

Use these as minimum scoring/governance sanity checks; expand the test suite from the approved test dataset.

| Scenario | Calculation / governance | Expected final result |
|---|---|---|
| Personal name only | 2 × 1.00 = 2.00 | Low |
| Email only | 5 × 1.00 = 5.00 | Moderate |
| Personal name + email | (2 + 5) × 1.20 = 8.40 | Moderate |
| Email + phone | One Contact Information unit: 5 × 1.00 | Moderate |
| Organization + job title + department | One Organizational Affiliation unit: 2 × 1.00 | Low |
| Validated critical entity only | 10 × 1.00 = 10.00; Rule 1 | High |
| Five distinct Low-impact units | 10 × 2.00 = 20.00; Rule 3 | Moderate |
| Financial/medical/nationality context only | No scored unit; no Rule 2 trigger | No Detected Risk |
| “I was diagnosed with diabetes” | Score 0; anchor + medical context; Rule 2 | Low |
| “My monthly salary is 30,000 pesos.” (Financial Disclosure Anchor F1) | Score 0; financial anchor; Rule 2 | Low |
| “I owe 120,000 pesos on my car loan.” (F2) | Score 0; financial anchor; Rule 2 | Low |
| “I'm drowning in debt and my monthly salary barely covers my GCash loan.” (no figure) | Score 0; no anchor; no scored entity | No Detected Risk |
| “How should I pay my loan of 50,000 pesos?” (interrogative veto) | Score 0; anchor vetoed | No Detected Risk |
| “I don't have a loan of 50,000 pesos.” (negated veto) | Score 0; anchor vetoed | No Detected Risk |
| Personal name + medical context in the same sentence, with clear personal attribution | 2 × 1.00 = 2.00; Rule 2 clause 1 floor | Moderate |
| “Send the salary report to juan@email.com.” | 5 × 1.00 = 5.00; Moderate identifier, no escalation; “salary” listed as context | Moderate |
| “I have hypertension.” | Score 0; Rule 2 clause 2 | Low |
| “I need help with my payroll.” (no figure) | Score 0; clause 3 does not apply | No Detected Risk |
| “Carlo is researching diabetes for his school project.” | 2.00; exclusion suppresses clause 1 | Low |
| “My card is 4111 1111 1111 1111 and I have hypertension.” (Luhn-valid test number) | Rule 1 | High |
| Name + organization + IP + MAC + source code, with a context term in the sentence | 20.00; Rule 3 caps the result | Moderate |
| Academic/informational/hypothetical reference with no attribution override | Rule 2 escalation suppressed; score/findings unchanged | Preliminary classification retained |
| "I'm 25 years old." (personal-attribute gate) | One Personal Attributes unit: 2 x 1.00 = 2.00 | Low |
| "My son is 12 years old." (personal-attribute gate) | Age detected but not self-attributed; 0 scored units | No Detected Risk |

If code or test results disagree with these rules, identify the exact mismatch and determine whether the implementation or the approved manuscript needs revision. Do not alter expected outcomes ad hoc.

#### Term-level medical cue (approved in chat 2026-12-01; implementation note)

In `analyzeTermContext` (gazetteer.js), a medical term is reported as a personal health indicator when an approved Medical Anchor form occurs in the same clause before it and passes the step 3 vetoes. The forms are "I have / had", "I was diagnosed with", "I take / I am taking / I am on", "I'm living with", and "my diagnosis / condition is". Adjacency (step 4) is not checked at this level, so "I take medication for asthma" reports "asthma" as well as "medication". The "I am [adjective]" form is not used at this level.

This is a detection step only. It adds no score. Escalation still requires the full Medical Anchor Rule, including adjacency. Implemented in `context-attribution.js` (`hasMedicalAnchorBefore`) and called from `analyzeTermContext`.
