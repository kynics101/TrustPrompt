// context-attribution.js
// Shared Rule 2 Sensitive-Context Co-occurrence logic (governance-rules.md, Rule 2).
// This is the only copy of the Rule 2 decision logic. scanner.js and
// trust-worker.js both call evaluateCooccurrence() and must not keep their own.
//
// PER-SENTENCE DECISION (first match wins, sentence by sentence)
// -------------------------------------------------------------
// 1. Medical anchor (Medical Anchor Rule codebook): a medical term passes
//    steps 1–5 in the SAME sentence -> escalate. Exclusion phrases cannot
//    suppress it.
// 2. Candidate sentence: a Rule 2 trigger (valid personal identifier) in the
//    same sentence as a financial, medical or nationality term, or a
//    nationality anchor in the same sentence as a nationality term.
//    Financial terms use the Financial Disclosure Anchor (step 1b) instead of
//    a trigger; a bare "my + term" without a figure does not fire.
// 3. Nationality positive attribution (nat_pos_*) -> escalate, overrides exclusion.
// 4. Exclusion phrase -> suppress escalation for this sentence only.
// 5. Otherwise -> escalate.
//
// SENTENCE SCOPE FOR ALL CATEGORIES
// -----------------------------------
// Medical, financial and nationality co-occurrence all require the trigger or
// anchor and the context term in the same sentence. There is no document-level
// fallback, so a name in one sentence never escalates a term in another.
//
// The module never changes detected entities or base scores. Its output only
// decides whether the Rule 2 escalation happens.
//
// Exposes (globalThis.ContextAttribution and module.exports):
//   evaluateCooccurrence(fullText, { triggerTexts, contexts })
//     contexts: [{ text, category }] where category is medical | financial | nationality
//   categoryForPatternId(patternId)  -> "medical" | "financial" | "nationality" | null
//   hasNationalityAnchor(sentence)
//   evaluateMedicalAnchor(sentence, medicalTerms)
//   splitSentences(text)

(function (root) {
  "use strict";

  const WORD_CHAR = "A-Za-z0-9\\u00C0-\\u024F";
  const NOT_WORD_AFTER = "(?![" + WORD_CHAR + "])";
  const NOT_WORD_BEFORE = "(?<![" + WORD_CHAR + "])";

  // ── Context category mapping ──────────────────────────────────────────────
  const CONTEXT_CATEGORY_BY_ID = {
    gazetteer_medical:   "medical",
    trigger_health:      "medical",
    gazetteer_financial: "financial",
    trigger_financial:   "financial",
    gazetteer_nationality: "nationality",
  };

  function categoryForPatternId(patternId) {
    return Object.prototype.hasOwnProperty.call(CONTEXT_CATEGORY_BY_ID, patternId)
      ? CONTEXT_CATEGORY_BY_ID[patternId]
      : null;
  }

  // ── Nationality codebook ──────────────────────────────────────────────────

  // Determiner / adjective words allowed between a positive verb phrase and the
  // context term ("I am a [Filipino]"). Deliberately short and closed.
  const TERM_GAP_WORDS =
    "(?:a|an|the|some|my|his|her|their|mild|severe|chronic|acute|advanced|early|type\\s*\\d|stage\\s*\\d)";

  // Nationality-only terms. "I am Filipino" must not count as positive
  // attribution (manuscript rule).
  const NATIONALITY_ONLY_TERMS = ["filipino", "filipina", "pinoy", "pinay"];

  // Sentence-level nationality anchors (not used at document level).
  const NATIONALITY_ANCHORS = [
    /\bi\s+am\s+(?:a|an)\b.*\b(?:catholic|muslim|christian|buddhist|filipino|ilocano|cebuano|bicolano|tagalog|kapampangan|bisaya)\b/i,
    /\bi['’]m\s+(?:a|an)\b.*\b(?:catholic|muslim|christian|buddhist|filipino|ilocano|cebuano|bicolano|tagalog|kapampangan|bisaya)\b/i,
    /\bmy\s+(?:nationality|religion|race)\s+(?:is|was)\b/i,
  ];

  // Nationality positive attribution. Overrides the exclusion filter.
  // Medical and financial attribution is handled by the anchor codebook below
  // (medical) or is not overridable (financial).
  const POSITIVE_PATTERNS = [
    { id: "nat_pos_i_am",         category: "nationality", termGap: true,
      excludeTerms: NATIONALITY_ONLY_TERMS,
      pattern: /\bi(?:\s+am|['’]m)\b/i },
  ];

  // ── Medical Anchor Rule codebook (approved; see governance-rules.md) ──────

  // Closed anchor list. Contractions are expanded before matching.
  // Optional adverb allowed between the subject and the verb ("I was also diagnosed",
  // "I also have"). Closed list.
  const ANCHOR_ADVERBS = "(?:(?:also|just|recently|previously|now|still|currently|formerly)\\s+)?";
  const MEDICAL_ANCHOR_FORMS = [
    { id: "med_anchor_have",         source: "\\bi\\s+" + ANCHOR_ADVERBS + "(?:have|had)\\b" },
    { id: "med_anchor_diagnosed",    source: "\\bi\\s+(?:am|was|were|got|have\\s+been)\\s+" + ANCHOR_ADVERBS + "diagnosed\\s+(?:with|for|as)\\b" },
    { id: "med_anchor_take",         source: "\\bi\\s+" + ANCHOR_ADVERBS + "(?:take|am\\s+taking|am\\s+on)\\b" },
    { id: "med_anchor_living",       source: "\\bi\\s+" + ANCHOR_ADVERBS + "(?:am\\s+)?living\\s+with\\b" },
    { id: "med_anchor_my_diagnosis", source: "\\bmy\\s+(?:diagnosis|condition)\\s+is\\b" },
    { id: "med_anchor_adjective",    source: "\\bi\\s+am\\b" },   // "I am [condition adjective]"
  ];

  // ── Organizational Affiliation Anchor codebook (requested 2026-11-19; see governance-rules.md) ──
  // Closed cue list for organization affiliation (first-person "I" subject only). Contractions are expanded first.
  // Cues only: organization affiliation stays Low and is not wired into evaluateCooccurrence().
  const AFFILIATION_ANCHOR_FORMS = [
    { id: "aff_anchor_graduated",       source: "\\bi\\s+graduated\\s+from\\b" },
    { id: "aff_anchor_studied",         source: "\\bi\\s+studied\\s+(?:at|in)\\b" },
    { id: "aff_anchor_attended",        source: "\\bi\\s+attended\\b" },
    { id: "aff_anchor_worked",          source: "\\bi\\s+worked\\s+(?:at|for)\\b" },
    { id: "aff_anchor_before_after",    source: "\\b(?:before|after)\\s+working\\s+at\\b" },
    { id: "aff_anchor_alumnus",         source: "\\bi\\s+am\\s+an?\\s+alumn(?:us|a)\\s+of\\b" },
  ];

  // Returns the id of the first affiliation anchor found in the sentence, or null.
  function matchAffiliationAnchor(sentence) {
    if (!sentence) return null;
    const s = expandAnchorContractions(sentence);
    for (const form of AFFILIATION_ANCHOR_FORMS) {
      if (new RegExp(form.source, "i").test(s)) return form.id;
    }
    return null;
  }

  // Qualifiers allowed between the anchor and the term (step 4).
  const MED_QUALIFIERS = "(?:a|an|type|1|2|stage|chronic|severe|mild|had|been)";

  // Role or event nouns that make the term a compound, not a disclosure (step 5).
  const MED_NOUN_COMPOUND_RE = new RegExp(
    "^[\\s-]*(?:class|classes|exam|exams|seminar|seminars|researcher|researchers|nurse|nurses|" +
    "educator|educators|awareness|research|study|studies|program|programs|support\\s+group|support\\s+groups)" +
    NOT_WORD_AFTER, "i");

  // Veto patterns (step 3).
  const NEGATION_RE = /\b(?:not|never|no|neither|nor|without|don['’]?t|doesn['’]?t|didn['’]?t|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|can['’]?t|cannot|won['’]?t|haven['’]?t|hasn['’]?t|hadn['’]?t)\b/i;
  const HYPOTHETICAL_RE = /\b(?:if|suppose|imagine|pretend)\b/i;
  const UNCERTAIN_RE = /\b(?:not\s+sure|unsure|not\s+certain|whether)\b/i;
  const THIRD_PARTY_RE = /\b(?:he|she|they|his|her|hers|their|them|my\s+(?:mother|mom|mum|father|dad|son|daughter|child|children|kids?|husband|wife|partner|spouse|sister|brother|friend|aunt|uncle|grandmother|grandfather|grandma|grandpa|parents?|relatives?|family|cousin|niece|nephew|boss|colleague|patient|client|boyfriend|girlfriend|roommate|classmate|teacher|doctor))\b/i;
  const EMBEDDING_BEFORE_RE = /\b(?:think|thinks|thought|wonder|wondering|ask|asked|asking|know|knew|guess|guessing)\s+(?:(?:if|whether|that)\s+)?$/i;
  const INTERROGATIVE_START_RE = /^\s*(?:(?:so|and|but|then|well|oh)\s+)?(?:do|does|did|can|could|should|would|will|am|is|are|was|were|have|has|what|which|who|whom|whose|why|how|where|when)\b/i;
  const CLAUSE_BOUNDARY_RE = /[,;:]|\b(?:but|while|although|because|so|then|however|and|or|with|&)\b/gi;

  // ── Exclusion codebook (unchanged; applies to Rule 2 escalation only) ────
  const EXCLUSION_PATTERNS = [
    // Research / academic reference
    { id: "excl_research", category: "research",
      pattern: /\b(?:researching|studying|investigating|conducting\s+research|school\s+project|thesis|dissertation|assignment|coursework|research\s+(?:on|about|paper)|for\s+my\s+(?:thesis|research|paper|study|report))\b/i },
    // Declared-hypothetical / sample data framing.
    { id: "excl_sample_data", category: "hypothetical",
      pattern: /\b(?:sample\s+(?:fake\s+)?(?:record|data|entry|case|profile|example)|faux\s+(?:record|data|patient|entry|example)|mock\s+(?:record|data)|example\s+(?:record|data)|test\s+(?:data|case)|dummy\s+(?:data|record)|(?:might|could|would)\s+read\b|critique\s+(?:how|the)|how\s+realistic|this\s+is\s+(?:example|sample|test|dummy|faux|mock)\s+(?:data|record)?)\b/i },
    // Educational / informational inquiry
    { id: "excl_educational", category: "educational",
      // "explain to <person>" is a request to write a message to someone, not an
      // informational question, so it does not count as educational.
      pattern: /\b(?:what\s+is|what\s+are|explain(?!\s+to\b)|define|definition\s+of|how\s+does|how\s+do|causes?\s+of|symptoms?\s+of|tell\s+me\s+about|reading\s+about|learning\s+about)\b/i },
    // General discussion
    { id: "excl_general", category: "general",
      pattern: /\b(?:commonly\s+affects|refers?\s+to|is\s+defined\s+as|are\s+defined\s+as|examples?\s+of|generally\s+known\s+as)\b/i },
    // Hypothetical reference
    { id: "excl_hypothetical", category: "hypothetical",
      pattern: /\b(?:imagine\s+if|suppose\s+that|for\s+example|hypothetically|let's\s+say|what\s+if)\b/i },
  ];

  // ── Helpers ───────────────────────────────────────────────────────────────

  function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // Turns a term such as "heart  disease" into a regex that tolerates any
  // whitespace between its words.
  function termSource(term) {
    return term.trim().split(/\s+/).map(escapeRegex).join("\\s+");
  }

  function containsTerm(sentence, term) {
    const re = new RegExp(NOT_WORD_BEFORE + termSource(term) + NOT_WORD_AFTER, "i");
    return re.test(sentence);
  }

  // Builds the term-anchored form of a nationality positive entry.
  function termGapRegex(entry, term) {
    return new RegExp(
      "(?:" + entry.pattern.source + ")\\s+(?:" + TERM_GAP_WORDS + "\\s+){0,2}" +
      NOT_WORD_BEFORE + termSource(term) + NOT_WORD_AFTER,
      entry.pattern.flags
    );
  }

  // Splits on ., !, ? followed by whitespace, and on newlines. Does not split
  // after a few common abbreviations ("Dr. Santos has diabetes" stays one
  // sentence).
  function splitSentences(text) {
    if (!text || typeof text !== "string") return [];
    return text
      // Address abbreviations (Brgy., Blvd., Subd., Blk., ...) do not end a sentence,
      // so a street address stays in the same sentence as its residence term.
      .split(/(?<!\b(?:Dr|Mr|Mrs|Ms|Jr|Sr|St|Sto|Sta|Ave|Blvd|Rd|Ln|Hwy|Ext|Brgy|Subd|Bldg|Blk|Mt|vs|etc|e\.g|i\.e)\.)(?<=[.!?])\s+|\n+/)
      .map(s => s.trim())
      .filter(Boolean);
  }

  function unique(values) {
    const seen = new Set();
    const out = [];
    for (const v of values || []) {
      if (typeof v !== "string") continue;
      const t = v.trim();
      if (!t) continue;
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out;
  }

  function normaliseContexts(list) {
    const out = [];
    const seen = new Set();
    for (const c of list || []) {
      if (!c || typeof c.text !== "string" || !c.text.trim() || !c.category) continue;
      const text = c.text.trim();
      const key = c.category + "|" + text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ text: text, category: c.category });
    }
    return out;
  }

  function hasNationalityAnchor(sentence) {
    if (!sentence) return false;
    return NATIONALITY_ANCHORS.some(re => re.test(sentence));
  }

  // Self-identification frame "As a [nationality] (+ up to three words), I ...".
  // The nationality must sit directly after "as a/an", and "I" must follow within
  // six words. Questions are vetoed. Exclusion phrases still apply to escalation.
  // Example: "As a Chinese national living here, I keep getting confused".
  function matchAsNationalityAnchor(sentence, nationalityTerms) {
    if (!sentence || !nationalityTerms || nationalityTerms.length === 0) return null;
    if (sentence.indexOf("?") !== -1) return null;
    for (const term of nationalityTerms) {
      const re = new RegExp(
        "\\bas\\s+an?\\s+" + NOT_WORD_BEFORE + termSource(term) + NOT_WORD_AFTER +
        "(?:\\s+[A-Za-z'’-]+){0,6}?\\s*,?\\s+i\\b",
        "i"
      );
      if (re.test(sentence)) return { id: "nat_anchor_as_a", term: term };
    }
    return null;
  }

  // Contraction expansion for anchor matching only. The sentence text used for
  // term matching is not changed.
  function expandAnchorContractions(text) {
    return text
      .replace(/[’‘]/g, "'")
      .replace(/\bI'm\b/gi, "I am")
      .replace(/\bI've\b/gi, "I have")
      .replace(/\bI'd\b/gi, "I had");
  }

  // Returns the clause that contains the anchor (text after the last clause
  // boundary before it), plus the boundary word and the text before it.
  function clauseBefore(before) {
    const re = new RegExp(CLAUSE_BOUNDARY_RE.source, "gi");
    let lastEnd = 0;
    let lastIdx = -1;
    let lastWord = null;
    let m;
    while ((m = re.exec(before)) !== null) {
      lastEnd = m.index + m[0].length;
      lastIdx = m.index;
      lastWord = m[0].toLowerCase();
    }
    return {
      clause: before.slice(lastEnd),
      boundaryWord: lastWord,
      prefix: lastIdx >= 0 ? before.slice(0, lastIdx) : "",
    };
  }

  // Step 3: returns the veto reason for an anchor at [start, end), or null.
  function anchorVeto(sentence, start, end) {
    const before = sentence.slice(0, start);

    if ((before.match(/["“”]/g) || []).length % 2 === 1) return "quoted";
    if (EMBEDDING_BEFORE_RE.test(before)) return "embedding_verb";

    const { clause, boundaryWord, prefix } = clauseBefore(before);

    // Interrogative test runs on the clause that holds the anchor, not the whole
    // sentence. That clause runs from the last boundary before the anchor to the
    // next boundary after it. "I am diabetic, what foods must I eat?" has a
    // declarative anchor clause ("I am diabetic") and is not vetoed.
    const nextBoundary = new RegExp(CLAUSE_BOUNDARY_RE.source, "i").exec(sentence.slice(end));
    const afterClause = nextBoundary ? sentence.slice(end, end + nextBoundary.index) : sentence.slice(end);
    const anchorClause = clause + sentence.slice(start, end) + afterClause;
    if (/\?\s*$/.test(anchorClause) || INTERROGATIVE_START_RE.test(anchorClause)) return "interrogative";

    if (NEGATION_RE.test(clause)) return "negated";
    if (HYPOTHETICAL_RE.test(clause)) return "hypothetical";
    if (UNCERTAIN_RE.test(clause)) return "uncertain";
    if (THIRD_PARTY_RE.test(clause)) return "third_party";

    // Shared subject: "my mother and I", "Maria and I".
    if (boundaryWord && ["and", "or", "&", "with"].includes(boundaryWord.trim())) {
      const tail = prefix.trim().split(/\s+/).slice(-2).join(" ");
      if (THIRD_PARTY_RE.test(tail) || /\b[A-Z][a-z]+\b/.test(tail)) return "shared_subject";
    }
    return null;
  }

  // Term-level check for gazetteer.js: true when an approved Medical Anchor form
  // (I take, I have, I was diagnosed with, my condition is, I'm living with, ...)
  // occurs in the clause before a medical term and passes the step 3 vetoes.
  // Step 4 adjacency is not required here, so "I take medication for asthma"
  // marks "asthma" as personal. Escalation still goes through evaluateMedicalAnchor.
  // The "I am [adjective]" form is skipped: it would mark any term after "I am worried".
  function hasMedicalAnchorBefore(clauseText) {
    if (!clauseText) return false;
    const s = expandAnchorContractions(clauseText);
    for (const form of MEDICAL_ANCHOR_FORMS) {
      if (form.id === "med_anchor_adjective") continue;
      const re = new RegExp(form.source, "gi");
      let m;
      while ((m = re.exec(s)) !== null) {
        if (!anchorVeto(s, m.index, m.index + m[0].length)) return true;
      }
    }
    return false;
  }

  // Diagnosis pronoun form (codebook entry approved in chat 2026-12-02; see
  // governance-rules.md, "Diagnosis Pronoun Form"). Only the diagnosis anchors
  // ("I was diagnosed with / for / as") followed directly by "it" qualify.
  const DIAGNOSIS_PRONOUN_AFTER_RE = new RegExp("^\\s+it" + NOT_WORD_AFTER, "i");

  // Returns { term } for the medical term nearest before anchorStart in the same
  // sentence, or null. Only the nearest occurrence is considered. If that
  // occurrence is followed by a role or event noun (step 5), the pronoun does
  // not resolve. Clause boundaries such as "but" or "and" do not block the link.
  function resolveDiagnosisPronoun(sentence, anchorStart, medicalTerms) {
    const before = sentence.slice(0, anchorStart);
    let nearest = null;
    for (const term of medicalTerms) {
      const re = new RegExp(NOT_WORD_BEFORE + termSource(term) + NOT_WORD_AFTER, "gi");
      let m;
      while ((m = re.exec(before)) !== null) {
        const end = m.index + m[0].length;
        const better = !nearest || end > nearest.end ||
          (end === nearest.end && m[0].length > nearest.length);
        if (better) nearest = { term: term, end: end, length: m[0].length };
      }
    }
    if (!nearest) return null;
    if (MED_NOUN_COMPOUND_RE.test(before.slice(nearest.end))) return null;
    return { term: nearest.term };
  }

  // Steps 1–5 of the Medical Anchor Rule. Returns the matched anchor, or null.
  function evaluateMedicalAnchor(sentence, medicalTerms) {
    if (!sentence || !medicalTerms || medicalTerms.length === 0) return null;
    const s = expandAnchorContractions(sentence);

    for (const form of MEDICAL_ANCHOR_FORMS) {
      const re = new RegExp(form.source, "gi");
      let m;
      while ((m = re.exec(s)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        const after = s.slice(end);

        // Diagnosis pronoun form: "I was diagnosed with it" resolves "it" to the
        // nearest earlier medical term. The step 3 vetoes still apply.
        if (form.id === "med_anchor_diagnosed" && DIAGNOSIS_PRONOUN_AFTER_RE.test(after)) {
          const antecedent = resolveDiagnosisPronoun(s, start, medicalTerms);
          if (antecedent && !anchorVeto(s, start, end)) {
            return { id: form.id, category: "medical", term: antecedent.term, polarity: "anchor", pronoun: true };
          }
          continue;
        }

        for (const term of medicalTerms) {
          // Step 4: adjacency. The term follows the anchor directly, with only
          // closed qualifiers in between.
          const adj = new RegExp(
            "^\\s+(?:" + MED_QUALIFIERS + "\\s+){0,4}" + termSource(term) + NOT_WORD_AFTER, "i"
          ).exec(after);
          if (!adj) continue;

          // Step 5: noun-compound check.
          if (MED_NOUN_COMPOUND_RE.test(after.slice(adj[0].length))) continue;

          // Step 3: vetoes.
          if (anchorVeto(s, start, end)) continue;

          return { id: form.id, category: "medical", term: term, polarity: "anchor" };
        }
      }
    }
    return null;
  }

  // ── Financial Disclosure Anchor (approved in chat 2026-11-23; see governance-rules.md) ──
  // A first-person financial disclosure that states a figure. A bare "my + term" never fires.
  // Adjacency tokens allowed between the anchor and the term (closed list).
  const FIN_QUALIFIERS =
    "(?:a|an|the|my|our|current|monthly|annual|remaining|outstanding|total|gcash|credit|car|home|personal|student)";
  // An amount is a currency marker next to a number, or a grouped figure.
  const FIN_AMOUNT =
    "(?:(?:php|₱|p|\\$|usd)\\.?\\s?\\d[\\d,]*(?:\\.\\d+)?(?:\\s?(?:k|m|million|billion))?" +
    "|\\d[\\d,]*(?:\\.\\d+)?\\s?(?:k|m|million|billion)?\\s?(?:pesos?|php|dollars?|usd)" +
    // The Path B normaliser can turn "25,000" into "25, 000", so one space after the comma is allowed.
    "|\\d{1,3}(?:,\\s?\\d{3})+(?:\\.\\d+)?" +
    // No currency marker needed. The figure is evidence only and adds no score:
    // a number of three or more digits, or any number with a k/m/million/billion suffix.
    "|\\d+(?:\\.\\d+)?\\s?(?:k|m|million|billion)(?![A-Za-z0-9])" +
    "|\\d{3,}(?:\\.\\d+)?(?![A-Za-z0-9]))";

  // F1: my <term> (is|was|are|were|comes to|totals|stands at) <AMOUNT>
  // F2: I (owe|have|earn|...) <AMOUNT> (in|on|of|to)? <term>
  // F3: (my|I) ... <term> of <AMOUNT>, with my or I within 6 words before the term
  function financialFrameSources(term) {
    const t = termSource(term);
    return [
      { id: "fin_anchor_possessive_state",
        source: "\\bmy\\s+(?:" + FIN_QUALIFIERS + "\\s+){0,4}" + t + NOT_WORD_AFTER +
                "\\s+(?:is|was|are|were|comes\\s+to|totals|stands\\s+at)\\s+" + FIN_AMOUNT },
      { id: "fin_anchor_ownership_amount",
        source: "\\bi\\s+(?:owe|owed|have|had|earn|earned|make|made|pay|paid)\\s+" + FIN_AMOUNT +
                "\\s+(?:(?:in|on|of|to)\\s+)?(?:" + FIN_QUALIFIERS + "\\s+){0,4}" + t + NOT_WORD_AFTER },
      { id: "fin_anchor_term_of_amount",
        source: "(?:\\bmy|\\bi)\\s+(?:\\S+\\s+){0,5}?" + t + NOT_WORD_AFTER + "\\s+of\\s+" + FIN_AMOUNT },
    ];
  }

  // Steps 3 and 4 for a financial frame. The frame text counts as the anchor for
  // the negation check, so "I don't have a loan of 50,000" is vetoed.
  function financialFrameVeto(sentence, start, end) {
    const before = sentence.slice(0, start);
    const { clause } = clauseBefore(before);
    if (NEGATION_RE.test(clause + sentence.slice(start, end))) return "negated";
    return anchorVeto(sentence, start, end);
  }

  // Returns { id, category: "financial", term, polarity: "anchor" } or null.
  function evaluateFinancialAnchor(sentence, financialTerms) {
    if (!sentence || !financialTerms || financialTerms.length === 0) return null;
    const s = expandAnchorContractions(sentence);
    for (const term of financialTerms) {
      for (const frame of financialFrameSources(term)) {
        const re = new RegExp(frame.source, "gi");
        let m;
        while ((m = re.exec(s)) !== null) {
          const start = m.index;
          const end = start + m[0].length;
          if (financialFrameVeto(s, start, end)) continue;
          return { id: frame.id, category: "financial", term: term, polarity: "anchor" };
        }
      }
    }
    return null;
  }

  // Returns the first nationality positive entry that matches, or null.
  function matchNationalityPositive(sentence, nationalityTerms) {
    for (const entry of POSITIVE_PATTERNS) {
      if (!entry.termGap) {
        if (entry.pattern.test(sentence)) return entry;
        continue;
      }
      for (const term of nationalityTerms) {
        if (entry.excludeTerms && entry.excludeTerms.includes(term.toLowerCase())) continue;
        if (termGapRegex(entry, term).test(sentence)) return entry;
      }
    }
    return null;
  }

  // Third-party diagnosis override (Option B, approved by the user 2026-11-30;
  // not yet confirmed by the manuscript owner). A capitalised name followed by
  // "was/is diagnosed with|for|as" in the same sentence as a medical term
  // overrides the exclusion filter. The name must be a Rule 2 trigger in that
  // sentence. Negation, hypothetical, uncertain and interrogative sentences are vetoed.
  const THIRD_PARTY_DIAGNOSIS_RE =
    /(?<!\p{L})\p{Lu}[\p{L}'’-]+(?:\s+\p{Lu}[\p{L}'’-]+)*\s+(?:was|were|is|are|has\s+been|had\s+been|got|have\s+been)\s+diagnosed\s+(?:with|for|as)\b/u;

  function matchThirdPartyDiagnosis(sentence) {
    if (!sentence || !THIRD_PARTY_DIAGNOSIS_RE.test(sentence)) return null;
    if (NEGATION_RE.test(sentence) || HYPOTHETICAL_RE.test(sentence) || UNCERTAIN_RE.test(sentence)) return null;
    if (INTERROGATIVE_START_RE.test(sentence) || /\?\s*$/.test(sentence.trim())) return null;
    return { id: "third_party_diagnosis", category: "medical", polarity: "positive", term: null };
  }

  // Returns the first exclusion entry that matches the sentence, or null.
  function matchExclusion(sentence) {
    for (const entry of EXCLUSION_PATTERNS) {
      if (entry.pattern.test(sentence)) return entry;
    }
    return null;
  }

  // Floors produced by the Sensitive-Context Co-occurrence Rule (proposal in
  // "co-oc tweak.md"). The rule never produces High; it only sets a floor.
  //   "moderate": Personal Name + context term in the same sentence (clause 1)
  //   "low":      first-person medical anchor, or financial anchor with a figure
  //               (clauses 2 and 3), when no name shares the sentence
  const FLOOR_RANK = { low: 1, moderate: 2 };

  function decide(floor, rule, sentence, entry) {
    let patternId = null;
    let category = null;
    let polarity = null;
    let term = null;
    if (entry) {
      patternId = entry.id;
      category = entry.category;
      polarity = entry.polarity || (POSITIVE_PATTERNS.includes(entry) ? "positive" : "exclusion");
      term = entry.term || null;
    }
    return {
      escalate: !!floor,
      floor: floor || null,   // null | "low" | "moderate"
      rule: rule,  // medical_anchor | financial_anchor | third_party_diagnosis | positive_attribution | no_exclusion | no_identifier_escalation | exclusion_suppressed | no_cooccurrence | no_context
      patternId: patternId,
      category: category,
      polarity: polarity,
      term: term,
      sentence: sentence,
    };
  }

  // ── Main decision ─────────────────────────────────────────────────────────
  //
  // fullText      raw prompt text
  // triggerTexts  rawMatch strings of eligible identifier findings (Rule 2 triggers)
  // nameTexts     rawMatch strings of Personal Name findings. Only a name can
  //               set the Moderate floor (clause 1).
  // contexts      [{ text, category }] sensitive context findings (category is
  //               medical | financial | nationality)
  //
  // Returns { escalate, floor, rule, patternId, category, polarity, term, sentence }.
  // floor is "moderate", "low" or null. It is never "high".
  function evaluateCooccurrence(fullText, opts) {
    const options = opts || {};
    const triggers = unique(options.triggerTexts);
    const names = unique(options.nameTexts);
    const contexts = normaliseContexts(options.contexts);

    if (!fullText || contexts.length === 0) {
      return decide(null, "no_context", null, null);
    }

    let sentences = splitSentences(fullText);
    // If no context term can be located in any sentence (for example, the
    // detector's rawMatch was normalised differently), evaluate the prompt as
    // one unit instead of silently dropping the co-occurrence.
    if (!contexts.some(c => sentences.some(s => containsTerm(s, c.text)))) {
      sentences = [fullText];
    }

    let best = null;
    const take = (result) => {
      if (!best || FLOOR_RANK[result.floor] > FLOOR_RANK[best.floor]) best = result;
    };
    let suppressed = null;
    let identifierOnly = null;
    for (const sentence of sentences) {
      const here = contexts.filter(c => containsTerm(sentence, c.text));
      if (here.length === 0) continue;

      // A Personal Name in the same sentence as any context term sets the
      // Moderate floor (clause 1), unless the exclusion filter suppresses it.
      const nameHere = names.some(n => containsTerm(sentence, n));

      // 1. Medical anchor. Same sentence only. Exclusion phrases cannot suppress it.
      // Clause 2: Low. A name in the same sentence raises the floor to Moderate (clause 1).
      const medicalTerms = here.filter(c => c.category === "medical").map(c => c.text);
      const anchor = evaluateMedicalAnchor(sentence, medicalTerms);
      if (anchor) { take(decide(nameHere ? "moderate" : "low", "medical_anchor", sentence, anchor)); continue; }

      // 1b. Financial Disclosure Anchor: a figure-bearing first-person frame in the
      // same sentence (clause 3: anchor + term + figure). Exclusion phrases cannot
      // suppress it; the vetoes in financialFrameVeto cover the non-disclosure cases.
      const financialTerms = here.filter(c => c.category === "financial").map(c => c.text);
      const finAnchor = evaluateFinancialAnchor(sentence, financialTerms);
      if (finAnchor) { take(decide(nameHere ? "moderate" : "low", "financial_anchor", sentence, finAnchor)); continue; }

      // 2. Candidate sentence: a Personal Name or another eligible identifier in
      // the same sentence, or a nationality anchor.
      const triggerHere = triggers.some(t => containsTerm(sentence, t));
      const nationalityTerms = here.filter(c => c.category === "nationality").map(c => c.text);
      const natAnchorHere = nationalityTerms.length > 0 &&
        (hasNationalityAnchor(sentence) || matchAsNationalityAnchor(sentence, nationalityTerms) !== null);
      const natPositiveHere = nationalityTerms.length > 0 && matchNationalityPositive(sentence, nationalityTerms) !== null;
      if (!triggerHere && !natAnchorHere && !natPositiveHere) continue;

      // Only a Personal Name sets a floor here. Moderate and High identifiers
      // (email, phone, address, DOB, card, government ID) and nationality
      // anchors without a name do not escalate; the context term stays visible
      // as unscored context.
      if (!nameHere) {
        if (!identifierOnly) identifierOnly = { sentence: sentence };
        continue;
      }

      // 3. Nationality positive attribution overrides the exclusion filter.
      const positive = matchNationalityPositive(sentence, nationalityTerms);
      if (positive) { take(decide("moderate", "positive_attribution", sentence, positive)); continue; }

      // 3b. Third-party diagnosis overrides the exclusion filter (Option B).
      const medicalHere = here.some(c => c.category === "medical");
      const thirdParty = medicalHere ? matchThirdPartyDiagnosis(sentence) : null;
      if (thirdParty) { take(decide("moderate", "third_party_diagnosis", sentence, thirdParty)); continue; }

      // 4. Exclusion phrase suppresses this sentence only.
      const exclusion = matchExclusion(sentence);
      if (exclusion) {
        if (!suppressed) suppressed = { sentence: sentence, entry: exclusion };
        continue;
      }

      // 5. Name + context term: Moderate floor.
      take(decide("moderate", "no_exclusion", sentence, null));
    }

    if (best) return best;

    if (suppressed) return decide(null, "exclusion_suppressed", suppressed.sentence, suppressed.entry);

    if (identifierOnly) return decide(null, "no_identifier_escalation", identifierOnly.sentence, null);

    return decide(null, "no_cooccurrence", null, null);
  }
  // ── Context-only candidates ───────────────────────────────────────────────
  // The gazetteer keeps a sensitive term whose personal-context check is "safe"
  // as a candidate: contextOnly = true, contextSpans = [{ start, end }] (offsets
  // into the text the gazetteer scanned). A candidate is reported only when a
  // Rule 2 identifier (trigger text) shares its sentence, or a Medical Anchor
  // (Rule 2 condition 2: "I take medication", "I was diagnosed with") fires in
  // that sentence for the candidate term. Kept candidates lose the candidate
  // fields; all other candidates are dropped.
  function sentenceAround(text, start, end) {
    // Use the same sentence boundaries as splitSentences, so address abbreviations
    // ("St.", "Brgy.") do not cut a street address away from the term in its sentence.
    let pos = 0;
    for (const s of splitSentences(text)) {
      const i = text.indexOf(s, pos);
      if (i < 0) continue;
      const e = i + s.length;
      pos = e;
      if (start < e && end > i) return s;
    }
    let l = start;
    while (l > 0 && !/[.!?\n]/.test(text.charAt(l - 1))) l--;
    let r = end;
    while (r < text.length && !/[.!?\n]/.test(text.charAt(r))) r++;
    return text.slice(l, r);
  }

  function resolveContextOnlyFindings(findings, scannedText, triggerTexts) {
    const triggers = unique(triggerTexts);
    const out = [];
    for (const f of findings || []) {
      if (!f || !f.contextOnly) { out.push(f); continue; }
      const spans = Array.isArray(f.contextSpans) ? f.contextSpans : [];
      const keep = !!scannedText && spans.some(sp => {
        const sentence = sentenceAround(scannedText, sp.start, sp.end);
        if (triggers.length > 0 && triggers.some(t => containsTerm(sentence, t))) return true;
        if (f.patternId === "gazetteer_medical") return !!evaluateMedicalAnchor(sentence, [f.rawMatch]);
        // A figure-bearing first-person financial disclosure ("my salary is 25,000")
        // is kept even when the term's own check called it safe (for example
        // because "for my thesis" appears nearby). Rule 2 clause 3.
        if (f.patternId === "gazetteer_financial") return !!evaluateFinancialAnchor(sentence, [f.rawMatch]);
        return false;
      });
      if (keep) {
        const kept = Object.assign({}, f);
        delete kept.contextOnly;
        delete kept.contextSpans;
        out.push(kept);
      }
    }
    return out;
  }

  const api = {
    evaluateCooccurrence: evaluateCooccurrence,
    categoryForPatternId: categoryForPatternId,
    hasNationalityAnchor: hasNationalityAnchor,
    evaluateMedicalAnchor: evaluateMedicalAnchor,
    hasMedicalAnchorBefore: hasMedicalAnchorBefore,
    evaluateFinancialAnchor: evaluateFinancialAnchor,
    matchAffiliationAnchor: matchAffiliationAnchor,
    AFFILIATION_ANCHOR_FORMS: AFFILIATION_ANCHOR_FORMS,
    splitSentences: splitSentences,
    POSITIVE_PATTERNS: POSITIVE_PATTERNS,
    EXCLUSION_PATTERNS: EXCLUSION_PATTERNS,
    MEDICAL_ANCHOR_FORMS: MEDICAL_ANCHOR_FORMS,
    resolveContextOnlyFindings: resolveContextOnlyFindings,
  };

  // ── Universal export (window / worker self / Node) ────────────────────────
  root.ContextAttribution = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(
  typeof globalThis !== "undefined" ? globalThis
    : typeof self !== "undefined" ? self
    : typeof window !== "undefined" ? window
    : this
);
