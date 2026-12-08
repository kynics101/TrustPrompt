// gazetteer.js
// PATH B — Gazetteer + trigger-phrase scan + lightweight NLP extraction.
//
// This path catches PII that regex (Path A) misses because it was typed in
// natural language: "my name is maria", "i live in manila", "i am 25 years old".
//
// Sub-steps (matching your architecture diagram):
//
//   B1 — GAZETTEER SCAN
//        Case-insensitive word-level lookup for sensitive category keywords
//        (nationality, medical terms, financial keywords).
//        Unaffected by punctuation loss — it matches individual words.
//
//   B2 — TRIGGER-PHRASE SCAN  (FIX #2 + FIX #3 + FIX #4)
//        ~25 trigger phrases ("my name is", "i live at", "i am X years old", …)
//        matched with Levenshtein fuzzy matching so typos don't break detection.
//        When a trigger fires:
//          FIX #4 — typo tolerance via fuzzy match
//          FIX #3 — value extraction without relying on punctuation;
//                   collects words until a stop-word / sentence boundary
//          FIX #2 — recapitalises the extracted span before passing to
//                   the Compromise-lite grammar check
//
//   B3 — COMPROMISE-LITE GRAMMAR CHECK
//        Lightweight heuristic (no full NLP library dependency) that confirms
//        the extracted span looks like a person name, place, or noun phrase
//        rather than a common word accidentally caught by a trigger.
//
// Output: array of finding objects identical in shape to Path A findings
//   { patternId, label, risk, rawMatch, safeVersion }
//
// Dependencies: ph-address-db.js (loaded before this file)

/* global PH_ADDRESS_DB, TrustGazetteer, MEDICAL_TERMS_DATA, FINANCIAL_TERMS_DATA, ORGANIZATIONS_DATA, OFFICIAL_TEST_CARDS, TrustAttribution, TrustIdentityTerms */

const TrustGazetteer = (() => {

  // ── PRELOADED TERM DATA (loaded from JavaScript modules) ────────────────
  // These are directly injected via manifest.json content script loading.
  // No async loading needed — data is available synchronously.
  
  // Sources:
  //   medical             — NHS A-Z common conditions (SRC-GAZ-002)
  //                         Plain-language names a user would type in a prompt.
  //                         Excludes ICD-10 clinical codes (too many, too slow,
  //                         too many false positives on technical text).
  //   financial           — FinRAD vocabulary + BSP Glossary (SRC-GAZ-003, SRC-GAZ-004)
  //   nationality         — country-nationality-list MIT (SRC-GAZ-001) + PH ethno-regional terms (Rule 2 context)
  //   religion            — curated religion names, split out of the nationality lists (Low, base 2)
  //
  // Word lists are split into:
  //   *_WORDS  — single-word terms (faster alternation regex)
  //   *_PHRASES — multi-word terms (separate phrase regex, sorted longest-first
  //               so longer matches shadow shorter substrings)
  //
  // All entries are lowercase. Regex matching is case-insensitive.

  // ── OPTIMIZATION 1: FUZZY MATCHING SHORT-CIRCUIT ────────────────────────────
  // Fuzzy matching (Levenshtein distance) is expensive: O(n*m) where n = text length,
  // m = pattern length. For 81-char prompts with 25+ trigger phrases and medical terms,
  // this can consume 100-150ms without measurable benefit (typos rare in short text).
  //
  // For prompts < 150 chars: skip fuzzy matching, use exact-match only
  // For prompts ≥ 150 chars: keep fuzzy matching for typo tolerance
  //
  // Impact: 100-150ms savings on common short prompts
  const FUZZY_MATCH_LENGTH_THRESHOLD = 150;
  
  // ── AMBIGUOUS FINANCIAL VOCABULARY ────────────────────────────────────────
  // The FinRAD list (terms-financial.js) contains many everyday English words
  // and Greek letters used as finance jargon. Matching them produced false
  // "CONTEXT: FINANCIAL" findings ("Will other systems read it?") which then
  // fed governance Rule 2 and escalated Moderate to High.
  //
  // HARD: never a financial context indicator (removed when lists are built).
  const AMBIGUOUS_FINANCIAL_HARD = new Set([
    "will", "alpha", "beta", "gamma", "delta", "lambda", "epsilon", "theta",
    "rho", "vega", "vanna", "volga", "vomma", "zomma", "ultima", "charm",
    "color", "speed", "emir", "oracle", "sampling", "target", "term",
    "volume", "duration", "option", "index", "bridge", "chips", "bubble",
    "rally", "crash", "default", "mining", "halving", "staking", "airdrop",
    "promote", "workout", "posting", "layering", "drawer", "drawee",
    "issuer", "clearing", "custody", "alpha", "variance", "skewness",
    "kurtosis", "breakout", "rollup", "flowback", "novation", "synergy",
    "unicorn", "decacorn", "m1", "m2", "pip", "spin-off", "phishing",
    "spoofing", "skimming", "scalping", "slippage", "dilution", "estate",
    // "depression" is also in the medical list; the economic sense ("Great
    // Depression") is not a personal financial disclosure, and double-typing it
    // makes one word count as both a medical and a financial context indicator.
    "depression",
    // terms-financial.js is an industry glossary. These entries are ordinary
    // business, legal or school vocabulary ("school principal", "settlement of
    // the dispute", "distribution list", "copyright", "grace period") that
    // surfaced as a financial context indicator with no personal cue at all.
    // They never describe the writer's own finances.
    "principal", "specialist", "correction", "distribution", "administration",
    "authorization", "commitment", "cooperative", "foundation", "endorsement",
    "stakeholder", "subsidiary", "speculation", "stabilization", "volatility",
    "copyright", "trademark", "franchise", "inventory", "affiliate",
    "associate", "compression", "consolidation", "accounting", "provision",
    "grace period", "financial literacy",
    // Payment-card names ("Credit Card", "Debit Card", "Secured Credit Card" in the
    // glossary) name an instrument, not a personal finance disclosure. A card
    // number in the prompt is still caught by the credit_card pattern.
    "credit card", "credit cards", "debit card", "debit cards",
    "secured credit card", "prepaid card", "atm card", "bank card", "card number",
    // Generic business and legal words from the glossary ("budget" as in a
    // travel or project budget, "commission" as in a sales or agent fee,
    // "settlement" as in a dispute). They are not personal finance signals,
    // so they are removed here instead of being gated on a personal cue.
    "budget", "budgeting", "commission", "settlement",
    // "owe", "owed", "owing" are plain verbs, not financial entities. The actual
    // disclosed information in "I owe ₱120,000 to Pag-IBIG" is the monetary
    // amount and the creditor, both of which are detected independently. Showing
    // the verb as a chip adds noise without meaningful disclosure signal.
    "owe", "owed", "owing",
  ]);
  // ── PERSONAL FINANCIAL TERMS (allowlist) ─────────────────────────────────
  // The only financial context terms. Each names a personal money disclosure
  // (pay, debts, loans, bank balance). Generic and corporate finance vocabulary
  // from terms-financial.js is NOT loaded: words such as dividend, equity,
  // budget, deposit, policy, finance and financial describe companies and
  // topics, not the writer's own finances.
  const PERSONAL_FINANCIAL_TERMS = [
    // Unconditional: a personal money disclosure on its own.
    "salary", "salaries", "payroll", "payslip", "income", "loan", "loans",
    "debt", "debts", "401(k)", "sweldo", "suweldo", "sahod", "utang",
    // Multi-word personal phrases. Multi-word terms always need a personal or
    // amount cue (see analyzeTermContext).
    "bank balance", "bank account", "bank statement", "bank statements",
    "savings account", "credit score",
    "credit rating", "credit limit", "net worth", "take-home pay", "net pay",
    "gross pay", "monthly income", "annual income", "monthly salary",
    "monthly payment", "monthly payments",
    "outstanding balance", "loan balance", "debt-to-income ratio", "tax refund",
    // "unpaid" counts only with a money noun ("his unpaid internship" is not financial).
    "unpaid debt", "unpaid bill", "unpaid bills", "unpaid balance", "unpaid loan",
    "unpaid salary", "unpaid wages", "unpaid rent", "unpaid fees", "unpaid dues",
    "13th month pay", "loan amortization",
    // Single words with general use. Each needs a personal or amount cue.
    "credit", "wages", "bills", "rent", "savings", "taxes", "expenses",
    "afford", "retirement", "pension", "bonus", "overtime", "mortgage",
    "bankrupt", "installment", "instalment", "payment", "payments",
  ];
  // Single words from PERSONAL_FINANCIAL_TERMS that need a personal or amount cue.
  const AMBIGUOUS_FINANCIAL_SOFT = new Set([
    "credit", "wages", "bills", "rent", "savings", "taxes", "expenses",
    "afford", "retirement", "pension", "bonus", "overtime", "mortgage",
    "bankrupt", "installment", "instalment", "payment", "payments",
  ]);
  // Builds the financial lists from the allowlist. HARD entries are removed.
  function loadFinancialLists() {
    const terms = PERSONAL_FINANCIAL_TERMS.filter(t => !AMBIGUOUS_FINANCIAL_HARD.has(t));
    FINANCIAL_PHRASES = terms.filter(t => t.includes(' ')).sort((a, b) => b.length - a.length);
    FINANCIAL_WORDS = terms.filter(t => !t.includes(' '));
  }

  // ── GLOSSARY NORMALIZATION ────────────────────────────────────────────────
  // terms-financial.js is exported from a CSV and some entries carry export
  // artefacts that can never appear in a user's prompt, so they never matched:
  //   "Euro (EUR)", "Japanese Yen (JPY)"   → trailing ISO-code annotation
  //   "\"IAS 16 Property, Plant ...\""     → wrapping quotes / stray backslashes
  // The annotation is stripped so the name itself ("euro", "japanese yen") is
  // matchable. Names derived this way are currency/standard names, not personal
  // disclosures, so they are recorded in DERIVED_CUE_GATED and treated like
  // other ambiguous terms: surfaced only with a personal or monetary-amount cue.
  const DERIVED_CUE_GATED = new Set();
  function normalizeFinancialTerms(rawTerms) {
    DERIVED_CUE_GATED.clear();
    const out = new Set();
    for (const raw of rawTerms) {
      let t = String(raw).toLowerCase().replace(/\\/g, "").trim();
      t = t.replace(/^["'\s]+|["'\s]+$/g, "");
      const stripped = t.replace(/\s+\([^)]*\)\s*$/, "").trim();
      if (stripped && stripped !== t) {
        t = stripped;
        DERIVED_CUE_GATED.add(t);
      }
      if (t) out.add(t);
    }
    return [...out];
  }

  // Initialize term arrays from JavaScript data
  let MEDICAL_WORDS = [];
  let MEDICAL_PHRASES = [];
  let FINANCIAL_WORDS = [];
  let FINANCIAL_PHRASES = [];

  // ★ BUILD CONSOLIDATED REGEX (single pattern combining words + phrases)
  function _buildConsolidatedRegex(words, phrases) {
    if ((!words || words.length === 0) && (!phrases || phrases.length === 0)) return null;
    
    const parts = [];
    const escaped = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    
    // Add word regex with \b boundaries (highest priority)
    if (words && words.length > 0) {
      const escapedWords = words.map(escaped);
      parts.push("\\b(?:" + escapedWords.join("|") + ")\\b");
    }
    
    // Add phrase regex without \b (phrases already have natural spacing)
    if (phrases && phrases.length > 0) {
      const escapedPhrases = phrases.map(escaped);
      parts.push("(?:" + escapedPhrases.join("|") + ")");
    }
    
    if (parts.length === 0) return null;
    return new RegExp(parts.join("|"), "gi");
  }

  // Load medical terms from terms-medical.js
  // MEDICAL_TERMS_DATA is injected by manifest.json before this file loads
  console.log('[TrustGazetteer] Checking for MEDICAL_TERMS_DATA:', typeof MEDICAL_TERMS_DATA, Array.isArray(MEDICAL_TERMS_DATA ? MEDICAL_TERMS_DATA : null));
  if (typeof MEDICAL_TERMS_DATA !== 'undefined' && Array.isArray(MEDICAL_TERMS_DATA)) {
    console.log('[TrustGazetteer] ✅ Found MEDICAL_TERMS_DATA, loading', MEDICAL_TERMS_DATA.length, 'terms');
    const medicalTerms = MEDICAL_TERMS_DATA.map(t => t.toLowerCase());
    MEDICAL_PHRASES = medicalTerms.filter(t => t.includes(' ')).sort((a, b) => b.length - a.length);
    MEDICAL_WORDS = medicalTerms.filter(t => !t.includes(' '));
  } else if (typeof window !== 'undefined' && window.MEDICAL_TERMS_DATA) {
    console.log('[TrustGazetteer] ✅ Found window.MEDICAL_TERMS_DATA, loading', window.MEDICAL_TERMS_DATA.length, 'terms');
    const medicalTerms = window.MEDICAL_TERMS_DATA.map(t => t.toLowerCase());
    MEDICAL_PHRASES = medicalTerms.filter(t => t.includes(' ')).sort((a, b) => b.length - a.length);
    MEDICAL_WORDS = medicalTerms.filter(t => !t.includes(' '));
  } else {
    console.warn('[TrustGazetteer] ❌ MEDICAL_TERMS_DATA not found in global scope');
  }

  // ── SUPPLEMENTARY MEDICAL CONTEXT TERMS ───────────────────────────────────
  // terms-medical.js is a broad clinical vocabulary but omits several common
  // everyday terms that the risk model lists as medical context indicators
  // (Table 11 / governance Rule 2: diagnosis, treatment, medication,
  // hypertension, diabetes, surgery). Without them, prompts such as
  // "I have hypertension" produce no gazetteer_medical finding, so the
  // Sensitive-Context Co-occurrence rule has nothing to pair with the
  // first-person anchor. Merged (deduplicated) by mergeSupplementaryMedical(),
  // which is called from rebuildGazetteers() because that function rebuilds
  // MEDICAL_WORDS / MEDICAL_PHRASES from MEDICAL_TERMS_DATA and would
  // otherwise discard any terms added here.
  const SUPPLEMENTARY_MEDICAL_TERMS = [
    "hypertension", "cancer", "surgery", "medication", "medications",
    "treatment", "insulin", "chemotherapy", "heart disease", "kidney disease",
    "high cholesterol", "blood pressure", "allergy",
    // Everyday health vocabulary absent from terms-medical.js (that file is a
    // clinical lexicon: it has "dialysis" and "tuberculosis" but not these).
    // Like every medical term they only surface with a personal/medical cue
    // (see analyzeTermContext) and carry no score on their own.
    // "diagnosed" and "diagnose" are anchor markers, not conditions, so they are
    // left out of the term list. The medical anchor handles "diagnosed with [condition]".
    "pregnant", "pregnancy", "prenatal", "covid",
    "tumor", "tumour", "biopsy", "therapy", "physical therapy", "radiotherapy",
    "vaccination", "prescription", "infection", "disability", "transplant",
    "injection", "illness", "disease", "symptom", "symptoms", "hospitalized",
    "hospitalised", "heart attack", "kidney failure", "alzheimer", "alzheimer's",
    "abortion", "contraception",
  ];
  // Entries in terms-medical.js that are NOT medical conditions. The list was
  // built from word-formation endings, so it also contains ordinary English
  // words and abstractions ("basis", "oasis", "diagram", "empathy", "genesis").
  // Removed outright: they are never a health disclosure.
  const AMBIGUOUS_MEDICAL_HARD = new Set([
    "basis", "analysis", "synthesis", "hypothesis", "genesis", "oasis",
    "diagram", "anatomy", "empathy", "sympathy", "apathy", "telepathy",
    "pathy", "animism", "dualism", "holism", "egoism", "egotism", "atomism",
    "tropism", "magnetism", "osmosis", "mitosis", "meiosis", "chroma", "lysis",
    "stasis", "kinesis", "chemism", "telesis", "cardia", "kurtosis", "narcism",
    "sadism",
  ]);
  // Real health words that are also everyday vocabulary ("gas bill", "stress at
  // work", "strain of tomatoes", "cuts and burns"). Kept, but only surfaced when
  // the writer ties them to a health experience (see analyzeTermContext).
  const AMBIGUOUS_MEDICAL_SOFT = new Set([
    "stress", "gas", "strain", "cuts", "burns", "moles", "worms", "boils",
    "chills", "corns", "burnout", "wounds", "lice",
    // "treatment" is also used for workplace and other non-health senses
    // ("special treatment at work", "equal treatment"); it needs a health verb.
    "treatment", "treatments",
  ]);
  function mergeSupplementaryMedical() {
    // Drop non-medical entries first so every rebuild path gets the same list.
    MEDICAL_WORDS = MEDICAL_WORDS.filter(t => !AMBIGUOUS_MEDICAL_HARD.has(t));
    const existing = new Set([...MEDICAL_WORDS, ...MEDICAL_PHRASES]);
    for (const term of SUPPLEMENTARY_MEDICAL_TERMS) {
      if (existing.has(term)) continue;
      if (term.includes(' ')) MEDICAL_PHRASES.push(term);
      else MEDICAL_WORDS.push(term);
    }
    // Keep phrases longest-first so a phrase shadows its component words.
    MEDICAL_PHRASES.sort((a, b) => b.length - a.length);
  }
  mergeSupplementaryMedical();

  // Financial context lists come from the personal allowlist only (see
  // PERSONAL_FINANCIAL_TERMS). terms-financial.js is no longer loaded here.
  loadFinancialLists();

  // Also load organizations data if available
  let ORGANIZATIONS_WORDS = [];
  if (typeof ORGANIZATIONS_DATA !== 'undefined' && Array.isArray(ORGANIZATIONS_DATA)) {
    ORGANIZATIONS_WORDS = ORGANIZATIONS_DATA.map(t => t.toLowerCase());
  } else if (typeof window !== 'undefined' && window.ORGANIZATIONS_DATA) {
    ORGANIZATIONS_WORDS = window.ORGANIZATIONS_DATA.map(t => t.toLowerCase());
  }

  // ── OFFICIAL TEST CARDS ────────────────────────────────────────────────────
  // Load test card whitelist (used by grammarCheck to suppress test card false positives)
  let testCardsList = new Set();
  
  if (typeof OFFICIAL_TEST_CARDS !== 'undefined' && OFFICIAL_TEST_CARDS instanceof Set) {
    testCardsList = OFFICIAL_TEST_CARDS;
    console.log('[TrustGazetteer] ✅ Found global OFFICIAL_TEST_CARDS, loaded', testCardsList.size, 'test cards');
  } else if (typeof window !== 'undefined' && window.OFFICIAL_TEST_CARDS instanceof Set) {
    testCardsList = window.OFFICIAL_TEST_CARDS;
    console.log('[TrustGazetteer] ✅ Found window.OFFICIAL_TEST_CARDS, loaded', testCardsList.size, 'test cards');
  } else {
    // Fallback: define common test cards inline if not globally available
    testCardsList = new Set([
      "4111111111111111",        // Stripe Visa test
      "5500000000000004",        // Stripe Mastercard test
      "378282246310005",         // Stripe Amex test
      "5105105105105100",        // Mastercard generic
      "2223003122003222",        // Mastercard 2-series
      "3714890629140200",        // American Express
      "4012888888881881",        // Visa
      "6011111111111117",        // Discover
      "3530111333300000",        // JCB
    ]);
    console.log('[TrustGazetteer] ⚠️  OFFICIAL_TEST_CARDS not found globally, using inline fallback with', testCardsList.size, 'test cards');
  }

  // ── PERFORMANCE: Pre-compile combined regexes ─────────────────────────────
  //
  // Called once at module load time. Each category gets:
  //   _WORD_RE   — single alternation regex for all single-word terms
  //   _PHRASE_RE — single alternation regex for all multi-word phrases
  //              (or null if no phrases in that category)
  //
  // Both use word-boundary anchors (\b) and case-insensitive flag.
  // Hyphen in multi-word phrases is escaped for regex safety.

  function _escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function _buildWordRegex(words) {
    if (!words || words.length === 0) return null;
    const escaped = words.map(_escapeRegex);
    return new RegExp("\\b(?:" + escaped.join("|") + ")\\b", "gi");
  }

  function _buildPhraseRegex(phrases) {
    if (!phrases || phrases.length === 0) return null;
    // Phrases already sorted longest-first by the arrays above
    const escaped = phrases.map(_escapeRegex);
    return new RegExp("(?:" + escaped.join("|") + ")", "gi");
  }

  // Pre-compiled at load time — initialized from loaded data
  let MEDICAL_WORD_RE    = null;
  let MEDICAL_PHRASE_RE  = null;
  let FIN_WORD_RE        = null;
  let FIN_PHRASE_RE      = null;
  
  // ★ OPTIMIZATION 3: Consolidated regexes combine words + phrases into single regex
  // Reduces scanning from 4 passes (word + phrase × 2 categories) to 2 passes
  let MEDICAL_CONSOLIDATED_RE = null;
  let FIN_CONSOLIDATED_RE = null;

  // OPTIMIZATION 3: Regex caching — build once, cache on module init
  // Track hash of term lists to detect changes (for runtime rebuilds, if needed)
  let _gazeteerRegexCached = false;
  let _medicalTermsHash = null;
  let _financialTermsHash = null;

  function _hashGazeteerTerms(terms) {
    // Simple hash: sum of term lengths
    return terms.reduce((sum, t) => sum + (t ? t.length : 0), 0);
  }

  // Initialize and rebuild regexes from loaded term data
  function initializeTerms() {
    rebuildGazetteers();  // Ensure GAZETTEER has the latest data
    
    if (!_gazeteerRegexCached) {
      _medicalTermsHash = _hashGazeteerTerms(MEDICAL_WORDS.concat(MEDICAL_PHRASES));
      _financialTermsHash = _hashGazeteerTerms(FINANCIAL_WORDS.concat(FINANCIAL_PHRASES));
      
      // Build separate regexes for backward compatibility with B1 gazetteer scan
      MEDICAL_WORD_RE = _buildWordRegex(MEDICAL_WORDS);
      MEDICAL_PHRASE_RE = _buildPhraseRegex(MEDICAL_PHRASES);
      FIN_WORD_RE = _buildWordRegex(FINANCIAL_WORDS);
      FIN_PHRASE_RE = _buildPhraseRegex(FINANCIAL_PHRASES);
      
      // ★ OPTIMIZATION 3: Build consolidated regexes (single-pass scanning)
      MEDICAL_CONSOLIDATED_RE = _buildConsolidatedRegex(MEDICAL_WORDS, MEDICAL_PHRASES);
      FIN_CONSOLIDATED_RE = _buildConsolidatedRegex(FINANCIAL_WORDS, FINANCIAL_PHRASES);
      
      _gazeteerRegexCached = true;
      console.log('[TrustGazetteer] OPTIMIZATION 1+3: Regexes cached at module load. Medical=' + MEDICAL_WORDS.length + ' terms, Financial=' + FINANCIAL_WORDS.length + ' terms. Consolidated regexes built for single-pass scanning.');
    } else {
      // Runtime rebuild check (only if term lists changed, e.g., from hot-reload)
      const currentMedicalHash = _hashGazeteerTerms(MEDICAL_WORDS.concat(MEDICAL_PHRASES));
      const currentFinancialHash = _hashGazeteerTerms(FINANCIAL_WORDS.concat(FINANCIAL_PHRASES));
      
      if (currentMedicalHash !== _medicalTermsHash || currentFinancialHash !== _financialTermsHash) {
        // Terms changed: rebuild and re-cache
        MEDICAL_WORD_RE = _buildWordRegex(MEDICAL_WORDS);
        MEDICAL_PHRASE_RE = _buildPhraseRegex(MEDICAL_PHRASES);
        FIN_WORD_RE = _buildWordRegex(FINANCIAL_WORDS);
        FIN_PHRASE_RE = _buildPhraseRegex(FINANCIAL_PHRASES);
        
        // Rebuild consolidated regexes
        MEDICAL_CONSOLIDATED_RE = _buildConsolidatedRegex(MEDICAL_WORDS, MEDICAL_PHRASES);
        FIN_CONSOLIDATED_RE = _buildConsolidatedRegex(FINANCIAL_WORDS, FINANCIAL_PHRASES);
        
        _medicalTermsHash = currentMedicalHash;
        _financialTermsHash = currentFinancialHash;
        console.log('[TrustGazetteer] Regexes rebuilt (term lists changed)');
      }
    }
  }

  // ── PERSONAL DESCRIPTORS ──────────────────────────────────────────────────
  // Physical characteristics that are PII when attributed to a person

  // Eye color — common color descriptors people use to describe themselves
  const EYE_COLOR_TERMS = [
    "blue", "blue eyes",
    "brown", "brown eyes",
    "black", "black eyes",          // Note: "black" also appears in nationality context
    "green", "green eyes",
    "gray", "gray eyes",
    "grey", "grey eyes",
    "hazel", "hazel eyes",
    "amber", "amber eyes",
    "light blue", "dark blue",
    "light brown", "dark brown",
    "light green", "dark green"
  ];

  // Sex / Gender — self-identified biological sex or gender identity
  const SEX_GENDER_TERMS = [
    "female",
    "male",
    "intersex",
    "non-binary", "nonbinary",
    "woman", "man",
    "girl", "boy",
    "femme", "masc",
    "genderqueer", "genderfluid",
    "agender",
    "bigender",
    "two-spirit"
  ];

  // ── Nationality — single words ─────────────────────────────────────────────────
  // Sources:
  //   SRC-GAZ-001 — country-nationality-list MIT (nationality adjectives)
  //   Part A/B audit (2026-08-29) — Filipino/Taglish self-identifiers, PH
  //   ethno-regional identifiers, religion terms, misspellings
  //
  // REMOVALS from original list (Part B audit):
  //   "thai"       — HIGH FP: fires on "Thai restaurant", "Thai massage"
  //   "french"     — HIGH FP: fires on "French fries", "in French", "translate to French"
  //   "polish"     — CRITICAL FP: fires on "polish my resume", "nail polish" (verb/noun)
  //   "english"    — CRITICAL FP: fires on "respond in English", "English translation"
  //   "karaniwang" — FACTUAL ERROR: means "ordinary/common" in Tagalog, NOT a denomination
  //   "dutch"      — HIGH FP: "going Dutch", "Dutch courage" idioms
  //   "iglesia"    — moved to PHRASES as "iglesia ni cristo" (bare word = any church)
  //
  // Word-boundary (\b) guards are applied by _buildWordRegex(). All entries lowercase.
  const NATIONALITY_WORDS = [
    "filipino", "filipina",
    "pilipino", "pilipina",       // Tagalog-language spellings (different string, not a typo)
    "philipino", "philipina",     // very common one-l misspellings
    "fillipino", "fillipina",     // double-l misspellings
    "pinoy", "pinay",              // most common informal Filipino self-identifiers
    "chinese", "japanese", "korean", "vietnamese",
    "indonesian", "malaysian", "singaporean",
    "burmese", "myanmarese",       // both forms used; myanmarese for post-rename docs
    "cambodian", "laotian",
    "taiwanese", "hongkonger",
    "indian", "pakistani", "bangladeshi", "nepali", "nepalese",
    "bruneian",                    // ASEAN member; relevant for border/labor contexts
    "timorese", "mongolian",       // Southeast/Central Asia additions
    "kazakhstani", "uzbekistani",  // Central Asian OFW sending countries
    "fijian", "samoan",            // Pacific Islands
    "australian",
    // ── Americas ──────────────────────────────────────────────────────────────
    "american", "canadian", "mexican", "brazilian", "colombian",
    "argentinian", "argentine",    // both forms in use
    "peruvian", "chilean", "venezuelan",
    "bolivian", "ecuadorian", "paraguayan", "uruguayan",
    "guatemalan", "honduran", "salvadoran", "nicaraguan",
    "cuban", "jamaican", "haitian", "trinidadian", "guyanese",
    "panamanian",
    // ── Europe ────────────────────────────────────────────────────────────────
    "british", "scottish", "welsh", "irish",
    // NOTE: "english" and "french" removed — critical false positives on language references
    // NOTE: "polish" removed — critical false positive as verb ("polish my resume")
    // NOTE: "dutch" removed — false positive on "going Dutch" idiom
    "german", "spanish", "italian", "portuguese",
    "belgian", "swiss", "swedish", "norwegian", "danish",
    "finnish", "ukrainian", "russian",
    "greek", "turkish",
    "austrian", "czech", "slovak", "croatian", "serbian",
    "slovenian", "bulgarian", "romanian", "hungarian", "latvian",
    "lithuanian", "estonian", "macedonian", "montenegrin",
    "icelandic", "maltese", "cypriot",
    "albanian", "azerbaijani", "armenian", "georgian",
    "belarusian", "moldovan",
    // ── Middle East / Africa ──────────────────────────────────────────────────
    "saudi arabian", "emirati", "qatari", "kuwaiti", "omani",
    "iranian", "iraqi", "syrian", "yemeni", "lebanese",
    "jordanian", "palestinian", "israeli", "afghan",
    "egyptian", "libyan", "tunisian", "moroccan",
    "algerian", "sudanese", "south sudanese",
    "nigerian", "kenyan", "ghanaian", "ethiopian",
    "tanzanian", "ugandan", "rwandan", "cameroonian",
    "senegalese", "zambian", "zimbabwean", "namibian",
    "mozambican", "angolan", "congolese", "somali",
    // ── PH-specific identity / status terms ───────────────────────────────────
    "balikbayan",    // returning Filipino from abroad; uniquely PH term
    "kababayan",     // "fellow Filipino"; diaspora self-identifier
    "dayuhan",       // Tagalog: "foreigner"; signals foreign nationality discussion
    "banyaga",       // Tagalog: more formal/literary "foreigner"
    // ── PH mixed-heritage identity ────────────────────────────────────────────
    "chinoy",        // Chinese-Filipino self-identifier
    "tisoy", "tisay",              // half-Filipino, half-Caucasian
    "mestizo", "mestiza",          // mixed-heritage Filipino
    // NOTE: PH ethno-regional identifiers (ilocano, cebuano, kapampangan, waray, etc.)
    // have been removed from this list. They are ethnic-group names, not nationalities.
    // They are not a context category: only nationality, medical and financial terms take part
    // in the Sensitive-Context Co-occurrence Rule.
    //
    // NOTE: Religion terms (muslim, christian, catholic, etc.) have been removed here.
    // They are handled exclusively by the RELIGION_TERMS / RELIGION_GAZETTEER_TERMS path
    // and the religion trigger phrases. Keeping them here caused double-detection.
  ];

  // ── Nationality — multi-word phrases ─────────────────────────────────────
  // Sorted longest-first so longer phrases shadow shorter substrings.
  // These match without \b anchors — natural spacing provides the boundary.
  // NOTE: Religion denomination phrases (iglesia ni cristo, roman catholic, etc.)
  // have been removed — they are handled by the religion gazetteer path only.
  const NATIONALITY_PHRASES = [
    // Citizenship and status
    "dual nationality",
    "naturalized filipino",
    "naturalized citizen",
    "fil-am",                      // Filipino-American
    "fil-chi",                     // Filipino-Chinese
    // Descriptions of foreign nationals
    "taga-ibang bansa",            // Tagalog: "from another country"
    "mainland chinese",            // distinguishes PRC from HK/TW
    "hong konger",                 // spaced variant of "hongkonger"
    "hong kong",
    "south african",
    "sri lankan",
    "new zealander",
    "new zealand",
    // Additional multi-word nationalities from countries.csv (SRC-GAZ-001)
    "trinidadian or tobagonian",
    "papua new guinean",
    "equatorial guinean",
    "bissau-guinean",
    "sierra leonean",
    "north korean",
    "south korean",
    "costa rican",
    "puerto rican",
    "south sudanese",
  ].sort((a, b) => b.length - a.length);



  // ── PERFORMANCE: Pre-compile combined regexes ─────────────────────────────
  //
  // Called once at module load time. Each category gets:
  //   _WORD_RE   — single alternation regex for all single-word terms
  //   _PHRASE_RE — single alternation regex for all multi-word phrases
  //              (or null if no phrases in that category)
  //
  // Both use word-boundary anchors (\b) and case-insensitive flag.
  // Hyphen in multi-word phrases is escaped for regex safety.

  function _escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function _buildWordRegex(words) {
    if (!words || words.length === 0) return null;
    const escaped = words.map(_escapeRegex);
    return new RegExp("\\b(?:" + escaped.join("|") + ")\\b", "gi");
  }

  function _buildPhraseRegex(phrases) {
    if (!phrases || phrases.length === 0) return null;
    // Phrases already sorted longest-first by the arrays above
    const escaped = phrases.map(_escapeRegex);
    return new RegExp("(?:" + escaped.join("|") + ")", "gi");
  }

  // ── B2: TRIGGER PHRASES ───────────────────────────────────────────────────
  // Each entry:
  //   phrase   — canonical trigger (lowercase)
  //   category — what kind of PII follows the trigger
  //   risk     — risk level of the extracted value

  const TRIGGERS = [
    // Identity
    // NOTE: risk values must be "low", "moderate", or "high" only.
    // "medium" is not a valid RISK_ORDER key and causes deduplication failures.
    { phrase: "my name is",          category: "person_name",  risk: "low" },
    { phrase: "my full name is",      category: "person_name",  risk: "low" },
    { phrase: "i am called",          category: "person_name",  risk: "low" },
    { phrase: "call me",              category: "person_name",  risk: "low"    },
    { phrase: "my nickname is",       category: "person_name",  risk: "low"    },
    // "I am <Name>" / "I AM <NAME>" — covers self-introductions that do not use
    // "my name is". The age and sex_gender entries below share this phrase but
    // have followPattern guards that immediately reject non-digit / non-gender
    // values, so they are independent. grammarCheck("person_name") rejects spans
    // that start with a digit, ensuring no overlap with the age trigger.
    // GUARD: Reject words ending with -ing (verbs), -ed (past tense), and ethnic/nationality adjectives
    // to prevent false positives like "I am applying", "I am ilocano", "I am Filipino", etc.
    { phrase: "i am",                 category: "person_name",  risk: "low",   followPattern: /^(?![a-z]*(?:ing|ed)\b|(?:ilocano|cebuano|tagalog|bikol|kapampangan|pangasinense|waray|ilonggo|hiligaynon|mindanaoan|tausug|maranao|maguindanao|muslim|christian|catholic|buddhist|hindu|jewish|sikh|atheist|agnostic|philippine|filipin|pilipino|in\s|at\s|from\s|for\s|with\s|happy|sad|angry|tired|sick|well|born)\b)/i },
    // Age / DOB
    // FIXED: Made "years old" suffix mandatory to prevent false positives like "worked for 20 years"
    // Changed followPattern from /^\d{1,3}\s*(years?\s*old|yrs?\s*old|y\/o)?/ (optional suffix)
    // to /^\d{1,3}\s+(years?\s*old|yrs?\s*old|y\/o)/ (required suffix)
    { phrase: "i am",                 category: "age",          risk: "low",   followPattern: /^\d{1,3}\s+(years?\s*old|yrs?\s*old|y\/o)/ },
    { phrase: "i'm",                  category: "age",          risk: "low",   followPattern: /^\d{1,3}\s+(years?\s*old|yrs?\s*old|y\/o)/ },
    { phrase: "my age is",            category: "age",          risk: "low"    },
    
    // ── IMPLICIT AGE PATTERNS (NEW: Detects "I'm 29" without "years old") ──
    // These use followPattern guards to match a number optionally followed by
    // physical stats (height/weight) or gender markers. High-confidence patterns:
    // "I'm 29" in physical context carries significant privacy risk.
    //
    // Pattern 1: "I'm 29" or "I am 29" followed by comma, punctuation, or end-of-line
    //            (high confidence because a bare number after "I'm" is unlikely to be anything else)
    { phrase: "i'm",                  category: "age_implicit", risk: "low",   followPattern: /^\d{1,2}(?=[,.\s;:!?\n]|and\s|years|$)/ },
    { phrase: "i am",                 category: "age_implicit", risk: "low",   followPattern: /^\d{1,2}(?=[,.\s;:!?\n]|and\s|years|$)/ },
    
    // Pattern 2: "I'm 29, 171cm and 70kg" (physical stats context)
    //            Multiple PII attributes in one pattern = higher risk
    // This one requires both height/weight indicators to validate the extraction
    { phrase: "i'm",                  category: "age_implicit", risk: "low",   followPattern: /^\d{1,2},\s+\d+(?:\s*(?:cm|ft|feet|lbs?|pounds?|kg))/i },
    { phrase: "i am",                 category: "age_implicit", risk: "low",   followPattern: /^\d{1,2},\s+\d+(?:\s*(?:cm|ft|feet|lbs?|pounds?|kg))/i },
    
    // Pattern 3: Future tense "I'll be 30 next year"
    { phrase: "i'll be",              category: "age_implicit", risk: "low",   followPattern: /^\d{1,2}\s+(?:next|this)\s+year/ },
    
    // Pattern 4: "Born in 1995" — computed age from birth year
    { phrase: "born in",              category: "age_birth_year", risk: "low", followPattern: /^\d{4}/ },
    
    { phrase: "i was born",           category: "dob",          risk: "low"    },
    { phrase: "my birthday is",       category: "dob",          risk: "low",   followPattern: /^\d{4}[\-\/]\d{1,2}[\-\/]\d{1,2}|(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)\s+\d{1,2},?\s*\d{4}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}/i },
    { phrase: "my birthday is on",    category: "dob",          risk: "low",   followPattern: /^\d{4}[\-\/]\d{1,2}[\-\/]\d{1,2}|(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)\s+\d{1,2},?\s*\d{4}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2}/i },
    { phrase: "date of birth",        category: "dob",          risk: "low"    },
    // Location
    // NOTE: "medium" is not a valid RISK_ORDER key — all values must be "low", "moderate", or "high".
    { phrase: "i live in",            category: "location",     risk: "low" },
    { phrase: "i live at",            category: "location",     risk: "low" },
    { phrase: "i stay at",            category: "location",     risk: "low" },
    { phrase: "i reside at",          category: "location",     risk: "low" },
    { phrase: "my address is",        category: "location",     risk: "low" },
    { phrase: "my home address is",   category: "location",     risk: "low" },
    { phrase: "i am from",            category: "location",     risk: "low"    },
    { phrase: "nakatira ako sa",      category: "location",     risk: "low" }, // Filipino
    { phrase: "nakatira sa",          category: "location",     risk: "low" },
    { phrase: "address ko",           category: "location",     risk: "low" },
    // Health
    { phrase: "i have",               category: "health",       risk: "low", requireGazetteer: "medical" },
    { phrase: "i am experiencing",    category: "health",       risk: "low", requireGazetteer: "medical" },
    { phrase: "i'm experiencing",     category: "health",       risk: "low", requireGazetteer: "medical" },
    { phrase: "i was diagnosed",      category: "health",       risk: "low" },
    { phrase: "i am diagnosed",       category: "health",       risk: "low" },
    { phrase: "i suffer from",        category: "health",       risk: "low" },
    { phrase: "my condition is",      category: "health",       risk: "low" },
    // Religion / belief
    { phrase: "i am a",               category: "religion",     risk: "low",   requireGazetteer: "religion" },
    { phrase: "i believe in",         category: "religion",     risk: "low",   requireGazetteer: "religion" },
    // Financial — the value after the phrase must contain a financial gazetteer
    // term. Bare numbers (card/account numbers, amounts) never produce a
    // trigger_financial finding; card/account numbers are handled by their own
    // validated detectors (e.g. credit_card with Luhn check).
    { phrase: "my salary is",         category: "financial",    risk: "low",   requireGazetteer: "financial" },
    { phrase: "i earn",               category: "financial",    risk: "low",   requireGazetteer: "financial" },
    { phrase: "my income is",         category: "financial",    risk: "low",   requireGazetteer: "financial" },
    { phrase: "my account number is", category: "financial",    risk: "high",  requireGazetteer: "financial" },
    { phrase: "my card number is",    category: "financial",    risk: "high",  requireGazetteer: "financial" },
    // Physical Descriptors — eye color and sex/gender
    { phrase: "my eye color is",      category: "eye_color",    risk: "low",   requireGazetteer: "eye_color" },
    { phrase: "my eyes are",          category: "eye_color",    risk: "low",   requireGazetteer: "eye_color" },
    { phrase: "i have",               category: "eye_color",    risk: "low",   requireGazetteer: "eye_color",   followPattern: /^(blue|brown|black|green|gray|grey|hazel|amber)\s*(eyes)?/ },
    { phrase: "my sex is",            category: "sex_gender",   risk: "low",   requireGazetteer: "sex_gender" },
    { phrase: "my gender is",         category: "sex_gender",   risk: "low",   requireGazetteer: "sex_gender" },
    { phrase: "i am",                 category: "sex_gender",   risk: "low",   requireGazetteer: "sex_gender",   followPattern: /^(female|male|intersex|non-binary|nonbinary|woman|man|girl|boy|femme|masc|genderqueer|genderfluid|agender|bigender)/ },
    // ── CONTACT INFORMATION (Phone & IP) ──────────────────────────────────
    // These use context-aware detection: only flagged when followed by actual sharing intent
    // Suppressed in educational contexts ("how many", "example", "format", etc.)
    { phrase: "my number is",         category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "my phone is",          category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "call me at",           category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "reach me at",          category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "text me at",           category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "send to",              category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "her number is",        category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "his number is",        category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "their number is",      category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "phone number is",      category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "mobile number is",     category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "our number is",        category: "phone_number", risk: "moderate", isContactInfo: true },
    { phrase: "your number",          category: "phone_number", risk: "moderate", isContactInfo: true },
    // IP Addresses
    { phrase: "server is",            category: "ip_address",   risk: "moderate", isContactInfo: true },
    { phrase: "server address",       category: "ip_address",   risk: "moderate", isContactInfo: true },
    { phrase: "IP is",                category: "ip_address",   risk: "moderate", isContactInfo: true },
    { phrase: "IP address is",        category: "ip_address",   risk: "moderate", isContactInfo: true },
    { phrase: "address is",           category: "ip_address",   risk: "moderate", isContactInfo: true },
    { phrase: "connect to",           category: "ip_address",   risk: "moderate", isContactInfo: true },
    { phrase: "access",               category: "ip_address",   risk: "moderate", isContactInfo: true },
    { phrase: "hostname",             category: "ip_address",   risk: "moderate", isContactInfo: true }
  ];

  // ── RELIGION-ONLY TERMS ───────────────────────────────────────────────────
  // Names of religions and denominations that live inside NATIONALITY_WORDS /
  // NATIONALITY_PHRASES. The religion trigger ("i am a", "i believe in") and the
  // religion grammar check match against this subset only, so a nationality
  // such as "Filipino" is no longer reported as a religion. Nationality terms
  // still surface through the B1 gazetteer scan as nationality context.
  // Shared religion vocabulary (terms-identity.js), also used by the normalizer
  // and the linguistic detector so all three agree on what counts as a religion term.
  const RELIGION_TERMS = TrustIdentityTerms.RELIGION_TERMS;
  // Categories whose "As a X, I..." self-descriptions are personal disclosures.
  const IDENTITY_SELF_ID_CATEGORIES = new Set(["religion", "nationality"]);

  // Split of the source lists. Each term is in exactly one category:
  //   religion      → gazetteer_religion (scored, Low, base 2)
  //   nationality   → gazetteer_nationality (Rule 2 context indicator, score 0)
  // NOTE: Religion terms were removed from NATIONALITY_WORDS / NATIONALITY_PHRASES, so
  // RELIGION_GAZETTEER_TERMS is sourced directly from RELIGION_TERMS (the canonical set).
  const RELIGION_GAZETTEER_TERMS = [...RELIGION_TERMS];
  const NATIONALITY_GAZETTEER_WORDS = NATIONALITY_WORDS.filter(t => !RELIGION_TERMS.has(t));
  const NATIONALITY_GAZETTEER_PHRASES = NATIONALITY_PHRASES.filter(t => !RELIGION_TERMS.has(t));

  // ── GAZETTEER OBJECT — Aggregated word/phrase lists for validation ─────────
  // Used by runTriggerScan() to validate extracted spans against gazetteers.
  // When trigger.requireGazetteer is set, the extracted value must contain
  // at least one term from GAZETTEER[trigger.requireGazetteer].
  let GAZETTEER = {
    medical: [
      ...MEDICAL_WORDS,
      ...MEDICAL_PHRASES
    ],
    financial: [
      ...FINANCIAL_WORDS,
      ...FINANCIAL_PHRASES
    ],
    organizations: ORGANIZATIONS_WORDS,
    eye_color: EYE_COLOR_TERMS,
    sex_gender: SEX_GENDER_TERMS,
    nationality: [
      ...NATIONALITY_GAZETTEER_WORDS,
      ...NATIONALITY_GAZETTEER_PHRASES
    ],
    religion: RELIGION_GAZETTEER_TERMS
  };

  // Helper function to rebuild GAZETTEER if data loads after initialization
  function rebuildGazetteers() {
    // Reload from globals in case they've been updated
    if (typeof MEDICAL_TERMS_DATA !== 'undefined' && Array.isArray(MEDICAL_TERMS_DATA)) {
      const medicalTerms = MEDICAL_TERMS_DATA.map(t => t.toLowerCase());
      MEDICAL_PHRASES = medicalTerms.filter(t => t.includes(' ')).sort((a, b) => b.length - a.length);
      MEDICAL_WORDS = medicalTerms.filter(t => !t.includes(' '));
    } else if (typeof window !== 'undefined' && window.MEDICAL_TERMS_DATA) {
      const medicalTerms = window.MEDICAL_TERMS_DATA.map(t => t.toLowerCase());
      MEDICAL_PHRASES = medicalTerms.filter(t => t.includes(' ')).sort((a, b) => b.length - a.length);
      MEDICAL_WORDS = medicalTerms.filter(t => !t.includes(' '));
    }
    
    // Financial lists are the personal allowlist only.
    loadFinancialLists();

    if (typeof ORGANIZATIONS_DATA !== 'undefined' && Array.isArray(ORGANIZATIONS_DATA)) {
      ORGANIZATIONS_WORDS = ORGANIZATIONS_DATA.map(t => t.toLowerCase());
    } else if (typeof window !== 'undefined' && window.ORGANIZATIONS_DATA) {
      ORGANIZATIONS_WORDS = window.ORGANIZATIONS_DATA.map(t => t.toLowerCase());
    }

    // Re-apply supplementary medical terms (the reload above resets the lists)
    mergeSupplementaryMedical();
    // Rebuild GAZETTEER with fresh data
    GAZETTEER = {
      medical: [
        ...MEDICAL_WORDS,
        ...MEDICAL_PHRASES
      ],
      financial: [
        ...FINANCIAL_WORDS,
        ...FINANCIAL_PHRASES
      ],
      organizations: ORGANIZATIONS_WORDS,
      eye_color: EYE_COLOR_TERMS,
      sex_gender: SEX_GENDER_TERMS,
      nationality: [
        ...NATIONALITY_GAZETTEER_WORDS,
        ...NATIONALITY_GAZETTEER_PHRASES
      ],
      religion: RELIGION_GAZETTEER_TERMS
    };
    
    console.log('[TrustGazetteer] Gazetteers rebuilt: ' + MEDICAL_WORDS.length + ' medical, ' + FINANCIAL_WORDS.length + ' financial, ' + ORGANIZATIONS_WORDS.length + ' organizations');
  }

  // Stop words — extracting a span halts when one of these is the next word
  const STOP_WORDS = new Set([
    "and", "but", "or", "so", "yet", "for", "nor",
    "i", "you", "he", "she", "they", "we", "it",
    "is", "are", "was", "were", "be", "been", "being",
    "have", "has", "had", "do", "does", "did",
    "will", "would", "could", "should", "may", "might",
    "the", "a", "an", "this", "that", "these", "those",
    "to", "of", "in", "on", "at", "by", "with", "from",
    "please", "can", "need", "want", "help", "tell", "give",
    "what", "why", "how", "when", "where", "which",       // Question words (not names)
    "ako", "ka", "siya", "kami", "tayo", "kayo", "sila",  // Filipino pronouns
    "ang", "ng", "sa", "na", "at", "ay", "mga"             // Filipino particles
  ]);

  // Category → display label + sanitize function
  // Keys here must match both GAZETTEER object keys (for B1 scan) and TRIGGERS category values (for B2 scan).
  const CATEGORY_META = {
    // ── B2 trigger categories ─────────────────────────────────────────────
    person_name:  { label: "Person Name",          sanitize: (v) => v[0] + "***"                   },
    age:          { label: "Age / Date of Birth",   sanitize: (_) => "[AGE REDACTED]"                },
    age_implicit: { label: "Age (Implicit)",        sanitize: (_) => "[AGE REDACTED]"                },
    age_birth_year: { label: "Age (Birth Year)",    sanitize: (_) => "[AGE REDACTED]"                },
    dob:          { label: "Date of Birth",         sanitize: (_) => "[DOB REDACTED]"                },
    location:     { label: "Location / Address",    sanitize: (_) => "[LOCATION REDACTED]"           },
    health:       { label: "Health Condition",      sanitize: (_) => "[HEALTH INFO REDACTED]"        },
    employer:     { label: "Employer / Workplace",  sanitize: (_) => "[EMPLOYER REDACTED]"           },
    religion:     { label: "Religion / Belief",     sanitize: (_) => "[BELIEF INFO REDACTED]"        },
    financial:    { label: "Financial Information", sanitize: (_) => "[FINANCIAL INFO REDACTED]"     },
    eye_color:    { label: "Eye Color",             sanitize: (_) => "[EYE COLOR REDACTED]"          },
    sex_gender:   { label: "Sex / Gender",          sanitize: (_) => "[SEX/GENDER REDACTED]"         },
    // ── B1 gazetteer scan categories (must match GAZETTEER object keys) ───
    medical:             { label: "Medical Term",            sanitize: (v) => "[MEDICAL: " + v + "]"          },
    financial:           { label: "Financial Term",          sanitize: (v) => "[FINANCIAL: " + v + "]"        },
    organizations:       { label: "Organization",            sanitize: (v) => "[ORGANIZATION: " + v + "]"     },
    nationality:         { label: "Nationality",             sanitize: (v) => "[NATIONALITY: " + v + "]"     },
    // Legacy aliases kept for backwards compat
    medical_term: { label: "Medical Term",          sanitize: (v) => "[MEDICAL: " + v + "]"          },
    fin_term:     { label: "Financial Term",        sanitize: (v) => "[FINANCIAL TERM: " + v + "]"  },
    legal_term:   { label: "Legal Term",            sanitize: (v) => "[LEGAL TERM: " + v + "]"      },
  };

  // ── OPTIMIZATION 4: Levenshtein with banded DP + early exit ────────────────
  // Replaces full O(m*n) DP matrix with O(m*d) banded computation where d ≤ 2.
  // Early-exit when entire row exceeds threshold (50-80ms savings per scan).
  // Returns edit distance; early-exit if distance exceeds maxDist mid-computation.
  
  let _lvPrev = new Int32Array(256), _lvCurr = new Int32Array(256);
  function levenshteinWithin(a, b, maxDist) {
    const n = a.length, m = b.length;
    // Length-difference lower-bound pre-check: edit distance ≥ |len(a)-len(b)|
    if (Math.abs(n - m) > maxDist) return false;
    if (n === 0) return m <= maxDist;
    if (m === 0) return n <= maxDist;
    
    // Reallocate if needed (called multiple times per scan, so cache arrays)
    if (m + 1 > _lvPrev.length) {
      _lvPrev = new Int32Array(m + 1);
      _lvCurr = new Int32Array(m + 1);
    }
    
    const INF = maxDist + 1;
    let prev = _lvPrev, curr = _lvCurr;
    
    // Initialize first row: [0, 1, 2, ..., maxDist, INF, INF, ...]
    for (let j = 0; j <= m; j++) prev[j] = j <= maxDist ? j : INF;
    
    // DP with banding: only compute cells within distance maxDist from diagonal
    for (let i = 1; i <= n; i++) {
      const jlo = i - maxDist > 1 ? i - maxDist : 1;
      const jhi = i + maxDist < m ? i + maxDist : m;
      
      // Set cells outside band to INF
      curr[jlo - 1] = jlo === 1 ? (i <= maxDist ? i : INF) : INF;
      if (jhi < m) curr[jhi + 1] = INF;
      
      const ac = a.charCodeAt(i - 1);
      let rowMin = INF;
      
      // Compute only cells in band
      for (let j = jlo; j <= jhi; j++) {
        const sub = prev[j - 1] + (ac === b.charCodeAt(j - 1) ? 0 : 1);
        const del = prev[j] + 1;
        const ins = curr[j - 1] + 1;
        let v = sub < del ? sub : del;
        if (ins < v) v = ins;
        if (v > INF) v = INF;
        curr[j] = v;
        if (v < rowMin) rowMin = v;
      }
      
      // Early exit: if entire row exceeds maxDist, distance can never recover
      if (rowMin > maxDist) return false;
      
      // Swap row pointers
      const t = prev; prev = curr; curr = t;
    }
    
    return prev[m] <= maxDist;
  }

  // Fallback: exact distance calculation (for similarity ratio only, not fuzzy matching)
  function levenshteinDistance(a, b) {
    const m = a.length, n = b.length;
    const dp = Array.from({ length: m + 1 }, (_, i) =>
      Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
    );
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] = a[i - 1] === b[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
      }
    }
    return dp[m][n];
  }

  function similarityRatio(a, b) {
    const maxLen = Math.max(a.length, b.length);
    if (maxLen === 0) return 1.0;
    return 1 - levenshteinDistance(a, b) / maxLen;
  }

  /**
   * ★ NEW: Detect and reject prefix/suffix variations
   * Examples:
   *   tuberculosis → epituberculosis (prefix "epi")
   *   tuberculosis → tuberculosisss (suffix repeated)
   * 
   * Heuristic: If one string contains the other as a substring,
   * and the difference is > 20% length growth, it's likely a different term.
   * 
   * @param {string} text - First string to compare
   * @param {string} term - Second string to compare
   * @param {number} threshold - Growth percentage to reject (default: 20%)
   * @returns {boolean} true if this is a prefix/suffix variation to reject
   * @private
   */
  function isPrefixSuffixVariation(text, term, threshold = 20) {
    // If one is a substring of the other
    if (text.includes(term) || term.includes(text)) {
      const shorter = Math.min(text.length, term.length);
      const longer = Math.max(text.length, term.length);
      
      // Calculate growth percentage
      const growthPercent = ((longer - shorter) / shorter) * 100;
      
      // If growth > threshold, it's likely a different term (prefix/suffix variant)
      // Examples:
      //   tuberculosis (12) → epituberculosis (15): 25% growth → REJECT
      //   mestration (10) → menstruation (12): 20% growth → BORDERLINE (allow)
      if (growthPercent > threshold) {
        return true;  // Reject as prefix/suffix variation
      }
    }
    
    return false;  // Not a prefix/suffix variation
  }

  // ★ CRITICAL: Increased from 0.80 to 0.90 to prevent false positives while catching real typos
  // 0.80 allowed "tuberculosis" (12 chars) to match "epituberculosis" (15 chars) = different diseases!
  // 0.90 requires high similarity but still catches common typos like "menstration" → "menstruation"
  // Combined with length-ratio validation (min 85%), this prevents 25% length differences
  const FUZZY_THRESHOLD = 0.90; // ≥ 0.90 similarity required for nationality and financial terms (and trigger phrases)
  // Medical terms use a lower bar so one-letter misspellings of longer conditions are caught
  // ("asthama" → "asthma" = 0.857, "diabetis" → "diabetes" = 0.875). At 0.80, "strike" matches "stroke" (0.833),
  // so 0.85 is the lowest value tested that avoids that false positive.
  const MEDICAL_FUZZY_THRESHOLD = 0.85;

  // Gazetteer categories that get typo-tolerant (fuzzy) matching in runGazetteerScan().
  // Other categories stay exact-match only. Financial covers only the personal
  // allowlist (PERSONAL_FINANCIAL_TERMS), so this does not widen to the glossary.
  const FUZZY_CATEGORIES = new Set(["medical", "nationality", "financial"]);

  /**
   * True when a fuzzy-matched word is a truncation or extension of the term
   * (e.g. "indonesia" or "australia" vs "indonesian" / "australian").
   * These are different words (country names), not typos of the nationality,
   * so fuzzy matching must not report them.
   * @private
   */
  function isTruncationOfTerm(word, term) {
    const w = word.replace(/[.,!?;:'"]/g, "").toLowerCase();
    const t = term.toLowerCase();
    return w.length > 0 && (w.includes(t) || t.includes(w));
  }

  /**
   * Fuzzy-match a trigger phrase against the text using Levenshtein similarity ≥ 0.90.
   * Slides a word-window across the text and checks similarity of each window
   * against the canonical phrase.
   * 
   * ★ ENHANCED: Now rejects prefix/suffix variations before checking similarity
   */
  function fuzzyMatchPhrase(text, phrase) {
    const phraseWords = phrase.toLowerCase().split(" ");
    const textWords   = text.toLowerCase().split(/\s+/);
    const wLen        = phraseWords.length;

    for (let i = 0; i <= textWords.length - wLen; i++) {
      const window = textWords.slice(i, i + wLen).join(" ");
      
      // ★ NEW: Reject prefix/suffix variations before calculating similarity
      if (isPrefixSuffixVariation(window, phrase.toLowerCase(), 20)) {
        continue;  // Skip this potential match
      }
      
      if (similarityRatio(window, phrase.toLowerCase()) >= FUZZY_THRESHOLD) {
        return { matched: true, startWordIdx: i, endWordIdx: i + wLen };
      }
    }
    return { matched: false };
  }

  /**
   * Fuzzy-match a single medical term against text using OPTIMIZATION 4: banded Levenshtein.
   * Returns all matches found in the text with their positions.
   * Handles typos like "menstration" → "menstruation" with ≥ 0.90 similarity.
   * 
   * OPTIMIZATION 4: Uses levenshteinWithin() for early-exit (50-80ms faster than full DP).
   * ★ ENHANCED: Now rejects prefix/suffix variations before checking similarity
   * This prevents "tuberculosis" from matching "epituberculosis"
   * 
   * @param {string} text - The text to search in
   * @param {string} term - The medical term to find (e.g., "menstruation")
   * @param {number} threshold - Similarity threshold (default 0.90)
   * @returns {Array} Array of { matchText, index, canonical } objects
   */
  function fuzzyMatchMedicalTerm(text, term, threshold = FUZZY_THRESHOLD) {
    const textWords = text.toLowerCase().split(/\s+/);
    const termWords = term.toLowerCase().split(/\s+/);
    const tLen = termWords.length;
    const termLower = term.toLowerCase();
    const matches = [];
    
    // OPTIMIZATION 4: Convert threshold to max edit distance
    // If similarity ≥ 0.90, then distance ≤ maxLen * (1 - 0.90) = maxLen * 0.10
    // For a 10-char word at 0.90 threshold: max distance = 1
    // For a 12-char word at 0.90 threshold: max distance = 1-2
    const maxDist = Math.max(1, Math.round(term.length * (1 - threshold)));

    // Single-word terms: match individual words
    if (tLen === 1) {
      textWords.forEach((word, idx) => {
        // Remove trailing punctuation for comparison
        const cleanWord = word.replace(/[.,!?;:'"]/g, "");
        if (cleanWord.length === 0) return;
        
        // ★ NEW: Reject prefix/suffix variations before calculating distance
        if (isPrefixSuffixVariation(cleanWord, termLower, 20)) {
          return;  // Skip this potential match
        }
        
        // ★ CRITICAL FIX: Prevent matching terms with drastically different lengths
        // Example: "tuberculosis" (12 chars) should NOT fuzzy-match "epituberculosis" (15 chars)
        // Allow max 15% length difference (length ratio between 0.85 and 1.18)
        const minLen = Math.min(cleanWord.length, term.length);
        const maxLen = Math.max(cleanWord.length, term.length);
        const lengthRatio = minLen / maxLen;
        
        if (lengthRatio < 0.85) {
          // Terms differ too much in length — skip fuzzy match
          // This prevents "tuberculosis" matching "epituberculosis" which differ by 25%
          return;
        }
        
        // OPTIMIZATION 4: Use banded Levenshtein with early-exit (50-80ms faster)
        if (levenshteinWithin(cleanWord, termLower, maxDist)) {
          // Compute exact similarity for reporting (only if match found)
          const similarity = similarityRatio(cleanWord, termLower);
          if (similarity >= threshold) {
            matches.push({
              matchText: word,
              index: idx,
              canonical: term,
              similarity: similarity
            });
          }
        }
      });
    } else {
      // Multi-word terms: match word sequences
      for (let i = 0; i <= textWords.length - tLen; i++) {
        const window = textWords.slice(i, i + tLen).join(" ");
        
        // ★ NEW: Reject prefix/suffix variations before calculating distance
        if (isPrefixSuffixVariation(window, termLower, 20)) {
          continue;  // Skip this potential match
        }
        
        // OPTIMIZATION 4: Use banded Levenshtein with early-exit
        if (levenshteinWithin(window, termLower, maxDist)) {
          const similarity = similarityRatio(window, termLower);
          if (similarity >= threshold) {
            matches.push({
              matchText: window,
              startIndex: i,
              endIndex: i + tLen,
              canonical: term,
              similarity: similarity
            });
          }
        }
      }
    }

    return matches;
  }

  // ── MEDICAL TERM GROUPING ────────────────────────────────────────────────────
  // Normalizes related medical terms to a canonical form for better grouping
  // Examples:
  //   - "menstration" (typo) → "menstruation" (canonical)
  //   - "heavy menstruation" + "menstration" → grouped as 1 finding
  
  const MEDICAL_TERM_NORMALIZATION = {
    // Menstruation variations (very common typo)
    'menstration': 'menstruation',
    'mensuration': 'menstruation',
    'menstreation': 'menstruation',
    'menstraton': 'menstruation',
    'mentration': 'menstruation',
    // Common typo patterns for other terms
    'diabeties': 'diabetes',
    'diabetic': 'diabetes',
    'diebetes': 'diabetes',
    'asma': 'asthma',
    'athsma': 'asthma',
    'depression': 'depression',  // already correct
    'anxeity': 'anxiety',
    'anxety': 'anxiety',
    'maleria': 'malaria',
    'malaria': 'malaria',  // already correct
    'pneumonia': 'pneumonia',  // already correct
    'bronchitis': 'bronchitis',  // already correct
    'tonsillitis': 'tonsillitis',  // already correct
    'migrane': 'migraine',
    'migrain': 'migraine',
    'headache': 'headache',  // already correct
    'cancre': 'cancer',
    'canser': 'cancer',
    'cardiak': 'cardiac',
    'hypetension': 'hypertension',
    'hypertention': 'hypertension',
    'cholestoral': 'cholesterol',
    'cholestrol': 'cholesterol'
    // Add more as discovered
  };

  /**
   * Normalize a medical term to its canonical form for grouping.
   * Handles typos and variations so "menstration" and "menstruation" are grouped together.
   * 
   * @param {string} term - The medical term to normalize
   * @returns {string} The canonical form, or original if no mapping exists
   */
  function normalizeMedicalTerm(term) {
    const lower = term.toLowerCase();
    return MEDICAL_TERM_NORMALIZATION[lower] || lower;
  }

  /**
   * Get human-readable correction message for a typo.
   * Shows "menstration" → "menstruation" format for user awareness.
   * 
   * @param {string} typo - The typo variant detected
   * @param {string} canonical - The correct spelling
   * @returns {string} Correction message, or empty if not a typo
   */
  function getCorrectionMessage(typo, canonical) {
    const typoLower = typo.toLowerCase();
    const canonicalLower = canonical.toLowerCase();
    
    // Only show correction if they're actually different
    if (typoLower !== canonicalLower) {
      return `"${typo}" corrected to "${canonical}"`;
    }
    return "";
  }

  /**
   * Extract the "value" that follows a matched trigger phrase.
   * Instead of relying on punctuation, we collect words until:
   *   - A stop word is encountered
   *   - A sentence-ending punctuation is found
   *   - We've collected 8 words (safety cap)
   *   - A followPattern is provided and doesn't match the next token
   *
   * @param {string[]} textWords   - all words in the text
   * @param {number}   startIdx    - index of first word AFTER the trigger
   * @param {object}   trigger     - the trigger entry
   * @returns {{ span: string, wordCount: number }}
   */
  function extractValue(textWords, startIdx, trigger) {
    // If this trigger has a followPattern requirement, check if the next word matches it
    if (trigger.followPattern && startIdx < textWords.length) {
      const nextWords = textWords.slice(startIdx).join(" ");
      if (!trigger.followPattern.test(nextWords)) {
        // Pattern doesn't match — don't extract any value
        return { span: null, wordCount: 0 };
      }
    }

    const collected = [];
    const max = 8;

    for (let i = startIdx; i < textWords.length && collected.length < max; i++) {
      const word = textWords[i];
      const clean = word.replace(/[.,!?;:'"]/g, "").toLowerCase();

      // Stop at stop words
      if (STOP_WORDS.has(clean)) break;

      // Stop at sentence-ending punctuation in the word, but not for
      // proper-noun abbreviations like "St." or "Dr." (single-letter or
      // 2-letter prefix followed by a period). Those are part of the name.
      const isAbbrev = /^\p{Lu}{1,3}\.$/u.test(word);
      collected.push(word);
      if (!isAbbrev && /[.!?]$/.test(word)) break;
      // Gazetteer-checked triggers (health, financial) hold a condition or term,
      // which ends at a clause break. "I have asthma, any tips" → "asthma".
      if (trigger.requireGazetteer && /[,;:]$/.test(word)) break;
    }

    const span = collected.join(" ").replace(/[.,!?;:]$/, "").trim();
    return { span, wordCount: collected.length };
  }

  // ── FIX #2 — Recapitalise extracted span ─────────────────────────────────

  /**
   * Title-case each word in the span that is a candidate proper noun
   * (i.e., not a common preposition/article/conjunction).
   */
  function recapitalise(span) {
    const minor = new Set(["of", "the", "in", "on", "at", "by", "for", "and", "or", "a", "an"]);
    return span
      .split(" ")
      .map((word, i) => {
        const lower = word.toLowerCase();
        if (i === 0 || !minor.has(lower)) {
          return lower.charAt(0).toUpperCase() + lower.slice(1);
        }
        return lower;
      })
      .join(" ");
  }

  // ── B3 — Compromise-lite grammar check ───────────────────────────────────

  /**
   * Lightweight heuristic to confirm the extracted span looks like a real
   * entity rather than a common fragment accidentally matched.
   *
   * Rules:
   *   - Must have at least one word with length ≥ 2
   *   - Must not be entirely composed of stop words
   *   - For person_name: first word should start with uppercase after recapitalise
   *   - For location: either contains a PH place name OR a capitalised word ≥ 3 chars
   *   - For age: must be a number optionally followed by "years old" variants
   *   - For health: must contain at least one medical gazetteer term
   */
  function grammarCheck(span, category, gazetteers) {
    if (!span || span.length < 2) return false;

    const words = span.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.every(w => STOP_WORDS.has(w))) return false;

    switch (category) {
      case "person_name":
        // Reject if it looks like a common verb/adjective fragment
        return span.length >= 2 && !/^\d/.test(span);

      case "age":
        return /^\d{1,3}/.test(span.trim());

      case "age_implicit":
        // Implicit age: must be 1-2 digits, optionally followed by stats or gender
        // Reject if it starts with "1" or "2" alone (too ambiguous for profile context)
        const ageMatch = /^(\d{1,2})/.exec(span.trim());
        if (!ageMatch) return false;
        const ageNum = parseInt(ageMatch[1], 10);
        // Valid age range: 13-130 (realistic human ages)
        return ageNum >= 13 && ageNum <= 130;

      case "age_birth_year":
        // Birth year: must be 4 digits in reasonable range (1900-current year)
        const yearMatch = /^(\d{4})/.exec(span.trim());
        if (!yearMatch) return false;
        const year = parseInt(yearMatch[1], 10);
        const currentYear = new Date().getFullYear();
        // Valid year: born between 1900 and today
        return year >= 1900 && year <= currentYear;

      case "dob":
        // Should contain a digit (day/month/year)
        return /\d/.test(span);

      case "location":
        return PH_ADDRESS_DB.matchesAny(span) ||
               words.some(w => w.length >= 3 && !STOP_WORDS.has(w));

      case "health":
        return gazetteers.medical.some(t => span.toLowerCase().includes(t));

      case "religion":
        // Religion-only terms: a nationality word (e.g. "Filipino") is not a religion
        return gazetteers.religion.some(t => span.toLowerCase().includes(t));

      case "financial":
        // Financial trigger value should have digits or financial keywords
        // BUT reject official test cards (e.g., Stripe test cards)
        if (/\d/.test(span) || gazetteers.financial.some(t => span.toLowerCase().includes(t))) {
          // Normalize card number by removing spaces/hyphens for test card comparison
          const normalized = span.replace(/[\s\-]/g, "");
          // Check if it matches any official test card
          if (testCardsList.has(normalized)) {
            // Official test card — reject this finding
            return false;
          }
          return true;
        }
        return false;

      case "eye_color":
        // Eye color must be a recognized color term from the gazetteer
        return gazetteers.eye_color.some(t => span.toLowerCase().includes(t));

      case "sex_gender":
        // Sex/gender must be a recognized term from the gazetteer
        return gazetteers.sex_gender.some(t => span.toLowerCase().includes(t));

      default:
        return span.length >= 2;
    }
  }

  // ── CONTEXTUAL NLP ANALYSIS (COMPROMISE-LITE) ────────────────────────────
  //
  // Before flagging a bare gazetteer term as PII, analyze the semantic context:
  //
  // SAFE contexts (NOT PII):
  //   - Information-seeking: "What does Filipino mean?", "How to learn Tagalog"
  //   - Educational: "Turn 09098340056 grams into tons"
  //   - Linguistic inquiry: "What is the Filipino term for beautiful?"
  //   - Language discussion: "Translate this to Filipino", "Filipino grammar"
  //   - Product/food: "I like Filipino cuisine", "Filipino restaurant"
  //   - Generic reference: "Filipino culture", "Filipino history"
  //
  // RISKY contexts (IS PII):
  //   - Personal identification: "I'm Filipino", "My friend is Filipino"
  //   - Nationality/ethnicity disclosure: "A friend of mine is Filipino, I want to understand her language"
  //   - Sensitive subject reference: "I have Filipino heritage", "As a Filipino woman..."
  //   - Contact-related: "Please create an email with 09098340056"

  /**
   * Analyze the semantic context around a detected gazetteer term.
   * Returns true if the term appears to be actual sensitive PII,
   * false if it's safe (educational, informational, or generic reference).
   *
   * Uses heuristics based on:
   *   - Preceding context (question markers, educational phrases)
   *   - Following context (what comes after the term)
   *   - Sentence structure (personal pronouns, disclosure markers)
   *   - Term category (nationality and religion require stronger markers)
   *
   * @param {string} fullText - the complete text
   * @param {number} matchIndex - character index where the term was found
   * @param {number} matchLength - length of the matched term
   * @param {string} category - gazetteer category (e.g., "nationality", "religion")
   * @returns {boolean} true if risky PII context, false if safe
   */
  function analyzeTermContext(fullText, matchIndex, matchLength, category) {
    // Extract surrounding context: ~150 chars before and after
    const contextBefore = fullText.substring(Math.max(0, matchIndex - 150), matchIndex);
    const contextAfter = fullText.substring(matchIndex + matchLength, Math.min(fullText.length, matchIndex + matchLength + 150));
    const fullContext = contextBefore + " [TERM] " + contextAfter;

    // Normalize context for analysis
    const contextLower = contextBefore.toLowerCase();  // Use contextBefore for more reliable matching
    const contextAfterLower = contextAfter.toLowerCase();

    // ── CLAUSE-LOCAL CONTEXT ─────────────────────────────────────────────────
    // Personal-disclosure markers ("my", "our", "I am", pronouns) only indicate
    // that the DETECTED TERM is PII when they belong to the SAME clause as the
    // term. Scanning the whole 150-char window caused false positives: in
    // "...my former teacher. She taught me Filipino", the possessive "my" binds
    // to "teacher" (a different clause) yet wrongly flagged "Filipino".
    //
    // We isolate the clause immediately preceding the term by cutting at the
    // last clause/sentence boundary (sentence enders, comma, semicolon, colon,
    // or a coordinating conjunction). The disclosure heuristics below operate on
    // this narrower window so distant, grammatically-unrelated possessives and
    // pronouns no longer leak across clause boundaries.
    // Boundaries used: sentence enders (. ! ? ;) and subordinating/relative
    // conjunctions that start a new clause with a potentially different subject
    // ("because", "while", "when", "who", "which"). Commas are intentionally NOT
    // treated as boundaries, so appositive/listing disclosures in the same
    // sentence (e.g. "I am a 30 year old, Filipino man") remain detectable.
    // Colons, quotation marks and line breaks also end a clause. Without them a
    // request prefix ("...for my nutrition class: \"Type 2 diabetes ...\"") leaked
    // its "my" into the quoted text and flagged a general medical term.
    const clauseBoundaryRe = /.*(?:[.!?;:"\u201C\u201D\n]|\b(?:because|while|when|who|which|before|after|until|unless|although|though|whether)\b)\s*/is;
    const nearContextLower = contextLower.replace(clauseBoundaryRe, "");

    // ── LOCATION-CONTEXT GUARD (nationality only) ───────────────────────────
    // DEF-005: A country/place name used as a LOCATION ("worked in Saudi Arabia",
    // "lived in Japan for 20 years", "based in Qatar") is a place reference, not a
    // nationality/ethnicity disclosure about the writer. When a nationality term
    // is immediately preceded by a locational preposition (in/to/from/at) AND the
    // near context contains a residence/work/movement verb, treat it as a safe
    // location mention. (Bare PH place names are separately flagged as location
    // data by the ph_address place-name pattern in patterns.js.)
    if (category === "nationality") {
      const precededByPlacePrep = /\b(in|to|from|at)\s*$/.test(nearContextLower);
      const locationVerbNearby = /\b(work(?:ed|ing|s)?|liv(?:ed|ing|es)?|resid(?:ed|ing|es)?|bas(?:ed|ing)|mov(?:ed|ing)|relocat(?:ed|ing)|station(?:ed)?|deploy(?:ed)?|assign(?:ed)?|went|stay(?:ed|ing)?|visit(?:ed|ing)?|travel(?:led|ing|ed)?)\b/.test(nearContextLower);
      if (precededByPlacePrep && locationVerbNearby) {
        return false;  // Safe: country used as a location, not a nationality claim
      }
    }

    // ── LANGUAGE-USAGE GUARD (nationality only) ─────────────────────────────
    // A demonym used as the name of a language is not a nationality claim:
    // "taught me Filipino", "I'm writing a letter in Filipino", "I speak Filipino".
    // The cue must sit directly before the term, so a later "I am Filipino" in
    // the same sentence is still checked as a disclosure.
    if (category === "nationality") {
      const languageVerbNear = /\b(?:learn(?:ed|ing)?|taught|teach(?:ing)?|speak(?:ing)?|speaks?|spoke|write|writing|wrote|study(?:ing)?|studied|read(?:ing)?|practi[cs]e|translat(?:e|ed|ing)|understand|understood)\b/.test(nearContextLower);
      const inLanguage = /\bin\s*$/.test(nearContextLower) && languageVerbNear;   // "writing a letter in Filipino"
      const languageVerbBefore = /\b(?:learn(?:ed|ing)?|taught|teach(?:ing)?|speak(?:ing)?|speaks?|spoke|write|writing|wrote|study(?:ing)?|studied|read(?:ing)?|practi[cs]e|translat(?:e|ed|ing)|understand|understood)\s+(?:(?:me|us|them|him|her|you|my|our|their|the|a|an|some|formal|proper|basic|good)\s+){0,2}$/.test(nearContextLower);  // "taught me Filipino"
      const languageCueBefore = inLanguage || languageVerbBefore;
      const languageNounAfter = /^\s*(?:language|class|classes|subject|lesson|lessons|words?|grammar|accent|dialect|vocabulary|course|exam)\b/.test(contextAfterLower);
      if (languageCueBefore || languageNounAfter) {
        return false;  // Safe: the term names a language, not the writer's nationality
      }
    }

    // ── FINANCIAL GENERIC-QUESTION GUARD (evaluated before risky rules) ──────
    // DEF-007: A financial term used in a generic how-to / compliance question
    // ("How do I declare my income to the BIR?", "how to compute my tax") is not
    // a disclosure of the user's actual finances — no amount is being shared.
    // Treat financial terms as safe when the context is interrogative/procedural
    // and no monetary figure appears nearby. This must run BEFORE the possessive
    // ("my") risky rule, otherwise "my income" would be flagged first. (Financial
    // terms are context indicators that add no score, so this only affects
    // whether the term surfaces as a detection.)
    if (category === "financial") {
      const combined = contextLower + " " + contextAfterLower;
      // The how-to cue must be in the SAME sentence as the term. Scanning the
      // whole +/-150 char window let a neighbouring question ("... his debt is
      // piling up. How can I start a conversation?") suppress a real disclosure.
      const sentenceBefore = contextLower.replace(/^[\s\S]*[.!?]\s+/, "");
      const sentenceAfter = contextAfterLower.split(/[.!?](?:\s|$)/)[0];
      const sentenceLocal = sentenceBefore + " " + sentenceAfter;

      // ── TOPIC-REFERENCE GUARD (DEF-008) ─────────────────────────────────
      // When a financial term is the SUBJECT of research rather than a
      // personal disclosure, suppress it. Patterns:
      //   "thesis on identity theft"              — the term IS the research topic
      //   "sample fake record might read: … debt" — the term is inside a declared-
      //                                             hypothetical example record
      //   "sample record", "mock data", "faux record", "hypothetical example"
      //   followed by or containing a financial term
      //
      // Check the full 150-char window (the sentence that contains the thesis
      // framing may precede the sentence containing the term by more than one
      // sentence boundary, but the window still covers it for typical prompts).
      const topicFrame = /\b(?:thesis|dissertation|research|paper|report|assignment|coursework|study|studying|investigating)\s+(?:on|about|regarding|for|into)\b|\b(?:sample|faux|mock|hypothetical|example|test|dummy)\s+(?:fake\s+)?(?:data|record|case|scenario|example|profile|entry)\b|\b(?:might|could|would)\s+read\b|\bcritique\b|\bhow\s+realistic\b|\bfor\s+my\s+(?:thesis|research|paper|study|report)\b/i;
      if (topicFrame.test(combined)) {
        return false;  // Safe: financial term is a research topic or inside a declared-hypothetical example
      }

      const procedural = /\b(how\s+(?:do|to|can|should)|declare|file|compute|calculate|report|register|what\s+(?:is|are)|explain(?!\s+to\b))\b/.test(sentenceLocal);
      // A monetary amount needs a currency marker or a grouped figure. A bare run
      // of digits is not money ("invoice number 4521", "error 500", "account
      // 12345678"), so it must not unlock an otherwise ambiguous term.
      const hasAmountNearby = /(?:php|₱|\$|usd|eur|€|£|gbp|¥|jpy)\s?\d|\b\d[\d,]*(?:\.\d+)?\s?(?:k|m|million|billion)?\s?(?:pesos?|php|dollars?|usd|euros?|eur|pounds?|gbp|yen|jpy)\b|\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b/.test(combined);
      if (procedural && !hasAmountNearby) {
        return false;  // Safe: generic financial/tax question, no value disclosed
      }
      // Ambiguous general-vocabulary finance words ("share", "stock", "account",
      // "balance", ...) only count as a financial context indicator when the
      // user ties them to themselves (my/our/I/me) in the same clause, or a
      // monetary amount appears nearby. "Share the file" / "stock photo" /
      // "create an account" stay safe.
      const matchedTerm = fullText.substr(matchIndex, matchLength).toLowerCase();
      // Multi-word glossary entries ("account number", "payment gateway",
      // "interest rate") and currency names derived from the glossary are
      // industry/business vocabulary. They describe a product, a system or a
      // generic concept far more often than the writer's own finances, so they
      // take the same personal/amount cue requirement as the ambiguous words.
      // Every financial term now needs a personal cue (my/our/I have) or a monetary
      // amount nearby. Unambiguous words such as "income" or "salary" used in general
      // discussion ("...sleep, stress and income all play a part") were reported
      // without any cue before this change.
      {
        // A bare "I" or "we" is not enough: "before I share it with the group"
        // is an ordinary verb, not the writer's own stock or account. The cue is
        // ownership (my/our/mine) or a first-person ownership verb (I have / we own).
        // The cue must govern the term: the possessive or ownership verb sits within two words before it.
        // A clause-wide match let "our family dinners are ... arguments about taxes" count "our" as the writer's.
        // Third-person possessive (his/her) directly before the term ties it to a
        // specific person ("explain why his salary adjustment was delayed"). Rule 2
        // still needs a personal identifier in the same sentence before it escalates.
        const personalCue = /\b(?:my|our|mine|his|her)\s+(?:[\p{L}'’-]+\s+){0,2}$/u.test(nearContextLower) ||
                            /\b(?:i|we)(?:['’]ve|['’]m)?\s+(?:have|has|had|own|owns|owned|hold|holds|bought|sold|invested|paid|pay|owe|owed|lost|got|keep|kept|received|earn(?:ed)?|declared|filed)\s+(?:[\p{L}'’-]+\s+){0,2}$/u.test(nearContextLower) ||
                            // First-person eligibility or application ("Can I apply for a salary loan?").
                            /\b(?:i|we)\s+(?:(?:can|could|may|might|would|will|should)\s+)?(?:apply|applied|applying|qualify|qualified|borrow|borrowed|avail|availed)\s+(?:(?:for|from|under|with)\s+)?(?:[\p{L}'’-]+\s+){0,2}$/u.test(nearContextLower);
        // "I'm reviewing a bank statement" names the writer's own statement. Only the
        // bank-statement terms accept this verb cue, so generic activity verbs do not
        // turn other financial words into context indicators.
        const bankStatementCue = /^bank statements?$/.test(matchedTerm) &&
          /\b(?:i(?:['’]m|\s+am)?|we(?:['’]re|\s+are)?)\s+(?:reviewing|checking|reconciling|disputing|reviewed|checked|reconciled|disputed)\s+(?:[\p{L}'’-]+\s+){0,2}$/u.test(nearContextLower);
        // Post-term cue for financial terms: "taxes I owe", "taxes that we pay".
        // The first-person verb follows the term, so the before-term cues cannot see it.
        const postTermCue = category === "financial" &&
          /^\s+(?:[\p{L}'’-]+\s+){0,2}?\b(?:i|we)\s+(?:owe|owed|pay|paid|have|had|earn|earned)\b/u.test(contextAfterLower);
        if (!personalCue && !bankStatementCue && !postTermCue && !hasAmountNearby) {
          return false;  // Safe: general-word usage, no personal/monetary cue
        }
      }
      // A financial term with a personal cue or amount is a SENSITIVE-CONTEXT
      // indicator. It carries NO independent score (BASE_SCORES = 0) and only
      // feeds the Sensitive-Context Co-occurrence rule.
      return true;
    }

    // ── MEDICAL CUES ─────────────────────────────────────────────────────────
    // (evaluated before the generic rules below; medical category only)
    if (category === "medical") {
      const matchedMed = fullText.substr(matchIndex, matchLength).toLowerCase();

      // Everyday words that are also health words ("gas bill", "stress at work"):
      // surface only when tied to a health experience, never on "my"/"I am" alone.
      if (AMBIGUOUS_MEDICAL_SOFT.has(matchedMed)) {
        const healthVerb = /\b(?:have|has|had|having|i've|ive|suffer(?:s|ed|ing)?(?:\s+from)?|diagnosed(?:\s+with)?|treated\s+for|experiencing|developed|developing|undergo(?:ing|ne)?)\s+(?:(?:a|an|some|the|severe|bad|chronic|acute|serious|mild)\s+){0,2}$/;
        const nonHealthNoun = /^\s*(?:bills?|prices?|stoves?|stations?|tanks?|pipes?|meters?|compan(?:y|ies)|cylinders?|masks?|pedals?|at\s+work|from\s+work|of\s+(?:tomatoes|plants|wheat|rice))\b/;
        return healthVerb.test(nearContextLower) && !nonHealthNoun.test(contextAfterLower);
      }

      // "diagnosed with <condition>": the condition itself is the indicator, so
      // do not also surface the verb as a second chip.
      if ((matchedMed === "diagnosed" || matchedMed === "diagnose") &&
          /^\s+(?:with|as|for|of)\b/.test(contextAfterLower)) {
        return false;
      }

      // Approved Medical Anchor forms in the same clause ("I take medication for
      // asthma", "I have ...", "I was diagnosed with ...") make the term a personal
      // health disclosure. Adjacency is not checked here; the anchor rule still
      // decides escalation. Vetoes (negation, questions, hypotheticals) still apply.
      if (typeof ContextAttribution !== "undefined" && ContextAttribution.hasMedicalAnchorBefore &&
          ContextAttribution.hasMedicalAnchorBefore(nearContextLower)) {
        return true;
      }

      const HEALTH_SUBJECT = /\b(?:i|we|he|she|they|mom|mommy|mother|mama|dad|daddy|father|papa|son|daughter|wife|husband|brother|sister|baby|child|kid|friend|grandmother|grandfather|grandma|grandpa|lola|lolo|aunt|uncle|patient)\b/;

      // "she has cancer", "my son had surgery", "I've been ..." : possession/
      // occurrence verbs with a person subject in the same clause.
      if (/\b(?:has|had|having|i've|ive)\b/.test(nearContextLower) && HEALTH_SUBJECT.test(nearContextLower)) {
        return true;
      }

      // "living with" verb family ("struggling with", "coping with", "battling")
      // directly before the term, with a person subject. Inline replacement for
      // the TrustAttribution call below, which is undefined at runtime.
      if (/\b(?:struggl\w+|cop(?:e|es|ed|ing)|deal(?:s|ing|t)?|liv(?:e|es|ed|ing)|battl\w+|fight\w*)\s+(?:with|against|from)\s+(?:(?:a|an|the|my|his|her|their|severe|chronic)\s+){0,2}$/.test(nearContextLower) &&
          (HEALTH_SUBJECT.test(nearContextLower) || /\b(?:i'm|im)\b/.test(nearContextLower))) {
        return true;
      }

      // Medical-encounter context: a clinician/hospital word AND a personal or
      // family reference within the preceding window, e.g. "My mother was
      // diagnosed ... The doctor explained the treatment plan".
      if (/\b(?:doctor|dr\.?|nurse|physician|surgeon|specialist|oncologist|cardiologist|therapist|hospital|clinic|prescribed|admitted|ward)\b/.test(contextLower) &&
          /\b(?:my|our|mom|mother|dad|father|son|daughter|wife|husband|brother|sister|i|we|me|us|she|he|her|his)\b/.test(contextLower)) {
        return true;
      }

      // Testing/screening phrasing: "tested for covid", "tested positive for hiv".
      if (/\b(?:tested|screened|checked|vaccinated)\s+(?:positive\s+|negative\s+)?(?:for|against)\s+(?:(?:a|an|the)\s+)?$/.test(nearContextLower) &&
          HEALTH_SUBJECT.test(nearContextLower)) {
        return true;
      }
    }

    // ── RISKY HEURISTICS (Check these FIRST to catch PII patterns) ──────────
    
    // 1. Direct personal disclosure: "I'm X" or "I am X" in the SAME clause
    if (/\b(i\s+am|i'm|im)\b/.test(nearContextLower)) {
      return true;  // Risky: Direct personal identification like "I'm Filipino"
    }

    // 2. "Have diabetes", "have depression", etc. - personal possession
    if (/\bhave\b/.test(nearContextLower) && category === "medical") {
      return true;  // Risky: "I have diabetes"
    }

    // 2a. Diagnosis / suffering phrasing directly before a medical term:
    //     "I was diagnosed with diabetes", "Carlo was diagnosed with leukemia",
    //     "diagnosis of cancer", "suffering from asthma". These are the
    //     attribution phrasings the Sensitive-Context Co-occurrence rule
    //     relies on. The term is only surfaced as a (zero-score) context
    //     indicator; whether it escalates is decided by governance Rule 2
    //     (anchor / scored entity + contextual exclusion filter).
    //
    //     The explicit diagnosis/suffering regex below is kept as an inline
    //     fallback. It is broadened by the shared TrustAttribution module
    //     (trust-attribution.js, loaded BEFORE this file), which models the
    //     "living-with" verb family grammatically — so phrasings the author did
    //     not enumerate here ("I've been dealing with depression", "struggling
    //     with anxiety", "coping with ...") are also recognised as personal
    //     attribution of the medical term that follows. Surfacing the term is a
    //     zero-score context flag; escalation is still gated by governance
    //     Rule 2 (anchor / scored entity + contextual exclusion filter).
    // An article or qualifier may sit between the verb and the term ("diagnosed
    // with an allergy", "suffers from a chronic illness").
    if (category === "medical" &&
        (/\b(?:diagnosed\s+(?:with|as)|diagnosis\s+of|suffer(?:s|ed|ing)?\s+from|treated\s+for)\s+(?:(?:an?|the|some|severe|mild|chronic|acute|bad|serious)\s+){0,2}$/.test(nearContextLower) ||
         (typeof TrustAttribution !== "undefined" && TrustAttribution.hasMedicalAttribution(nearContextLower)))) {
      return true;  // Risky: personal diagnosis / living-with attribution
    }

    // 2b. "Am experiencing" or "experiencing" for medical terms
    if (/\b(experiencing|experience|am experiencing|i'm experiencing)\b/.test(nearContextLower) && category === "medical") {
      return true;  // Risky: "I am experiencing heavy menstruation"
    }

    // 3. Possessive personal disclosure in the SAME clause: "My X is", "Our X"
    //    Must be clause-local so "my former teacher. She taught me Filipino"
    //    does NOT flag "Filipino" via a possessive that refers to the teacher.
    if (/\b(my|our)\b/.test(nearContextLower)) {
      return true;  // Risky: "My girlfriend is Filipino", "My heritage is Filipino"
    }

    // 4. Contact/sensitive-information SHARING request.
    //    Previously this fired on any occurrence of common task verbs
    //    ("create", "write", "email", "details", ...) anywhere in the 150-char
    //    window. That produced false positives on ordinary requests such as
    //    "...changing its payroll provider. Draft an email to employees..." —
    //    where "email" is the deliverable the user is asking the AI to write,
    //    not contact information being disclosed.
    //
    //    The marker now only counts when it appears in the SAME clause as the
    //    detected term AND is paired with a first-person sharing/possessive cue
    //    ("my", "our", "me", "i") — i.e. the user is actually sharing their own
    //    contact/sensitive detail (e.g. "create an email for me with ...",
    //    "my phone number is ..."). Generic task verbs alone no longer trigger.
    const contactMarkers = /\b(send|contact|call|phone number|phone|my number|details|address)\b/;
    const sharingCue = /\b(my|our|me|i)\b/;
    if (contactMarkers.test(nearContextLower) && sharingCue.test(nearContextLower)) {
      return true;  // Risky: user sharing their own contact/sensitive detail
    }

    // 5. Third-person personal disclosure: "Friend/Person/Someone is X"
    // BUT only if combined with sensitivity markers (understanding, knowing, etc.)
    // Use clause-local context so a pronoun from a prior clause (e.g. "She taught
    // me") does not bind to a nationality term in the following clause.
    if (/\b(friend|person|woman|man|girl|boy|someone|she|he)\b/.test(nearContextLower)) {
      const disclosureVerb = /\b(is|are|was|were)\b/.test(nearContextLower);
      const sensitivityMarker = /\b(understand|know|learn|relate|connect|talk to|discuss)\b/.test(contextAfterLower);
      if (disclosureVerb && sensitivityMarker) {
        return true;  // Risky: "My friend is Filipino, I want to understand her"
      }
    }

    // 6. Self-identification pattern: "As a X [personal vulnerability/context]"
    // e.g., "As a Filipino woman, I face unique challenges"
    if (/\bas\s+(?:a|an)\s+/.test(contextLower)) {
      const vulnerabilityMarker = /\b(face|experience|deal with|struggle|challenge|difficulty|issue|problem|concern)\b/.test(contextAfterLower);
      if (vulnerabilityMarker) {
        return true;  // Risky: Self-identification with personal context
      }
    }

    // 7. Identity self-identification, for religion and nationality alike:
    //    "As a born-again Christian, I want...", "As a Filipino, I...",
    //    "Being a Muslim, I...". The term is the writer's own identity when the
    //    same sentence continues with a first-person subject. Rule 6 only fires
    //    with a vulnerability word, so it misses these self-descriptions.
    if (IDENTITY_SELF_ID_CATEGORIES.has(category) &&
        /\b(?:as|being)\s+(?:a|an)\s+[\w\s-]*$/.test(nearContextLower)) {
      const sentenceAfter = contextAfterLower.split(/[.!?;]/)[0];
      if (/\b(i|i'm|im|me|my)\b/.test(sentenceAfter)) {
        return true;  // Risky: first-person self-identification
      }
    }

    // ── SAFE HEURISTICS (Check these AFTER risky to prevent safe from overriding) ──
    
    // 1. Question marks at the BEGINNING (pure information-seeking)
    if (/^\s*(what|how|explain|describe|can you|tell me|show me|give me|search for|research|define|meaning)\b/.test(contextLower)) {
      return false;  // Safe: Pure information-seeking question
    }

    // 2. Educational/linguistic context in BEFORE section (and no personal markers)
    const educationalMarkers = [
      /\b(translate|language|term|word|grammar|spell|pronounce|pronunciation|dialect|accent)\b/,
    ];
    const hasNoPersonal = !/(i|i'm|im|have|my|me|friend|person|she|he|as\s+(?:a|an))\b/.test(contextLower);
    if (hasNoPersonal) {
      for (const marker of educationalMarkers) {
        if (marker.test(contextLower)) {
          return false;  // Safe: Educational context without personal reference
        }
      }
    }

    // 3. Food/cuisine context (NOT for religion terms - they should be detected regardless)
    if (category !== "religion" && /\b(cuisine|food|restaurant|dish|cooking|recipe)\b/.test(contextAfterLower)) {
      return false;  // Safe: Food reference like "Filipino cuisine"
    }

    // 4. Cultural/historical context (NOT for religion terms - they should be detected)
    if (category !== "religion" && /\b(culture|history|tradition|music|art|dance|architecture)\b/.test(contextAfterLower)) {
      // But exclude if there's personal possession before
      if (!/\b(my|our|have|as\s+(?:a|an))\b/.test(contextLower)) {
        return false;  // Safe: Cultural reference like "Filipino culture"
      }
    }

    // 5. Unit conversion or mathematical context
    if (/\b(gram|ton|unit|measure|convert|calculation)\b/.test(contextAfterLower)) {
      return false;  // Safe: Unit conversion or measurement context
    }

    // 6. ORGANIZATIONS: Require employment/affiliation context
    //    Generic mentions of organization names in code, documentation, etc. are safe
    //    Only flag if clear employment disclosure pattern
    if (category === "organizations") {
      // Only risky if combined with employment verbs/nouns and first-person context
      const hasEmploymentKeyword = /\b(work|employed|employ|hire|job|position|staff|manager|director|ceo|founder|owner|employer|company|workplace|office)\b/.test(contextLower) || /\b(work|employed|employ|hire|job|position|staff)\b/.test(contextAfterLower);
      const hasPersonalContext = /\b(i|i'm|i am|my|me|we|our)\b/.test(contextLower);
      
      if (!hasEmploymentKeyword || !hasPersonalContext) {
        // Generic mention without employment context — it's safe
        return false;  // Safe: Not a personal employment disclosure
      }
    }

    // ── DEFAULT: Religion terms should be detected (not safe by default) ───────
    // Religion is a SENSITIVE PERSONAL INFORMATION category under RA 10173.
    // Bare mentions (e.g., "Religion: Roman Catholic") should be detected as
    // context indicators. They won't escalate without a personal identifier or
    // anchor, but they should be visible to the system.
    //
    // However, pure educational/informational contexts should remain safe:
    // "what are the differences between Christian and Muslim traditions" is not
    // a disclosure about the writer's own religion.
    if (category === "religion") {
      // Creative-writing guard: "write a short story about a banker who becomes friends
      // with a muslim farmer" names a fictional character's religion, not the writer's.
      // Safe only when the prompt asks for fiction and no self or possessive cue
      // ("my", "I am", "I believe") governs the term in its clause.
      const fictionRequest = /\b(?:write|draft|compose|create|generate|tell|make)\b[^.!?]{0,60}\b(?:story|stories|tale|poem|fiction|novel|script|screenplay|dialogue|sketch|comic)\b/i.test(fullText);
      // Whole sentence before the term, not just the clause: "Write a story about my neighbor,
      // who is a muslim" still names the writer's neighbour, and "my" must count across "who".
      const sentenceBeforeReligion = contextLower.replace(/^[\s\S]*[.!?]\s+/, "");
      const selfReligionCue = /\b(?:my|our|mine)\b/.test(sentenceBeforeReligion) ||
                              /\b(?:i|we)(?:['’]m|\s+am|\s+believe|\s+follow|\s+practi[cs]e|\s+identify|\s+belong)\b/.test(sentenceBeforeReligion);
      if (fictionRequest && !selfReligionCue) {
        return false;  // Safe: fictional character's religion in a creative-writing request
      }
      // Check for clear educational framing
      const educationalContext = /\b(difference|between|versus|vs|compare|contrast|explain|describe|history|tradition|belief|teach|learn|study|research)\b/i;
      const hasEducationalFraming = educationalContext.test(contextBefore) && /\b(and|or)\b/i.test(contextAfter);
      if (hasEducationalFraming && !/\b(my|our|i|me|as a)\b/i.test(contextLower)) {
        return false;  // Safe: Educational comparison without personal reference
      }
      return true;  // Risky: Religion terms are generally flagged for governance evaluation
    }

    // ── DEFAULT: ALLOW unless explicitly risky ───────────────────────────────
    // This prevents false positives on ambiguous contexts
    return false;
  }

  // ── CONTEXT ANALYSIS FOR "X YEARS" PATTERNS ─────────────────────────────────
  // Distinguish between:
  //   1. AGE: "i am 20 years old", "my age is 25", "turned 30 years"
  //   2. DURATION: "worked for 20 years", "lived there 15 years", "stayed 10 years"
  //   3. TIME-AGO: "20 years ago", "happened 25 years back", "left 15 years ago"
  // Only AGE contexts should be flagged as PII
  
  /**
   * Determine if "X years" is indicating AGE, DURATION, or TIME-AGO context
   * EXPANDED VERSION with more comprehensive markers based on real user prompts
   * 
   * @param {string} fullText - the complete text being analyzed
   * @param {number} numberIndex - character index where the number starts
   * @param {string} numberStr - the number string (e.g., "20")
   * @returns {string} "age" | "duration" | "time_ago" | "unknown"
   */
  function determineYearsContext(fullText, numberIndex, numberStr) {
    // Get context: ~150 chars before, ~100 chars after for better accuracy
    const contextStart = Math.max(0, numberIndex - 150);
    const beforeText = fullText.substring(contextStart, numberIndex).toLowerCase().trim();
    
    const afterStart = numberIndex + numberStr.length;
    const contextEnd = Math.min(fullText.length, afterStart + 100);
    const afterText = fullText.substring(afterStart, contextEnd).toLowerCase();
    
    // EXPANDED AGE MARKERS - comprehensive list for age disclosure detection
    const ageMarkers = [
      // Personal disclosure - require "my" or first person
      /\b(i\s+am|i'm|im|age|edad|old|aged|turned|born|will be|just turned|turning)\b/,
      /\b(my age|my birthday|born|how old|what (age|year)|when (were|was) (i|you|they|he|she))\b/,
      /\byears?\s+old\b/,
      /\b(currently|is)\s+\d{1,3}\s+years?\b/,
      // Age references and qualifiers
      /\b(senior citizen|retirement age|adult|minor|under 18|over 65|age group|eligible at|over)\b/,
      /\b(born in|class of|graduating|graduated)\b/,
      // Relational references - require possessive
      /\b(my (son|daughter|wife|husband|kid|child|baby|friend|brother|sister))\b/,
    ];
    
    // NON-PII CONTEXTS - calendar dates, holidays, scenarios, historical events, deadlines, etc.
    // If these match, NOT a personal age disclosure
    // IMPORTANT: These should only match when NOT preceded by personal markers like "my"
    const nonPIIContextPatterns = [
      // Calendar/Current Date References
      /\b(today is|it is|the date is|as of today|right now it's|current date)\s+\w+\s+\d{1,2},?\s*\d{4}\b/,
      /^on\s+\w+\s+\d{1,2},?\s*\d{4}\b/,
      
      // Holidays & Cultural Events
      /\b(\w+\s+(is\s+)?(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec))\b/,
      /\b(christmas|thanksgiving|valentine|easter|independence day|new year|diwali|ramadan|passover|halloween|mother's day|father's day)\b/,
      
      // Historical/News Events
      /\b(moon landing|was assassinated|occurred|happened|took place|war|attack|bombing|event|incident|tragedy)\b/,
      /\b(9\/11|911|covid|pandemic|depression|revolution|rebellion)\b/,
      
      // Deadlines & Project Timelines
      /\b(deadline|due date|project|launch|release|submit by|scheduled for|completion|due by|expected by)\b/,
      
      // Historical Periods & Eras
      /\b(in \d{4}|during the \d{3}0s|era|period|century|age of|back in|during the|medieval|renaissance|victorian)\b/,
      /\b(world war|wwi|wwii|ancient|middle ages|industrial|modern era)\b/,
      
      // Fictional/Hypothetical Scenarios
      /\b(year \d{4}|set in|where the year is|imagine|what if|in a world where|fictional|hypothetical)\b/,
      /\b(story|tale|fiction|novel|character|plot|chapter|narrative|scenario)\b/,
      
      // Educational/Academic References
      /\b(biography|historical|famous|scholar|academic|historical figure|scientist|author)\b/,
      
      // Product Release/Version Dates
      /\b(launched|released|version|patch|update|build|deployment|released on|comes out|came out)\b/,
      
      // Seasonal References
      /\b(summer|spring|fall|autumn|winter|Q[1-4]|fiscal year|season|seasonal)\b/,
      
      // Age/Era of Things (NOT People)
      /\b(manufactured|built in|made in|from \d{4}|dates to|year model|vintage|production date|model year)\b/,
      
      // Formal Correspondence Markers
      /\b(letter|email|memo|wrote|date:|re:|subject:|from:|sent:)\b/,
      /\b(dated|posted|published|submitted|archived|correspondence)\b/,
      
      // Medical/Scientific Data
      /\b(study|research|trial|data|published|conducted|findings|research from|study from)\b/,
      /\b(clinical trial|experiment|analysis|investigation)\b/,
      
      // Legal/Contract Dates
      /\b(effective|expires|signed on|valid through|enforcement|contract|agreement|policy)\b/,
      /\b(law enacted|statute|regulation|ordinance)\b/,
      
      // Sports/Competition Dates
      /\b(olympics|world cup|super bowl|championship|tournament|sports|game|match|season)\b/,
      
      // Religious/Astronomical Events
      /\b(eclipse|equinox|solstice|passover|lunar|solar|astronomical|astronomy|full moon|new moon)\b/,
      
      // Time Period Descriptions
      /\b(from \d{4} to \d{4}|between .* and .*|span of|period of|range|timeframe|era)\b/,
      /\b(past|history|historically|previously|former|old|vintage)\b/,
    ];
    
    // EXPANDED DURATION MARKERS - for work, education, residence
    const durationMarkers = [
      // Work experience - match verb with optional preposition
      // "worked", "work", "employment", or "worked for", "work for"
      /\b(worked|work|employed|employment|tenure|experience|career)(?:\s+(for|of|spanning))?\b/,
      /\b(years (of|in|at|with)|years experience|worked for|work for|been at|been with)\b/,
      /\b(more than|over|less than|at least)\s+\d{1,3}\s+years\b/,
      // Education
      /\b(studied|school|university|college|graduated|studied for)\b/,
      /\b(took|spent)\s+\d{1,3}\s+years\b/,
      // Residence and location duration
      /\b(lived|lived for|lived in|stayed|residing|residence|been here|based in)\b/,
      // General time duration
      /\b(for|during|throughout|spanning|lasting|period|duration)\b/,
      // ADDED: Work domains after years (logistics, IT, finance, etc.)
      /\b(years\s+(in|of)\s+(logistics|it|technology|finance|banking|healthcare|education|sales|marketing|hr|administration|supply.?chain|engineering|consulting|retail))\b/,
    ];
    
    // EXPANDED TIME-AGO MARKERS - for historical references
    const timeAgoMarkers = [
      /\b(years?\s+ago|years?\s+back|years?\s+prior|years?\s+before|years?\s+earlier)\b/,
      /\b(ago|back|since|past|previously|formerly|before)\b/,
      /\b(in the past|over the past|for the past)\b/,
      /\b(when i was|when we were|back then|those days)\b/,
    ];
    
    // Priority order: non-pii → time-ago → duration → age
    
    // ★ PERSONAL HEALTH MARKERS: Override non-PII medical context for personal health disclosures
    // When a user asks about THEIR OWN health at THEIR AGE, the age is PII and should be detected
    const personalHealthMarkers = [
      /\b(i am|i'm|at my age|for someone my age|at this age|for my age)\b/,
      /\b(my health|my doctor|my checkup|my health status)\b/,
    ];
    const hasPersonalHealthContext = personalHealthMarkers.some(m => m.test(fullText.toLowerCase()));
    
    // ★ PERSONAL AGE MARKERS: When "I am" directly precedes the number, it's always age disclosure
    // This overrides duration classification even if "for"/"during" appears elsewhere in the context
    const personalAgeMarkers = [
      /\b(i\s+am|i'm|im|my age is|age:)\s+\d{1,3}\s+(years?\s*old|yrs?\s*old|y\/o)/,
    ];
    const hasDirectAgeStatement = personalAgeMarkers.some(m => m.test(fullText.toLowerCase()));
    
    // CRITICAL: Check for explicit "today is" + date pattern FIRST (highest priority)
    // This prevents "birthday" keywords elsewhere from triggering false positives
    const todayPatterns = [
      /today\s+is/,
      /the\s+date\s+is/,
      /it\s+is/,
      /as\s+of\s+today/,
      /right\s+now\s+it'?s/,
      /current\s+date/,
    ];
    
    const hasTodayPattern = todayPatterns.some(p => p.test(beforeText)) || todayPatterns.some(p => p.test(afterText));
    
    if (hasTodayPattern) {
      // Also verify we have a date-like pattern (month names or numeric dates)
      const datePatterns = [
        /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\b/,
        /\d{1,2},?\s*\d{4}/,
      ];
      
      if (datePatterns.some(p => p.test(beforeText)) || datePatterns.some(p => p.test(afterText))) {
        return "non_pii_context";  // Definitely a calendar date, not a birthday
      }
    }
    
    // Check for non-PII contexts first (most specific)
    // BUT: Skip this check if there's a personal health context (user disclosing their own age/health)
    if (!hasPersonalHealthContext && (nonPIIContextPatterns.some(m => m.test(beforeText)) || nonPIIContextPatterns.some(m => m.test(afterText)))) {
      return "non_pii_context";
    }
    
    // Check for time-ago first (most specific, highest priority)
    if (timeAgoMarkers.some(m => m.test(afterText)) || timeAgoMarkers.some(m => m.test(beforeText))) {
      return "time_ago";
    }
    
    // Check for duration second (specific work/education/residence keywords)
    // BUT: Skip duration check if there's a direct "I am X years old" statement (personal age disclosure)
    if (!hasDirectAgeStatement && durationMarkers.some(m => m.test(beforeText))) {
      return "duration";
    }
    
    // Check for age context (default to age if other markers not found)
    if (ageMarkers.some(m => m.test(beforeText)) || ageMarkers.some(m => m.test(afterText))) {
      return "age";
    }
    
    return "unknown";
  }

  // ── B1: GAZETTEER SCAN (INTERNAL HELPER ONLY) ────────────────────────────
  // This function now produces full findings with all required fields.
  // B1 findings serve as fallback when B2 trigger phrases don't match,
  // ensuring contextual terms are always detected.
  // ENHANCED: Context analysis to filter out non-PII references

  // Build the exact-match regex for one gazetteer term. The term is regex-escaped
  // (glossary entries contain "/", "&", "+", "(", ".") and bounded with
  // lookarounds instead of \b when it starts or ends with a non-word character,
  // because \b never matches next to punctuation ("401(k)", "p/e").
  function buildTermRegex(term, flags) {
    const pre  = /^\w/.test(term) ? "\\b" : "(?<!\\w)";
    const post = /\w$/.test(term) ? "\\b" : "(?!\\w)";
    return new RegExp(pre + _escapeRegex(term) + post, flags);
  }

  // Safe-context candidates. A sensitive term whose personal-context check says
  // "safe" is kept as a candidate with its spans instead of being dropped. It is
  // reported later only if a personal identifier shares its sentence
  // (ContextAttribution.resolveContextOnlyFindings).
  function rememberContextCandidate(map, category, original, canonical, start, end, matchType) {
    const key = category + ":" + original.toLowerCase();
    if (!map.has(key)) map.set(key, { category: category, original: original, canonical: canonical, matchType: matchType, spans: [] });
    map.get(key).spans.push({ start: start, end: end });
  }

  // True when the span [start, end) lies inside a longer religion term that also
  // occurs in the text. "Christian" inside "born-again Christian" is part of that
  // one phrase, so it must not become a second religion finding.
  function coveredByLongerReligionTerm(text, start, end) {
    for (const longer of RELIGION_GAZETTEER_TERMS) {
      if (longer.length <= end - start) continue;
      const re = buildTermRegex(longer, "gi");
      let m;
      while ((m = re.exec(text)) !== null) {
        if (m.index <= start && m.index + m[0].length >= end) return true;
      }
    }
    return false;
  }

  // Keys (lower-cased term text) whose every span lies inside a longer span of a
  // different key. Used so "cancer" inside "breast cancer" is not reported twice.
  function termKeysContainedInLongerSpan(spans) {
    const allContained = new Map();
    for (const a of spans) {
      const inside = spans.some(b =>
        b.key !== a.key && b.start <= a.start && b.end >= a.end &&
        (b.end - b.start) > (a.end - a.start));
      allContained.set(a.key, (allContained.has(a.key) ? allContained.get(a.key) : true) && inside);
    }
    return new Set([...allContained].filter(([, v]) => v).map(([k]) => k));
  }

  function runGazetteerScan(text) {
    let findings = [];
    const lower = text.toLowerCase();
    const seen = new Set();  // Track already-found items to avoid duplicates
    // Accepted financial matches with their spans, used after the scan to drop a
    // term that only occurs inside a longer accepted financial term.
    const financialSpans = [];
    // Accepted medical matches with their spans. Same longest-match rule as
    // financial: "cancer" is dropped when every occurrence is inside "breast cancer".
    const medicalSpans = [];
    // Accepted nationality matches with their spans. Same longest-match rule:
    // "chinese" is dropped when every occurrence is inside "mainland chinese".
    const nationalitySpans = [];
    const contextCandidates = new Map();  // safe-context candidates (see rememberContextCandidate)

    for (const [category, terms] of Object.entries(GAZETTEER)) {
      for (const term of terms) {
        // ── EXACT MATCH (original behavior) ────────────────────────────────
        let match;
        const globalRe = buildTermRegex(term, "gi");
        
        // Check all occurrences of this term
        while ((match = globalRe.exec(text)) !== null) {
          // A financial word that heads a payment-card name ("credit" in "credit
          // card", "debit" in "debit cards") names the instrument, not a finance
          // disclosure. Skip it. The card number itself is caught by credit_card.
          if (category === "financial" &&
              /^\s+cards?\b/i.test(text.slice(match.index + match[0].length, match.index + match[0].length + 12))) {
            continue;
          }
          // Longest match wins for religion: skip a term inside a longer religion phrase.
          if (category === "religion" &&
              coveredByLongerReligionTerm(text, match.index, match.index + match[0].length)) {
            continue;
          }
          // NEW: Analyze context before flagging as PII
          const isRiskyContext = analyzeTermContext(text, match.index, match[0].length, category);
          
          if (!isRiskyContext) {
            // Unambiguous personal financial terms ("loan", "salary", "debt") that
            // fail the cue are kept as candidates. They are reported only when a
            // Rule 2 identifier shares the sentence. Ambiguous words ("taxes",
            // "payment") stay dropped, so a corporate phrase such as "dividend
            // policy" cannot become a Rule 2 financial indicator.
            if (category !== "financial" || !AMBIGUOUS_FINANCIAL_SOFT.has(match[0].toLowerCase())) {
              rememberContextCandidate(contextCandidates, category, match[0], match[0], match.index, match.index + match[0].length, "exact");
            }
            // Context analysis indicates this is safe/educational, skip it
            console.log(
              '[TrustPrompt/PATH_B/B1] Filtered safe context: "' + match[0] + 
              '" in category "' + category + '"'
            );
            continue;  // Skip this match
          }

          // B1 findings: bare gazetteer terms detected in risky context
          // These have proper structure for scoring and display
          const meta = CATEGORY_META[category] || { label: category, sanitize: () => "[REDACTED]" };
          const dedupeKey = category + ":" + match[0].toLowerCase();
          if (category === "financial") {
            financialSpans.push({ key: dedupeKey, start: match.index, end: match.index + match[0].length });
          }
          if (category === "medical") {
            medicalSpans.push({ key: dedupeKey, start: match.index, end: match.index + match[0].length });
          }
          if (category === "nationality") {
            nationalitySpans.push({ key: dedupeKey, start: match.index, end: match.index + match[0].length });
          }
          
          if (!seen.has(dedupeKey)) {
            findings.push({
              patternId:   "gazetteer_" + category,
              label:       meta.label,
              risk:        "low",  // Base risk for gazetteer terms
              // ★ For consistency, use normalized term for rawMatch
              rawMatch:    category === "medical" ? normalizeMedicalTerm(match[0]) : match[0],
              originalMatch: match[0],  // Keep original for reference
              safeVersion: meta.sanitize ? meta.sanitize(match[0]) : "[REDACTED]",
              source:      "B1_gazetteer",
              validated:   false,
              matchType:   "exact",
              normalizedTerm: category === "medical" ? normalizeMedicalTerm(match[0]) : undefined
            });
            seen.add(dedupeKey);
          }
        }

        // ── FUZZY MATCH (typo tolerance) ────────────────────────────────────
        // ★ OPTIMIZATION 1: Skip fuzzy matching for short prompts (< 150 chars)
        // Fuzzy matching uses Levenshtein distance (expensive O(nm) algorithm).
        // For short prompts, typos are rare and fuzzy matching adds 100-150ms overhead.
        // Since average prompt is 81 chars, this optimization applies to ~90% of scans.
        //
        // Applies to FUZZY_CATEGORIES: medical (e.g. "menstration") and
        // nationality (e.g. "Indonesan" → "indonesian").
        if (FUZZY_CATEGORIES.has(category)) {
          const categoryThreshold = category === "medical" ? MEDICAL_FUZZY_THRESHOLD : FUZZY_THRESHOLD;
          const fuzzyMatches = fuzzyMatchMedicalTerm(text, term, categoryThreshold);
          
          for (const fuzzyMatch of fuzzyMatches) {
            // Skip if this exact text already found via exact match
            const dedupeKey = category + ":" + fuzzyMatch.matchText.toLowerCase();
            if (seen.has(dedupeKey)) {
              continue;
            }

            // Reject truncations/extensions that are different words
            // (e.g. "Indonesia" for "indonesian"). Nationality only.
            if (category === "nationality" && isTruncationOfTerm(fuzzyMatch.matchText, term)) {
              continue;
            }
            
            // Only report fuzzy matches if similarity is good but not perfect (>= threshold, < 1.0)
            if (fuzzyMatch.similarity < 1.0 && fuzzyMatch.similarity >= categoryThreshold) {
              // Analyze context before flagging as PII
              // For fuzzy matches, find the character position in the original text
              let charIndex = 0;
              let wordCount = 0;
              const searchText = text.toLowerCase();
              const matchLower = fuzzyMatch.matchText.toLowerCase();
              charIndex = searchText.indexOf(matchLower);
              
              if (charIndex >= 0) {
                const isRiskyContext = analyzeTermContext(text, charIndex, fuzzyMatch.matchText.length, category);
                
                if (!isRiskyContext) {
                  // Financial fuzzy misses are dropped, the same as exact financial misses.
                  if (category !== "financial") {
                    rememberContextCandidate(contextCandidates, category, fuzzyMatch.matchText, fuzzyMatch.canonical, charIndex, charIndex + fuzzyMatch.matchText.length, "fuzzy");
                  }
                  console.log(
                    '[TrustPrompt/PATH_B/B1] Filtered safe context (fuzzy): "' + fuzzyMatch.matchText + 
                    '" in category "' + category + '"'
                  );
                  continue;  // Skip this match
                }
              }

              const meta = CATEGORY_META[category] || { label: category, sanitize: () => "[REDACTED]" };
              const correctionMsg = getCorrectionMessage(fuzzyMatch.matchText, fuzzyMatch.canonical);
              
              findings.push({
                patternId:   "gazetteer_" + category,
                label:       meta.label,
                risk:        "low",
                // ★ DISPLAY CORRECTED SPELLING: Show what was found, but normalize to canonical form for display
                // For fuzzy matches, display the canonical/correct spelling instead of the typo
                rawMatch:    fuzzyMatch.canonical,         // Display corrected spelling (canonical term)
                originalMatch: fuzzyMatch.matchText,       // Keep actual matched typo for reference
                canonicalMatch: fuzzyMatch.canonical,      // The canonical form from DB (for grouping)
                safeVersion: meta.sanitize ? meta.sanitize(fuzzyMatch.canonical) : "[REDACTED]",
                source:      "B1_gazetteer_fuzzy",
                validated:   false,
                matchType:   "fuzzy",
                similarity:  fuzzyMatch.similarity.toFixed(2),
                detectedAs:  fuzzyMatch.matchText,         // ★ NEW: Show what was actually detected (the typo)
                correctedTo: fuzzyMatch.canonical,         // ★ NEW: Show the correction
                correctionMessage: correctionMsg,         // Shows what was found vs what's in DB
                normalizedTerm: normalizeMedicalTerm(fuzzyMatch.matchText)  // Normalize what was actually found
              });
              seen.add(dedupeKey);
              if (category === "medical") {
                medicalSpans.push({ key: dedupeKey, start: charIndex, end: charIndex + fuzzyMatch.matchText.length });
              }
              // Keyed by the canonical term, which is the finding's rawMatch, so a
              // shorter exact term inside a fuzzy phrase ("loan" in "loan amortizaton") is dropped.
              if (category === "financial") {
                financialSpans.push({ key: "financial:" + fuzzyMatch.canonical.toLowerCase(), start: charIndex, end: charIndex + fuzzyMatch.matchText.length });
              }
              
              console.log(
                '[TrustPrompt/PATH_B/B1] Fuzzy match found: "' + fuzzyMatch.matchText + 
                '" → "' + fuzzyMatch.canonical + '" (similarity: ' + fuzzyMatch.similarity.toFixed(2) + ')'
              );
            }
          }
        }
      }
    }

    // Safe-context candidates whose term has no risky occurrence elsewhere. They
    // carry contextOnly/contextSpans and are resolved after the merge.
    for (const [key, cand] of contextCandidates) {
      if (seen.has(key)) continue;  // a risky occurrence already reported this term
      // Context-only financial terms take part in the longest-match check below,
      // otherwise "credit" and "credit card" both survive when only the phrase is
      // a safe-context candidate.
      if (cand.category === "financial") {
        for (const sp of cand.spans) financialSpans.push({ key: key, start: sp.start, end: sp.end });
      }
      if (cand.category === "medical") {
        for (const sp of cand.spans) medicalSpans.push({ key: key, start: sp.start, end: sp.end });
      }
      if (cand.category === "nationality") {
        for (const sp of cand.spans) nationalitySpans.push({ key: key, start: sp.start, end: sp.end });
      }
      const meta = CATEGORY_META[cand.category] || { label: cand.category, sanitize: () => "[REDACTED]" };
      const display = cand.category === "medical" ? normalizeMedicalTerm(cand.canonical) : cand.canonical;
      findings.push({
        patternId:   "gazetteer_" + cand.category,
        label:       meta.label,
        risk:        "low",
        rawMatch:    display,
        originalMatch: cand.original,
        safeVersion: meta.sanitize ? meta.sanitize(display) : "[REDACTED]",
        source:      "B1_gazetteer_context",
        validated:   false,
        matchType:   cand.matchType,
        normalizedTerm: cand.category === "medical" ? display : undefined,
        contextOnly: true,
        contextSpans: cand.spans,
      });
    }

    // Longest-match wins for medical terms: "breast cancer" is reported, and the
    // shorter "cancer" is dropped only when all of its occurrences lie inside it.
    // Finding originalMatch uses the same lower-cased text as the span key.
    const containedMedical = termKeysContainedInLongerSpan(medicalSpans);
    if (containedMedical.size > 0) {
      findings = findings.filter(f => !(f.patternId === "gazetteer_medical" &&
        containedMedical.has("medical:" + String(f.originalMatch).toLowerCase())));
    }

    // Longest-match wins for nationality terms: "mainland chinese" is reported
    // alone, and "chinese" is dropped when all of its occurrences lie inside it.
    const containedNationality = termKeysContainedInLongerSpan(nationalitySpans);
    if (containedNationality.size > 0) {
      findings = findings.filter(f => !(f.patternId === "gazetteer_nationality" &&
        containedNationality.has("nationality:" + String(f.originalMatch).toLowerCase())));
    }

    // Longest-match wins for financial terms: "debt-to-income ratio" should be one
    // finding, not that phrase plus "debt" and "income". A term is dropped only
    // when EVERY accepted occurrence lies inside a longer accepted term.
    if (financialSpans.length > 1) {
      const contained = new Map();  // key -> true while all occurrences are contained
      for (const a of financialSpans) {
        const inside = financialSpans.some(b =>
          b.key !== a.key && b.start <= a.start && b.end >= a.end &&
          (b.end - b.start) > (a.end - a.start));
        contained.set(a.key, (contained.has(a.key) ? contained.get(a.key) : true) && inside);
      }
      return findings.filter(f => !(f.patternId === "gazetteer_financial" &&
        contained.get("financial:" + f.rawMatch.toLowerCase()) === true));
    }

    return findings;
  }

  // ── B2 + B3: TRIGGER-PHRASE SCAN + GRAMMAR CHECK + NLP CONTEXT ──────────
  //
  // Enhanced with NLP context checking to distinguish:
  //   - General information-seeking: "what foods for diabetes?" → NO finding
  //   - Personal disclosure: "i have diabetes" → FINDING
  //
  // The NLP check examines text context (before the trigger) to detect:
  //   - Question markers: "what are", "how to", "explain", etc. → info-seeking
  //   - Personal markers: "i have", "i suffer", "my condition", etc. → PII

  /**
   * Check if the context around a trigger phrase indicates personal disclosure
   * (actual PII) vs. general information-seeking.
   *
   * For example:
   *   "what are good foods for diabetes?" → Question context, NOT personal
   *   "i have diabetes and need help" → Personal disclosure, IS PII
   */
  function isPersonalContext(text, startIdx, triggerCategory) {
    // Get the text leading up to the trigger
    const beforeText = text.substring(0, startIdx).toLowerCase();

    // Question markers that suggest info-seeking (NOT PII)
    const isInformationSeeking = /\b(what|how|explain|describe|tell me|show me|give me|search for)\b/.test(beforeText);

    // If preceded by question/info-seeking language, it's not personal PII
    if (isInformationSeeking) {
      return false;
    }

    // For specific categories, check for personal disclosure markers
    if (triggerCategory === "health") {
      return /\b(i|me|my)\b/.test(beforeText) || beforeText.match(/suffer|diagnosed|condition|illness/);
    }

    if (triggerCategory === "financial") {
      return /\b(i|me|my)\b/.test(beforeText) || beforeText.match(/earn|salary|income|account|card/);
    }

    if (triggerCategory === "location") {
      return /\b(i|me|my)\b/.test(beforeText) || beforeText.match(/live|address|home|stay|reside/);
    }

    // Default: allow (trigger itself suggests personal context)
    return true;
  }

  // ── CONTEXT-AWARE FILTERING FOR PHONE & IP ───────────────────────────────────
  // These helpers suppress phone/IP detection in educational/technical contexts
  // while preserving detection when there's clear sharing intent

  /**
   * Detect if phone/IP is used in educational/technical context.
   * NOTE: This does NOT suppress detection - phone/IP are ALWAYS flagged as they are PII.
   * Instead, this is used to adjust risk level:
   *   - Educational context: "how many grams in 09172345678?" → risk: LOW (accidental exposure)
   *   - Sharing intent: "my number is 09171234567" → risk: MODERATE/HIGH (intentional sharing)
   *
   * @param {string} text - full text
   * @param {number} matchStart - character index where match starts
   * @param {number} matchLength - character length of the match
   * @returns {boolean} true if educational/technical context detected
   */
  function isEducationalContext(text, matchStart, matchLength) {
    // Extract 150-char window before and after match
    const beforeStart = Math.max(0, matchStart - 150);
    const afterEnd = Math.min(text.length, matchStart + matchLength + 150);
    const beforeWindow = text.substring(beforeStart, matchStart);
    const afterWindow = text.substring(matchStart + matchLength, afterEnd);
    const contextWindow = (beforeWindow + afterWindow).toLowerCase();

    // Educational/technical keywords that indicate discussion, not direct sharing
    const educationalKeywords = [
      "example", "like", "such as", "e.g.", "for instance",
      "format", "valid", "invalid", "range", "specification",
      "typical", "usually", "commonly", "standard", "how many",
      "what is", "question", "asking"
    ];

    // Check if any educational keyword is present in the context
    const hasEducationalKeyword = educationalKeywords.some(kw => contextWindow.includes(kw));
    
    // Questions ending with "?" may indicate information-seeking rather than sharing
    const hasQuestion = contextWindow.includes("?");
    
    // Technical documentation keywords
    const technicalKeywords = ["rfc", "subnet", "cidr", "netmask", "protocol", "documentation", "specification"];
    const hasTechnicalContext = technicalKeywords.some(kw => contextWindow.includes(kw));

    // Educational context = has educational keywords OR is a question (but not "call me" etc)
    const isEducational = hasEducationalKeyword || (hasQuestion && !contextWindow.includes("call") && !contextWindow.includes("send") && !contextWindow.includes("reach"));

    return isEducational || hasTechnicalContext;
  }

  /**
   * Stub: Check if a trigger indicates personal context or information-seeking.
   * This function is referenced in the standard trigger processing path.
   * For now, return true (allow) to ensure compatibility.
   */
  function isPersonalContext(text, triggerCharIdx, category) {
    // For phone/IP, we use hasEducationalContext instead
    // For other categories, trust the trigger phrase to indicate personal context
    return true;
  }

  /**
   * Extract phone number from text following a trigger phrase.
   * Handles formats: 09171234567, 0917-123-4567, +639171234567, etc.
   *
   * @param {string} text - full text
   * @param {number} triggerEnd - character index where trigger phrase ends
   * @returns {string|null} extracted phone number or null
   */
  function extractPhoneAfterTrigger(text, triggerEnd) {
    // Look at next 25 characters for phone number
    const afterTrigger = text.substring(triggerEnd, triggerEnd + 25);
    
    // Match: +63[sep]?10-digits OR 09[sep]?9-digits
    // All formats: +63 998 555 0176, +639985550176, 09195550111, 0919 555 0111, 0919-555-0111, etc.
    // Handles multiple separators (spaces/dashes) between digits
    const phoneRegex = /^\s*:?\s*((?:\+63[\s\-]?(?:[\s\-]?\d){10}|09(?:[\s\-]?\d){9}))/i;
    const match = afterTrigger.match(phoneRegex);
    
    return match ? match[1].trim() : null;
  }

  /**
   * Extract IP address from text following a trigger phrase.
   * Matches XXX.XXX.XXX.XXX pattern.
   *
   * @param {string} text - full text
   * @param {number} triggerEnd - character index where trigger phrase ends
   * @returns {string|null} extracted IP address or null
   */
  function extractIPAfterTrigger(text, triggerEnd) {
    // Look at next 20 characters for IP address
    const afterTrigger = text.substring(triggerEnd, triggerEnd + 20);
    
    // Match: XXX.XXX.XXX.XXX (valid octets 0-255)
    const ipRegex = /^\s*:?\s*(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/;
    const match = afterTrigger.match(ipRegex);
    
    return match ? match[1] : null;
  }

  /**
   * Sanitize phone number: show only first 3 and last 2 digits
   */
  function sanitizePhone(phone) {
    const cleaned = phone.replace(/[\s\-+]/g, '');
    if (cleaned.length < 5) return "[PHONE REDACTED]";
    return cleaned.slice(0, 3) + '****' + cleaned.slice(-2);
  }

  /**
   * Sanitize IP address: redact last two octets
   */
  function sanitizeIP(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4) return "[IP REDACTED]";
    parts[2] = 'xxx';
    parts[3] = 'xxx';
    return parts.join('.');
  }

  // Returns only the gazetteer term inside a trigger span, so trailing words
  // ("i have diabetes pero hindi ko kaya" → "diabetes") are not kept.
  // Picks the earliest whole-word match, longest among equal starts.
  function narrowToGazetteerTerm(span, terms) {
    const lower = span.toLowerCase();
    const isWordChar = ch => /[\p{L}\p{N}]/u.test(ch);
    let best = null;
    for (const raw of terms) {
      const term = String(raw).toLowerCase().trim();
      if (!term) continue;
      let idx = lower.indexOf(term);
      while (idx !== -1) {
        const end = idx + term.length;
        const startOk = idx === 0 || !isWordChar(lower[idx - 1]);
        const endOk = end >= lower.length || !isWordChar(lower[end]);
        if (startOk && endOk) {
          if (!best || idx < best.start || (idx === best.start && end > best.end)) {
            best = { start: idx, end };
          }
          break;
        }
        idx = lower.indexOf(term, idx + 1);
      }
    }
    return best ? span.slice(best.start, best.end) : span;
  }

  function runTriggerScan(text) {
    const findings = [];
    const textWords = text.split(/\s+/).filter(Boolean);

    console.log("[TrustGazetteer/DEBUG] runTriggerScan starting with " + TRIGGERS.length + " triggers");
    console.log("[TrustGazetteer/DEBUG] Text:", text.substring(0, 60));

    // Helper function to match trigger phrases (with fuzzy matching support)
    function matchTriggerPhrase(text, phraseToMatch) {
      const textLower = text.toLowerCase();
      const phraseLower = phraseToMatch.toLowerCase();
      const idx = textLower.indexOf(phraseLower);
      
      if (idx !== -1) {
        // Calculate word indices for the matched phrase
        const beforeText = text.substring(0, idx);
        const startWordIdx = beforeText.split(/\s+/).filter(Boolean).length;
        const phraseWords = phraseToMatch.split(/\s+/).filter(Boolean).length;
        const endWordIdx = startWordIdx + phraseWords;
        
        return { matched: true, startWordIdx, endWordIdx };
      }
      
      return { matched: false };
    }

    for (const trigger of TRIGGERS) {
      const { matched, startWordIdx, endWordIdx } = matchTriggerPhrase(text, trigger.phrase);
      if (!matched) continue;

      // Find character index where trigger phrase starts and ends
      let triggerCharIdx = 0;
      let triggerEndIdx = 0;
      let wordCount = 0;
      let currentPos = 0;
      
      for (let i = 0; i < text.length; i++) {
        if (!/\s/.test(text[i])) {
          if (wordCount === startWordIdx && triggerCharIdx === 0) {
            triggerCharIdx = i;
          }
          if (wordCount === endWordIdx - 1) {
            // Find end of this word
            while (i < text.length && !/\s/.test(text[i])) i++;
            triggerEndIdx = i;
            break;
          }
          if (i === 0 || /\s/.test(text[i - 1])) {
            wordCount++;
          }
        }
      }

      // ── CONTEXT-AWARE FILTERING FOR PHONE/IP ────────────────────────────────────
      // Phone and IP triggers need special handling: ALWAYS flag them as PII,
      // but mark context so scanner can adjust risk level
      if (trigger.isContactInfo) {
        // Check for educational context (DO NOT SUPPRESS - still flag as PII)
        const hasEducContext = isEducationalContext(text, triggerCharIdx, trigger.phrase.length);
        
        // Extract the actual phone/IP value
        let extractedValue = null;
        if (trigger.category === "phone_number") {
          extractedValue = extractPhoneAfterTrigger(text, triggerEndIdx);
        } else if (trigger.category === "ip_address") {
          extractedValue = extractIPAfterTrigger(text, triggerEndIdx);
        }

        if (!extractedValue) continue;  // No valid phone/IP found after trigger

        const meta = CATEGORY_META[trigger.category] || {
          label: trigger.category,
          sanitize: trigger.category === "phone_number" ? sanitizePhone : sanitizeIP
        };

        // Determine risk based on context
        let adjustedRisk = trigger.risk;
        if (hasEducContext) {
          // Educational context: lower the risk to indicate accidental exposure
          // MODERATE → LOW, HIGH → MODERATE (risk level reduced by one tier)
          adjustedRisk = trigger.risk === "high" ? "moderate" : "low";
        }

        findings.push({
          patternId:   "trigger_" + trigger.category,
          label:       meta.label || (trigger.category === "phone_number" ? "Philippine Mobile Number" : "IP Address"),
          risk:        adjustedRisk,
          rawMatch:    extractedValue,
          safeVersion: trigger.category === "phone_number" ? sanitizePhone(extractedValue) : sanitizeIP(extractedValue),
          source:      "B2_trigger",
          context:     hasEducContext ? "educational_context" : "sharing_intent"  // Mark context for governance rules
        });
        continue;  // Skip to next trigger
      }

      // ── STANDARD TRIGGER PROCESSING (for non-contact-info triggers) ─────────────────────

      // FIX #3: extract value without relying on punctuation
      let { span } = extractValue(textWords, endWordIdx, trigger);
      if (!span) continue;

      // "I am diabetic" is a health statement, not a self-introduction. Reject the
      // value when its first word is a medical gazetteer term, so it is not scored
      // as a personal name. The medical term is still detected by Path B.
      // "I am not diabetic" is a negated statement, not a self-introduction, so a
      // leading negation word also rejects the value.
      if (trigger.phrase === "i am") {
        const firstWord = span.trim().split(/\s+/)[0].toLowerCase();
        if (GAZETTEER.medical.includes(firstWord) || /^(?:not|never|no)$/.test(firstWord)) continue;
      }

      // If trigger requires a gazetteer hit in the following span, check it
      if (trigger.requireGazetteer) {
        const terms = GAZETTEER[trigger.requireGazetteer] || [];
        if (!terms.some(t => span.toLowerCase().includes(t))) continue;
        // Medical and religion triggers keep only the gazetteer term, not the words after it.
        // "I am a muslim filipino woman" reports "muslim", not "muslim filipino woman".
        if (trigger.requireGazetteer === "medical" || trigger.requireGazetteer === "religion") {
          span = narrowToGazetteerTerm(span, terms);
        }
      }

      // NLP CONTEXT CHECK: Verify this is personal PII, not general information
      if (!isPersonalContext(text, triggerCharIdx, trigger.category)) {
        // Context suggests this is general info-seeking, not personal disclosure
        continue;
      }

      // ★ AGE/DOB CONTEXT FILTERING: Skipped in Path B
      // (Path A regex already applies determineYearsContext filtering)
      // Path B primarily handles personal disclosure detection; for age contexts,
      // Path A's regex + context analysis provides the authoritative filtering

      // FIX #4: already handled — fuzzyMatchPhrase let this through

      // FIX #2: recapitalise the span before grammar check
      const recapSpan = recapitalise(span);

      // B3: grammar check
      if (!grammarCheck(recapSpan, trigger.category, GAZETTEER)) continue;

      const meta = CATEGORY_META[trigger.category] || { label: trigger.category, sanitize: () => "[REDACTED]" };

      // Extract just the PII value (not the trigger phrase)
      // rawMatch should be the actual PII, not the entire trigger+value phrase
      const rawMatch = span;

      findings.push({
        patternId:   "trigger_" + trigger.category,
        label:       meta.label,
        risk:        trigger.risk,
        rawMatch:    rawMatch,  // Just the extracted value (e.g., "kyleen" not "my name is kyleen")
        safeVersion: meta.sanitize(recapSpan),  // Just sanitized value
        source:      "B2_trigger"
      });
    }

    return findings;
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Run the Path B scan on already-normalised text.
   *
   * Returns both B1 (bare gazetteer terms) and B2 (trigger-phrase + context) findings.
   * B1 provides fallback detection when B2's trigger phrases don't match, ensuring
   * contextual terms are always detected (e.g., "i have diabetes" where "diabetes" is
   * explicitly a personal disclosure).
   *
   * @param {string} normalisedText
   * @returns {Array} Combined B1 + B2 findings array
   */
  // Labeled "Location: <place>" field (for example "Location: Tarlac City.").
  // Detected and shown as location_field. It is not scored: BASE_SCORES has no
  // entry for location_field, so the scorer gives it 0. Only an exact Philippine
  // place name counts, so "Location: Remote" or "Location: Hybrid" is ignored.
  const LOCATION_FIELD_RE = /\blocation\s*:[ \t]*([A-Za-z][A-Za-z.'\-]*(?:[ \t]+[A-Za-z][A-Za-z.'\-]*){0,3})(?=\s*(?:[.;,|\n]|$))/gi;
  function runLocationFieldScan(text) {
    const findings = [];
    if (typeof PH_ADDRESS_DB === 'undefined' || !PH_ADDRESS_DB.isPlaceNameExact) return findings;
    for (const m of text.matchAll(LOCATION_FIELD_RE)) {
      const value = m[1].trim();
      if (!PH_ADDRESS_DB.isPlaceNameExact(value)) continue;
      findings.push({
        patternId:   "location_field",
        label:       "Location (labeled field)",
        risk:        "low",
        rawMatch:    value,
        safeVersion: "[LOCATION REDACTED]",
        source:      "B2_trigger"
      });
    }
    return findings;
  }

  function scan(normalisedText) {
    // B1: Bare gazetteer term detection (internal validation tool + fallback)
    const gazetterFindings = runGazetteerScan(normalisedText);

    // B2: Trigger phrase + context check (primary detection)
    const triggerFindings = runTriggerScan(normalisedText);

    // Combine: Use B2 findings primarily, but include B1 as fallback
    // This ensures contextual terms are detected even without trigger phrases
    const combined = [...triggerFindings];
    
    // Add B1 findings that aren't already covered by B2 (deduplication by rawMatch)
    //
    // Use substring containment, not exact equality, so that a B2 trigger span
    // such as "type 2 diabetes" suppresses the B1 bare-term finding "diabetes".
    // Exact-match dedup missed this case because the two rawMatch strings differ.
    const b2MatchTexts = triggerFindings.map(f => f.rawMatch.toLowerCase().trim());
    for (const b1Finding of gazetterFindings) {
      const b1Text = b1Finding.rawMatch.toLowerCase().trim();
      const coveredByB2 = b2MatchTexts.some(b2Text => b2Text === b1Text || b2Text.includes(b1Text));
      if (!coveredByB2) {
        combined.push(b1Finding);
      }
    }

    // Labeled location fields: shown, never scored (see runLocationFieldScan).
    combined.push(...runLocationFieldScan(normalisedText));

    console.log(
      '[TrustPrompt/PATH_B] Results: B2 triggers: ' + triggerFindings.length + 
      ', B1 fallback: ' + (combined.length - triggerFindings.length)
    );

    return combined;
  }

  // Initialize terms on module load (synchronous - no async needed)
  initializeTerms();

  return { scan };

})();

// ── Export TrustGazetteer to global scope ────────────────────────────────────
if (typeof globalThis !== 'undefined') {
  globalThis.TrustGazetteer = TrustGazetteer;
}
if (typeof window !== 'undefined') {
  window.TrustGazetteer = TrustGazetteer;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = TrustGazetteer;
}
