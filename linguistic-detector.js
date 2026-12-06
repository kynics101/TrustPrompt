// linguistic-detector.js — PATH C: Linguistic-based PII detection using compromise.js
//
// This module uses NLP (tokenization, POS tagging, NER) to detect broad PII
// categories that are too variable for regex or gazetteer approaches:
//   - Person names (PERSON entities)
//   - Job titles / roles (JOB entities + POS heuristics)
//   - Organization names (ORG entities)
//
// The detector runs on the linguistic-normalized text view (textNLP) and returns
// findings with the same structure as PATH A/B findings for seamless integration
// into the scanner pipeline.
//
// Graceful degradation: If compromise.js is unavailable, returns empty findings
// without error, allowing scanner to continue with PATH A/B results only.

/* global window, OCCUPATIONS_DATA, ORGANIZATIONS_DATA, NAMES_DATA, PH_ADDRESS_DB, TrustIdentityTerms */

// KNOWN LIMITATIONS (intentional, documented):
// 1. Lowercase names: names written entirely in lowercase (e.g. after "cousin" or "brother" in casual text)
//    are not detected because all name regexes require [A-Z] as the first character.
//    normalizePath_C sentence-cases fully-lowercase prompts but not mixed-case ones.
// 2. ALL-CAPS names: capsGuard in normalizePath_C sentence-cases ALL-CAPS prompts, which produces
//    "Ricardo antonio bautista" — only the first word is capitalized, so multi-word names are split.
// 3. Trade words inside names: names like "Mason Carpenter" contain tokens that are also job-title words.
//    The detector may emit the trade word as a spurious extra finding or miss the name-vs-job ambiguity.
// 4. Departments without a dedicated tag: there is no nlp_department patternId. Departments are only
//    detected as nlp_organization when present in ORGANIZATIONS_DATA or matched by the structural pass.
//    Informal department names absent from both sources are not detected.
// 5. JOB-TITLE TYPO TOLERANCE (Group 6, D11): fuzzy (edit-distance-1) matching of job titles applies
//    ONLY to dictionary titles of 9 or more letters (FUZZY_JOB_MIN_TITLE_LEN), and only when the first
//    AND last letter of the text and of the title are equal. Shorter titles (e.g. teacher, plumber,
//    mechanic) match only when spelled correctly (exact dictionary match is unaffected at every length).
//    Reason: shorter titles are one letter away from many ordinary words (schedule/scheduler,
//    service/servicer, master/caster, sister/sifter). Cost: a typo in the first or last letter of any
//    title is never recovered. Measured: 14,691 ordinary words -> 831 fuzzy hits before, 3 after (all 3 are
//    genuine misspellings).
// 6. POSSESSIVE JOB WORDS: "my printer", "my boss", "my phone charger" are tagged as job titles because
//    a possessive trigger plus an exact dictionary noun is indistinguishable (structurally) from
//    "my nurse". No structural rule separates them without removing true positives; left as a limitation.

const TrustLinguisticDetector = (() => {

  // ── Module initialization ──────────────────────────────────────────────────
  // Check if compromise.js is available in global scope
  const COMPROMISE_AVAILABLE = typeof window !== 'undefined' && window.nlp !== undefined;

  // ── Constants & heuristic data ─────────────────────────────────────────────

  // ── Group 8: common-names dictionary (terms-names.js), used ONLY as an anchor ("this word is plausibly a person's name") ──────────
  // Two Sets built once at load time; every lookup is one Set.has() (lowercase, accents stripped). If terms-names.js is not loaded
  // (NAMES_DICT_AVAILABLE false) every check below behaves as before the dictionary existed.
  const NAMES_FIRST = new Set(), NAMES_SURNAMES = new Set();
  let NAMES_DICT_AVAILABLE = false;
  try {
    if (typeof NAMES_DATA !== 'undefined' && NAMES_DATA && Array.isArray(NAMES_DATA.firstNames) && Array.isArray(NAMES_DATA.surnames)) {
      NAMES_DATA.firstNames.forEach(n => NAMES_FIRST.add(n));
      NAMES_DATA.surnames.forEach(n => NAMES_SURNAMES.add(n));
      NAMES_DICT_AVAILABLE = NAMES_FIRST.size > 0;
    }
  } catch (_) { /* optional data */ }
  // optional extra list (terms-names-extra.js: aggregate frequency lists of given names and surnames); same use, same Sets
  try {
    if (typeof NAMES_EXTRA_DATA !== 'undefined' && NAMES_EXTRA_DATA && Array.isArray(NAMES_EXTRA_DATA.firstNames) && Array.isArray(NAMES_EXTRA_DATA.surnames)) {
      NAMES_EXTRA_DATA.firstNames.forEach(n => NAMES_FIRST.add(n));
      NAMES_EXTRA_DATA.surnames.forEach(n => NAMES_SURNAMES.add(n));
      NAMES_DICT_AVAILABLE = NAMES_FIRST.size > 0;
    }
  } catch (_) { /* optional data */ }
  function isKnownNameWord(word) {
    if (!NAMES_DICT_AVAILABLE || !word) return false;
    const k = word.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    return NAMES_FIRST.has(k) || NAMES_SURNAMES.has(k);
  }

  function isKnownGivenName(word) {
    if (!NAMES_DICT_AVAILABLE || !word) return false;
    return NAMES_FIRST.has(word.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''));
  }

  // Group 4c: placeholders only. A common first name ("John", "Mary") no longer disqualifies a name: "John Reyes" is a real name.
  // Only these placeholder words (as the first word) and these complete placeholder names are filtered.
  const COMMON_FIRST_NAMES = new Set(['example', 'user', 'test', 'demo', 'sample', 'admin', 'root']);
  const PLACEHOLDER_FULL_NAMES = new Set(['john doe', 'jane doe', 'john smith', 'jane smith']);

  // Non-name words that get capitalized but are not names
  // These are typically adjectives, nouns, or descriptors that should not be treated as person names
  const NON_NAME_WORDS = new Set([
    // ★ CRITICAL: Possessive pronouns and determiners — MUST NEVER be treated as first name
    // These always precede nouns/descriptors, never person names
    'my', 'your', 'his', 'her', 'its', 'our', 'their',
    'mine', 'yours', 'theirs',
    'a', 'an', 'the', 'this', 'that', 'these', 'those',

    // ★ Prepositions / conjunctions that get capitalized at sentence start
    // (e.g. "In Davao, we...", "On Monday", "At the office") — never names.
    'in', 'on', 'at', 'of', 'to', 'for', 'with', 'from', 'by', 'as',
    'and', 'or', 'but', 'nor', 'so', 'if', 'is', 'are', 'was', 'were',

    // ★ Sentence-initial question words, pronouns, modals and fillers. These are
    // capitalised at the start of a sentence ("What is...", "Will other systems...",
    // "Please explain...") and were being reported as person names.
    'what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how',
    // ("will" and "may" are intentionally omitted: they are also real first names)
    'would', 'can', 'could', 'should', 'shall', 'might', 'must',
    'do', 'does', 'did', 'have', 'has', 'had', 'am', 'be', 'been',
    'i', 'me', 'we', 'us', 'you', 'he', 'she', 'it', 'they', 'them', 'him',
    'please', 'thanks', 'thank', 'hello', 'hi', 'hey', 'ok', 'okay', 'yes', 'no',
    'also', 'just', 'only', 'not', 'some', 'any', 'all', 'each', 'every', 'other',
    'another', 'such', 'both', 'either', 'neither', 'many', 'much', 'more', 'most',
    'because', 'since', 'while', 'although', 'though', 'unless', 'until', 'whether',
    'about', 'into', 'over', 'under', 'than', 'then', 'else',
    'explain', 'describe', 'write', 'create', 'make', 'help', 'tell', 'show',
    'give', 'list', 'summarize', 'translate', 'draft', 'generate', 'fix', 'check',
    
    // ★ EXPANDED: Added common verbs, participles, and discourse markers causing false positives
    
    // Adjectives (descriptive) — ★ CRITICAL: Includes adjectives that commonly appear before nouns
    'heavy', 'light', 'small', 'large', 'big', 'little', 'new', 'old', 'young', 'ancient',
    'fast', 'slow', 'quick', 'rapid', 'bright', 'dark', 'long', 'short', 'tall', 'wide',
    'hot', 'cold', 'warm', 'cool', 'thick', 'thin', 'strong', 'weak', 'tight', 'loose',
    'good', 'bad', 'better', 'worse', 'best', 'worst', 'nice', 'ugly', 'pretty', 'beautiful',
    'smart', 'dumb', 'clever', 'silly', 'funny', 'serious', 'happy', 'sad', 'angry', 'calm',
    'famous', 'unknown', 'unique', 'common', 'special', 'normal', 'rare', 'modern', 'current',
    'genuine', 'optimal', 'sufficient', 'adequate', 'true', 'false', 'real', 'virtual', 'late',
    'early', 'late', 'initial', 'final', 'social', 'economic', 'political', 'cultural',
    
    // ★ NEW: Discourse markers & connectors (prevent "According to X" → X being flagged as name)
    'according', 'regarding', 'concerning', 'considering', 'given', 'speaking', 'talking',
    'based', 'depending', 'following', 'contrary', 'unlike', 'similar', 'compared',
    'relative', 'relevant', 'adjacent', 'opposite', 'however', 'therefore',
    'moreover', 'furthermore', 'nevertheless', 'meanwhile', 'likewise', 'hence', 'thus',
    
    // ★ CRITICAL FIX: Present participles/gerunds (avoid "Experiencing X" → X being flagged as name)
    // These are verb-participles ending in -ing that commonly appear before nouns
    'experiencing', 'reporting', 'stating', 'saying', 'telling', 'asking', 'calling',
    'including', 'excluding', 'considering', 'regarding', 'concerning', 'involving',
    'creating', 'making', 'taking', 'giving', 'getting', 'showing', 'finding', 'leaving',
    'using', 'providing', 'containing', 'requiring', 'adding', 'offering', 'having',
    'going', 'running', 'walking', 'talking', 'working', 'helping', 'doing', 'being',
    'understanding', 'managing', 'handling', 'processing', 'recognizing', 'bringing',
    'developing', 'improving', 'establishing', 'changing', 'building', 'planning',
    
    // ★ CRITICAL: Additional -ing forms for better coverage
    'existing', 'existing', 'pending', 'rising', 'falling', 'growing', 'declining',
    'increasing', 'decreasing', 'maintaining', 'controlling', 'monitoring', 'tracking',
    'measuring', 'assessing', 'evaluating', 'analyzing', 'designing', 'engineering',

    // ★ Common gerunds that appear after self-intro anchors ("I am applying", "I am looking",
    // "I'm trying", etc.). These must be in the static list so the ok2 guard in
    // extractLowercaseSelfIntros rejects them without depending on Compromise tags.
    'applying', 'looking', 'trying', 'hoping', 'wanting', 'waiting', 'entering',
    'starting', 'finishing', 'joining', 'leaving', 'returning', 'traveling',
    'visiting', 'attending', 'seeking', 'requesting', 'submitting', 'preparing',
    'studying', 'teaching', 'learning', 'reading', 'writing', 'thinking', 'asking',
    'speaking', 'listening', 'watching', 'playing', 'eating', 'drinking', 'sleeping',
    'sending', 'receiving', 'checking', 'verifying', 'filling', 'signing', 'paying',
    
    // ★ NEW: Common verbs in past tense (avoid "Worked X", "Lived Y" → X, Y as names)
    'worked', 'lived', 'played', 'called', 'named', 'heard', 'seen', 'found', 'left',
    'made', 'went', 'came', 'said', 'gave', 'got', 'took', 'put', 'sent', 'showed',
    'reported', 'stated', 'told', 'asked', 'gave', 'helped', 'helped', 'offered',
    
    // Temporal/Spatial
    'future', 'past', 'present', 'today', 'tomorrow', 'yesterday', 'now', 'then', 'here', 'there',
    'above', 'below', 'inside', 'outside', 'before', 'after', 'during', 'between', 'through',
    'morning', 'afternoon', 'evening', 'night', 'day', 'week', 'month', 'year', 'time', 'hour',
    // Plural forms: "Mornings are impossible" was reported as a person name
    'mornings', 'afternoons', 'evenings', 'nights', 'days', 'weeks', 'months', 'years', 'hours',
    
    // Abstract nouns & common concepts
    'number', 'thing', 'stuff', 'world', 'place', 'way', 'reason', 'cause', 'result', 'effect',
    'start', 'end', 'beginning', 'middle', 'center', 'point', 'line', 'space', 'system', 'process',
    'issue', 'problem', 'challenge', 'situation', 'context', 'scenario', 'topic', 'subject',
    'information', 'knowledge', 'data', 'content', 'document', 'file', 'record',
    
    // ★ CRITICAL: Personal attribute words - NOT person names (e.g., "My birthday", "Your address", "His email")
    // These should be filtered when paired with possessive pronouns
    'birthday', 'age', 'email', 'phone', 'address', 'job', 'title', 'company', 'department', 
    'ssn', 'password', 'pin', 'account', 'license', 'gender', 'sex', 'height', 'weight', 
    'color', 'eyes', 'hair', 'health', 'condition', 'salary', 'income', 'location', 'country', 
    'city', 'state', 'zip', 'religion', 'belief', 'nationality', 'status', 'relationship', 
    'spouse', 'parent', 'child', 'sibling', 'emergency', 'contact', 'reference', 'description', 
    'notes', 'comments', 'details', 'preference', 'hobby', 'interest', 'experience', 'qualification'
  ]);

  // ★ Place / country names that compromise.js and the capitalized-word
  // heuristics sometimes mis-tag as person names (e.g. "Saudi Arabia", "Japan").
  // A location is not a person name — reject these candidates. Stored lowercase;
  // multi-word entries are matched against the full candidate, single words
  // against each token. (PH places are handled separately as location data.)
  const PLACE_NAME_WORDS = new Set([
    'saudi', 'arabia', 'saudi arabia', 'qatar', 'kuwait', 'bahrain', 'oman',
    'dubai', 'abu dhabi', 'emirates', 'uae', 'japan', 'korea', 'china', 'taiwan',
    'hong kong', 'singapore', 'malaysia', 'indonesia', 'thailand', 'vietnam',
    'india', 'pakistan', 'canada', 'america', 'australia', 'england', 'britain',
    'germany', 'france', 'spain', 'italy', 'russia', 'brazil', 'mexico',
    'manila', 'cebu', 'davao', 'luzon', 'visayas', 'mindanao'
  ]);

  function looksLikePlaceName(candidate) {
    if (!candidate) return false;
    const lower = candidate.toLowerCase().trim();
    if (PLACE_NAME_WORDS.has(lower)) return true;
    return lower.split(/\s+/).some(w => PLACE_NAME_WORDS.has(w));
  }

  /**
   * Proper-noun evidence for a single capitalized word in subject position.
   * Capitalization at the start of a sentence is not evidence of a name:
   * "Mornings are impossible" is a plural common noun.
   *
   * Uses compromise.js (bundled as lib/compromise.min.js). Compromise tags a word
   * it knows from its lexicon with specific tags ("Mornings": Plural, "Freelancer":
   * Actor). For a word it does not know, it only guesses Noun/Singular, and that
   * includes most real names ("Kyleen", "Balais"). So a word is rejected only when
   * compromise knows it as a common word and it is not tagged ProperNoun.
   * When compromise is not loaded the check cannot run, so it passes and the
   * caller keeps its previous behavior.
   * @param {string} word
   * @returns {boolean}
   * @private
   */
  function hasProperNounEvidence(word) {
    if (!COMPROMISE_AVAILABLE || !word) return true;
    try {
      const term = window.nlp(word).json()[0]?.terms?.[0];
      const tags = new Set(term?.tags || []);
      if (tags.has('ProperNoun')) return true;
      // Only the default guess (Noun, Singular): compromise does not know the word.
      return [...tags].every(tag => tag === 'Noun' || tag === 'Singular');
    } catch (error) {
      console.debug('[TrustPrompt/PATH_C] POS check failed:', error.message);
      return true;
    }
  }

  // Common job titles used for optional filtering
  const COMMON_JOB_TITLES = new Set([
    'manager', 'engineer', 'developer', 'analyst', 'designer', 'director',
    'coordinator', 'specialist', 'consultant', 'assistant', 'associate',
    'person', 'people', 'employee', 'staff', 'worker'
  ]);

  // ★ JAVASCRIPT-FIRST APPROACH: Terms loaded directly from JS modules
  // No async loading needed — data is available synchronously from OCCUPATIONS_DATA and ORGANIZATIONS_DATA
  let EXTENSIVE_JOB_TITLES = new Set();
  let EXTENSIVE_JOB_TITLES_ARRAY = [];  // For length-sorted matching
  let JOB_EXTRA_TITLES = new Set();     // Group 17: the titles added by category (see terms-occupations.js)
  let EXTENSIVE_ORGANIZATIONS = new Set();
  let EXTENSIVE_ORGANIZATIONS_ARRAY = [];  // For length-sorted matching
  let ORG_KEYWORDS_INDEX = new Map();  // Keyword → org names mapping

  /**
   * Initialize EXTENSIVE_JOB_TITLES from OCCUPATIONS_DATA JavaScript array
   * Called on module load to populate the complete job titles set
   * Sorts by length (longest first) for optimal matching
   * @private
   */
  function initializeExtensiveJobTitles() {
    try {
      console.log('[TrustLinguisticDetector] Initializing job titles from OCCUPATIONS_DATA...');
      
      // Check if OCCUPATIONS_DATA is available from terms-occupations.js
      if (typeof OCCUPATIONS_DATA === 'undefined' || !Array.isArray(OCCUPATIONS_DATA)) {
        throw new Error('OCCUPATIONS_DATA not available - ensure terms-occupations.js is loaded first');
      }
      
      // Convert to lowercase and create set
      const titles = OCCUPATIONS_DATA
        .map(title => title.toLowerCase())
        .filter(title => title && title.length > 0);
      // Round 5 (items 3 and 7): titles that the data file does not have
      for (const extra of ['merchandiser', 'it staff']) if (!titles.includes(extra)) titles.push(extra);

      console.log(`[TrustLinguisticDetector] Loaded ${titles.length} job titles from OCCUPATIONS_DATA`);
      
      // Populate the Set with unique titles
      EXTENSIVE_JOB_TITLES = new Set(titles);
      // Group 17: titles added by category (terms-occupations.js, OCCUPATIONS_EXTRA_ADDED); a generic sentence never accepts them
      JOB_EXTRA_TITLES = new Set((typeof OCCUPATIONS_EXTRA_ADDED !== 'undefined' && Array.isArray(OCCUPATIONS_EXTRA_ADDED) ? OCCUPATIONS_EXTRA_ADDED : [])
        .map(t => t.toLowerCase()));

      // Sort by length (longest first) for fuzzy matching and multi-word matching
      EXTENSIVE_JOB_TITLES_ARRAY = Array.from(titles).sort((a, b) => b.length - a.length);
      
      console.log(`[TrustLinguisticDetector] ✅ Successfully loaded ${EXTENSIVE_JOB_TITLES.size} job titles`);
      console.log(`[TrustLinguisticDetector] First 5 titles: ${EXTENSIVE_JOB_TITLES_ARRAY.slice(0, 5).join(', ')}`);
      console.log(`[TrustLinguisticDetector] Contains 'gynecologist': ${EXTENSIVE_JOB_TITLES.has('gynecologist')}`);
      return true;
    } catch (error) {
      console.error('[TrustLinguisticDetector] ❌ Failed to load job titles:', error);
      console.error('[TrustLinguisticDetector] Error message:', error.message);
      console.warn('[TrustLinguisticDetector] Falling back to basic COMMON_JOB_TITLES only');
      // Graceful degradation: fall back to common titles if JS data unavailable
      EXTENSIVE_JOB_TITLES = new Set(COMMON_JOB_TITLES);
      EXTENSIVE_JOB_TITLES_ARRAY = Array.from(COMMON_JOB_TITLES);
      return false;
    }
  }

  /**
   * Initialize EXTENSIVE_ORGANIZATIONS from ORGANIZATIONS_DATA JavaScript array
   * Builds indexes for efficient multi-pass matching
   * @private
   */
  function initializeExtensiveOrganizations() {
    try {
      console.log('[TrustLinguisticDetector] Initializing organizations from ORGANIZATIONS_DATA...');
      
      // Check if ORGANIZATIONS_DATA is available from terms-organizations.js
      if (typeof ORGANIZATIONS_DATA === 'undefined' || !Array.isArray(ORGANIZATIONS_DATA)) {
        throw new Error('ORGANIZATIONS_DATA not available - ensure terms-organizations.js is loaded first');
      }
      
      // Convert to lowercase, handle quoted values, and filter
      const orgs = ORGANIZATIONS_DATA
        .map(org => {
          const trimmed = org.trim();
          // Handle quoted values (e.g., "Abad Outsourcing Co., Ltd.")
          if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
            return trimmed.slice(1, -1).trim();
          }
          return trimmed;
        })
        .filter(org => org && org.length > 2);
      
      console.log(`[TrustLinguisticDetector] Loaded ${orgs.length} organizations from ORGANIZATIONS_DATA`);
      
      // Populate Sets and arrays
      EXTENSIVE_ORGANIZATIONS = new Set(orgs.map(o => o.toLowerCase()));
      EXTENSIVE_ORGANIZATIONS_ARRAY = Array.from(orgs).sort((a, b) => b.length - a.length);
      
      // Build keyword index for component matching
      for (const org of EXTENSIVE_ORGANIZATIONS_ARRAY) {
        const keywords = org.toLowerCase().split(/\s+/).filter(w => w.length > 3);
        for (const keyword of keywords) {
          if (!ORG_KEYWORDS_INDEX.has(keyword)) {
            ORG_KEYWORDS_INDEX.set(keyword, []);
          }
          ORG_KEYWORDS_INDEX.get(keyword).push(org);
        }
      }
      
      console.log(`[TrustLinguisticDetector] ✅ Successfully loaded ${EXTENSIVE_ORGANIZATIONS.size} organizations`);
      console.log(`[TrustLinguisticDetector] First 5 organizations: ${EXTENSIVE_ORGANIZATIONS_ARRAY.slice(0, 5).join(', ')}`);
      console.log(`[TrustLinguisticDetector] Contains 'accenture': ${EXTENSIVE_ORGANIZATIONS.has('accenture')}`);
      return true;
    } catch (error) {
      console.error('[TrustLinguisticDetector] ❌ Failed to load organizations:', error);
      console.error('[TrustLinguisticDetector] Error message:', error.message);
      EXTENSIVE_ORGANIZATIONS = new Set();
      EXTENSIVE_ORGANIZATIONS_ARRAY = [];
      ORG_KEYWORDS_INDEX = new Map();
      return false;
    }
  }

  // ──────────────────────────────────────────────────────────────────────────────
  // CSV-FIRST UTILITY FUNCTIONS
  // ──────────────────────────────────────────────────────────────────────────────

  /**
   * Levenshtein distance between two strings
   * Measures edit distance (insertions, deletions, substitutions)
   * Used for fuzzy matching with typo tolerance
   * @private
   */
  function levenshteinDistance(str1, str2) {
    const track = Array(str2.length + 1).fill(null).map(() => Array(str1.length + 1).fill(0));
    
    for (let i = 0; i <= str1.length; i += 1) {
      track[0][i] = i;
    }
    for (let j = 0; j <= str2.length; j += 1) {
      track[j][0] = j;
    }
    
    for (let j = 1; j <= str2.length; j += 1) {
      for (let i = 1; i <= str1.length; i += 1) {
        const indicator = str1[i - 1] === str2[j - 1] ? 0 : 1;
        track[j][i] = Math.min(
          track[j][i - 1] + 1,
          track[j - 1][i] + 1,
          track[j - 1][i - 1] + indicator
        );
      }
    }
    
    return track[str2.length][str1.length];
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

  /**
   * Fuzzy find matches in text with Levenshtein distance tolerance
   * Handles typos, missing words, word order changes
   * 
   * ★ ENHANCED: Now rejects prefix/suffix variations before applying Levenshtein
   * This prevents "tuberculosis" from matching "epituberculosis"
   * 
   * @param {string} text - Text to search in
   * @param {string} pattern - Pattern to find
   * @param {number} maxDistance - Max edit distance to tolerate (default: 2)
   * @returns {Array} array of matched strings
   * @private
   */
  // Group 9 (speed, O2/O3): fuzzyFind is called once per dictionary entry (about 39,000 times per scan) with the SAME text. The lower-cased
  // word list and the window strings (and their lengths) for each window size depend only on the text, so they are built once per text
  // and reused; the cheap length test now runs before isPrefixSuffixVariation. isPrefixSuffixVariation is a pure function, and both tests
  // only skip a window, so the set and the ORDER of the returned matches are exactly what the original loop produced.
  // Group 9 (speed, O4): bounded edit distance. fuzzyFind only needs to know whether levenshteinDistance(a, b) <= d. This computes exactly
  // that with the standard banded dynamic programme (only cells with |i - j| <= d can lie on a path of cost <= d), on two reused
  // Int32Arrays and with an early exit as soon as every cell of a row exceeds d. Same comparison of UTF-16 code units as levenshteinDistance.
  let _lvPrev = new Int32Array(256), _lvCurr = new Int32Array(256);
  function levenshteinWithin(a, b, d) {
    const n = a.length, m = b.length;
    if (n - m > d || m - n > d) return false;
    if (n === 0) return m <= d;
    if (m === 0) return n <= d;
    if (m + 1 > _lvPrev.length) { _lvPrev = new Int32Array(m + 1); _lvCurr = new Int32Array(m + 1); }
    const INF = d + 1;
    let prev = _lvPrev, curr = _lvCurr;
    for (let j = 0; j <= m; j++) prev[j] = j <= d ? j : INF;
    for (let i = 1; i <= n; i++) {
      const jlo = i - d > 1 ? i - d : 1, jhi = i + d < m ? i + d : m;
      curr[jlo - 1] = jlo === 1 ? (i <= d ? i : INF) : INF;
      if (jhi < m) curr[jhi + 1] = INF;
      const ac = a.charCodeAt(i - 1);
      let rowMin = INF;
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
      if (rowMin > d) return false;
      const t = prev; prev = curr; curr = t;
    }
    return prev[m] <= d;
  }

  // O6: per-pattern data (lower-cased form and word count) computed once instead of on each of the ~39,000 calls per scan
  const _fzPat = new Map();
  function fuzzyPattern(pattern) {
    let p = _fzPat.get(pattern);
    if (!p) { const lower = pattern.toLowerCase(); p = { lower, k: lower.split(/\s+/).filter(w => w.length > 0).length }; _fzPat.set(pattern, p); }
    return p;
  }

  let _fzText = null, _fzWords = null, _fzByK = null;
  function fuzzyWindows(text, k) {
    if (_fzText !== text) {
      _fzText = text;
      _fzWords = text.toLowerCase().split(/[\s,;.!?'"\-()]+/).filter(w => w.length > 0);
      _fzByK = new Map();
    }
    let w = _fzByK.get(k);
    if (!w) {
      const n = Math.max(0, _fzWords.length - k + 1), phrases = new Array(n), lens = new Int32Array(n);
      for (let i = 0; i < n; i++) { const p = _fzWords.slice(i, i + k).join(' '); phrases[i] = p; lens[i] = p.length; }
      w = { phrases, lens };
      _fzByK.set(k, w);
    }
    return w;
  }

  // firstLast (O5, optional): the caller will discard every match whose first or last character differs from the pattern's, so such windows
  // are skipped here before any distance is computed. Same returned set and order as the caller's own check applied afterwards.
  function fuzzyFind(text, pattern, maxDistance = 2, firstLast = false) {
    const { lower: patLower, k } = fuzzyPattern(pattern);

    if (k === 0) return [];

    const matches = [];
    const { phrases, lens } = fuzzyWindows(text, k);
    const plen = pattern.length;
    const pFirst = patLower.charCodeAt(0), pLast = patLower.charCodeAt(patLower.length - 1);

    // Slide window over text words and compute distance
    for (let i = 0; i < phrases.length; i++) {
      // Length lower-bound pre-check: edit distance can never be smaller than
      // the difference in lengths (levenshtein(a,b) >= |len(a)-len(b)|), so a
      // window whose length differs from the pattern by more than maxDistance
      // can never satisfy distance <= maxDistance. Skip the DP for those pairs.
      if (Math.abs(lens[i] - plen) > maxDistance) {
        continue;
      }
      const textPhrase = phrases[i];
      if (firstLast && (textPhrase.charCodeAt(0) !== pFirst || textPhrase.charCodeAt(textPhrase.length - 1) !== pLast)) continue;

      // ★ NEW: Reject prefix/suffix variations before calculating distance
      if (isPrefixSuffixVariation(textPhrase, patLower, 20)) {
        continue;  // Skip this potential match
      }

      if (levenshteinWithin(textPhrase, patLower, maxDistance)) {
        matches.push(textPhrase);
      }
    }

    return matches;
  }

  // Group 10: NARROWED fuzzy matching for ORGANIZATIONS (job-title fuzzy matching is unchanged). Edit distance 2 over a whole short window let
  // ordinary English phrases match short brand names ("make it" ~ "Move It", "best way" ~ "Best Buy", "the philippines" ~ "TTEC Philippines",
  // "a university" ~ "AMA University", "to store" ~ "SM Store"), while the matches that are real typos are a single slip inside one long word
  // ("universty of the philippines", "philippine general hospitl"). A fuzzy organization match is now accepted only when:
  //   - the dictionary entry has at least 2 words and at least 10 characters;
  //   - the text window has the same number of words as the entry and exactly ONE word differs (all other words are identical);
  //   - the differing word has at least 6 letters in both forms and differs by one insertion, deletion, substitution or adjacent transposition.
  // Everything this accepts was also accepted by the old rule; it only removes matches. Exact matches (PASS 1) are not affected.
  const FUZZY_ORG_MIN_ENTRY_CHARS = 10, FUZZY_ORG_MIN_WORD_LEN = 6;
  function fuzzyOrgEntryEligible(org) { return org.length >= FUZZY_ORG_MIN_ENTRY_CHARS && /\S\s+\S/.test(org); }
  function narrowFuzzyOrgMatch(match, org) {
    const ow = org.toLowerCase().split(/\s+/).filter(Boolean), mw = match.split(' ');
    if (ow.length < 2 || ow.length !== mw.length) return false;
    let diff = 0, x = '', y = '';
    for (let i = 0; i < ow.length; i++) if (ow[i] !== mw[i]) { diff++; x = ow[i]; y = mw[i]; }
    if (diff !== 1) return false;
    if (x.length < FUZZY_ORG_MIN_WORD_LEN || y.length < FUZZY_ORG_MIN_WORD_LEN) return false;
    if (levenshteinWithin(x, y, 1)) return true;
    if (x.length === y.length) {   // adjacent transposition ("mircosoft")
      let i = 0; while (i < x.length && x[i] === y[i]) i++;
      if (i + 1 < x.length && x[i] === y[i + 1] && x[i + 1] === y[i] && x.slice(i + 2) === y.slice(i + 2)) return true;
    }
    return false;
  }

  /**
   * Escape special regex characters
   * @private
   */
  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Group 9 (speed, O1): exact-match prefilter for PASS 1 of the organization and job-title dictionaries. A case-insensitive
  // (non-Unicode) RegExp built from an ASCII-only pattern can match only where the text contains the same letters in some case: a
  // non-ASCII text character never canonicalises to an ASCII letter, and toLowerCase() leaves ASCII characters where they are. So
  // `textLower.indexOf(patternLower) === -1` proves "the RegExp cannot match" and the RegExp need not be built. A pattern with any
  // non-ASCII character is NOT prefiltered and always goes through the original RegExp.
  const _ASCII_ONLY = /^[\x00-\x7f]*$/;
  // O6: the lower-case form and the "ASCII only" flag of every dictionary entry, computed once per dictionary instead of on every scan.
  // lowerPattern = true for organizations (their RegExp is built from the lower-cased name), false for job titles (built from the title).
  const _p1Meta = new Map();
  function p1Meta(arr, lowerPattern) {
    let m = _p1Meta.get(arr);
    if (!m || m.n !== arr.length) {
      const n = arr.length, lower = new Array(n), ascii = new Uint8Array(n);
      for (let i = 0; i < n; i++) { const l = arr[i].toLowerCase(); lower[i] = l; ascii[i] = _ASCII_ONLY.test(lowerPattern ? l : arr[i]) ? 1 : 0; }
      m = { n, lower, ascii }; _p1Meta.set(arr, m);
    }
    return m;
  }

  /**
   * Find actual text span in original text (for POS tagging)
   * Returns the matched substring with original casing preserved
   * @private
   */
  function findActualSpan(text, pattern) {
    const lowerText = text.toLowerCase();
    const lowerPattern = pattern.toLowerCase();
    const index = lowerText.indexOf(lowerPattern);
    
    if (index === -1) return pattern;
    return text.slice(index, index + pattern.length);
  }

  // Group 6: possessive triggers, which alone do not justify extending a title over noun modifiers.
  const JOB_POSSESSIVE_TRIGGERS = new Set(['my ', 'your ', 'their ', 'her ', 'his ', 'our ']);
  // Group 16 (cause B, stage 1): "became / becomes / becoming a <title>" is a trigger like "become a", but a hypothetical or a wish before it
  // ("if I became a", "I would like to become a", "when she becomes a") is not about a specific person's job.
  const JOB_BECAME_TRIGGERS = new Set(['became a ', 'became an ', 'became the ', 'becomes a ', 'becomes an ', 'becomes the ', 'becoming a ', 'becoming an ', 'becoming the ']);
  const JOB_HYPOTHETICAL_BEFORE_RE = /\b(?:if|would|could|might|should|wish|wishes|hope|hopes|want|wants|wanted|wanna|plan|plans|planning|dream|dreams|imagine|suppose|what if|how to|how do|how can|when|once|until|before|unless|whether)\b[^.?!;]*$/i;

  /**
   * Check if span appears in job context
   * Looks for job trigger phrases before the span
   * @param {boolean} [nonPossessiveOnly] Group 6: when true, the possessive triggers
   *   (my/your/their/her/his) are ignored, so only copular/role triggers count.
   * @private
   */
  function checkJobContext(text, actualSpan, nonPossessiveOnly) {
    const index = text.toLowerCase().indexOf(actualSpan.toLowerCase());
    if (index === -1) return false;
    
    // Look back up to 50 characters for job indicators
    const before = text.slice(Math.max(0, index - 50), index).toLowerCase();
    
    const jobTriggers = [
      'is a ', 'is an ', 'is the ',
      'am a ', 'am an ', 'am the ',           // ★ FIX: Added "am" for "I am a" constructions
      'are a ', 'are an ', 'are the ',       // ★ FIX: Added "are" for plural/formal
      'was a ', 'was an ', 'was the ',       // ★ FIX: Added "was" for past tense
      'were a ', 'were an ', 'were the ',    // ★ FIX: Added "were" for past plural
      'works as ', 'employed as ', 'works for ',
      'worked as ', 'work as ', 'working as ', // ★ FIX: Added past and base forms ("working as" is the progressive, e.g. "I have been working as a nurse")
      'my ', 'your ', 'their ', 'her ', 'his ', 'our ',
      'be a ', 'become a ', 'hired as ',
      'been a ', 'been an ', 'been the ',     // "I have been a nurse for six years"
      ...JOB_BECAME_TRIGGERS,
      "i'm a ", "i'm an ", "i'm the ",       // ★ FIX: Added "i'm an" variant; "i'm the" mirrors "am the"
      "you're a ", "you're an ",             // ★ FIX: Added "you're an" variant
      "they're a ", "they're an ",           // ★ FIX: Added "they're an" variant
      "he's a ", "she's a ", "she's an "     // ★ FIX: Added he/she contractions
    ];
    
    // Group 5: a trigger must start at a word boundary (otherwise "his " matches
    // inside "this " and "my " inside "enemy ").
    return jobTriggers.some(trigger => {
      if (nonPossessiveOnly && JOB_POSSESSIVE_TRIGGERS.has(trigger)) return false;
      for (let i = before.indexOf(trigger); i !== -1; i = before.indexOf(trigger, i + 1)) {
        if (i !== 0 && /[a-z0-9]/.test(before[i - 1])) continue;
        // Group 5: the trigger must sit right before the title: at most 3 words
        // in between ("am a very experienced <title>"), not anywhere in the last 50 chars.
        const gap = before.slice(i + trigger.length).trim();
        if (/[.,;:!?]/.test(gap)) continue;                // punctuation breaks the link to the title
        if (JOB_BECAME_TRIGGERS.has(trigger) && JOB_HYPOTHETICAL_BEFORE_RE.test(before.slice(0, i))) continue;   // Group 16: hypothetical veto
        // Group 16: "our <title> policy / handbook / salary": the title is a modifier of a following common noun, not a person
        if (trigger === 'our ') {
          const nx = text.slice(index + actualSpan.length).match(/^\s+([a-z][a-z'-]*)/);
          if (nx && !JOB_FUNCTION_WORDS.has(nx[1]) && isolatedNameTags(nx[1]).includes('Noun')) continue;
        }
        if (gap === '' || gap.split(/\s+/).length <= 3) return true;
      }
      return false;
    });
  }

  /**
   * Check if span appears in organization context
   * Looks for org trigger phrases before/after the span
   * @private
   */
  function checkOrgContext(text, actualSpan) {
    const index = text.toLowerCase().indexOf(actualSpan.toLowerCase());
    if (index === -1) return false;
    
    // Extended context windows: look further back to cross sentence boundaries
    const before = text.slice(Math.max(0, index - 100), index).toLowerCase();
    const after = text.slice(index + actualSpan.length, Math.min(text.length, index + actualSpan.length + 50)).toLowerCase();
    
    const orgTriggers = [
      'at ', 'in ', 'works at ', 'works in ',
      'employed at ', 'hired by ', 'from ', 'department of ',
      'head of ', 'director of ', 'working at ', 'company ', 'organization ',
      'firm ', 'business ', 'corporation ', 'enterprise '
    ];
    
    const orgMarkers = [
      ' inc', ' inc.', ' corp', ' corp.', ' ltd', ' ltd.', ' co,', ' co.', ' co', 
      ' university', ' college', ' department', ' dept',
      ' ministry', ' ministry.', ' agency', ' agency.', ' bank', ' bank.', ' hospital',
      ' hospital.', ' school', ' school.', ' institute', ' institute.',
      ' company', ' company.', ' business', ' business.', ' firm', ' firm.'
    ];
    
    const hasOrgTrigger = orgTriggers.some(trigger => before.includes(trigger));
    const hasOrgMarker = orgMarkers.some(marker => 
      after.includes(marker) || actualSpan.toLowerCase().includes(marker)
    );
    
    // If it's a known high-profile company, be more lenient
    const knownCompanies = new Set([
      'accenture', 'google', 'microsoft', 'amazon', 'apple', 'facebook', 'meta',
      'netflix', 'uber', 'airbnb', 'slack', 'zoom', 'adobe', 'intel', 'nvidia',
      'salesforce', 'oracle', 'ibm', 'cisco', 'vmware', 'dell', 'hp', 'lenovo'
    ]);
    
    if (knownCompanies.has(actualSpan.toLowerCase())) {
      // For known companies, just check it appears in text (lower validation bar)
      console.debug(`[PATH_C/VAL_ORG] Known company "${actualSpan}" - accepting with lenient validation`);
      return true;
    }
    
    console.debug(`[PATH_C/VAL_ORG] Context check for "${actualSpan}": trigger=${hasOrgTrigger}, marker=${hasOrgMarker}`);
    return hasOrgTrigger || hasOrgMarker || before.includes('at the ');
  }

  /**
   * Check for bad POS patterns that indicate false positives
   * Rejects if: mostly verbs/adjectives, single letters, etc.
   * @private
   */
  function checkBadPOS(doc) {
    if (!doc || !doc.sentences || doc.sentences().length === 0) {
      return false;  // Can't validate, assume OK
    }
    
    try {
      const tokens = doc.sentences().first().tokens();
      
      if (!tokens || tokens.length === 0) return false;
      
      let nounCount = 0;
      let verbCount = 0;
      let adjCount = 0;
      
      for (const token of tokens) {
        const tag = token.tag ? token.tag() : '';
        if (tag && tag.startsWith('NN')) nounCount++;
        if (tag && tag.startsWith('VB')) verbCount++;
        if (tag && tag.startsWith('JJ')) adjCount++;
      }
      
      // If mostly verbs or adjectives, reject
      const totalNonNoun = verbCount + adjCount;
      if (nounCount > 0 && totalNonNoun > nounCount) {
        return true;  // BAD pattern
      }
      
      // Check for single letter tokens (filtering artifacts)
      if (tokens.some(t => t.text && t.text().length === 1 && /^[a-z]$/i.test(t.text()))) {
        return true;  // BAD pattern
      }
    } catch (error) {
      console.debug('[TrustLinguisticDetector] POS check failed:', error.message);
    }
    
    return false;  // No bad patterns detected
  }

  /**
   * Check if organization is in governance database
   * Performs exact and case-insensitive matching
   * @param {string} orgName - Organization name to validate
   * @returns {boolean} true if organization is known/governed
   * @private
   */
  function isGovernedOrganization(orgName) {
    if (!orgName || orgName.length < 2) return false;
    
    // Exact match first (case-sensitive)
    if (GOVERNANCE_ORGANIZATIONS.has(orgName)) return true;
    
    // Case-insensitive match via lowercase index
    const lower = orgName.toLowerCase();
    return GOVERNANCE_ORGANIZATIONS_LOWER.has(lower);
  }

  /**
   * Get canonical organization name from governance database
   * Useful for normalizing org names detected by NLP
   * @param {string} orgName - Organization name to look up
   * @returns {string|null} canonical name from DB or null if not found
   * @private
   */
  function getCanonicalOrganizationName(orgName) {
    if (!orgName) return null;
    
    // Try exact match
    if (GOVERNANCE_ORGANIZATIONS.has(orgName)) return orgName;
    
    // Try case-insensitive lookup
    const lower = orgName.toLowerCase();
    return GOVERNANCE_ORGANIZATIONS_LOWER.get(lower) || null;
  }

  // Honorifics: Mr, Ms, Mrs, Sir, Dr, Prof, Professor, etc.
  // These indicate that a proper noun following them is likely a person name.
  //
  // ★ CRITICAL FIX (DEF-003): This pattern is CASE-SENSITIVE (no /i flag) and the
  // honorific itself must be Capitalized. Previously the /gi flag meant:
  //   (a) the lowercase common noun "professor" matched the "Professor" honorific
  //       alternative, and
  //   (b) the trailing name group [A-Z][a-z]+ matched lowercase words,
  // so "...to my professor for missing the lab exam" produced a bogus person-name
  // finding of "for missing the lab exam". A genuine honorific+name is written in
  // Title Case (e.g. "Prof. Reyes", "Dr. Smith"); a lowercase "professor" is just a
  // common noun and must NOT trigger name extraction.
  // ── Group 4: Unicode-aware name word ─────────────────────────────────────────
  // One Title-Case name word: a capital + at least one lowercase letter + any letters/combining marks, optionally with an
  // "O'" / "D'" prefix, hyphen joins (Santos-Lim, Pena-Munoz) and apostrophe joins before a capital (O'Brien). A possessive
  // "'s" is NOT part of the word. The old [A-Z][a-z]+ cut "Pena" at the n-tilde and "McDonald" at the second capital.
  const NAME_WORD = String.raw`(?:\p{Lu}['’])?\p{Lu}\p{Ll}[\p{L}\p{M}]*(?:-\p{L}[\p{L}\p{M}]*|['’]\p{Lu}[\p{L}\p{M}]*)*`;
  // not in the middle of a word: no letter/digit right before, and no "letter + apostrophe/hyphen" right before ("O'Brien" -> not "Brien"),
  // but an opening quote ('Maria Santos) is fine
  const NAME_LB = String.raw`(?<![\p{L}\p{M}\d_])(?<![\p{L}\p{M}]['’-])`;
  const NAME_RB = String.raw`(?![\p{L}\p{M}\d_])`;
  // Group 4 (stage b): a name RUN is up to six name words. Between words an optional single-letter initial ("S. ") and ONE lowercase
  // or Title-case surname particle sequence (dela, de la, de los, van der, y ...) are allowed; the run may start with initials or
  // "Ma." and end with a Roman-numeral suffix (III). "Jr"/"Sr" are ordinary name words, and their period stays outside the span.
  const NAME_PART_SEQ = String.raw`(?:de\s+la|de\s+los|de\s+las|van\s+der|van\s+den|von\s+der|dela|del|de|van|von|bin|al|el|y|di|da|le|du|der|den|la)`;
  // Round 5 (item 5): a quoted nickname between the given name and the surname (Kristoffer "Kit" Aldeguer II) belongs to the name
  const NAME_NICK = String.raw`(?:\s+["“]\p{Lu}[\p{L}\p{M}]*["”])?`;
  const NAME_JOIN = String.raw`${NAME_NICK}\s+(?:\p{Lu}\.\s+)?(?:${NAME_PART_SEQ}\s+)?${NAME_WORD}`;
  const NAME_LEAD = String.raw`(?:(?:\p{Lu}\.\s+){1,3}|Ma\.\s+)`;
  const NAME_TAIL = String.raw`(?:\s+(?:III|II|IV)${NAME_RB})?`;
  const NAME_RUN1 = String.raw`${NAME_LEAD}?${NAME_WORD}(?:${NAME_JOIN}){0,14}${NAME_TAIL}`;                                   // 1+ words
  const NAME_RUN2 = String.raw`(?:${NAME_LEAD}${NAME_WORD}(?:${NAME_JOIN}){0,14}|${NAME_WORD}(?:${NAME_JOIN}){1,14})${NAME_TAIL}`;  // 2+ tokens
  const HONORIFICS = new RegExp(String.raw`${NAME_LB}(Mr|Ms|Mrs|Miss|Mx|Sir|Madam|Dr|Prof|Professor|Rev|Reverend|Fr|Father|Sr|Esq|Eng|Engr)\.?\s+(${NAME_RUN1})${NAME_RB}`, 'gu');

  // Tags that make a capitalised word a sentence-opener rather than part of a name ("If Maria Santos calls", "Hello Maria Santos").
  const RUN_LEAD_STRIP_TAGS = ['Conjunction', 'Preposition', 'Determiner', 'QuestionWord', 'Adverb', 'Expression'];
  const RUN_PARTICLE_WORDS = new Set(['de', 'del', 'dela', 'la', 'los', 'las', 'van', 'von', 'bin', 'al', 'el', 'y', 'di', 'da', 'le', 'du', 'der', 'den']);

  // Org/person decision for a METHOD 4 name run. classifyNameVsOrganization() counts every token, so a name with particles,
  // initials or a suffix, or any run of 4+ words, was always "organization", and "Co" always counted as a company suffix.
  // Here: (1) particles, initials and Roman suffixes are not counted; (2) a trailing "Co" is a company suffix only when followed by
  // a period or when no other word of the run can be a person's name (Compromise tags no other word as a Person);
  // (3) 4+ counted words are a person only if no word is an organization head word AND some word carries a Person tag.
  // Anything the rule does not accept falls back to the old classifier.
  const RUN_ORG_HEAD_WORDS = new Set([
    'inc', 'corp', 'co', 'ltd', 'llc', 'llp', 'gmbh', 'department', 'dept', 'division', 'unit', 'group', 'team', 'bureau', 'agency',
    'administration', 'institute', 'university', 'college', 'school', 'academy', 'hospital', 'clinic', 'bank', 'fund', 'association',
    'society', 'enterprises', 'enterprise', 'organization', 'org', 'council', 'committee', 'board', 'foundation', 'cooperative',
    'ministry', 'office', 'authority', 'center', 'centre', 'service', 'services', 'network', 'systems', 'holdings', 'ventures',
    'solutions', 'company', 'corporation'
  ]);
  // Group 4c: the safer corporate words added to the structural organization pass (common-noun suffixes are left for Group 7)
  const RUN_NEW_SUFFIX_WORDS = new Set(['holdings', 'enterprises', 'industries', 'ventures', 'pharmaceuticals', 'airlines', 'motors']);
  function classifyPersonRun(candidate, textAfter) {
    const toks = candidate.split(/\s+/);
    let core = toks.filter(t => !RUN_PARTICLE_WORDS.has(t.toLowerCase()) && !/^\p{Lu}\.$/u.test(t) && !/^(?:III|II|IV)$/.test(t));
    const personTagged = ws => ws.some(w => nameHasPersonTag(isolatedNameTags(w)));
    // "<Name> Industries": a run that ends in one of the corporate words is an organization, not a person
    if (core.length >= 2 && RUN_NEW_SUFFIX_WORDS.has(core[core.length - 1].toLowerCase())) return 'organization';
    if (core.length >= 2 && core[core.length - 1] === 'Co' && !/^\s*\./.test(textAfter || '') && personTagged(core.slice(0, -1))) {
      core = core.slice(0, -1);   // "Anna Marie Co": the surname Co
    }
    if (core.length >= 4) {
      if (core.some(w => RUN_ORG_HEAD_WORDS.has(w.toLowerCase().replace(/[.,]$/, '')))) return 'organization';
      return personTagged(core) || toks.length > core.length ? 'name' : 'organization';
    }
    return classifyNameVsOrganization(core.join(' '));
  }

  // ── Stage f / g: list of single names, and lowercase self-introductions ─────────────────────────────────────────────────────────
  // Both are switchable. Each is kept only if it gave 0 false positives on its benign set (test-group4-names.js sections BL / BS).
  const PERSON_LIST_ENABLED = true;
  const PERSON_LOWERCASE_INTRO_ENABLED = true;

  // ═══════════════════════════════════════════════════════════════════════
  // CAUSE B: METHOD 4 (a standalone 2-3 word Title Case phrase, no trigger phrase) needs NAME EVIDENCE.
  // Without it every Title Case phrase that is not an organization or place became a person ("Cell Cycle", "Mango Float", "Worksheet Instructions").
  // Evidence (any one):
  //   (a) a word is a dictionary given name / surname, or Compromise tags it as a person;
  //   (b) a cue next to the phrase: a person-directed verb before it (thank, ask, tell, call, contact, email, meet, remind, invite), "named",
  //       "name is", dear / hi / hello / hey, "this is", "it's", "I'm", "I am", an honorific, or a verb of speech / work right after it
  //       ("said", "works"), or an appositive ", a / an / the ...". A bare preposition (to, for, with, from, by) is NOT a cue
  //       (G_B_PREP_CUES switches it on for measurement only);
  //   (c) initials followed by a surname ("J. P. Rizal-Alonso").
  // The gate is active only when the name dictionary is loaded (NAMES_DICT_AVAILABLE); without it METHOD 4 behaves as before.
  // ═══════════════════════════════════════════════════════════════════════
  // Round 7: a message verb before the run ("please text X", "ping X", "i will message X", "whatsapp X"); the bare verbs need a lead-in word so that
  // the noun "text" ("the text Quarterly Review") is not one. The inflected forms ("texted", "messaged", "pinged") are never nouns.
  const R7_MESSAGE_VERB_BEFORE_RE = /(?:^|[.!?:;,]\s*|\b(?:please|pls|plz|kindly|just|also|then|and|to|can you|could you|would you|will you|should i|shall i|i['’]ll|i will|i should|i need to|i want to|i have to|i must|we['’]ll|we will|we should|let['’]s|let me|remember to|don['’]t forget to)\s+)(?:text|message|msg|ping|dm|whatsapp|viber|sms|notify)\s+$/i;
  const R7_PLACE_LIST_CUE_RE = /\b(?:cit(?:y|ies)|countr(?:y|ies)|regions?|locations?|destinations?|provinces?|states?|branch(?:es)?|time\s*zones?|drop-?downs?|towns?|territor(?:y|ies))\b/i;
  const R7_MESSAGE_LEAD_WORDS =new Set(['text', 'message', 'msg', 'ping', 'dm', 'whatsapp', 'viber', 'sms']);
  const R7_MESSAGED_BEFORE_RE = /\b(?:texted|texting|messaged|messaging|pinged|pinging|dm['’]?ed|dm['’]?ing|whatsapped|vibered|notified|notifying)\s+(?:to\s+)?$/i;
  // a run after a list / register label ("add to the roster: X", "patient: X", "guest list: X")
  const R7_RECORD_LABEL_BEFORE_RE = /\b(?:rosters?|registers?|registry|guest\s+list|attendee\s+list|class\s+list|waitlist|wait\s+list|patients?|clients?|customers?|employees?|members?|applicants?|students?|residents?|tenants?|participants?|passengers?|beneficiar(?:y|ies)|enrollee|contact\s+person|full\s+name|name)\s*:\s*$/i;
  // a run followed by a contact-record label ("X, mobile 0917...", "X, address 9 Molave Rd.", "X - email ...")
  const R7_CONTACT_LABEL_AFTER_RE = /^\s*[,;:(–—-]\s*(?:mobile|phone|cell(?:phone)?|contact|tel(?:ephone)?|e-?mail|number|no\.|address|residing|resides|lives|living|born|aged?|birthday|dob)\b/i;
  // a run followed by what a person does ("X pasted this", "X emailed the draft", "X submitted the form")
  const R7_PERSON_ACTION_AFTER_RE = /^\s+(?:pasted|posted|shared|sent|emailed|messaged|texted|mentioned|reported|requested|confirmed|submitted|uploaded|signed|joined|arrived|lives|lived|needs|wants|prefers|complained|approved|declined|forwarded|attached|wrote|replied|called|asked|said|told)\b/i;
  const G_B_PREP_CUES = true;
  const G_B_BEFORE_CUE_RE = /(?:\b(?:named|called|name\s+is|name['’]s|dear|hi|hello|hey|greetings|this\s+is|it['’]s|it\s+is|i['’]m|i\s+am|call\s+me|attn:?|attention:?|cc:?|bcc:?|from:|to:|attendees:|guests?:|invitees:|roommates?|flatmates?|housemates?|neighbou?rs?|landlords?|landlad(?:y|ies)|tenants?|classmates?|schoolmates?|teammates?|co-?workers?|officemates?|cousins?|in-laws?|regards,?|sincerely,?|thanks,?|cheers,?|(?:mr|mrs|ms|miss|mx|dr|prof|atty|engr|sir|madam)\.?)\s+)$/i;
  const G_B_PREP_CUE_RE = /\b(?:to|for|with|from|by)\s+$/i;
  const G_B_AFTER_CUE_RE = /^\s*,?\s*(?:said|says|told|asked|asks|works?|worked|replied|wrote|writes|called|speaking)\b/i;
  const G_B_FIRST_WORD_CUES = new Set(['dear', 'hi', 'hello', 'hey', 'greetings', 'thanks', 'cheers', 'regards', 'sincerely']);
  function standaloneHasNameEvidence(text, start, candidate) {
    const words = candidate.split(/\s+/);
    // Round 6: right after a header label ('From:', 'To:') a run is not a name when one of its words is an organization head, a job, a place, a non-name word or an ordinary noun ending ('Human Resources', 'All Staff')
    if (R5_HEADER_BEFORE_RE.test(text.slice(Math.max(0, start - 50), start).replace(/\.?\s*$/, ' ')) && words.some(w => { const lw = w.toLowerCase(); return RUN_ORG_HEAD_WORDS.has(lw) || STRONG_ORG_HEAD_WORDS.has(lw) || NON_NAME_WORDS.has(lw) || EXTENSIVE_JOB_TITLES.has(lw) || isPlaceOrOrgWord(w) ||
      /(?:ment|tion|sion|ness|ity|ance|ence|ship|ism|ing|ics|ies|ers|ors|ces|ses)$/i.test(w); })) return false;
    if (words.some(w => isKnownNameWord(w) || nameHasPersonTag(isolatedNameTags(w)))) return true;                          // (a)
    if (/^(?:\p{Lu}\.\s*)+\p{Lu}/u.test(candidate)) return true;                                                             // (c)
    // normalizePath_C may have put a period before the capital ("ask. Chidinma Okoro"); it is not a sentence end for this purpose
    const before = text.slice(Math.max(0, start - 50), start).replace(/\.?\s*$/, ' '), after = text.slice(start + candidate.length, start + candidate.length + 40);
    if (G_B_FIRST_WORD_CUES.has(words[0].toLowerCase()) || LEAD_PERSON_VERBS.has(words[0].toLowerCase())) return true;       // the cue word is inside the run
    // Round 7: a sentence-initial message verb is inside the run ("Whatsapp Arsenia Mabulay"): the rest of the run must be a clean name run
    if (words.length >= 3 && R7_MESSAGE_LEAD_WORDS.has(words[0].toLowerCase()) && !words.slice(1).some(w => isLexiconOrdinaryWord(w) || isOrdinaryNonNameWord(w) || isPlaceOrOrgWord(w) || RUN_ORG_HEAD_WORDS.has(w.toLowerCase()) || STRONG_ORG_HEAD_WORDS.has(w.toLowerCase()))) return true;
    if (G_B_BEFORE_CUE_RE.test(before) || PERSON_DIRECTED_BEFORE_RE.test(before)) return true;                               // (b) before
    if (G_B_PREP_CUES && G_B_PREP_CUE_RE.test(before)) return true;
    if (G_B_AFTER_CUE_RE.test(after) || /^\s*,\s*(?:an?|the)\s/i.test(after)) return true;                                   // (b) after
    // Round 7: cues that make an UNKNOWN run a person (no word of it may be an ordinary word, a place, an organization or a job)
    if ((R7_MESSAGE_VERB_BEFORE_RE.test(before) || R7_MESSAGED_BEFORE_RE.test(before) || R7_RECORD_LABEL_BEFORE_RE.test(before) || R7_CONTACT_LABEL_AFTER_RE.test(after) || R7_PERSON_ACTION_AFTER_RE.test(after)) &&
        !words.some(w => isLexiconOrdinaryWord(w) || isOrdinaryNonNameWord(w) || isPlaceOrOrgWord(w) || RUN_ORG_HEAD_WORDS.has(w.toLowerCase()) || STRONG_ORG_HEAD_WORDS.has(w.toLowerCase()))) return true;
    return false;
  }

  // A word that is evidently NOT a bare name: non-name list, closed class, dictionary job title, digit, or a word Compromise tags
  // as ordinary (verb, adjective, adverb...). Used only for words that carry no Person tag.
  function isOrdinaryNonNameWord(w) {
    const lw = w.toLowerCase(), tg = isolatedNameTags(w);
    return /\d/.test(w) || NON_NAME_WORDS.has(lw) || INTERNAL_FUNCTION_WORDS.has(lw) || LEAD_PERSON_VERBS.has(lw) || EXTENSIVE_JOB_TITLES.has(lw) ||
      tg.some(t => COMMON_WORD_TAGS.includes(t) || NAME_CLOSED_TAGS.includes(t));
  }
  function isPlaceOrOrgWord(w) {
    const lw = w.toLowerCase();
    return isKnownPlaceWord(w) || EXTENSIVE_ORGANIZATIONS.has(lw);
  }

  // Stage f. "Ana, Ben, Carla and Dan": three or more single Title-Case words separated by commas / "and". The list is a list of
  // people only when at least half of its items carry a Compromise Person tag; the other items must then be neither ordinary words,
  // places, organizations nor job titles. A list item glued to a neighbouring Title-Case word ("Ana Cruz, Ben, Carla") is dropped.
  function extractNameLists(text, findings) {
    const W = NAME_WORD;
    const re = new RegExp(`${NAME_LB}(${W}(?:\\s*,\\s*${W}){1,12}(?:,?\\s+(?:and|&)\\s+${W})?)${NAME_RB}`, 'gu');
    let m;
    while ((m = re.exec(text)) !== null) {
      let items = m[1].split(/\s*,\s*(?:and\s+|&\s+)?|\s+(?:and|&)\s+/).filter(Boolean);
      let start = m.index;
      if (/\p{Lu}[\p{L}\p{M}'’-]*\s+$/u.test(text.slice(Math.max(0, start - 40), start))) { start += items[0].length; items = items.slice(1); }
      if (/^\s+\p{Lu}[\p{L}\p{M}]/u.test(text.slice(m.index + m[1].length, m.index + m[1].length + 3)) && items.length) items = items.slice(0, -1);
      if (items.length < 3) continue;
      // Round 7: a list inside a place / option context ("a dropdown with A, B and C ... the default city", "branches in A, B and C") is a list of places
      // unless a person cue is around it (a person-directed verb or a relationship word)
      { const lctx = text.slice(Math.max(0, m.index - 100), m.index + m[0].length + 100);
        if (R7_PLACE_LIST_CUE_RE.test(lctx) && !PERSON_DIRECTED_BEFORE_RE.test(text.slice(Math.max(0, m.index - 30), m.index)) && !G_AND_REL_RE.test(lctx) && !G_AND_VERB_RE.test(lctx)) continue; }
      const tagged = items.filter(w => nameHasPersonTag(isolatedNameTags(w)));
      if (tagged.length * 2 <= items.length) continue;   // Group 8b: a STRICT majority of the items must be anchored ("Alpha, Bravo, Charlie and Delta" has 2 of 4)
      for (const w of items) {
        if (!nameHasPersonTag(isolatedNameTags(w)) && (isOrdinaryNonNameWord(w) || isPlaceOrOrgWord(w))) continue;
        if (findings.some(f => f.rawMatch && f.rawMatch.toLowerCase() === w.toLowerCase())) continue;
        findings.push({ patternId: 'nlp_person_name', label: 'Person Name (List)', risk: 'low', rawMatch: w, safeVersion: '[NAME REDACTED]', source: 'C_linguistic', extractionMethod: 'name_list' });
      }
    }
  }

  // holidays and seasons are in the given-name list but are not what "it's <Word> at <Place>" introduces
  const G_INTRO_NOT_NAMES = new Set(['easter', 'christmas', 'thanksgiving', 'halloween', 'ramadan', 'diwali', 'lent', 'advent', 'pentecost', 'hanukkah', 'carnival', 'summer', 'winter', 'spring', 'autumn', 'fall']);

  // Small item 4. "X and Y" with two single Title-Case words (the list rule above needs 3+). X must be a dictionary given name that is not an ordinary
  // word, a place or an organization, AND the sentence must carry a CUE (decision: no cue, no finding; no list of famous pairs): a person-directed
  // verb, a relationship word (friend, cousin, colleague...), a dictionary job title, "named", "my" / "our" before X, or a trailing verb of speech /
  // work / presence ("said", "works", "are both"). Y is reported when it passes the name tests. A pair glued to another Title-Case
  // word ("Bread and Butter Pudding", "Maria and Ben Santos") is left to the other passes. Pairs of ordinary nouns ("Salt and Pepper") fail on X.
  // Languages and nationalities (a small data list kept inside Path C; Path B's list in gazetteer.js is private and is not touched). A bare language
  // or nationality word is not a person in the directive pass ("translate to Tagalog", "for Spanish learners") or the pair pass ("English and Spanish").
  // Nationality adjectives only — language names removed.
  // Purpose: prevent these words from being treated as person names in name-pair,
  // directive, and self-intro detection (extractNamePairsWithAnd, extractLowercaseSelfIntros,
  // extractLowercaseCuedNames). Keep in sync with NATIONALITY_WORDS / NATIONALITY_PHRASES
  // in gazetteer.js — if a word is there it should be here too.
  // NOTE: Ethnic-group identifiers (ilocano, cebuano, kapampangan, waray, etc.) intentionally
  // excluded — they are not nationalities and not a context category,
  // and must not silently suppress name detection in unrelated prompts.
  const G_LANG_NAT = new Set([
    // ── Philippines ───────────────────────────────────────────────────────────
    'filipino', 'filipina', 'pilipino', 'pilipina', 'philipino', 'philipina',
    'fillipino', 'fillipina', 'philippino', 'pinoy', 'pinay',
    // ── Southeast Asia ────────────────────────────────────────────────────────
    'indonesian', 'malaysian', 'singaporean', 'vietnamese', 'burmese', 'myanmarese',
    'cambodian', 'laotian', 'taiwanese', 'hongkonger', 'bruneian', 'timorese',
    // ── East / South / Central Asia ───────────────────────────────────────────
    'chinese', 'japanese', 'korean', 'mongolian', 'kazakhstani', 'uzbekistani',
    'indian', 'pakistani', 'bangladeshi', 'nepali', 'nepalese',
    // ── Oceania ───────────────────────────────────────────────────────────────
    'australian', 'fijian', 'samoan',
    // ── Americas ──────────────────────────────────────────────────────────────
    'american', 'canadian', 'mexican', 'brazilian', 'colombian',
    'argentinian', 'argentine', 'peruvian', 'chilean', 'venezuelan',
    'bolivian', 'ecuadorian', 'paraguayan', 'uruguayan',
    'guatemalan', 'honduran', 'salvadoran', 'nicaraguan',
    'cuban', 'jamaican', 'haitian', 'trinidadian', 'guyanese', 'panamanian',
    // ── Europe ────────────────────────────────────────────────────────────────
    'british', 'scottish', 'welsh', 'irish',
    'german', 'spanish', 'italian', 'portuguese',
    'belgian', 'swiss', 'swedish', 'norwegian', 'danish', 'finnish',
    'ukrainian', 'russian', 'greek', 'turkish',
    'austrian', 'czech', 'slovak', 'croatian', 'serbian',
    'slovenian', 'bulgarian', 'romanian', 'hungarian', 'latvian',
    'lithuanian', 'estonian', 'macedonian', 'montenegrin',
    'icelandic', 'maltese', 'cypriot',
    'albanian', 'azerbaijani', 'armenian', 'georgian',
    'belarusian', 'moldovan',
    // ── Middle East ───────────────────────────────────────────────────────────
    'emirati', 'qatari', 'kuwaiti', 'omani',
    'iranian', 'iraqi', 'syrian', 'yemeni', 'lebanese',
    'jordanian', 'palestinian', 'israeli', 'afghan',
    // ── Africa ────────────────────────────────────────────────────────────────
    'egyptian', 'libyan', 'tunisian', 'moroccan', 'algerian',
    'sudanese', 'nigerian', 'kenyan', 'ghanaian', 'ethiopian',
    'tanzanian', 'ugandan', 'rwandan', 'cameroonian', 'senegalese',
    'zambian', 'zimbabwean', 'namibian', 'mozambican', 'angolan',
    'congolese', 'somali',
  ]);
  const G_AND_VERB_RE =/\b(?:thank(?:s|ed|ing)?|contact(?:s|ed|ing)?|e-?mail(?:s|ed|ing)?|tell(?:s|ing)?|told|ask(?:s|ed|ing)?|call(?:s|ed|ing)?|meet(?:s|ing)?|met|remind(?:s|ed|ing)?|invite[sd]?|inviting)\b/i;
  const G_AND_REL_RE = /\b(?:friends?|classmates?|schoolmates?|colleagues?|co-?workers?|teammates?|cousins?|sisters?|brothers?|siblings?|twins?|aunt|uncle|nephew|niece|mother|father|mom|dad|parents?|son|daughter|children|kids?|wife|husband|spouse|partner|boyfriend|girlfriend|fianc[eé]e?|neighbou?rs?|roommates?|housemates?|grandparents?|grandmother|grandfather|godparents?|in-laws?|relatives?|family)\b/i;
  const G_AND_TRAIL_RE = /^\s*(?:(?:are|were)\s+both\b|both\b|(?:said|says|told|asked|replied|wrote|works?|worked|lives?|lived|went|came|arrived|joined|presented|attended|left|called|live|work)\b)/i;
  function extractNamePairsWithAnd(text, findings) {
    const re = new RegExp(`${NAME_LB}(${NAME_WORD})\\s+(?:and|&)\\s+(${NAME_WORD})${NAME_RB}`, 'gu');
    const okName = (w, givenOnly) => {
      const tg = isolatedNameTags(w), lw = w.toLowerCase();
      if (G_LANG_NAT.has(lw) || NON_NAME_WORDS.has(lw) || isPlaceOrOrgWord(w) || EXTENSIVE_JOB_TITLES.has(lw) || G_INTRO_NOT_NAMES.has(lw) || tg.some(t => COMMON_WORD_TAGS.includes(t) && !nameHasPersonTag(tg))) return false;
      return givenOnly ? isKnownGivenName(w) : (isKnownNameWord(w) || (nameHasPersonTag(tg) && !tg.includes('NameDictionary')));
    };
    let m;
    while ((m = re.exec(text)) !== null) {
      const x = m[1], y = m[2], s = m.index, e = m.index + m[0].length;
      if (/\p{Lu}[\p{L}\p{M}'’.-]*\s+$/u.test(text.slice(Math.max(0, s - 40), s))) continue;
      if (/^\s+\p{Lu}[\p{L}\p{M}]/u.test(text.slice(e, e + 3))) continue;
      if (!okName(x, true)) continue;
      const yName = okName(y, false);
      const sentStart = Math.max(text.lastIndexOf('. ', s), text.lastIndexOf('? ', s), text.lastIndexOf('! ', s)) + 1;
      let sentEnd = text.length;
      for (const ch of ['. ', '? ', '! ']) { const k = text.indexOf(ch, e); if (k !== -1 && k < sentEnd) sentEnd = k + 1; }
      const sentence = text.slice(sentStart, sentEnd), beforeX = text.slice(sentStart, s);
      const sentWords = (sentence.toLowerCase().match(/[a-z][a-z'-]*/g) || []);
      const cue = G_AND_VERB_RE.test(sentence) || G_AND_REL_RE.test(sentence) || /\bnamed\b/i.test(sentence) || /\b(?:my|our)\s+(?:[\p{L}'’-]+\s+){0,2}$/iu.test(beforeX) || G_AND_TRAIL_RE.test(text.slice(e, e + 40)) ||
        sentWords.some(w => w !== x.toLowerCase() && w !== y.toLowerCase() && EXTENSIVE_JOB_TITLES.has(w));
      if (!cue) continue;
      for (const w of yName ? [x, y] : [x]) {
        if (findings.some(f => f.rawMatch && f.rawMatch.toLowerCase() === w.toLowerCase())) continue;
        findings.push({ patternId: 'nlp_person_name', label: 'Person Name (Pair)', risk: 'low', rawMatch: w, safeVersion: '[NAME REDACTED]', source: 'C_linguistic', extractionMethod: 'name_pair' });
      }
    }
  }

  // Stage g. Lowercase names right after a self-introduction ("my name is carlo mendoza", "im rowena dizon"). Strictest forms only:
  //   "my name is" + 1-2 lowercase words that are not ordinary words; "im / i'm / i am / call me" need TWO lowercase words, the first with a
  //   Person tag and the second not an ordinary word, so "im sorry", "i am from ...", "im a student", "i am 22 years old" never qualify.
  function extractLowercaseSelfIntros(text, findings) {
    const LW = String.raw`\p{Ll}[\p{L}\p{M}]*(?:-\p{L}[\p{L}\p{M}]*)*`;
    const END = String.raw`(?![\p{L}\p{M}\d_'’])`;
    const pats = [
      { re: new RegExp(String.raw`\b[Mm]y\s+name\s+is\s+(${LW})(?:\s+(${LW}))?${END}`, 'gu'), strict: false },
      { re: new RegExp(String.raw`\b(?:[Ii]m|[Ii]['’]m|[Ii]\s+am|[Cc]all\s+me)\s+(${LW})(?:\s+(${LW}))?${END}`, 'gu'), strict: true },
    ];
    for (const { re, strict } of pats) {
      let m;
      while ((m = re.exec(text)) !== null) {
        const t1 = m[1], t2 = m[2];
        // Reject nationality / language / ethnic-group words (e.g. "ilocano", "cebuano", "filipino") as the name token.
        // G_LANG_NAT is already used for this purpose in extractNamePairsWithAnd and extractLowercaseCuedNames; this closes the same gap here.
        if (G_LANG_NAT.has(t1.toLowerCase())) continue;
        const ok1 = nameHasPersonTag(isolatedNameTags(t1)) || isKnownGivenName(t1) || (!strict && !isOrdinaryNonNameWord(t1) && !isPlaceOrOrgWord(t1));
        if (!ok1) continue;
        const ok2 = t2 && !isOrdinaryNonNameWord(t2) && !isPlaceOrOrgWord(t2) && t2.length >= 2;
        if (strict && !ok2) continue;
        const name = ok2 ? `${t1} ${t2}` : t1;
        if (name.length < 2 || shouldFilterCommonName(name)) continue;
        if (findings.some(f => f.rawMatch && f.rawMatch.toLowerCase() === name.toLowerCase())) continue;
        findings.push({ patternId: 'nlp_person_name', label: 'Person Name (Lowercase intro)', risk: 'low', rawMatch: name, safeVersion: '[NAME REDACTED]', source: 'C_linguistic', extractionMethod: 'lowercase_self_intro' });
      }
    }
  }

  // Stage h. Names written in lowercase (or in mixed case) with a person cue next to them: "message from rodel aquino of pldt",
  // "please ask maria santos", "thank you ana lim", "ma. cristina de la cruz of bdo". Every other name pass keys on Title Case, so a
  // chat message typed in lowercase produced no person at all. The evidence is deliberately two-sided, because a lowercase run has no
  // capital letter to vouch for it:
  //   (1) a CUE next to the run: a person-directed verb or preposition before it (from, to, for, with, by, ask, tell, call, thank you,
  //       "my manager is"...), a verb of speech / work right after it, "of / from / at <known organization>" right after it, or an
  //       existing person finding that the run extends (a name already accepted but truncated at a lowercase surname);
  //   (2) DICTIONARY evidence on every word: the first word is a known given name and each following word a known name word
  //       (surname particles such as "de la" / "dela" are allowed between them), none of them an ordinary non-name word.
  // Not reported: a run followed by a street / campus / organization head word ("rosa santos street", "maria santos hospital"), a run
  // inside an e-mail address or path, and a run made only of Title-Case words (the Title-Case passes own those).
  function extractLowercaseCuedNames(text, findings) {
    if (!NAMES_DICT_AVAILABLE || !text) return;
    // built per call: PERSON_DIRECTED_BEFORE_RE is declared later in this file (it is not yet initialised when the module loads)
    // LC_REL_NOUN_CUE: catches relational-noun introductions like "my cousin [name]", "her husband [name]",
    // "their son [name]". The relational noun sits directly before the name run, so the 50-char window ends at the noun.
    const LC_REL_NOUN_CUE = /\b(?:my|our|his|her|their|the)\s+(?:cousin|husband|wife|brother|sister|son|daughter|mother|father|mom|dad|uncle|aunt|nephew|niece|grandfather|grandmother|grandma|grandpa|godfather|godmother|godson|goddaughter|partner|boyfriend|girlfriend|spouse|friend|classmate|colleague|co-worker|teammate|neighbor|neighbour|roommate|housemate|flatmate|landlord|landlady|tenant|schoolmate|officemate|coworker|in-law|[\p{L}]+-in-law|relative|sibling|twin)\s+$/iu;
    const LC_NAME_BEFORE_CUES = [
      G_B_BEFORE_CUE_RE, PERSON_DIRECTED_BEFORE_RE, G_B_PREP_CUE_RE,
      /\bthank(?:s|\s+you)\s+$/i,
      /\b(?:my|our|his|her|their)\s+(?:[\p{L}''-]+\s+){0,5}(?:is|was)\s+$/iu,
      LC_REL_NOUN_CUE,
    ];
    const TOK = String.raw`\p{L}[\p{L}\p{M}]*(?:[-'’]\p{L}[\p{L}\p{M}]*)*`;
    const tokRe = new RegExp(TOK, 'gu');
    const toks = [];
    let m;
    while ((m = tokRe.exec(text)) !== null) toks.push({ w: m[0], s: m.index, e: m.index + m[0].length });

    const validName = (w, first) => {
      const lw = w.toLowerCase();
      if (/\d/.test(w) || NON_NAME_WORDS.has(lw) || INTERNAL_FUNCTION_WORDS.has(lw) || G_LANG_NAT.has(lw)) return false;
      if (!(first ? isKnownGivenName(w) : isKnownNameWord(w))) return false;
      return nameHasPersonTag(isolatedNameTags(w)) || !isOrdinaryNonNameWord(w);
    };

    for (let i = 0; i < toks.length; i++) {
      const t0 = toks[i];
      const prevCh = t0.s > 0 ? text[t0.s - 1] : '';
      if (prevCh && /[@./\\_\-\p{L}\p{M}\d]/u.test(prevCh)) continue;            // inside an address, path or longer word

      // optional "Ma." lead (Maria): kept in the span, not counted as a name word
      let k = i, lead = false;
      if (t0.w.toLowerCase() === 'ma' && text.slice(t0.e, t0.e + 2) === '. ' && toks[i + 1]) { lead = true; k = i + 1; }

      // greedy run of single-space-separated name words, particles allowed between them
      const run = [];
      let prevEnd = lead ? toks[k - 1].e + 1 : -1, core = 0;
      for (let j = k; j < toks.length; j++) {
        const tk = toks[j];
        if (run.length && text.slice(prevEnd, tk.s) !== ' ') break;
        const isParticle = RUN_PARTICLE_WORDS.has(tk.w.toLowerCase()) && core >= 1;
        if (isParticle) { run.push({ tk, particle: true }); prevEnd = tk.e; continue; }
        if (core >= 4 || !validName(tk.w, core === 0)) break;
        run.push({ tk, particle: false }); core++; prevEnd = tk.e;
      }
      while (run.length && run[run.length - 1].particle) run.pop();               // a run cannot end on "de" / "la"
      if (core < 2 || run.filter(r => !r.particle).length < 2) continue;

      const first = lead ? toks[i] : run[0].tk, last = run[run.length - 1].tk;
      // Title-Case-only runs belong to the other passes; here at least one word must be lowercase
      if (!run.some(r => /^\p{Ll}/u.test(r.tk.w))) continue;

      const span = text.slice(first.s, last.e);
      const before = text.slice(Math.max(0, first.s - 50), first.s);
      const after = text.slice(last.e, last.e + 60);
      const nextWord = (after.match(/^\s+([\p{L}][\p{L}\p{M}'’.-]*)/u) || [])[1];
      if (nextWord) {
        const nw = nextWord.toLowerCase().replace(/\.$/, '');
        if (STREET_HEAD_WORDS.has(nw) || RUN_ORG_HEAD_WORDS.has(nw) || STRONG_ORG_HEAD_WORDS.has(nw)) continue;
      }

      const orgAfter = after.match(/^\s*,?\s*(?:of|from|at)\s+(?:the\s+)?([\p{L}&][\p{L}\p{M}&'’-]*)/iu);
      const extendsExisting = findings.some(f => f.patternId === 'nlp_person_name' && f.rawMatch &&
        span.toLowerCase().startsWith(f.rawMatch.trim().toLowerCase()) && f.rawMatch.trim().length < span.length);
      const cued = LC_NAME_BEFORE_CUES.some(re => re.test(before)) || G_B_AFTER_CUE_RE.test(after) ||
        !!(orgAfter && EXTENSIVE_ORGANIZATIONS.has(orgAfter[1].toLowerCase())) || extendsExisting;
      if (!cued) continue;

      const low = span.toLowerCase();
      if (findings.some(f => f.patternId === 'nlp_person_name' && f.rawMatch && f.rawMatch.trim().toLowerCase() === low)) { i = toks.indexOf(last); continue; }
      // the run supersedes any shorter person finding it contains (a name truncated at its lowercase surname)
      for (let x = findings.length - 1; x >= 0; x--) {
        const f = findings[x];
        if (f.patternId === 'nlp_person_name' && f.rawMatch && low.includes(f.rawMatch.trim().toLowerCase())) findings.splice(x, 1);
      }
      findings.push({ patternId: 'nlp_person_name', label: 'Person Name (Lowercase cued)', risk: 'low', rawMatch: span, safeVersion: '[NAME REDACTED]', source: 'C_linguistic', extractionMethod: 'lowercase_cued_name', validated: false });
      i = toks.indexOf(last);
    }
  }

  // Group 4c: the "y" rule for findings made by ANY method (METHOD 3 subject pattern, trigger phrases...). A person finding that contains a
  // standalone "y" is split there unless it is a compound surname: 2+ name words on the left and exactly one word on the right.
  // Single-word pieces are kept only when every piece carries a Person tag ("Maria y Jose").
  // Phase 5: "<Given Surname> y <Surname>" is one Spanish-style name; the METHOD 4 run does not contain the "y", so the two parts arrive as two
  // findings. They are joined only when the left part has 2+ name words and the right part is ONE surname (a hyphenated compound such as
  // "Montenegro-Dela Paz" counts as one). "Maria Santos y Juan Reyes" (right part = two words) and "Juan y Maria" (left part = one word) stay separate.
  function joinNamesAcrossY(findings, text) {
    const persons = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
    for (const a of persons) {
      for (const b of persons) {
        if (a === b) continue;
        const joined = a.rawMatch + ' y ' + b.rawMatch;
        if (!text.includes(joined)) continue;
        const lw = a.rawMatch.split(/\s+/).filter(t => !RUN_PARTICLE_WORDS.has(t.toLowerCase())).length;
        const rt = b.rawMatch.split(/\s+/).filter(t => !RUN_PARTICLE_WORDS.has(t.toLowerCase()));
        const rw = rt.length === 2 && /\p{L}-\p{L}/u.test(rt[0]) ? 1 : rt.length;
        if (lw >= 2 && rw === 1) { a.rawMatch = joined; b.rawMatch = ''; }
      }
    }
    const kept = findings.filter(f => !(f.patternId === 'nlp_person_name' && f.rawMatch === ''));
    findings.length = 0; findings.push(...kept);
  }
  function splitPersonFindingsAtY(findings) {
    const out = [];
    for (const f of findings) {
      if (f.patternId !== 'nlp_person_name' || !f.rawMatch || !/\sy\s/.test(f.rawMatch)) { out.push(f); continue; }
      const toks = f.rawMatch.split(/\s+/), segs = []; let cur = [];
      for (let i = 0; i < toks.length; i++) {
        if (toks[i] === 'y' && cur.length) {
          const j = toks.indexOf('y', i + 1), right = toks.slice(i + 1, j < 0 ? toks.length : j);
          const rightWords = right.filter(t => !RUN_PARTICLE_WORDS.has(t.toLowerCase()));
          const lw = cur.filter(t => !RUN_PARTICLE_WORDS.has(t.toLowerCase())).length;
          // Phase 5: a compound surname "Montenegro-Dela Paz" (hyphenated first part + one word) is ONE surname after "y"
          const rw = rightWords.length === 2 && /\p{L}-\p{L}/u.test(rightWords[0]) ? 1 : rightWords.length;
          if (!(lw >= 2 && rw === 1)) { segs.push(cur); cur = []; continue; }
        }
        cur.push(toks[i]);
      }
      if (cur.length) segs.push(cur);
      if (segs.length < 2) { out.push(f); continue; }
      const singleOk = segs.every(sg => sg.length === 1 && nameHasPersonTag(isolatedNameTags(sg[0])));
      for (const sg of segs) {
        if (sg.length < 2 && !singleOk) continue;
        const txt = sg.join(' ');
        if (!out.some(o => o.rawMatch && o.rawMatch.toLowerCase() === txt.toLowerCase())) out.push(Object.assign({}, f, { rawMatch: txt }));
      }
    }
    findings.length = 0; findings.push(...out);
  }

  // Stage d (mirror rule): a job span must start where the person span ends. The title extension (D10) can absorb the Title-Case words
  // in front of a title ("Hilario Ferrer Regional Manager" -> one nlp_job_title). When a person finding is a proper prefix of such a
  // job finding and the remainder is a dictionary title (or ends in one), the job is re-bounded to the remainder.
  function trimJobSpansOverNames(findings) {
    const persons = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
    if (!persons.length) return;
    findings.forEach(j => {
      if (j.patternId !== 'nlp_job_title' || !j.rawMatch) return;
      const jl = j.rawMatch.toLowerCase();
      for (const p of persons) {
        const pl = p.rawMatch.trim().toLowerCase();
        if (jl.length > pl.length + 1 && jl.startsWith(pl + ' ')) {
          const rest = j.rawMatch.slice(pl.length + 1).trim();
          if (EXTENSIVE_JOB_TITLES.has(rest.toLowerCase()) || EXTENSIVE_JOB_TITLES.has(rest.split(/\s+/).pop().toLowerCase())) { j.rawMatch = rest; break; }
        }
      }
    });
  }

  // Stage e: a token that cannot be part of a person name inside a Title-Case-only prompt: a known non-name word, a person-directed
  // verb, a function word, an honorific, a dictionary job title, or a word Compromise tags as ordinary/closed-class WITHOUT a Person tag.
  // Unknown words (Compromise tags them Noun/Singular only) are NOT splitters, so unfamiliar surnames stay inside the name.
  function isTitleRunSplitter(tok) {
    const w = tok.replace(/[.,;:!?]+$/, ''), lw = w.toLowerCase();
    if (!/^\p{Lu}\p{Ll}/u.test(w) || RUN_PARTICLE_WORDS.has(lw)) return false;
    const tg = isolatedNameTags(w);
    if (nameHasPersonTag(tg)) return false;
    return NON_NAME_WORDS.has(lw) || LEAD_PERSON_VERBS.has(lw) || R7_MESSAGE_LEAD_WORDS.has(lw) || INTERNAL_FUNCTION_WORDS.has(lw) || NAME_HONORIFIC_TOKENS.has(lw) ||
      EXTENSIVE_JOB_TITLES.has(lw) || tg.some(t => COMMON_WORD_TAGS.includes(t) || NAME_CLOSED_TAGS.includes(t));
  }
  // Split a captured run at its splitter tokens; returns [{run, index}] pieces of 2+ tokens, or null when nothing was split.
  // keepFirst: the first token is never a split point (sentence-case runs: a leading title/verb/honorific is stripped, with re-bounding,
  // by the Group 3 pass, as before: "Engineer John Paul Tolentino").
  function splitTitleRun(run, startIndex, keepFirst) {
    const re = /\S+/g; const toks = []; let m;
    while ((m = re.exec(run)) !== null) toks.push({ w: m[0], s: m.index, e: m.index + m[0].length, cut: !(keepFirst && !toks.length) && isTitleRunSplitter(m[0]) });
    // a multi-word dictionary title ("Operations Manager") cuts its own first words too, so "Percival Lacsamana Operations Manager" keeps only the name
    for (let i = 1; i < toks.length; i++) {
      if (!toks[i].cut) continue;
      for (let k = 1; k <= 2 && i - k >= 1; k++) {
        const phrase = toks.slice(i - k, i + 1).map(t => t.w.replace(/[.,]$/, '')).join(' ').toLowerCase();
        if (EXTENSIVE_JOB_TITLES.has(phrase)) for (let j = i - k; j < i; j++) toks[j].cut = true;
      }
    }
    if (!toks.some(t => t.cut)) return null;
    const pieces = []; let cur = [];
    const flush = () => { if (cur.length >= 2) pieces.push({ run: run.slice(cur[0].s, cur[cur.length - 1].e), index: startIndex + cur[0].s }); cur = []; };
    for (const t of toks) { if (t.cut) flush(); else cur.push(t); }
    flush();
    return pieces;
  }

  // Round 5 (items 2 and 11): relationship words and e-mail / guest-list labels are person cues. A name right after one of them is a person.
  const R5_REL = String.raw`(?:roommates?|flatmates?|housemates?|neighbou?rs?|landlords?|landlad(?:y|ies)|tenants?|classmates?|schoolmates?|teammates?|co-?workers?|officemates?|cousins?|in-laws?)`;
  const R5_REL_BEFORE_RE = new RegExp(String.raw`(?<![\p{L}\p{M}])${R5_REL}\s+$`, 'iu');
  const R5_HEADER_BEFORE_RE = /(?<![\p{L}\p{M}])(?:from|to|cc|bcc|attendees?|guests?|invitees?|participants?)\s*:\s*$/i;
  // Round 5 (item 11): the names that follow From: / To: / Cc: / Bcc: / Attendees: / Guest: ("To: Odessa", "Attendees: Perla, Amado and Wilfredo").
  // Each name is one to three Title-Case words; the run stops at a label ("Cc:", "Subject:"), at a word that is evidently not a name and at
  // anything that is not a list separator.
  const R5_HEADER_LABEL_RE = /(?<![\p{L}\p{M}])(?:from|to|cc|bcc|attendees?|guests?|invitees?|participants?)\s*:\s*/giu;
  const R5_LABEL_WORDS = new Set(['cc', 'bcc', 'to', 'from', 'subject', 'date', 'sent', 're', 'fwd', 'attendees', 'attendee', 'guest', 'guests', 'invitees', 'participants', 'agenda', 'time', 'venue', 'location', 'regards', 'thanks']);
  // A single Title-Case word that a label or a relationship word introduces is a name when it is a dictionary name or has a Person tag, or when
  // Compromise has never heard of it and it does not end like an ordinary noun ("Management", "Agreement", "Association").
  function r5LooksLikeName(w) {
    if (isKnownNameWord(w) || nameHasPersonTag(isolatedNameTags(w))) return true;
    return !r5LexiconKnows(w) && !/(?:ment|tion|sion|ness|ity|ance|ence|ship|ism|ing|ics|ies|ers|ors|age|ure|ward|work)$/i.test(w) && !EXTENSIVE_JOB_TITLES.has(w.toLowerCase());
  }
  function r5AddHeaderNames(text, findings) {
    if (!/:/.test(text)) return;
    const one = new RegExp(String.raw`(${NAME_WORD})${NAME_RB}`, 'uy'), sep = /\s*(?:,|;|&|\band\b)\s*/iy;
    const have = new Set(findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch).map(f => f.rawMatch.toLowerCase()));
    const ok = w => { const lw = w.toLowerCase(); return !R5_LABEL_WORDS.has(lw) && !NON_NAME_WORDS.has(lw) && !EXTENSIVE_JOB_TITLES.has(lw) && !isPlaceOrOrgWord(w) && !RUN_ORG_HEAD_WORDS.has(lw) && !STRONG_ORG_HEAD_WORDS.has(lw) &&
      !(isOrdinaryNonNameWord(w) && !nameHasPersonTag(isolatedNameTags(w)) && !isKnownNameWord(w)) &&
      !(/(?:ment|tion|sion|ness|ity|ance|ence|ship|ism|ing|ics|ies|ers|ors|ces|ses)$/i.test(w) && !isKnownNameWord(w)); };
    const tk = w => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const brk = (a, b) => !!R5_BREAKS && R5_BREAKS.has(tk(a) + '\u0001' + tk(b));
    let lm; R5_HEADER_LABEL_RE.lastIndex = 0;
    while ((lm = R5_HEADER_LABEL_RE.exec(text)) !== null) {
      let pos = lm.index + lm[0].length;
      for (let guard = 0; guard < 12; guard++) {
        const words = []; let end = pos;
        for (let k = 0; k < 3; k++) {
          one.lastIndex = end; const m = one.exec(text);
          if (!m || text[end + m[0].length] === ':' || !ok(m[1]) || /^\s+\d/.test(text.slice(end + m[0].length, end + m[0].length + 3))) break;
          if (k > 0 && brk(words[k - 1], m[1])) break;      // a name never runs on to the next line
          words.push(m[1]); end += m[0].length;
          const sp = /^ +/.exec(text.slice(end)); if (!sp || !/^ +\p{Lu}/u.test(text.slice(end))) break;
          end += sp[0].length;
        }
        if (!words.length) break;
        const name = words.join(' ');
        if (words.length === 1 && !r5LooksLikeName(name)) break;
        // an entry that goes on into a word that is not a name ("Cc: Eastwind Packaging Ltd.") is an organization or a phrase, not a name
        if (words.length < 3) {
          const nxt = /^ +(\p{Lu}[\p{L}\p{M}'’-]*)(:?)/u.exec(text.slice(pos + name.length));
          if (nxt && !nxt[2] && !R5_LABEL_WORDS.has(nxt[1].toLowerCase()) && !brk(words[words.length - 1], nxt[1])) break;
        }
        if (!have.has(name.toLowerCase())) { have.add(name.toLowerCase()); findings.push({ patternId: 'nlp_person_name', label: 'Person Name (Header)', risk: 'low', rawMatch: name, safeVersion: '[NAME REDACTED]', source: 'C_linguistic', extractionMethod: 'header_cue', validated: false }); }
        const afterName = pos + name.length;
        sep.lastIndex = afterName; const sm = sep.exec(text);
        if (sm) { pos = afterName + sm[0].length; continue; }
        // one name per line: the next Title-Case word starts a new line
        const nx = /^ +(\p{Lu}[\p{L}\p{M}'’-]*)/u.exec(text.slice(afterName));
        if (nx && brk(words[words.length - 1], nx[1])) { pos = afterName + nx[0].length - nx[1].length; continue; }
        break;
      }
    }
  }
  // Round 5 (item 4): line-break pairs of the text being scanned (set by scan(); null when the text has no line break) and the header /
  // title words that a name run must not take across a line break.
  let R5_BREAKS = null;
  const R5_HEADER_WORDS = new Set(('name names full role roles title titles position positions designation guest guests table tables seat seats department dept company ' +
    'organization organisation address phone mobile email date status notes remarks team teams site project shift id no number age gender sex birthday nationality attendee attendees ' +
    'employee employees patient patients student students member members client clients customer customers contact contacts signed prepared approved noted checked').split(' '));
  function r5HeaderOnly(words) {
    const lows = words.map(w => w.toLowerCase().replace(/[^\p{L}\p{M}'’-]/gu, '')).filter(Boolean);
    if (!lows.length) return true;
    if (EXTENSIVE_JOB_TITLES.has(lows.join(' '))) return true;
    return lows.every(w => R5_HEADER_WORDS.has(w) || EXTENSIVE_JOB_TITLES.has(w) || TITLE_LEVEL_WORDS.has(w) || NAME_LABEL_WORDS.has(w));
  }
  // Splits a name run at its line breaks when a piece is only header / title words, or when the run starts right after a comma (a "Surname,
  // Given" line). Returns the pieces to offer (header pieces are dropped; with minTokens 2 a one-word piece is dropped too), or null.
  function r5SplitRunAtBreaks(text, s, run, toks, minTokens) {
    const tk = w => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    const groups = []; let cur = [toks[0]];
    for (let i = 1; i < toks.length; i++) {
      if (R5_BREAKS.has(tk(toks[i - 1]) + '\u0001' + tk(toks[i]))) { groups.push(cur); cur = []; }
      cur.push(toks[i]);
    }
    groups.push(cur);
    if (groups.length < 2) return null;
    // a line that opens with a label ("Cc:", "Subject:") is a header piece
    const isLabel = g => { const at = run.indexOf(g[0]); return at >= 0 && text[s + at + g[0].length] === ':'; };
    const afterComma = /,\s*$/.test(text.slice(Math.max(0, s - 3), s));
    // (a run of several full names, one per line ("Attendees:" then three lines), is split too: every line holds two or more name words)
    if (!afterComma && !groups.some(g => r5HeaderOnly(g) || isLabel(g)) && !groups.every(g => g.length >= 2)) return null;
    const out = []; let pos = 0;
    for (const g of groups) {
      const at = run.indexOf(g[0], pos); pos = at + g.join(' ').length;
      if (g.length < minTokens || r5HeaderOnly(g) || (g.length === 1 && text[s + at + g[0].length] === ':')) continue;
      out.push({ run: g.join(' '), index: s + at });
    }
    return out;
  }

  // Iterator over name runs in `text`, with the same exec() shape as a global RegExp (result[1] = run, result.index = start).
  // Two clean-ups the regex cannot express: (1) a single leading initial that follows a lowercase word is a sentence end or an
  // ordinary letter ("plan B. Maria Santos"), not part of the name; (2) when 3+ tokens are captured, leading sentence-opener words
  // (conjunction, preposition, determiner, question word, adverb, expression, with no Person tag) are not part of the name.
  function nameRunMatcher(text, runSrc) {
    const re = new RegExp(`${NAME_LB}(${runSrc})${NAME_RB}`, 'gu');
    const queue = [];   // pieces of a run that was split (stage e)
    const emit = (piece, index) => { const o = [piece, piece]; o.index = index; return o; };
    return {
      exec() {
        if (queue.length) { const q = queue.shift(); return emit(q.run, q.index); }
        for (;;) {
          const m = re.exec(text);
          if (!m) return null;
          let s = m.index, run = m[1];
          const lead = run.match(/^((?:\p{Lu}\.\s+)+)/u);
          if (lead && (lead[1].match(/\./g) || []).length === 1 && /\p{Ll}\s+$/u.test(text.slice(0, s))) { s += lead[1].length; run = run.slice(lead[1].length); }
          let toks = run.split(/\s+/);
          while (toks.length >= 3 && /^\p{Lu}\p{Ll}/u.test(toks[0]) && !RUN_PARTICLE_WORDS.has(toks[0].toLowerCase())) {
            const tg = isolatedNameTags(toks[0]);
            if (!tg.some(t => RUN_LEAD_STRIP_TAGS.includes(t)) || nameHasPersonTag(tg)) break;
            const cut = run.indexOf(toks[0]) + toks[0].length;
            const ws = run.slice(cut).match(/^\s+/)[0].length;
            s += cut + ws; run = run.slice(cut + ws); toks = run.split(/\s+/);
          }
          // Round 6: a name run ends at a header label ("To:", "Cc:", "Subject:"): the label word is followed by a colon in the text
          if (toks.length >= 2) {
            let off = 0;
            for (let i = 0; i < toks.length; i++) {
              const at = run.indexOf(toks[i], off); off = at + toks[i].length;
              if (i >= 1 && text[s + off] === ':' && R5_LABEL_WORDS.has(toks[i].toLowerCase())) { run = toks.slice(0, i).join(' '); toks = toks.slice(0, i); break; }
            }
          }
          // Round 5 (item 4): a name run never absorbs a header or title word across a line break ("Guest | Table" / "Serena Alcaraz",
          // "Bernadette Cruzado" / "Site Foreman"), and a "Surname, Given" line never joins the line after it ("Reyes, Pedro" / "Lopez, Ana").
          if (R5_BREAKS && toks.length >= 2) {
            const pieces = r5SplitRunAtBreaks(text, s, run, toks, runSrc === NAME_RUN2 ? 2 : 1);
            if (pieces) { queue.push(...pieces); if (queue.length) { const q = queue.shift(); return emit(q.run, q.index); } continue; }
          }
          // Stage e: a Title-Case-only passage ("Draft An Email For Ana Cruz About The Plan") shows itself by capitalised function words
          // INSIDE the run (in sentence case "An"/"For" are never capitalised mid-phrase) or by a surrounding run of Title-Case words.
          // The whole run is split at the words that cannot be part of a name (isTitleRunSplitter) and each piece of 2+ tokens is offered
          // as a candidate. The Group 3 heading guard (R6) is the anchor test: a piece survives only with a strong cue or when half its
          // tokens carry a Person tag. Otherwise a run longer than six tokens is cut into a six-token name and the rest.
          const styled = toks.length >= 3 && (toks.slice(1).some(t => INTERNAL_FUNCTION_WORDS.has(t.toLowerCase())) || inTitleCaseRun(text, s, s + run.length));
          if (styled) {
            const pieces = splitTitleRun(run, s);
            if (pieces) { queue.push(...pieces); if (queue.length) { const q = queue.shift(); return emit(q.run, q.index); } continue; }
          } else if (toks.length >= 4 && splitTitleRun(run, s, true)) {
            // a 4+ token run in ordinary sentence case that contains words which cannot be part of a name ("Ana Cruz Tarlac State University",
            // "Alvin Dela Rosa Senior Accountant") is split the same way; shorter runs keep the old reject-the-whole-candidate behaviour.
            queue.push(...splitTitleRun(run, s, true)); if (queue.length) { const q = queue.shift(); return emit(q.run, q.index); } continue;
          } else if (toks.filter(t => !RUN_PARTICLE_WORDS.has(t.toLowerCase())).length > 6) {
            // cap: six name words (particles such as "y" or "dela" do not count); the rest is its own candidate
            let cnt = 0, idx = toks.length;
            for (let i = 0; i < toks.length; i++) { if (!RUN_PARTICLE_WORDS.has(toks[i].toLowerCase()) && ++cnt > 6) { idx = i; break; } }
            while (idx > 0 && RUN_PARTICLE_WORDS.has(toks[idx - 1].toLowerCase())) idx--;
            const first = toks.slice(0, idx).join(' '), rest = toks.slice(idx);
            if (rest.length >= 2) queue.push({ run: rest.join(' '), index: s + first.length + 1 });
            run = first; toks = toks.slice(0, idx);
          }
          // Stage d: a person span stops where a job title begins. A trailing dictionary job title (1-3 words) is cut off together with
          // the ordinary-word modifiers directly before it ("Regional", "Branch"), when at least two name tokens remain, the title word
          // is not itself a Person word (Baker, Taylor), and no person cue (honorific, "my name is") sits in front of the run.
          if (toks.length >= 3 && !hasPersonCueAround(text, s, s + run.length)) {
            const plain = toks.map(t => t.replace(/[.,]$/, ''));
            let cutAt = -1;
            for (let n = Math.min(3, plain.length - 2); n >= 1 && cutAt < 0; n--) {
              const win = plain.slice(plain.length - n).join(' ').toLowerCase();
              if (EXTENSIVE_JOB_TITLES.has(win) && !(n === 1 && nameHasPersonTag(isolatedNameTags(plain[plain.length - 1])))) cutAt = plain.length - n;
            }
            if (cutAt >= 2) {
              while (cutAt - 1 >= 2) {
                const pw = plain[cutAt - 1], pt = isolatedNameTags(pw);
                if (TITLE_LEVEL_WORDS.has(pw.toLowerCase()) || (pt.some(t => COMMON_WORD_TAGS.includes(t)) && !nameHasPersonTag(pt))) cutAt--; else break;
              }
              run = toks.slice(0, cutAt).join(' '); toks = toks.slice(0, cutAt);
            }
          }
          // Group 4c: the Spanish/Filipino "y" joins ONE name ("Jose Rizal y Mercado": 2+ name words on the left, a single word on
          // the right). Any other use is a conjunction between two people ("Ana Santos y Ben Cruz", "Maria y Jose"): split there.
          if (toks.includes('y') && toks.indexOf('y') > 0) {
            const segs = []; let cur = [];
            for (let i = 0; i < toks.length; i++) {
              if (toks[i] === 'y' && cur.length) {
                const j = toks.indexOf('y', i + 1), right = toks.slice(i + 1, j < 0 ? toks.length : j);
                const leftWords = cur.filter(t => !RUN_PARTICLE_WORDS.has(t.toLowerCase())).length;
                const rightWords = right.filter(t => !RUN_PARTICLE_WORDS.has(t.toLowerCase())).length;
                if (!(leftWords >= 2 && rightWords === 1)) { segs.push(cur); cur = []; continue; }
              }
              cur.push(toks[i]);
            }
            if (cur.length) segs.push(cur);
            if (segs.length > 1) {
              // "Maria y Jose": two single names are kept only when each carries a Person tag (same anchor as the list rule)
              const singleOk = segs.every(sg => sg.length === 1 && nameHasPersonTag(isolatedNameTags(sg[0])));
              let pos = s;
              for (const sg of segs) {
                const txt = sg.join(' ');
                // the 'y' that separated two segments was consumed: advance past it
                const at = text.indexOf(txt, pos);
                if (at >= 0) { if (sg.length >= 2 || runSrc !== NAME_RUN2 || singleOk) queue.push({ run: txt, index: at }); pos = at + txt.length; }
              }
              if (queue.length) { const q = queue.shift(); return emit(q.run, q.index); }
              continue;
            }
          }
          if (toks.length < 2 && runSrc === NAME_RUN2) continue;
          return emit(run, s);
        }
      }
    };
  }

  // ── Helper: Extract names with honorifics ────────────────────────────────────

  /**
   * Extract person names that are preceded by honorifics (Mr, Ms, Dr, Prof, etc.)
   * Pattern: [Honorific] [FirstName] [LastName] [followed by context]
   * 
   * Examples:
   * - "Ms padua is the head of..." → "padua"
   * - "Sir victorio is the head of..." → "victorio"
   * - "Dr. Smith presented..." → "Smith"
   *
   * @param {string} text - The text to search
   * @returns {Array} array of extracted names
   * @private
   */
  function extractNamesWithHonorific(text) {
    const names = [];
    let match;
    
    while ((match = HONORIFICS.exec(text)) !== null) {
      const honorific = match[1];
      const name = match[2].trim();
      // Group 4: "Sr" after a full name ("Orlando Villacorta Sr. Went home") is the generational suffix, not the honorific "Sr." (Sister).
      if (/^(?:Sr|Esq)$/.test(honorific) && /\p{Lu}[\p{L}\p{M}'’-]*\s+\p{Lu}[\p{L}\p{M}'’-]*\s+$/u.test(text.slice(Math.max(0, match.index - 60), match.index))) continue;
      
      // Filter out common non-PII names
      if (name.length >= 2 && !shouldFilterCommonName(name)) {
        // Check for duplicates
        if (!names.some(n => n.toLowerCase() === name.toLowerCase())) {
          names.push(name);
        }
      }
    }
    
    return names;
  }

  // ── Helper: Extract standalone person names without honorifics ─────────────

  /**
   * Extract standalone 2-3 word capitalized phrases as person names.
   * This catches names mentioned without honorifics or copular construction.
   * 
   * Examples:
   * - "Kyleen Nicdao said..." → "Kyleen Nicdao"
   * - "My colleague John Smith..." → "John Smith"
   * - "Contact Maria Garcia for..." → "Maria Garcia"
   *
   * Important: Filters out common job titles and organizational names to reduce
   * false positives (e.g., "Human Resources", "Product Manager").
   *
   * @param {string} text - The text to search
   * @returns {Array} array of extracted names
   * @private
   */
  function extractStandalonePersonNames(text) {
    const names = [];
    
    // Pattern: 2-3 consecutive capitalized words (typical person name format)
    // Examples: "John Smith", "Maria Garcia Lopez"
    // Does NOT require "is a/an/the" trigger (unlike extractSubjectPositionNames)
    //
    // ★ CRITICAL FIX (DEF-002/DEF-003): This pattern is CASE-SENSITIVE (no /i flag).
    // The previous /gi flag neutralised the [A-Z][a-z]+ capitalization requirement
    // because, under case-insensitivity, [A-Z] and [a-z] both match ANY letter.
    // That caused ordinary lowercase word sequences such as "for missing the",
    // "in davao" and "change" to be captured and reported as person names.
    // Real person names are capitalized, so we require genuine Title-Case tokens.
    const standaloneNamePattern = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\b/g;
    
    // ★ FIX: Possessive pronouns that should NEVER start a person name
    // These are always descriptors, not names (e.g., "My Birthday", "Your Address")
    const possessivePronouns = new Set(['my', 'your', 'his', 'her', 'its', 'our', 'their']);
    
    let match;
    while ((match = standaloneNamePattern.exec(text)) !== null) {
      const potentialName = match[1].trim();
      const words = potentialName.split(/\s+/);
      
      // ★ FIX: CRITICAL — Reject if first word is a possessive pronoun
      // This filters "My Birthday", "Your Address", "His Workplace", etc.
      if (possessivePronouns.has(words[0].toLowerCase())) {
        continue;
      }
      
      // Heuristic 0: Filter non-name words (adjectives, descriptors, etc.)
      // Check if ANY word in the phrase is a known non-name word
      const hasNonNameWord = words.some(word => NON_NAME_WORDS.has(word.toLowerCase()));
      if (hasNonNameWord) {
        continue;  // Skip any phrase containing non-name words like "Heavy"
      }

      // Heuristic 0b: Reject place/country names (e.g. "Saudi Arabia", "Japan").
      if (looksLikePlaceName(potentialName)) {
        continue;
      }

      // ★ NEW GUARD: Reject religion/identity terms (e.g., "Roman Catholic")
      // These are detected by the gazetteer as gazetteer_religion or gazetteer_nationality,
      // not as person names. TrustIdentityTerms is available from terms-identity.js.
      if (typeof TrustIdentityTerms !== 'undefined' && TrustIdentityTerms.containsIdentityTerm(potentialName)) {
        console.debug(`[PATH_C/NAMES] Filtered - identity term: "${potentialName}"`);
        continue;  // Skip religion/identity terms like "Roman Catholic", "Filipino"
      } else if (typeof TrustIdentityTerms === 'undefined') {
        console.debug(`[PATH_C/NAMES] ⚠️  TrustIdentityTerms not available for "${potentialName}"`);
      }
      
      // Heuristic 1: Name must be 3+ characters (lowered from 4 to catch more names)
      if (potentialName.length < 3) continue;
      
      // Heuristic 2: Filter out ONLY extreme cases of organizational terms
      // Be less aggressive to allow real names like "Technology" or "Finance" if they appear as names
      const extremeOrgTerms = [
        'human resource', 'product manager', 'project manager', 'information technology',
        'information system'
      ];
      const lowerName = potentialName.toLowerCase();
      if (extremeOrgTerms.some(term => lowerName.includes(term))) continue;
      
      // Heuristic 3: Use classifier to distinguish from organization names
      // This is the key filter - if it classifies as "organization", skip it
      const classification = classifyNameVsOrganization(potentialName);
      if (classification === "organization") continue;  // Skip if classified as org
      
      // Heuristic 4: Avoid single-word matches (must be 2+ words for safety)
      const wordCount = potentialName.split(/\s+/).length;
      if (wordCount < 2) continue;  // Require at least 2 words
      
      // Heuristic 5: Avoid duplicates
      if (names.some(n => n.toLowerCase() === lowerName)) continue;
      
      names.push(potentialName);
    }
    
    return names;
  }

  // ── Comma-appositive role construct extractor ──────────────────────────────
  //
  // Handles patterns of the form:
  //   "[role-word] [firstname] [lastname], [job-title] at [org]"
  //   e.g. "customer jenny lim, teacher at ateneo"
  //        "patient maria santos, nurse at pgh"
  //
  // These are common in support-ticket / case-note text where names appear in
  // all-lowercase, so the standard Title-Case-requiring extractors miss them.
  //
  // Role-words are nouns that immediately precede a person's name in this context
  // (customer, client, patient, subscriber, member, user, employee, applicant,
  // complainant, vendor, supplier, contractor, student, resident, claimant).
  //
  // Returns an array of { name, jobTitle, org } objects. All three fields may be
  // undefined if not present. Only the fields that were actually matched are set.
  const TICKET_ROLE_WORDS = new Set([
    'customer', 'client', 'patient', 'subscriber', 'member', 'user',
    'employee', 'applicant', 'complainant', 'vendor', 'supplier',
    'contractor', 'student', 'resident', 'claimant', 'account holder',
    'caller', 'sender', 'recipient', 'buyer', 'seller',
  ]);

  /**
   * Extract person name, job title, and organization from comma-appositive
   * constructs: "[role-word] [firstname] [lastname], [job-title] at [org]"
   *
   * Designed for all-lowercase text (support tickets, case notes, chat logs)
   * where the standard Title-Case patterns in extractPersons miss the name.
   *
   * @param {string} text - normalized text (may be mixed/lowercase)
   * @returns {Array<{name: string|undefined, jobTitle: string|undefined, org: string|undefined}>}
   * @private
   */
  function extractAppositiveRoleConstruct(text) {
    if (!text) return [];
    const results = [];

    // Build a single alternation from TICKET_ROLE_WORDS
    const roleAlt = [...TICKET_ROLE_WORDS].map(w => w.replace(/\s+/, '\\s+')).join('|');

    // Pattern: "[role-word] [word1] [word2], [job-title-word(s)] at [org-word(s)]"
    // The comma-appositive may or may not include an "at [org]" part.
    // Name: 1–3 consecutive word characters (lowercase or title-case)
    // Job title: 1–3 words — the continuation stops before the literal word "at"
    //   so "teacher at ateneo" splits correctly: job="teacher", org="ateneo".
    //   The negative lookahead (?!at\b) prevents "at" from being consumed as a
    //   job-title word, forcing the optional "at [org]" branch to match instead.
    // Org: 1–4 words, terminated by comma, sentence boundary, or end of string
    const pattern = new RegExp(
      `\\b(?:${roleAlt})\\s+` +                                          // role-word
      `([a-zA-Z][a-z]+(?:\\s+[a-zA-Z][a-z]+){0,2})` +                   // name (1–3 words)
      `(?:\\s*,\\s*` +                                                    // comma
        `([a-zA-Z][a-z]+(?:\\s+(?!at\\b)[a-zA-Z][a-z]+){0,2})` +        // job title — stops before "at"
        `(?:\\s+at\\s+([a-zA-Z][a-zA-Z0-9]+(?:\\s+[a-zA-Z][a-zA-Z0-9]+){0,3}))?` + // "at [org]"
      `)?`,
      'gi'
    );

    let m;
    while ((m = pattern.exec(text)) !== null) {
      const rawName    = m[1]?.trim();
      const rawJob     = m[2]?.trim();
      const rawOrg     = m[3]?.trim();

      // Guard: skip if name is a known non-name or possessive word
      if (rawName) {
        const firstWord = rawName.split(/\s+/)[0].toLowerCase();
        if (NON_NAME_WORDS.has(firstWord)) continue;
        // Skip pure single common words (prepositions etc.)
        if (rawName.split(/\s+/).length < 2 && NON_NAME_WORDS.has(rawName.toLowerCase())) continue;
      }

      // Guard: skip obvious placeholder/generic single-word "names"
      if (rawName && /^(?:the|a|an|and|or|but|not|this|that)$/i.test(rawName)) continue;

      // Owner item 3: a role word followed by an ordinary word is not a name ("user error", "the buyer pays", "customer service").
      // The construct had no evidence gate: any word pair after a role word was taken as a name. A name word must now be a known
      // given name or surname, or be written with a capital letter and not be an ordinary English / Filipino function word.
      if (rawName) {
        const nameWords = rawName.split(/\s+/);
        const evid = w => isKnownNameWord(w) || (/^\p{Lu}/u.test(w) && !isLexiconOrdinaryWord(w) && !NON_NAME_WORDS.has(w.toLowerCase()));
        if (!nameWords.every(w => evid(w) && !OB_FIL_PARTICLES.has(w.toLowerCase()))) continue;
      }

      const entry = {};
      if (rawName)  entry.name     = rawName;
      if (rawJob)   entry.jobTitle = rawJob;
      if (rawOrg)   entry.org      = rawOrg;

      if (Object.keys(entry).length > 0) {
        // Avoid duplicates within this call
        const isDup = results.some(r =>
          r.name?.toLowerCase() === entry.name?.toLowerCase() &&
          r.jobTitle?.toLowerCase() === entry.jobTitle?.toLowerCase()
        );
        if (!isDup) results.push(entry);
      }
    }

    return results;
  }

  // Appositive phrases that indicate roles/positions
  // Patterns like "is the head of", "is the director of", "serves as", etc.
  const APPOSITIVE_ROLE_PHRASES = [
    /is\s+(?:the\s+)?head\s+(?:of|for)\s+([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
    /is\s+(?:the\s+)?director\s+(?:of|for)\s+([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
    /is\s+(?:the\s+)?chair(?:man|woman|person)?\s+(?:of|for)\s+([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
    /is\s+(?:the\s+)?lead(?:er)?\s+(?:of|for)\s+([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
    /is\s+(?:the\s+)?coordinator\s+(?:of|for)\s+([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
    /is\s+(?:part\s+)?(?:of|in)\s+(?:the\s+)?([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
    /serves\s+as\s+(?:the\s+)?(?:head|director|chair|lead)\s+(?:of|for)\s+([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
    /works?\s+(?:as|for)\s+(?:the\s+)?([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
    /responsible\s+for\s+([A-Za-z0-9&\s,]+?)(?:\.|,|;|$)/gi,
  ];

  // Role indicators in context (words that suggest someone is in a role)
  // e.g., "3 professors as my panelist", "my advisor", "my mentor"
  const ROLE_INDICATORS = [
    'professor', 'professors', 'panelist', 'panelists', 'advisor', 'advisors',
    'mentor', 'mentors', 'instructor', 'instructors', 'teacher', 'teachers',
    'lecturer', 'lecturers', 'chairman', 'chairperson', 'director', 'directors',
    'manager', 'managers', 'head', 'heads', 'coordinator', 'coordinators',
    'specialist', 'specialists', 'consultant', 'consultants', 'officer', 'officers',
    'representative', 'representatives', 'analyst', 'analysts'
  ];

  // ── Helper: Filter common non-PII names ─────────────────────────────────────

  /**
   * Check if a name is a common generic name that should be filtered.
   * Uses a lightweight heuristic instead of relying solely on a dictionary.
   * 
   * @param {string} name - The name to check
   * @param {object} options - Optional flags for context
   * @param {boolean} options.isInSubjectPosition - true if the name appeared before "is a/an"
   * @returns {boolean} true if the name should be filtered out
   * @private
   */
  function shouldFilterCommonName(name, options = {}) {
    if (!name || name.length === 0) return true;
    const lower = name.toLowerCase().trim();
    const firstWord = lower.split(/\s+/)[0];
    
    // If it's in subject position before "is a/an", be more lenient
    // (subject position + capitalization = likely real name)
    if (options.isInSubjectPosition) {
      // Only filter if it's an obvious placeholder
      if (['example', 'test', 'demo', 'sample', 'user', 'admin', 'root'].includes(firstWord)) {
        return true;
      }
      // Allow names that appear in subject position, even if generic
      return false;
    }
    
    // For other contexts, use dictionary + heuristics
    return COMMON_FIRST_NAMES.has(firstWord) || PLACEHOLDER_FULL_NAMES.has(lower.replace(/\s+/g, ' '));
  }

  /**
   * Check if a job title is a common generic title that should be filtered.
   * Uses linguistic heuristics instead of relying solely on dictionary.
   * 
   * ★ FIX: Now checks EXTENSIVE_JOB_TITLES from occupations.csv for positive validation
   * If a title is in the CSV database, it's ALWAYS kept (never filtered).
   * 
   * @param {string} title - The job title to check
   * @param {object} options - Optional flags for context
   * @param {boolean} options.isFromPredicate - true if extracted from "is a/an [title]"
   * @returns {boolean} true if the title should be filtered out
   * @private
   */
  function shouldFilterCommonJobTitle(title, options = {}) {
    if (!title || title.length === 0) return true;
    const lower = title.toLowerCase().trim();
    
    // ★ FIX #1: POSITIVE VALIDATION AGAINST CSV DATABASE
    // If the title is in EXTENSIVE_JOB_TITLES (loaded from occupations.csv), KEEP IT
    if (EXTENSIVE_JOB_TITLES.size > 0) {
      if (EXTENSIVE_JOB_TITLES.has(lower)) {
        console.debug(`[TrustPrompt/linguistic-detector] Job title "${title}" validated against CSV database`);
        return false;  // Don't filter - it's a valid job title from CSV
      }
    }
    
    // If from predicate position ("is a/an X"), be more lenient with filtering
    // Reason: predicate position + article indicates occupational context
    if (options.isFromPredicate) {
      // Only filter obvious non-PII placeholders
      if (['person', 'people', 'employee', 'staff', 'worker', 'thing', 'being'].includes(lower)) {
        return true;
      }
      // Allow most other terms as valid job titles
      return false;
    }
    
    // For other contexts, use dictionary
    return COMMON_JOB_TITLES.has(lower);
  }

  // ── Helper: Filter out common words that aren't organizations ──────────────

  /**
   * Check if a candidate string is a common word that shouldn't be classified as organization.
   * This filters out compromises.js NER false positives like person names, medical terms, verbs, etc.
   *
   * @param {string} candidate - The organization candidate
   * @returns {boolean} true if should be filtered out (not a real organization)
   * @private
   */
  function shouldFilterCommonOrganization(candidate) {
    if (!candidate || candidate.length === 0) return true;
    const lower = candidate.toLowerCase().trim();

    // Filter out common person first/last names (might be misclassified as orgs)
    const commonNames = new Set([
      'paul', 'john', 'james', 'michael', 'david', 'robert', 'william', 'richard',
      'charles', 'joseph', 'thomas', 'alice', 'mary', 'patricia', 'jennifer', 'linda',
      'barbara', 'susan', 'jessica', 'sarah', 'karen', 'nancy', 'betty', 'margaret',
      'smith', 'johnson', 'williams', 'brown', 'jones', 'garcia', 'miller', 'davis',
      'rodriguez', 'martinez', 'hernandez', 'lopez', 'reyes', 'cruz', 'torres', 'nicdao'
    ]);
    if (commonNames.has(lower)) return true;

    // Filter out medical terms that might be misclassified as organizations
    const medicalTerms = new Set([
      'diabetes', 'cancer', 'fever', 'hypertension', 'depression', 'anxiety', 'asthma',
      'arthritis', 'allergies', 'infection', 'virus', 'bacteria', 'treatment', 'medication',
      'diagnosis', 'disease', 'illness', 'condition', 'symptom', 'pain', 'fatigue',
      'headache', 'migraine', 'flu', 'cold', 'cough', 'pneumonia', 'covid', 'mpox'
    ]);
    if (medicalTerms.has(lower)) return true;

    // Filter out common verbs and auxiliary verbs
    const commonVerbs = new Set([
      'have', 'has', 'had', 'do', 'does', 'did', 'be', 'being', 'been',
      'is', 'are', 'was', 'were', 'am', 'will', 'would', 'could', 'should',
      'may', 'might', 'must', 'can', 'need', 'want', 'like', 'love', 'think',
      'know', 'believe', 'say', 'said', 'tell', 'told', 'ask', 'asked', 'give',
      'made', 'make', 'work', 'help', 'go', 'come', 'get', 'take', 'bring'
    ]);
    if (commonVerbs.has(lower)) return true;

    // Filter out single-word common terms that aren't organizations
    // Organizations typically have multiple words or are proper nouns with context
    const singleWordNonOrgs = new Set([
      'and', 'or', 'but', 'the', 'a', 'an', 'this', 'that', 'these', 'those',
      'person', 'people', 'thing', 'stuff', 'item', 'group', 'team', 'member',
      'information', 'data', 'system', 'technology', 'service', 'result', 'file',
      'name', 'file', 'type', 'text', 'content', 'message', 'email', 'phone',
      // ★ FIX (DEF-002): common nouns/verbs fuzzy-matched to org names
      'change', 'changes', 'provider', 'providers', 'company', 'office', 'email',
      'letter', 'speech', 'notice', 'update', 'account', 'payroll', 'income',
      'salary', 'tax', 'fiesta', 'exam', 'class', 'section', 'load', 'rules',
      // ★ FIX (DEF-005): country/place fragments mis-tagged as orgs
      'arabia', 'saudi', 'america', 'africa', 'asia', 'europe', 'manila',
      'luzon', 'visayas', 'mindanao'
    ]);
    
    const words = lower.split(/\s+/).length;
    if (words === 1 && singleWordNonOrgs.has(lower)) {
      return true;
    }

    // Filter out lowercase or all-lowercase single words (unlikely to be org names)
    // Real org names are typically capitalized and/or multi-word
    if (words === 1 && /^[a-z]+$/.test(candidate)) {
      return true;
    }

    return false;
  }

  // ── Helper: ambiguous single-word organization names ───────────────────────
  /**
   * The organizations dictionary contains many single-word entries that are also
   * ordinary English words or brand names ("Target", "Apple", "Shell", "Visa").
   * An exact dictionary hit alone is not evidence that the user is disclosing an
   * employer. For a single-word match we therefore require an employment or
   * affiliation cue earlier in the same sentence (or a corporate suffix right
   * after it). Multi-word organization names are specific enough to keep as-is.
   *
   * @param {string} text - Full text being scanned
   * @param {string} orgRaw - The matched organization string
   * @returns {boolean} true if the match should be dropped as a general word
   * @private
   */
  function isAmbiguousSingleWordOrg(text, orgRaw) {
    if (!orgRaw || /\s/.test(orgRaw.trim())) return false;  // multi-word: keep

    const re = new RegExp('\\b' + escapeRegex(orgRaw.trim()) + '\\b', 'gi');
    let m;
    while ((m = re.exec(text)) !== null) {
      // Same-sentence text before the match
      const before = text.slice(0, m.index).split(/[.!?;\n]/).pop();
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 16);

      const employmentCue = /\b(?:work(?:s|ed|ing)?|employ(?:ed|ee|er)?|intern(?:s|ed|ing|ship)?|join(?:s|ed|ing)?|hired|hiring|resign(?:s|ed)?|laid\s+off|staff|colleague|coworker|co-worker|boss|manager|supervisor|affiliated|member|alumn(?:us|a|i)|studied|studying|graduated)\b/i.test(before);
      const corporateSuffix = /^\s*,?\s*(?:inc|corp|corporation|ltd|limited|llc|llp|co|company|group|holdings)\b/i.test(after);

      // The verb list above misses the affiliation frames people actually write: "<First> <Last> of <Org>",
      // "<job title> from <Org>", "From: <Name>, <Org>" and the same frames in lowercase chat. hasOrgAffiliationCue()
      // (Group 13) already knows them; consulting it keeps the two filters from disagreeing about the same word
      // ("Rodel Aquino of PLDT" was dropped here while Group 13 would have kept it).
      const affiliationFrame = hasOrgAffiliationCue(text, m.index);

      if (employmentCue || corporateSuffix || affiliationFrame) return false;  // genuine affiliation
    }
    return true;  // only ever appears as a plain word
  }

  // ── Helper: Find organization in CSV database (reverse lookup) ──────────────

  /**
   * ★ FIX #2: Reverse lookup for organizations in GOVERNANCE_ORGANIZATIONS CSV database.
   * 
   * Search for mentions of known organizations within the text.
   * This catches organizations like "University of Santo Tomas" that might be missed
   * by regex extraction patterns.
   * 
   * Strategy:
   * 1. Exact substring match (case-insensitive) — ONLY method used to prevent false positives
   * 2. Return canonical organization name if found
   * 
   * NOTE: Fuzzy matching removed due to false positives (e.g., "university of santo" matching "University of Santo Tomas")
   * Fuzzy matching is too aggressive and requires too many heuristics to disambiguate.
   * 
   * @param {string} text - The text to search
   * @returns {Array} array of found organizations with metadata
   * @private
   */
  function findOrganizationsInCSV(text) {
    const found = [];
    
    if (!text || text.length === 0 || EXTENSIVE_ORGANIZATIONS.size === 0) {
      return found;
    }
    
    const textLower = text.toLowerCase();
    
    for (const org of EXTENSIVE_ORGANIZATIONS) {
      const orgLower = org.toLowerCase();
      
      // ★ EXACT SUBSTRING MATCH ONLY: Check if organization appears in text
      // This is the most reliable method — only detect if full org name appears
      // 
      // Examples of what this catches:
      // - "I work at University of Santo Tomas" → matches "university of santo tomas"
      // - "She is a librarian at Accenture Inc" → matches "accenture inc"
      // 
      // Examples of what this doesn't catch (correctly filtered):
      // - "she is a librarian in university of santo" → does NOT match (incomplete)
      // - "university of santo tomas" in CSV but text only has "university of santo" → no match
      if (textLower.includes(orgLower)) {
        // ★ NEW: Filter out code patterns (prevent "script" in "terms-organizations.js" from being flagged)
        if (isCodePattern(text, org)) {
          console.debug(`[PATH_C/findOrganizationsInCSV] Filtered code pattern: "${org}" (appears as code element)`);
          continue;  // Skip code patterns
        }
        
        // Avoid duplicates
        if (!found.some(f => f.name.toLowerCase() === org.toLowerCase())) {
          found.push({
            name: org,
            source: 'csv_exact_match',
            confidence: 'high'
          });
        }
        continue;  
      }
    }
    
    return found;
  }

  // ── Helper: Detect if text is a code pattern ───────────────────────────────
  /**
   * FILTER: Reject findings that are actually code patterns (variables, assignments, etc).
   * 
   * This prevents Path C from misclassifying code elements as organizations/persons.
   * For example: "const myValue = 5;" should NOT trigger nlp_organization on "myValue".
   * 
   * Code pattern indicators:
   * - Contains assignment operators (=, :)
   * - camelCase or snake_case identifiers
   * - Common programming keywords (const, let, var, function, class, etc)
   * - Semicolons
   * - Parentheses/braces in close proximity
   *
   * @param {string} text - Full surrounding text context
   * @param {string} candidate - The candidate word being evaluated
   * @returns {boolean} true if appears to be code, should filter out
   * @private
   */
  function isCodePattern(text, candidate) {
    if (!candidate || candidate.length === 0) return false;

    // Pattern 1: Explicit code keywords — if text has code keywords, flag any identifier-like candidate
    const codeKeywords = /\b(const|let|var|function|class|return|async|await|import|export|interface|type|enum|if|for|while|switch|case|default|break|continue|new|this|super|extends|implements)\b/gi;
    if (codeKeywords.test(text)) {
      // If text contains code keywords AND candidate is not a typical person/org name
      // Typical names are multi-word or have all capitals (LIKE "JOHN" or "Inc" at the end)
      const isTypicalName = /\s/.test(candidate) || /^[A-Z]{2,}$/.test(candidate);
      if (!isTypicalName) {
        // Single word or mixed case in code context = likely variable
        if (/[a-z][a-zA-Z0-9]*[A-Z]/.test(candidate) || /_[a-z]/.test(candidate)) {
          return true;  // camelCase or snake_case in code context
        }
      }
    }

    // Pattern 2: Assignment operators nearby — strong indicator of code
    const candidateIndex = text.toLowerCase().indexOf(candidate.toLowerCase());
    if (candidateIndex === -1) return false;
    
    const contextWindow = text.slice(Math.max(0, candidateIndex - 50), 
                                     Math.min(text.length, candidateIndex + candidate.length + 50));
    
    // If surrounded by code punctuation/operators, it's likely code
    const hasAssignmentOp = /\s*=\s*|;\s*$|:\s*/.test(contextWindow);
    const hasBraces = /[{}()\[\]]/.test(contextWindow);
    
    if ((hasAssignmentOp || hasBraces) && !(/\s/.test(candidate))) {
      // Single word surrounded by code markers = variable, not a name
      return true;
    }

    // Pattern 3: camelCase or snake_case without capital at start (strong code indicator)
    const isCamelCase = /^[a-z]+[a-z0-9]*[A-Z]/.test(candidate);
    const isSnakeCase = /_/.test(candidate) && /^[a-z_0-9]+$/.test(candidate);
    
    if ((isCamelCase || isSnakeCase) && candidate.length >= 2) {
      // These patterns almost never appear in person or org names
      return true;
    }
    
    // Pattern 4: Standalone code keywords themselves
    const standalonKeywords = /^(const|let|var|function|class|return|if|else|for|while|do|switch|case|default|break|continue|new|this|import|export|from|as)$/i;
    if (standalonKeywords.test(candidate)) {
      return true;
    }

    // ★ PATTERN 5: Generic programming terms in code contexts (NEW)
    // "script", "file", "code", "config", "data", etc. in file paths or code references
    // These should NOT be flagged as organizations even if they appear in the text
    const genericCodeTerms = new Set([
      'script', 'scripts', 'code', 'file', 'files', 'config', 'configs', 'data', 
      'class', 'function', 'method', 'module', 'component', 'page', 'route', 'view',
      'model', 'schema', 'template', 'service', 'handler', 'util', 'helper', 'hook',
      'test', 'tests', 'spec', 'specs', 'build', 'dist', 'src', 'lib', 'utils'
    ]);
    
    const candidateLower = candidate.toLowerCase();
    if (genericCodeTerms.has(candidateLower)) {
      // Check if this appears in a code-like context (has file extensions, paths, etc)
      const hasCodeContext = /\.(js|ts|jsx|tsx|py|java|cs|rb|go|rs|php|html|css|json|yaml|xml|sql)\b/i.test(text) ||
                            /(?:terms-|_\.js|-file|-script|-config|\.js|\.ts)/.test(text) ||
                            /\b(?:api_?key|error|returning|keeps?|config|const|let|var|function|class|import|require|export)\b/i.test(text) ||
                            /\b(?:file|path|directory|folder|import|require|export|function|class|const|let|var|json|xml|html)\b/i.test(contextWindow);
      
      if (hasCodeContext) {
        return true;  // It's a generic programming term in code context
      }
    }

    return false;
  }

  // ── Helper: Extract names from subject position without honorifics ──────────

  /**
   * ALGORITHM: Extract person names that appear in subject position before "is a/an/the".
   * 
   * Key insight: In English, the subject of a copular sentence (before "is") is typically
   * a proper noun when capitalized. This lets us detect names without honorifics.
   * 
   * Pattern: [Capitalized Word(s)] + "is a/an/the" → subject is likely a name
   * 
   * Examples:
   * - "Maria is a human resource manager" → "Maria"
   * - "Marie is a software engineer" → "Marie"
   * - "John Smith is the head of IT" → "John Smith"
   * - "Dr. Smith is the director" → "Smith" (also caught by honorific pattern)
   *
   * NOT captured:
   * - "The manager is responsible" (subject "manager" is common noun, all-lowercase)
   * - "management is complex" (common noun, lowercase)
   *
   * @param {string} text - The text to search
   * @returns {Array} array of extracted subject-position names
   * @private
   */
  function extractSubjectPositionNames(text) {
    const names = [];
    
    // Pattern: 1-3 capitalized words followed by "is a", "is an", or "is the"
    // Requires at least one capital letter to avoid matching common nouns
    // Stop at sentence boundaries or common conjunctions
    // ★ FIX: CASE-SENSITIVE (no /i). Under /i the [A-Z][a-z]+ subject matched
    // lowercase common nouns too, so "My mother is a retired nurse" captured
    // "mother" as a name. The subject of a name-introducing copular clause is a
    // proper noun, so we require genuine Title Case; the "is a/an/the" trailer
    // stays lowercase as written.
    const subjectPattern = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?(?:\s+[A-Z][a-z]+)?)\s+is\s+(?:a|an|the)\s+/g;
    
    let match;
    while ((match = subjectPattern.exec(text)) !== null) {
      const potentialName = match[1].trim();
      
      // Heuristic 1: Must be 2+ characters
      if (potentialName.length < 2) continue;
      
      // Heuristic 2: Must start with capital letter (strong indicator of proper noun)
      if (!/^[A-Z]/.test(potentialName)) continue;
      
      // Heuristic 3: If single word, require 3+ characters to avoid false positives like "Jo"
      const words = potentialName.split(/\s+/);
      if (words.length === 1 && potentialName.length < 3) continue;
      
      // Heuristic 3b: A single capitalized word needs proper-noun evidence (same rule as scan METHOD 3)
      if (words.length === 1 && !hasProperNounEvidence(potentialName)) continue;

      // Heuristic 4: Filter obvious non-names (using subject position context)
      if (shouldFilterCommonName(potentialName, { isInSubjectPosition: true })) continue;
      
      // Heuristic 5: Avoid duplicates
      if (names.some(n => n.toLowerCase() === potentialName.toLowerCase())) continue;
      
      names.push(potentialName);
    }
    
    return names;
  }

  // ── Helper: Extract job titles from predicate position ──────────────────────

  /**
   * ALGORITHM: Extract job titles from predicate position after "is a/an/the".
   * 
   * CLEAN EXTRACTION: Capture ONLY the job title, not context.
   * (Fix: Don't capture "librarian at" or "librarian in the" — just "librarian")
   * (Fix: Don't capture single letters like "i" in "librarian i")
   *
   * Key insight: In English, occupations follow copular verbs with articles:
   * - "[Name] is a [JOB PHRASE]"
   * - "[Name] is an [JOB PHRASE]"  
   * - "[Name] is the [JOB PHRASE] of [ORG]"
   * - "[Pronoun] is a [JOB PHRASE]" — includes pronouns (she, he, they, etc.)
   *
   * Strategy:
   * 1. Match pattern "[Name or Pronoun] is a/an/the [PHRASE]" 
   * 2. Extract phrase up to natural boundaries (prepositions with space after, punctuation)
   * 3. Stop at: " at ", " in ", " for ", " of " (prepositions with spaces)
   * 4. Reject any title containing single letters (e.g., "librarian i" → invalid)
   * 5. Return ONLY the job title without context
   *
   * Examples:
   * - "Maria is a human resource manager" → "human resource manager"
   * - "she is a librarian at university" → "librarian" (stops at " at ")
   * - "she is a librarian in university of santo" → "librarian" (stops at " in ")
   * - "John is the head of IT" → "head" (stops at " of ")
   * - "Sarah is an administrative assistant" → "administrative assistant"
   * - "Michael is a senior software engineer at Google" → "senior software engineer"
   * - "they are lawyers" → "lawyers"
   *
   * @param {string} text - The text to search
   * @returns {Array} array of extracted job title phrases (clean only)
   * @private
   */
  function extractPredicateJobTitles(text) {
    const titles = [];
    
    // Helper: Validate that a title doesn't contain isolated single letters (like "i")
    function hasValidWords(title) {
      // Split by spaces and check each word is 2+ characters
      const words = title.split(/\s+/);
      return words.every(word => word.length >= 2);
    }
    
    // ★ NEW: Case-insensitive pattern to catch "Gynecologist", "GYNECOLOGIST", "gynecologist", etc.
    // Pattern 1: "[Name or Pronoun] is a [job phrase]"
    // Capture until: preposition + space, or punctuation, or end of string
    const predicatePatternA = /\b(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?|[a-z]+)\s+is\s+a\s+([a-z]+(?:\s+[a-z]+)*)(?=\s+(?:at|in|for|of|by|and|or)|[.,;!?]|$)/gi;
    
    let match;
    while ((match = predicatePatternA.exec(text)) !== null) {
      let title = match[1].trim();
      
      // Additional cleanup: remove trailing prepositions if any slipped through
      title = title.replace(/\s+(?:at|for|in|of|by|and|or)\s*$/i, '').trim();
      
      // Heuristic 1: Must be 2+ characters
      if (title.length < 2) continue;
      
      // Heuristic 2: Reject titles with single-letter words (e.g., "librarian i")
      if (!hasValidWords(title)) continue;
      
      // Heuristic 3: Filter obvious non-titles
      if (shouldFilterCommonJobTitle(title, { isFromPredicate: true })) continue;
      
      // Heuristic 4: Avoid duplicates
      if (titles.some(t => t.toLowerCase() === title.toLowerCase())) continue;
      
      titles.push(title);
    }
    
    // Pattern 2: "[Name or Pronoun] is an [job phrase]"
    const predicatePatternAn = /\b(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?|[a-z]+)\s+is\s+an\s+([a-z]+(?:\s+[a-z]+)*)(?=\s+(?:at|in|for|of|by|and|or)|[.,;!?]|$)/gi;
    
    while ((match = predicatePatternAn.exec(text)) !== null) {
      let title = match[1].trim();
      title = title.replace(/\s+(?:at|for|in|of|by|and|or)\s*$/i, '').trim();
      
      if (title.length < 2) continue;
      if (!hasValidWords(title)) continue;
      if (shouldFilterCommonJobTitle(title, { isFromPredicate: true })) continue;
      if (titles.some(t => t.toLowerCase() === title.toLowerCase())) continue;
      
      titles.push(title);
    }
    
    // Pattern 3: "[Name or Pronoun] is the [job phrase]"
    const predicatePatternThe = /\b(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?|[a-z]+)\s+is\s+the\s+([a-z]+(?:\s+[a-z]+)*)(?=\s+(?:at|in|for|of|by|and|or)|[.,;!?]|$)/gi;
    
    while ((match = predicatePatternThe.exec(text)) !== null) {
      let title = match[1].trim();
      title = title.replace(/\s+(?:at|for|in|of|by|and|or)\s*$/i, '').trim();
      
      if (title.length < 2) continue;
      if (!hasValidWords(title)) continue;
      if (shouldFilterCommonJobTitle(title, { isFromPredicate: true })) continue;
      if (titles.some(t => t.toLowerCase() === title.toLowerCase())) continue;
      
      titles.push(title);
    }
    
    // ★ ENHANCED: Pattern for mixed case like "Gynecologist" at start of sentence
    // Pattern 3b: "Capitalized word" or "Capitalized Multi-Word" standing alone as job predicate
    // This catches cases where NLP might not match the copular pattern perfectly
    // Examples: "Gynecologist." at end of sentence, "Gynecologist," in lists
    const predicateCapitalizedPattern = /(?:^|\s+|\(|\[)([A-Z][a-z]+(?:\s+[a-z]+){0,2})(?=[\.,;!?\)]|$|\n)/gi;
    while ((match = predicateCapitalizedPattern.exec(text)) !== null) {
      let title = match[1].trim();
      
      // Only process if it looks like a job title (in appropriate context)
      // Must be 3+ characters to avoid single words
      if (title.length < 3) continue;
      
      // Check against CSV database FIRST
      const titleLower = title.toLowerCase();
      if (EXTENSIVE_JOB_TITLES.size > 0 && EXTENSIVE_JOB_TITLES.has(titleLower)) {
        if (!titles.some(t => t.toLowerCase() === titleLower)) {
          console.debug(`[TrustPrompt/linguistic-detector] Enhanced pattern found job title: ${title}`);
          titles.push(title);
        }
      }
    }
    
    // Pattern 4: Extract individual job-indicator words from predicate context
    const jobIndicators = [
      'manager', 'engineer', 'director', 'coordinator', 'specialist', 'consultant',
      'analyst', 'assistant', 'designer', 'developer', 'officer', 'representative',
      'advocate', 'architect', 'administrator', 'supervisor', 'lead', 'head',
      'chief', 'coordinator', 'handler', 'officer', 'executive', 'strategist',
      'planner', 'auditor', 'inspector', 'supervisor', 'correspondent',
      'physician', 'doctor', 'nurse', 'therapist', 'teacher', 'professor',
      'lawyer', 'attorney', 'accountant', 'pharmacist', 'technician',
      'gynecologist', 'cardiologist', 'dentist', 'surgeon'  // ★ Added medical specialties
    ];
    
    for (const indicator of jobIndicators) {
      const indicatorPattern = new RegExp(`\\bis\\s+a(?:n)?\\s+${indicator}\\b`, 'gi');
      if (indicatorPattern.test(text)) {
        if (!titles.some(t => t.toLowerCase().includes(indicator.toLowerCase()))) {
          titles.push(indicator);
        }
      }
    }
    
    // Pattern 5: "works as a [job]" or "works as an [job]"
    // Must stop before "in" or other prepositions
    const worksAsPattern = /\b(?:works?|employed?)\s+as\s+a(?:n)?\s+([a-z]+(?:\s+[a-z]+)?)(?=\s+(?:at|in|for|,)|[.,;!?]|$)/gi;
    while ((match = worksAsPattern.exec(text)) !== null) {
      let title = match[1].trim();
      if (title.length >= 2 && !shouldFilterCommonJobTitle(title, { isFromPredicate: true })) {
        if (!titles.some(t => t.toLowerCase() === title.toLowerCase())) {
          titles.push(title);
        }
      }
    }
    
    return titles;
  }

  /**
   * ★ MISSING FUNCTION: Extract organizations from contextual patterns
   * 
   * Detects organizations in patterns like:
   * - "is the head of [ORG]"
   * - "is part of [ORG]"  
   * - "works at [ORG]"
   * - "works for [ORG]"
   * - Standalone acronyms like "OICT", "Google"
   *
   * This function was being called but was never defined, causing organizations
   * to be extracted incorrectly or not at all.
   *
   * @param {string} text - The text to search
   * @returns {Array} array of extracted organization names
   * @private
   */
  function extractOrganizationContexts(text) {
    const orgs = [];

    // Pattern 1: "in the [ORG]" where ORG is complete words until sentence end
    // CRITICAL: Match complete words from "the" onwards, capturing until:
    // - End of sentence (. , ; or $)
    // - NOT at word boundary inside organization name like "santo" before "tomas"
    // Use word-based matching: each word is [a-z]+ separated by \s+
    const headOfPattern = /\bin\s+the\s+([a-z]+(?:\s+[a-z]+)*?)(?=\s*(?:\.|\,|;|$))/gi;
    let match;
    while ((match = headOfPattern.exec(text)) !== null) {
      let org = match[1].trim();
      // Remove trailing prepositions/conjunctions
      org = org.replace(/\s+(?:and|or|at)\s*$/i, '').trim();

      if (org.length >= 3 && !['the', 'a', 'an', 'that', 'this', 'who', 'which'].includes(org.toLowerCase())) {
        if (!orgs.some(o => o.toLowerCase() === org.toLowerCase())) {
          console.debug(`[extractOrganizationContexts] Pattern 1 (in the): found "${org}"`);
          orgs.push(org);
        }
      }
    }

    // Pattern 1b: "is the head/director of [ORG]"
    const headOfPattern2 = /\bis\s+(?:the\s+)?(?:head|chief|director|coordinator|manager)\s+of\s+([a-z]+(?:\s+[a-z]+)*?)(?=\s*(?:\.|\,|;|$))/gi;
    while ((match = headOfPattern2.exec(text)) !== null) {
      let org = match[1].trim();
      org = org.replace(/\s+(?:and|or|at)\s*$/i, '').trim();

      if (org.length >= 3 && !['the', 'a', 'an', 'that', 'this', 'who', 'which'].includes(org.toLowerCase())) {
        if (!orgs.some(o => o.toLowerCase() === org.toLowerCase())) {
          console.debug(`[extractOrganizationContexts] Pattern 1b (is head of): found "${org}"`);
          orgs.push(org);
        }
      }
    }

    // Pattern 2: "works at/for [ORG]" or "employed at [ORG]"
    // Match complete words until sentence boundary
    const worksAtPattern = /\b(?:works?|employed?|working)\s+(?:at|by|for|with)\s+(?:the\s+)?([a-z]+(?:\s+[a-z]+)*?)(?=\s*(?:\.|\,|;|$))/gi;
    while ((match = worksAtPattern.exec(text)) !== null) {
      let org = match[1].trim();
      org = org.replace(/\s+(?:and|or|which|where)\s*$/i, '').trim();

      if (org.length >= 3 && !['the', 'a', 'an', 'that', 'this', 'there'].includes(org.toLowerCase())) {
        if (!orgs.some(o => o.toLowerCase() === org.toLowerCase())) {
          console.debug(`[extractOrganizationContexts] Pattern 2 (works at): found "${org}"`);
          orgs.push(org);
        }
      }
    }

    // Pattern 3: Standalone acronyms like "OICT", "Google", "IBM"
    // Match either uppercase acronyms or capitalized words
    const acronymPattern = /\b([A-Z]{2,5}|[A-Z][a-z]+)\b(?!\w)/gi;
    const blacklist = new Set(['THE', 'AND', 'FOR', 'WITH', 'FROM', 'THAT', 'THIS', 'KYL', 'NIC']);

    while ((match = acronymPattern.exec(text)) !== null) {
      const org = match[1].trim();

      if (org.length >= 2 && !blacklist.has(org.toUpperCase())) {
        if (!orgs.some(o => o.toLowerCase() === org.toLowerCase())) {
          console.debug(`[extractOrganizationContexts] Pattern 3 (acronym): found "${org}"`);
          orgs.push(org);
        }
      }
    }

    return orgs;
  }

  function extractFromAppositives(text) {
    const roles = [];
    const organizations = [];
    
    // ★ CRITICAL FIX: These patterns should ONLY extract roles, NOT organizations
    // Organizations are extracted via extractOrganizationContexts() which handles CSV validation
    // This function is for extracting role titles from copular constructions like:
    // - "She is the head of X" → extract role "head"
    // - "He is responsible for X" → extract role "responsible for"
    
    // Pattern 1: "is the head of [ROLE/ORG]" 
    // Extract ONLY the role word (head), NOT what follows (the org)
    let match = /\bis\s+(?:the\s+)?(head|director|chair|leader|coordinator|manager|officer|specialist)\s+(?:of|for|in)\s+/gi.exec(text);
    if (match) {
      const role = match[1].trim();
      if (role.length >= 2 && !shouldFilterCommonJobTitle(role)) {
        roles.push(role);
      }
    }
    
    // Pattern 2: "is part of [ORG]" - SKIP, don't extract
    // This was causing "university of santo" → incomplete extraction
    // Let extractOrganizationContexts() handle organization extraction instead
    
    // Pattern 3: "is the [role] of [something]" - extract only the role
    match = /\bis\s+(?:the\s+)?([a-z]+?)\s+(?:of|for|in)\s+(?:the\s+)?(?:department|division|team|group|network|security|infrastructure)/gi.exec(text);
    if (match) {
      const role = match[1].trim();
      if (role.length >= 2 && role.length <= 20 && !shouldFilterCommonJobTitle(role)) {
        roles.push(role);
      }
    }
    
    // Pattern 4: "responsible for [ROLE/RESPONSIBILITY]" 
    // Extract ONLY role indicators, not the full phrase
    match = /\bresponsible\s+for\s+(?:the\s+)?([a-z]+(?:\s+[a-z]+){0,2})(?:\.|,|;|and|or|$)/gi.exec(text);
    if (match) {
      const phrase = match[1].trim();
      // Only keep if it looks like a role (short phrase, no "university", etc.)
      if (phrase.length >= 2 && phrase.length <= 30 && 
          !phrase.toLowerCase().includes('university') &&
          !phrase.toLowerCase().includes('department of') &&
          !shouldFilterCommonJobTitle(phrase)) {
        roles.push(phrase);
      }
    }
    
    // Pattern 5: "serves as [ROLE]" - extract the role only
    match = /\bserves\s+as\s+(?:the\s+)?(head|director|chair|lead|manager|officer|coordinator)\b/gi.exec(text);
    if (match) {
      const role = match[1].trim();
      if (role.length >= 2 && !shouldFilterCommonJobTitle(role)) {
        roles.push(role);
      }
    }
    
    return { 
      roles: [...new Set(roles)],  // Deduplicate
      organizations: []  // ★ CRITICAL: Return EMPTY array - don't extract orgs here!
    };
  }

  // ── Helper: Heuristics to distinguish names from organizations ──────────────

  /**
   * ALGORITHM: Distinguish personal names from organization names.
   *
   * Key insight: Personal names and organization names have distinct patterns:
   *
   * Personal Names typically:
   * - 2-3 words (FirstName LastName, or FirstName MiddleName LastName)
   * - Each word is 2-10 characters (typical name syllable length)
   * - Pattern: [Capitalized] [Capitalized] or [Capitalized] [Capitalized] [Capitalized]
   * - Examples: "Maria Santos", "John Smith", "Kyleen Nicdao"
   *
   * Organization Names typically:
   * - 2+ words with specific structural markers:
   *   - Include prepositions: "of", "for", "and" (e.g., "University of Santo Tomas")
   *   - Include functional words: "Department", "Division", "Group", "Inc", "Ltd", "Co"
   *   - Acronyms: all-caps 2-5 character sequences (e.g., "IBM", "Google", "OICT")
   *   - Longer compound words (5+ words total)
   * - Contain numbers (e.g., "3M", "3Com")
   * - Examples: "University of Santo Tomas", "Department of IT", "Google Inc"
   *
   * FIX: Improved name/org disambiguation with better defaults:
   * - If text contains org indicator words (Inc, Ltd, Corp, Department, etc.) → org
   * - If text contains prepositions (of, for, in, at) → favor org
   * - Default for ambiguous 2-3 word text: favor ORG if no strong name signals
   *
   * @param {string} text - The candidate text to classify
   * @returns {string} "name" | "organization" | "unknown"
   * @private
   */
  function classifyNameVsOrganization(text) {
    if (!text || text.length < 2) return "unknown";
    
    const lower = text.toLowerCase();
    const words = text.split(/\s+/);
    
    // ★ FILTER: First-person copular patterns are NEVER organizations ★
    // These patterns introduce personal descriptions (names, roles, states), not orgs
    // Examples: "i am kyleen", "you are the manager", "they are consultants"
    const firstPersonCopularPattern = /^(?:i\s+am|you\s+are|we\s+are|they\s+are|she\s+is|he\s+is)\s+/i;
    if (firstPersonCopularPattern.test(text)) {
      return "name";  // First-person patterns always introduce names/descriptions, not organizations
    }
    
    // ★ QUICK WIN: Check for explicit org indicator words FIRST ★
    const explicitOrgWords = new Set([
      'inc', 'corp', 'co', 'ltd', 'llc', 'llp', 'gmbh', 'ag', 'nv', 'sa',
      'department', 'dept', 'division', 'div', 'unit', 'group', 'team', 'bureau',
      'agency', 'administration', 'admin', 'institute', 'institutes', 'university', 'universities',
      'college', 'colleges', 'school', 'schools', 'academy', 'academies',
      'hospital', 'hospitals', 'clinic', 'clinics', 'bank', 'banks', 'fund', 'funds',
      'association', 'associations', 'society', 'societies', 'enterprises', 'enterprise',
      'organization', 'organizations', 'org', 'council', 'councils', 'committee',
      'board', 'foundation', 'foundations', 'cooperative', 'cooperatives',
      'ministry', 'office', 'offices', 'authority', 'center', 'centre', 'centers',
      'service', 'services', 'network', 'systems', 'holdings', 'ventures', 'solutions',
      'company', 'companies', 'corporation', 'corporations'
    ]);
    const hasExplicitOrgWord = words.some(w => explicitOrgWords.has(w.toLowerCase()));
    if (hasExplicitOrgWord) {
      return "organization";  // ★ EARLY RETURN: Org indicator overrides everything
    }
    
    // ★ NAME INDICATORS ★
    let nameScore = 0;
    
    // Name pattern: 2-3 capitalized words of typical name length
    if (words.length >= 2 && words.length <= 3) {
      const allWordsProperLength = words.every(w => w.length >= 2 && w.length <= 12);
      if (allWordsProperLength) {
        nameScore += 2;  // Strong name signal
      }
    }
    
    // Each word starts with capital letter (proper noun indicator)
    const allCapitalized = words.every(w => /^[A-Z]/.test(w));
    if (allCapitalized && words.length <= 3) {
      nameScore += 1;
    }
    
    // Words are typical name words (not common org indicators)
    const namePatternWords = ['saint', 'san', 'de', 'la', 'von', 'van', 'el'];  // Common in names
    const hasNameWords = words.some(w => namePatternWords.includes(w.toLowerCase()));
    if (hasNameWords && words.length <= 3) {
      nameScore += 1;
    }
    
    // ★ ORGANIZATION INDICATORS ★
    let orgScore = 0;
    
    // Presence of prepositions (strong org signal)
    const hasPrepositions = /\s(of|for|and|in|at|by|from|with)\s/i.test(' ' + text + ' ');
    if (hasPrepositions) {
      orgScore += 2;
    }
    
    // Presence of functional org words
    const orgWords = [
      'company', 'corporation', 'corp', 'inc', 'ltd', 'llc', 'llp', 'gmbh',
      'department', 'dept', 'division', 'unit', 'group', 'team', 'bureau',
      'agency', 'administration', 'institute', 'institute', 'university', 'college',
      'school', 'hospital', 'clinic', 'bank', 'fund', 'association', 'society',
      'organization', 'org', 'council', 'committee', 'board', 'foundation',
      'ministry', 'office', 'authority', 'center', 'centre', 'service', 'network'
    ];
    const hasOrgWords = words.some(w => orgWords.includes(w.toLowerCase()));
    if (hasOrgWords) {
      orgScore += 3;  // Very strong org signal
    }
    
    // 4+ words often indicates organization (compound names)
    if (words.length >= 4) {
      orgScore += 1;
    }
    
    // Contains numbers (common in orgs: "3M", "3Com", "IBM", "3PL")
    if (/\d/.test(text)) {
      orgScore += 2;
    }
    
    // All uppercase (acronym like "OICT", "IBM", "NASA")
    if (/^[A-Z]{2,}$/.test(text)) {
      orgScore += 2;
    }
    
    // Contains ampersand (common in org names: "Smith & Sons", "A&B Inc")
    if (/&/.test(text)) {
      orgScore += 1;
    }
    
    // Hyphenated words (more common in orgs than names)
    if (/\-/.test(text) && words.length >= 2) {
      orgScore += 1;
    }
    
    // ★ MAKE DECISION ★
    if (nameScore > orgScore && nameScore >= 2) {
      return "name";
    } else if (orgScore > nameScore && orgScore >= 2) {
      return "organization";
    }
    
    // ★ FIX: Improved default logic ★
    // BEFORE: Default to "name" for 2-3 words (caused "Google Inc" to be classified as name)
    // AFTER: Check if there's ANY org indicator; default to org if ambiguous
    if (hasPrepositions) {
      // Prepositions in text strongly suggest org (e.g., "Head of Department")
      return "organization";
    }
    
    if (words.length === 2 || words.length === 3) {
      // For 2-3 word text without prepositions or org keywords, check for name patterns
      // If no explicit name patterns, default to ORGANIZATION (more likely in context)
      // This fixes: "Google Inc", "Microsoft Corp" being misclassified as names
      if (nameScore > 0) {
        return "name";
      } else {
        return "organization";  // ★ FLIP: Ambiguous 2-3 words → organization (less common as names)
      }
    } else if (words.length >= 4) {
      return "organization";
    }
    
    return "unknown";
  }

  /**
   * ★ CSV-FIRST APPROACH: Find organizations in text using CSV dictionaries
   * 
   * PASS 1: Exact substring match (case-insensitive, word boundaries)
   * PASS 2: Fuzzy match (tolerates 1-2 character differences / typos)
   * PASS 3: Keyword component matching (extract keywords and match against CSV)
   * 
   * @param {string} text - The text to search
   * @returns {Array} array of organization findings
   * @private
   */
  function findOrganizationsCSVFirst(text) {
    const found = [];
    const seen = new Set();
    
    console.debug(`[PATH_C/CSV_ORG] findOrganizationsCSVFirst called`);
    console.debug(`[PATH_C/CSV_ORG] Input text: "${text.substring(0, 50)}..."`);
    console.debug(`[PATH_C/CSV_ORG] EXTENSIVE_ORGANIZATIONS_ARRAY.length: ${EXTENSIVE_ORGANIZATIONS_ARRAY.length}`);
    console.debug(`[PATH_C/CSV_ORG] EXTENSIVE_ORGANIZATIONS.size: ${EXTENSIVE_ORGANIZATIONS.size}`);
    
    if (!text || text.length === 0 || EXTENSIVE_ORGANIZATIONS_ARRAY.length === 0) {
      console.warn(`[PATH_C/CSV_ORG] ⚠️ Early return - CSV not loaded or text empty`);
      return found;
    }
    
    const textLower = text.toLowerCase();
    
    // ────────────────────────────────────────────────────────────────────────
    // PASS 1: Exact substring match (case-insensitive, word boundaries)
    // ────────────────────────────────────────────────────────────────────────
    // D5 FIX: For org names that end in a non-word character (e.g. a trailing
    // period in "SGV & Co."), the trailing \b requires the next character to be
    // a word character, which fails when the org is followed by whitespace or
    // end-of-string.  Replace the trailing \b with a lookahead that accepts
    // whitespace, end-of-string, or common punctuation — while keeping the
    // leading \b so we still require a word boundary at the start.
    console.debug(`[PATH_C/CSV_ORG] PASS 1: Testing ${EXTENSIVE_ORGANIZATIONS_ARRAY.length} organizations for exact match`);
    const _om = p1Meta(EXTENSIVE_ORGANIZATIONS_ARRAY, true);
    for (let oi = 0; oi < EXTENSIVE_ORGANIZATIONS_ARRAY.length; oi++) {
      const org = EXTENSIVE_ORGANIZATIONS_ARRAY[oi];
      const orgLower = _om.lower[oi];
      if (_om.ascii[oi] === 1 && textLower.indexOf(orgLower) === -1) continue;   // O1: provably no match
      const escaped = escapeRegex(orgLower);
      // Use a trailing lookahead instead of \b when the org name ends in a
      // non-word character (e.g. "Inc." ends with ".").
      const endsInNonWord = /\W$/.test(orgLower);
      const trailingBoundary = endsInNonWord ? '(?=[\\s,;:.!?\'"\\)]|$)' : '\\b';
      const pattern = new RegExp(`\\b${escaped}${trailingBoundary}`, 'gi');
      
      if (pattern.test(text)) {
        const normalized = orgLower;
        if (!seen.has(normalized)) {
          seen.add(normalized);
          found.push({
            name: org,
            rawMatch: org,
            confidence: 'high',
            source: 'csv_exact_match',
            csvValidated: true
          });
          console.debug(`[PATH_C/CSV_ORG] Pass 1 (exact): ✅ found "${org}"`);
        }
      }
    }
    
    console.debug(`[PATH_C/CSV_ORG] PASS 1 complete: ${found.length} matches found`);
    
    // ────────────────────────────────────────────────────────────────────────
    // PASS 2: Fuzzy match (1-2 character differences, handles typos)
    // ────────────────────────────────────────────────────────────────────────
    // ★ CRITICAL FIX: Prevent short words like "with" and "what" (4 chars)
    // from fuzzy-matching to organizations. Only match if:
    //   1. The organization name is > 5 chars (substantial name)
    //   2. The matched text is also > 5 chars (not a common short word)
    //   3. Length ratio is >= 0.70 (matched text is at least 70% of org name length)
    //
    // Examples of what this blocks:
    //   "with" (4) → "wish" (4) — BLOCKED: match length = 4, too short
    //   "what" (4) → "wist" (4) — BLOCKED: match length = 4, too short
    //   "trust" (5) → "trusts" (6) — ALLOWED: match length = 5, ratio = 0.83
    for (const org of EXTENSIVE_ORGANIZATIONS_ARRAY) {
      if (org.length > 5 && fuzzyOrgEntryEligible(org)) {  // Only fuzzy match longer orgs (avoid noise); Group 10: and only multi-word entries
        const fuzzyMatches = fuzzyFind(text, org, 2).filter(m => narrowFuzzyOrgMatch(m, org));
        
        for (const match of fuzzyMatches) {
          // ★ NEW: Reject if matched text is suspiciously short
          // Short words like "with", "what", "that" should not match organizations
          if (match.length <= 5) {
            console.debug(`[PATH_C/CSV_ORG] Pass 2 (fuzzy): SKIP - matched text too short: "${match}" (${match.length} chars) → org: "${org}"`);
            continue;  // Skip matches where the found text is too short
          }
          
          // ★ NEW: Ensure length ratio between matched text and org is reasonable
          // Prevents fuzzy matching of very short partial matches
          const lengthRatio = match.length / org.length;
          if (lengthRatio < 0.70) {
            console.debug(`[PATH_C/CSV_ORG] Pass 2 (fuzzy): SKIP - length ratio too small: "${match}" (${match.length}) vs "${org}" (${org.length}), ratio=${(lengthRatio * 100).toFixed(0)}%`);
            continue;  // Skip if matched text is less than 70% of org name
          }
          
          const normalized = match.toLowerCase();
          if (!seen.has(normalized)) {
            seen.add(normalized);
            found.push({
              name: org,  // Canonical name from CSV
              rawMatch: match,  // What was found in text
              confidence: 'medium',
              source: 'csv_fuzzy_match',
              csvValidated: true
            });
            console.debug(`[PATH_C/CSV_ORG] Pass 2 (fuzzy): found "${match}" → canonical: "${org}"`);
          }
        }
      }
    }
    
    // ────────────────────────────────────────────────────────────────────────
    // PASS 3: Keyword component matching
    // ────────────────────────────────────────────────────────────────────────
    // Group 10: REMOVED. The keyword-proximity pass flagged an organization when 60% of its keywords (words longer than 3 letters) appeared
    // within 5 words of each other, in any order. On the 161 test rows it produced no final finding, and it generated candidates such as
    // "DBS Bank", "AMA University", "Best Buy" or "Van Travel Pte Ltd" from ordinary sentences. It also cost a second text split per hit.
    // Reversed-order mentions ("Santo Tomas University" for "University of Santo Tomas") are therefore no longer matched.

    return found;
  }

  /**
   * ★ CSV-FIRST APPROACH: Find job titles in text using CSV dictionaries
   * 
   * PASS 1: Exact substring match (case-insensitive, word boundaries)
   * PASS 2: Multi-word phrase matching (last 2-3 words must be in CSV)
   * PASS 3: Fuzzy match (tolerates 1 character difference)
   * 
   * @param {string} text - The text to search
   * @returns {Array} array of job title findings
   * @private
   */
  // Group 6 (D11): minimum dictionary-title length (letters, spaces included) for fuzzy job matching.
  // Chosen as the lowest N (tested 6,7,8,9 on 14,691 ordinary words) with no ordinary-word false positive.
  const FUZZY_JOB_MIN_TITLE_LEN = 9;

  function findJobTitlesCSVFirst(text) {
    const found = [];
    const seen = new Set();
    
    console.debug(`[PATH_C/CSV_JOB] findJobTitlesCSVFirst called`);
    console.debug(`[PATH_C/CSV_JOB] Input text: "${text.substring(0, 50)}..."`);
    console.debug(`[PATH_C/CSV_JOB] EXTENSIVE_JOB_TITLES_ARRAY.length: ${EXTENSIVE_JOB_TITLES_ARRAY.length}`);
    console.debug(`[PATH_C/CSV_JOB] EXTENSIVE_JOB_TITLES.size: ${EXTENSIVE_JOB_TITLES.size}`);
    
    if (!text || text.length === 0 || EXTENSIVE_JOB_TITLES_ARRAY.length === 0) {
      console.warn(`[PATH_C/CSV_JOB] ⚠️ Early return - CSV not loaded or text empty`);
      return found;
    }
    
    const textLower = text.toLowerCase();
    
    // ────────────────────────────────────────────────────────────────────────
    // PASS 1: Exact substring match (case-insensitive, word boundaries)
    // ────────────────────────────────────────────────────────────────────────
    const _jm = p1Meta(EXTENSIVE_JOB_TITLES_ARRAY, false);
    for (let ji = 0; ji < EXTENSIVE_JOB_TITLES_ARRAY.length; ji++) {
      const title = EXTENSIVE_JOB_TITLES_ARRAY[ji];
      if (_jm.ascii[ji] === 1 && textLower.indexOf(_jm.lower[ji]) === -1) continue;   // O1: provably no match
      const escaped = escapeRegex(title);
      const pattern = new RegExp(`\\b${escaped}\\b`, 'gi');
      
      if (pattern.test(text)) {
        if (!seen.has(title)) {
          seen.add(title);
          found.push({
            name: title,
            rawMatch: title,
            confidence: 'high',
            source: 'csv_exact_match',
            csvValidated: true
          });
          console.debug(`[PATH_C/CSV_JOB] Pass 1 (exact): found "${title}"`);
        }
      }
    }
    
    // ────────────────────────────────────────────────────────────────────────
    // PASS 2: Multi-word phrase matching
    // ────────────────────────────────────────────────────────────────────────
    // Extract 2-3 word windows and check against CSV
    const textWords = textLower.split(/\s+/).filter(w => w.length > 0);
    
    for (let i = 1; i < textWords.length; i++) {
      // Clean punctuation from words
      const w1 = textWords[i - 1].replace(/[.,;!?'"\-()]/g, '');
      const w2 = textWords[i].replace(/[.,;!?'"\-()]/g, '');
      const w0 = (i >= 2) ? textWords[i - 2].replace(/[.,;!?'"\-()]/g, '') : null;
      
      // Check 2-word phrases
      const twoWordPhrase = [w1, w2].filter(w => w.length > 0).join(' ');
      if (twoWordPhrase && EXTENSIVE_JOB_TITLES.has(twoWordPhrase)) {
        if (!seen.has(twoWordPhrase)) {
          seen.add(twoWordPhrase);
          found.push({
            name: twoWordPhrase,
            rawMatch: twoWordPhrase,
            confidence: 'high',
            source: 'csv_phrase_match',
            csvValidated: true
          });
          console.debug(`[PATH_C/CSV_JOB] Pass 2 (phrase 2-word): found "${twoWordPhrase}"`);
        }
      }
      
      // Check 3-word phrases
      if (w0) {
        const threeWordPhrase = [w0, w1, w2].filter(w => w.length > 0).join(' ');
        if (threeWordPhrase && EXTENSIVE_JOB_TITLES.has(threeWordPhrase)) {
          if (!seen.has(threeWordPhrase)) {
            seen.add(threeWordPhrase);
            found.push({
              name: threeWordPhrase,
              rawMatch: threeWordPhrase,
              confidence: 'high',
              source: 'csv_phrase_match',
              csvValidated: true
            });
            console.debug(`[PATH_C/CSV_JOB] Pass 2 (phrase 3-word): found "${threeWordPhrase}"`);
          }
        }
      }
    }
    
    // ────────────────────────────────────────────────────────────────────────
    // PASS 2p (Group 17, cause E): plural of a dictionary title ("welders", "call center agents", "secretaries")
    // The last word is a regular plural (-s, -es, -ies) and the singular phrase is a dictionary title. The same validation as for the
    // singular follows, except that the "multi-word title" cue never applies to a plural (see validateJobTitlesWithCompromise).
    // ────────────────────────────────────────────────────────────────────────
    {
      const wordRe = /[A-Za-z][A-Za-z'’-]*/g, ws = [];
      let wm;
      while ((wm = wordRe.exec(text)) !== null) ws.push([wm.index, wm.index + wm[0].length]);
      for (let wi = 0; wi < ws.length; wi++) {
        const last = text.slice(ws[wi][0], ws[wi][1]), ll = last.toLowerCase();
        if (ll.length < 4 || ll[ll.length - 1] !== 's') continue;
        const sing = [ll.slice(0, -1)];
        if (/(?:[sxz]|ch|sh)es$/.test(ll)) sing.push(ll.slice(0, -2));
        if (/ies$/.test(ll)) sing.push(ll.slice(0, -3) + 'y');
        for (let n = 0; n <= 2 && wi - n >= 0; n++) {       // 0-2 words in front of the plural head
          if (n > 0 && text.slice(ws[wi - n][1], ws[wi - n + 1][0]) !== ' ') break;            // words must be separated by one space
          const prefix = n > 0 ? text.slice(ws[wi - n][0], ws[wi][0]).toLowerCase() : '';
          const plural = n > 0 ? text.slice(ws[wi - n][0], ws[wi][1]) : last;
          if (EXTENSIVE_JOB_TITLES.has(plural.toLowerCase())) continue;                  // the plural form is itself a title: PASS 1 has it
          if (sing.some(sg => EXTENSIVE_JOB_TITLES.has(prefix + sg)) && !seen.has(plural.toLowerCase())) {
            seen.add(plural.toLowerCase());
            found.push({ name: plural, rawMatch: plural, confidence: 'high', source: 'csv_exact_match', csvValidated: true, plural: true });
            console.debug(`[PATH_C/CSV_JOB] Pass 2p (plural): found "${plural}"`);
          }
        }
      }
    }

    // ────────────────────────────────────────────────────────────────────────
    // PASS 3: Fuzzy match (1 character difference, handles typos)
    // ────────────────────────────────────────────────────────────────────────
    // ★ CRITICAL FIX: Prevent short words from fuzzy-matching to job titles
    // Only match if matched text is > 5 chars and reasonably sized relative to title
    // Group 6 (D11): typo tolerance only for titles of FUZZY_JOB_MIN_TITLE_LEN+ letters, and only
    // when the first AND last letter of the text and of the title are equal (so an end-of-word
    // change such as scheduler/servicer/helper/handler is never treated as a typo).
    for (const title of EXTENSIVE_JOB_TITLES_ARRAY) {
      if (title.length >= FUZZY_JOB_MIN_TITLE_LEN) {  // Only fuzzy match longer titles
        const fuzzyMatches = fuzzyFind(text, title, 1, true);   // O5: the first/last-letter rule below is applied inside fuzzyFind
        const titleLower = title.toLowerCase();

        for (const match of fuzzyMatches) {
          if (match[0] !== titleLower[0] || match[match.length - 1] !== titleLower[titleLower.length - 1]) {
            console.debug(`[PATH_C/CSV_JOB] Pass 3 (fuzzy): SKIP - first/last letter differs: "${match}" vs "${title}"`);
            continue;
          }
          // Group 12b: the first/last-letter rule above looks only at the ends of the whole phrase. In a multi-word match the same rule
          // is applied to every word (an end-of-word change inside "change person" -> "changed person" is a different word, not a typo).
          // Phrases with a different word count (a space typo such as "bar tender") keep the old behaviour.
          {
            const mw = match.split(/\s+/), tw = titleLower.split(/\s+/);
            if (tw.length > 1 && mw.length === tw.length &&
                mw.some((w, k) => w[0] !== tw[k][0] || w[w.length - 1] !== tw[k][tw[k].length - 1])) {
              console.debug(`[PATH_C/CSV_JOB] Pass 3 (fuzzy): SKIP - word ends differ: "${match}" vs "${title}"`);
              continue;
            }
          }
          // ★ NEW: Reject if matched text is too short
          if (match.length <= 5) {
            console.debug(`[PATH_C/CSV_JOB] Pass 3 (fuzzy): SKIP - matched text too short: "${match}" (${match.length} chars) → title: "${title}"`);
            continue;  // Skip matches where the found text is too short
          }
          
          // ★ NEW: Ensure length ratio is reasonable
          const lengthRatio = match.length / title.length;
          if (lengthRatio < 0.70) {
            console.debug(`[PATH_C/CSV_JOB] Pass 3 (fuzzy): SKIP - length ratio too small: "${match}" vs "${title}", ratio=${(lengthRatio * 100).toFixed(0)}%`);
            continue;  // Skip if matched text is less than 70% of title
          }
          
          if (!seen.has(match.toLowerCase())) {
            seen.add(match.toLowerCase());
            found.push({
              name: title,  // Canonical name from CSV
              rawMatch: match,  // What was found in text
              confidence: 'medium',
              source: 'csv_fuzzy_match',
              csvValidated: true
            });

            console.debug(`[PATH_C/CSV_JOB] Pass 3 (fuzzy): found "${match}" → canonical: "${title}"`);
          }
        }
      }
    }
    
    return found;
  }

  /**
   * ★ COMPROMISE.JS VALIDATION: Filter CSV findings using NLP
   * 
   * Validates job titles by checking:
   *   - Context (preceded by job triggers: "is a", "works as", etc)
   *   - POS patterns (must be mostly nouns, not verbs/adjectives)
   * 
   * @param {Array} csvFindings - Findings from CSV scan
   * @param {string} text - Original text for context checking
   * @param {object} doc - compromise.js document (optional)
   * @returns {Array} filtered/validated findings
   * @private
   */
  // ── Group 5: structural job-title cues (D9) and head-noun extension (D10) ──

  // Closed-class words that can never be part of a job-title modifier phrase.
  const JOB_MOD_STOP = new Set((
    'a an the this that these those my your our their his her its i we you he she they it who whom whose which what ' +
    'and or but nor of in on at for to from by with as into onto over under about after before between through ' +
    'is are was were be been being am do does did has have had will would can could should may might must shall ' +
    'not no yes new good best great old other more most very just also only some any each every all both many much few ' +
    'than then so if when while because since although'
  ).split(' '));
  // Closed set of qualification / seniority / status adjectives that commonly
  // prefix a job head noun (adjectives in general are NOT accepted: "good", "new").
  const JOB_MOD_ADJ = new Set((
    'senior junior chief head lead assistant associate deputy acting interim registered certified licensed ' +
    'public private civil virtual online general executive staff resident visiting part-time full-time ' +
    'freelance independent professional sworn charge'
  ).split(' '));
  // Group 6: closed-class (function) words. A capitalised function word at a sentence start
  // ("The", "He", "In", "And", "Please") carries no evidence of being part of a person's name.
  const JOB_FUNCTION_WORDS = new Set((
    // determiners / quantifiers
    'the a an this that these those my your his her its our their some any each every all both no another such several many much few more most other ' +
    // pronouns / wh-words
    'i me he him she it we us you they them who whom whose which what whatever whoever myself yourself himself herself itself ourselves themselves one ' +
    // conjunctions
    'and or but nor so yet for if because although though while when whenever whereas unless until since once than whether ' +
    // prepositions
    'of in on at to from by with as into onto over under about after before between through during without within across against among around behind beside beyond despite down except inside near off out outside past per toward towards upon via ' +
    // auxiliaries / modals / copulas
    'is are was were be been being am do does did has have had will would can could should may might must shall ' +
    // adverbs / discourse words
    'then there here also just only not now please thanks thank yes how why where however therefore thus still even too very really already again ever never always often sometimes ' +
    'hello hi hey dear good'
  ).split(' '));
  const JOB_NOT_NAME_START = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December)\b/;

  /** All whole-word, case-insensitive occurrences of span in text as [start,end]. */
  function jobOccurrences(text, span) {
    const out = [], hay = text.toLowerCase(), n = span.toLowerCase();
    if (!n) return out;
    for (let i = hay.indexOf(n); i !== -1; i = hay.indexOf(n, i + 1)) {
      const b = i === 0 ? ' ' : hay[i - 1], a = i + n.length >= hay.length ? ' ' : hay[i + n.length];
      if (!/[\p{L}\p{M}\d]/u.test(b) && !/[\p{L}\p{M}\d]/u.test(a)) out.push([i, i + n.length]);
    }
    return out;
  }

  /**
   * D9: does this occurrence of a dictionary title show a STRUCTURAL sign that
   * it describes a person's job (as opposed to a common noun)?  Cues:
   *   1. multi-word title (specific enough on its own)
   *   2. a job label right before it ("job:", "position -", "role =")
   *   3. "as / hired as / promoted to [a|the]" right before it
   *   4. followed by "at|of|for|with|under|from [the] Capitalized" (an employer)
   *   5. directly followed by a full capitalised name ("Title First Last")
   *   6. directly after "First Last," (appositive), optionally with a/an/the
   *   7. next to a list/résumé delimiter ("|", "•")
   */
  // Group 16: a run of Title Case tokens that can be a person's name: no function words, no dictionary job title, at least one anchored
  // given name or surname (Compromise Person tag or the names dictionary), and at least two tokens unless the single token is an anchored name.
  function looksLikePersonNameRun(tokens) {
    const toks = tokens.map(t => t.replace(/[.,]$/, '')).filter(Boolean);
    if (!toks.length || toks.length > 4) return false;
    if (toks.some(t => JOB_FUNCTION_WORDS.has(t.toLowerCase()) || EXTENSIVE_JOB_TITLES.has(t.toLowerCase()))) return false;
    const anchored = toks.filter(t => isKnownNameWord(t) || nameHasPersonTag(isolatedNameTags(t)));
    return toks.length >= 2 ? anchored.length >= 1 : anchored.length === 1;
  }
  const JOB_OBJECT_ROLE_BEFORE_AS_RE = /\b(?:us(?:e|es|ed|ing)|design(?:ed|s|ing)?|intend(?:ed|s)?|meant|treat(?:ed|s|ing)?|regard(?:ed|s|ing)?|consider(?:ed|s|ing)?|view(?:ed|s|ing)?|seen|describ(?:ed|es|ing))\b(?:\s+[\w'’-]+){0,3}?\s+as\s+(?:an?\s+|the\s+)?$/i;
  // Group 17: is the sentence that holds [s,e] a generic one (question / definition / comparison opener or phrase)?
  // Group 17b: is [s,e] part of a Title Case HEADING rather than a statement about a person? True when the span starts with a capital and either
  //   (a) it sits in a run of 3 or more consecutive Title Case words that contains no anchored person name, or
  //   (b) the word right after it is a heading-like ending (List, Guide, Schedule, Checklist, Menu, Plan, Report, Directory...).
  // Used only to withhold the "multi-word title" shortcut from titles added by category; any other cue still counts.
  const JOB_HEADING_ENDINGS = new Set(['list', 'lists', 'guide', 'schedule', 'checklist', 'menu', 'plan', 'report', 'directory', 'handbook', 'roster', 'chart', 'table', 'calendar', 'form', 'template', 'registry', 'index', 'catalog', 'catalogue']);
  const JOB_COMPOUND_NEXT = new Set('handbook manual policy policies guideline guidelines template form schedule agenda meeting meetings room lounge uniform salary pay scale exam exams workshop newsletter strike shortage profession evaluation training report checklist'.split(' '));
  function jobHeadingLikeAt(text, s, e) {
    if (!/^[A-Z]/.test(text.slice(s, e))) return false;
    const nx = text.slice(e, e + 40).match(/^\s+([A-Za-z]+)/);
    if (nx && JOB_HEADING_ENDINGS.has(nx[1].toLowerCase())) return true;
    const left = (text.slice(Math.max(0, s - 100), s).match(/((?:[A-Z][\w'’-]*\s+)*)$/) || ['', ''])[1].trim().split(/\s+/).filter(Boolean);
    const right = (text.slice(e, e + 100).match(/^((?:\s+[A-Z][\w'’-]*)*)/) || ['', ''])[1].trim().split(/\s+/).filter(Boolean);
    const run = left.concat(text.slice(s, e).trim().split(/\s+/), right);
    if (run.length < 3) return false;
    return !run.some(w => isKnownNameWord(w) || nameHasPersonTag(isolatedNameTags(w)));
  }
  function jobGenericAt(text, s, e) {
    const ss = Math.max(text.lastIndexOf('.', s - 1), text.lastIndexOf('?', s - 1), text.lastIndexOf('!', s - 1), text.lastIndexOf('\n', s - 1)) + 1;
    let se = text.length;
    for (const ch of ['.', '?', '!', '\n']) { const k = text.indexOf(ch, e); if (k !== -1 && k < se) se = k; }
    return JOB_GENERIC_SENTENCE_RE.test(text.slice(ss, se));
  }
  function hasStructuralJobCue(text, s, e, leadOnly, noMulti) {
    // Group 14 (cause A): leadOnly = look only at what stands BEFORE the span (cues 2, 3, 3b, 6, 7-before); used for a span that was
    // extended leftwards over modifier words, so the "multi-word" cue 1 and the after-side cues (4, 5, 5b) say nothing new.
    const before = text.slice(Math.max(0, s - 60), s);
    const after = text.slice(e, e + 70);
    const span = text.slice(s, e);
    // Heading guard: when most other words in the sentence are Capitalised (Title
    // Case headings, ALL-CAPS), capitalisation carries no information, so the
    // name/employer cues (4, 5, 6) are disabled for this occurrence.
    const capsUselessBase = (() => {
      const sentStart = Math.max(text.lastIndexOf('.', s - 1), text.lastIndexOf('!', s - 1), text.lastIndexOf('?', s - 1)) + 1;
      let sentEnd = text.length;
      for (const ch of ['.', '!', '?']) { const k = text.indexOf(ch, e); if (k !== -1 && k < sentEnd) sentEnd = k; }
      const words = (text.slice(sentStart, s) + ' ' + text.slice(e, sentEnd)).match(/[A-Za-z][A-Za-z'’-]*/g) || [];
      // ignore the sentence-initial word (but when the title itself opens the sentence it is not among `words`, so nothing is ignored)
      const rest = text.slice(sentStart, s).trim() ? words.slice(1) : words;
      if (rest.length < 4) return false;
      return rest.filter(w => /^[A-Z]/.test(w)).length / rest.length > 0.75;
    })();
    // Group 17b: for a title added by category, a Title Case heading context also disables the capitalisation cues (4, 5, 5b, 6) -
    // "<Title> Meeting Notes" is not "<Title> <First> <Last>".
    // (the heading guard now covers EVERY multi-word title, not only those added by category; the generic-sentence guard stays category-only)
    // A title right after a comma / bar / bullet / colon ("Name, Chief Executive Officer, Org", "Name | Title") is a signature or appositive, not a
    // heading: the guard is not applied there to a title of the main dictionary (titles added by category keep their earlier behaviour).
    // For a main-dictionary title the guard also needs a HEADING LINE: no lowercase content word in the sentence ("She works as a Bus Door Repairer at the
    // main office." is prose that happens to use Title Case; normalizePath_C puts a period before the Title Case run there, which hides the "works as a" cue).
    const jobSentenceIsHeading = () => {
      const ss = Math.max(text.lastIndexOf('. ', s - 1), text.lastIndexOf('? ', s - 1), text.lastIndexOf('! ', s - 1), text.lastIndexOf('\n', s - 1)) + 1;
      let se = text.length; for (const ch of ['. ', '? ', '! ', '\n']) { const k = text.indexOf(ch, e); if (k !== -1 && k < se) se = k; }
      return !(text.slice(ss, se).match(/[A-Za-z][A-Za-z'’-]*/g) || []).some(w => /^[a-z]/.test(w) && !RUN_FUNCTION_WORDS.has(w));
    };
    const headGuard = /\s/.test(span.trim()) && jobHeadingLikeAt(text, s, e) &&
      (JOB_EXTRA_TITLES.has(span.trim().toLowerCase()) || (!/[,|•:]\s*$/.test(before) && jobSentenceIsHeading()));
    const capsUseless = capsUselessBase || headGuard;
    const definiteBefore = /\b(?:the|this|that|these|those)\s+$/i.test(before);
    // (Group 17: not for a plural, and not for a title added by category when the sentence is generic)
    // "a staff member handbook template": the title is the modifier of a following common noun, not a person's job
    const compoundNext = JOB_COMPOUND_NEXT.has(((after.match(/^\s+([A-Za-z]+)/) || [])[1] || '').toLowerCase());
    if (!leadOnly && !noMulti && /\s/.test(span.trim()) && !definiteBefore && !compoundNext &&
        !((JOB_EXTRA_TITLES.has(span.trim().toLowerCase()) && (jobGenericAt(text, s, e) || capsUseless)) || headGuard)) return true;            // 1 (multi-word, not a bare definite description)
    if (/(?:job|role|position|title|occupation|profession|designation)["']?\s*[:=-]\s*["']?\s*$/i.test(before)) return true; // 2
    // Group 15 (a): a bare "as a" right after a verb of use / purpose / treatment ("use it as a", "designed as a", "treated as a") names the
    // role of a THING; it is not evidence of a person's job. "works as", "serves as", "employed as", "hired as" are not in that class.
    if (/(?<!such )\b(?:as|hired as|promoted to|appointed|named)\s+(?:an?\s+|the\s+)?$/i.test(before) && !JOB_OBJECT_ROLE_BEFORE_AS_RE.test(before)) return true;      // 3
    if (/\w,\s*an?\s+$/i.test(before)) return true;                                                                      // 3b appositive "X, a <title>"
    // Round 6: an applicant names the job: "I am applying for the <title> role", "I applied for a <title> position", "I'd like to apply as <title>"
    if (/\bi(?:['\u2019]m|\s+am|['\u2019]ve|\s+have|['\u2019]d\s+like\s+to|\s+(?:want|wish|plan|would\s+like|hope)\s+to)?\s*(?:been\s+)?appl(?:y|ying|ied)\s+(?:for|as)\s+(?:(?:a|an|the)\s+)?$/i.test(before)) return true;   // 3e
    // 3d: "X, a Muslim Filipina nurse" / "I am a 40-year-old Filipino nurse": up to three nationality, religion or ordinary adjectives between the article and the title
    {
      const am = before.match(/(?:\p{L},|\bi\s*(?:am|['’]m|was))\s+an?\s+((?:[\p{L}'’-]+\s+){1,3})$/iu);
      if (am && am[1].trim().split(/\s+/).every(g => { const lg = g.toLowerCase(); let lt; try { lt = window.nlp.world().model.one.lexicon[lg]; } catch (_) { lt = null; } return G_LANG_NAT.has(lg) || G_RELIGION.has(g2Key(lg)) || JOB_MOD_ADJ.has(lg) || (lt && [].concat(lt).includes('Adjective')); })) return true;
    }
    // Group 16: "became / becomes / becoming a <title>" is a role change like "promoted to" (not for hypotheticals)
    if (/\b(?:became|becomes|becoming)\s+(?:an?\s+|the\s+)$/i.test(before) && !JOB_HYPOTHETICAL_BEFORE_RE.test(before.replace(/\b(?:became|becomes|becoming)\s+(?:an?\s+|the\s+)$/i, ''))) return true;   // 3c
    // Group 16 (cause B, stage 1)
    {
      const nameBefore = (re) => { const m = before.match(re); return m ? looksLikePersonNameRun(m[1].trim().split(/\s+/)) : false; };
      // rule 2: a title in parentheses right after a person's name: "Anna Marie Co (accountant)". The heading guard is not applied: a
      // list of names is all Title Case by nature, and the name itself must be anchored (names dictionary / Person tag).
      if (/\(\s*$/.test(before) && (leadOnly || /^\s*\)/.test(after)) &&
          nameBefore(/((?:[A-Z][\w'’.-]*\s+){0,3}[A-Z][\w'’-]*)\s*\(\s*$/)) return true;                                                // 8
      // rule 4: a Title Case title directly after a full name with no punctuation: "Maria Santos Branch Coordinator"
      // (multi-word spans only: a single Title Case word after a name is too often a surname - Cook, Baker, Miller, Porter - and the
      //  names dictionary does not list all of them)
      if (!capsUseless && !noMulti && /\s/.test(span.trim()) && /^[A-Z]/.test(span) &&
          nameBefore(/((?:[A-Z][\w'’-]*\s+){1,3})$/)) return true;                                                                       // 9
    }
    if (!capsUseless && !leadOnly && !compoundNext) {
      const orgM = after.match(/^[,\s]*(?:at|of|for|with|under|from)\s+(?:the\s+)?([A-Z][A-Za-z'.&-]*)/);               // 4
      if (orgM && !JOB_NOT_NAME_START.test(orgM[1])) return true;
      // (an optional "." is tolerated: normalizePath_C inserts one between a lowercase word and a Title-case word)
      // Group 6: the first capitalised word must not be a function word (determiner, pronoun,
      // conjunction, preposition, auxiliary...): "main breaker. The Bureau of Fire" is not a name,
      // "nurse. Grace Cruz" still is.
      // Group 12: an honorific between the title and the name ("principal, Mr. Armando Dizon") is skipped; the honorific itself
      // is the evidence of a person, so one or more capitalised words after it are enough.
      const honM = after.match(/^([.,]?\s+)(?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof|Atty|Engr|Arch|Hon|Fr|Rev|Sen|Gov)\.?\s+(?=[A-Z][a-z'’-]+)/);
      if (honM && !noMulti) {   // Group 17: a name right after a PLURAL ("Associates Law Offices", "Doctors Without Borders") is not evidence
        const nm = after.slice(honM[0].length).match(/^[A-Z][a-z'’-]+(?:\s+(?:[A-Z]\.?|[A-Z][a-z'’.-]+)){0,3}\b/);
        if (nm) return true;                                                                                          // 5b
      }
      const nameM = after.match(/^[.,]?\s+([A-Z][a-z'’-]+)(?:\s+(?:[A-Z]\.?|[A-Z][a-z'’.-]+)){1,3}\b/);
      if (!noMulti && nameM && !JOB_FUNCTION_WORDS.has(nameM[1].toLowerCase()) &&
          !JOB_NOT_NAME_START.test(after.replace(/^[.,]?\s+/, ''))) return true;                                        // 5
      if (!noMulti && /(?:[A-Z][a-z'’-]+\s+){1,3}[A-Z][a-z'’-]+,\s*(?:an?\s+|the\s+)?$/.test(before)) return true;     // 6 (not for a plural: "<Org Name>, Doctors ...")
    }
    if (leadOnly && !capsUseless && /(?:[A-Z][a-z'’-]+\s+){1,3}[A-Z][a-z'’-]+,\s*(?:an?\s+|the\s+)?$/.test(before)) return true;   // 6 (lead-only)
    // 10: "Mentored three junior auditors, including <Person Name> and ...": a title (plural too) followed by "including / such as <a person's name>"
    if (!leadOnly) {
      const inc = after.match(/^\s*,?\s*(?:including|such as|namely)\s+((?:\p{Lu}[\p{L}\p{M}'’.-]+\s*){1,3})/u);
      if (inc && looksLikePersonNameRun(inc[1].trim().split(/\s+/))) return true;
    }
    if (/[|•]\s*$/.test(before) || (!leadOnly && /^\s*[|•]/.test(after))) return true;                               // 7
    return false;
  }

  /**
   * D10: extend an accepted title leftwards over up to 3 modifier words
   * ("registered nurse", "jeepney driver", "public school teacher").
   * A modifier is a non-closed-class word that Compromise tags as a noun, or a
   * word from the small closed qualification/seniority adjective set; hyphen
   * prefixes ("co-teacher") are attached directly. Returns the new start index.
   */
  function extendJobHeadLeft(text, s, adjOnly, steps, e) {
    // steps (optional array): receives the start index after each accepted modifier word (Group 14, cause A)
    let start = s;
    for (let k = 0; k < 3; k++) {
      const pre = text.slice(0, start);
      let m = pre.match(/([A-Za-z]+)-$/);                     // attached prefix: co-, vice-
      if (m) { start -= m[0].length; if (steps) steps.push(start); continue; }
      m = pre.match(/([A-Za-z][A-Za-z'’-]*)\s$/);             // single preceding word
      if (!m) break;
      const w = m[1], lw = w.toLowerCase();
      if (JOB_MOD_STOP.has(lw) || w.length < 3) break;
      // a Title Case word right after an anchored given name is that person's surname, not a modifier of the title ("Yolanda Villaruel Software Engineer")
      if (/^\p{Lu}/u.test(w) && !JOB_MOD_ADJ.has(lw) && !TITLE_LEVEL_WORDS.has(lw)) {
        const pb = pre.slice(0, pre.length - m[0].length).match(/([A-Za-z][A-Za-z'’-]*)\s+$/);
        let wKnown = false; try { wKnown = window.nlp.world().model.one.lexicon[lw] !== undefined; } catch (_) { /* no nlp */ }
        // (a word that Compromise's lexicon knows as an ordinary noun, such as "Branch" in "Maria Santos Branch Coordinator", stays a modifier)
        if (!wKnown && pb && /^\p{Lu}/u.test(pb[1]) && (isKnownGivenName(pb[1]) || isolatedNameTags(pb[1]).includes('FirstName'))) break;
      }
      if (/['’]s$|s['’]$/i.test(w)) break;                    // Group 14 (G): a possessive ("Protection's fire marshal") ends the title
      // Religion and nationality terms (e.g. "Muslim", "Filipina") are separate
      // sensitive entities detected by their own gazetteer path. They must not be
      // absorbed into the job-title span as modifiers ("Muslim Filipina Nurse" ->
      // only "Nurse" should be the job title).
      if (typeof TrustIdentityTerms !== 'undefined' && TrustIdentityTerms.containsIdentityTerm(lw)) break;
      let ok = JOB_MOD_ADJ.has(lw);
      // Group 6: when the finding is backed only by a possessive trigger ("my sourdough starter"),
      // extend over qualification adjectives only, never over noun modifiers.
      if (!ok && !adjOnly && window.nlp) {
        try {
          const d = window.nlp(w);
          ok = d.has('#Noun') && !d.has('#Pronoun') && !d.has('#Value') && !d.has('#Person') &&
               !d.has('#Adjective');
          // Group 15 (b): an ambiguous noun/verb ("store", "run", "play") is judged together with the part of the title already accepted
          // ("store owner"), where Compromise tags it as a noun; a word that stays a verb/adjective there ("hired nurse") is still refused.
          if (!ok && e !== undefined) {
            const t0 = window.nlp(w + ' ' + text.slice(start, e)).json({ terms: { tags: true } })[0];
            const tg = (t0 && t0.terms[0] && t0.terms[0].tags) || [];
            ok = tg.includes('Noun') && !tg.some(t => ['Pronoun', 'Value', 'Person', 'Adjective', 'Verb', 'Gerund'].includes(t));
          }
        } catch (_) { ok = false; }
      }
      if (!ok) break;
      start -= m[0].length;
      if (steps) steps.push(start);
    }
    return start;
  }

  // Group 16 (cause B, stage 2): coordination of titles. Connector before / after a title; an employer phrase ("at Punongbayan & Araullo")
  // may stand between the partner and the connector on the left.
  const JOB_COORD_LEFT_RE = /(?:,\s*(?:(?:and|or)\s+)?|\s+(?:and|or|&)\s+|\s*\/\s*)(?:(?:an?|the)\s+)?$/i;
  const JOB_COORD_RIGHT_RE = /^(?:,\s*(?:(?:and|or)\s+)?|\s+(?:and|or|&)\s+|\s*\/\s*)(?:(?:an?|the)\s+)?/i;
  const JOB_EMPLOYER_PP_RE = /\s+(?:at|of|for|with|under|from)\s+(?:the\s+)?[A-Z][\w&'.’-]*(?:\s+(?:[A-Z&][\w&'.’-]*|of|the|and)){0,4}$/;
  // generic sentence markers (always veto): question / definition / comparison openers and phrases
  const JOB_GENERIC_SENTENCE_RE = /^\s*(?:what|how|why|which|who|whom|is|are|does|do|did|can|should|would|could|if|explain|define|compare|describe|tell me about)\b|\b(?:to become|compared to|compare|earn(?:s)? more|versus|vs\.?|how much|salary of)\b|\b(?:is|are)\s+(?:a|an|the)\s+(?:person|people|someone|somebody|professional|worker|specialist)\s+(?:who|that|whose|responsible)\b|\b(?:means|refers to|is defined as|is known as|is called)\b/i;
  // a job-post HEADER only ("WANTED: ...", "Hiring: ..."): free text such as "the hospital is hiring a ..." is not one (it is also how
  // generic announcements are written, and such announcements are policy rows)
  const JOB_POST_BEFORE_RE = /(?:^|[\n.!?]\s*)(?:wanted|now hiring|hiring|vacanc(?:y|ies)|job openings?|openings?|looking for|seeking|needed)\s*[:\-–]\s*[^.?!\n]*$/i;
  const JOB_EMPLOYMENT_HISTORY_BEFORE_RE = /\b(?:previously|formerly|currently|presently|since\s+\d{4}|from\s+\d{4})\b[^.?!\n]*$/i;
  // a staffing need earlier in the same sentence ("Our barangay needs a X, a Y, and a Z", "we are hiring a X and a Y",
  // "looking for a X or a Y"). The roles are being named as positions to fill, which is a job-post style list.
  const JOB_STAFFING_NEED_BEFORE_RE = /\b(?:needs?|needed|requires?|required|wants?|wanted|hir(?:e|es|ed|ing)|recruit(?:s|ed|ing)?|looking\s+for|seeking|search(?:ing)?\s+for|openings?\s+for|positions?\s+for|vacanc(?:y|ies)\s+for)\b[^.?!\n]*$/i;
  // a pronoun copula + article ("I am a", "she is a"; NOT "we are looking"), "works as", or a possessive, at most 6 words before the title
  const JOB_FIRST_PERSON_TIE_RE = /\b(?:(?:i['’]?m|i am|i was|she is|he is|she['’]?s|he['’]?s|they are|we are)\s+(?:an?|the)|(?:work(?:s|ed|ing)?|serv(?:e|es|ed|ing)|employed)\s+as|my|our|his|her|their|your)\s+(?:[\w'’&-]+\s+){0,6}$/i;
  function jobCoordinationContextOk(text, s, e) {
    const ss = Math.max(text.lastIndexOf('.', s - 1), text.lastIndexOf('?', s - 1), text.lastIndexOf('!', s - 1), text.lastIndexOf('\n', s - 1)) + 1;
    let se = text.length;
    for (const ch of ['.', '?', '!', '\n']) { const k = text.indexOf(ch, e); if (k !== -1 && k < se) se = k; }
    const sentence = text.slice(ss, se), beforeS = text.slice(ss, s);
    if (JOB_GENERIC_SENTENCE_RE.test(sentence)) return false;                                  // generic veto is always on
    const linePre = text.slice(text.lastIndexOf('\n', s - 1) + 1, s);
    if (/^\s*(?:[-*•▪◦]|\d+[.)])\s/.test(linePre) || /\|/.test(linePre)) return true;         // bullet / table row
    if (JOB_POST_BEFORE_RE.test(beforeS)) return true;                                           // WANTED: / hiring / looking for ...
    if (JOB_EMPLOYMENT_HISTORY_BEFORE_RE.test(beforeS) || JOB_FIRST_PERSON_TIE_RE.test(beforeS)) return true;
    if (JOB_STAFFING_NEED_BEFORE_RE.test(beforeS)) return true;
    for (const m of sentence.matchAll(/(?:[A-Z][\w'’-]*\s+){1,3}[A-Z][\w'’-]*/g)) {            // a person's name in the sentence
      if (looksLikePersonNameRun(m[0].trim().split(/\s+/))) return true;
    }
    return false;
  }

  // Group 14 (cause A): the structural cues ("as a", "Job:", ", a", "Name, the") must stand directly before the title, but a modifier
  // can sit between them and the dictionary head ("as a registered nurse", "Job: tricycle driver"). Walk the modifiers that
  // extendJobHeadLeft accepts (at most 3) and look for a before-side cue at each stop. Returns [start, end] of the extended title or null.
  function findLeadingModifierCue(text, occs, plural) {
    for (const [s, e] of occs) {
      const steps = [];
      extendJobHeadLeft(text, s, false, steps, e);
      for (const ns of steps) {
        if (hasStructuralJobCue(text, ns, e, true, plural) || checkJobContext(text, text.slice(ns, e), true)) return [ns, e];
      }
    }
    return null;
  }

  // ── Possessive-third-party-role suppression ───────────────────────────────
  //
  // Pattern: "my/her/his/their/your <title> <action-verb>" (e.g. "my doctor says",
  // "her nurse told me", "his therapist recommended"). The title describes a third
  // party acting on the user, not the user's own occupation. Because the possessive
  // is also in JOB_POSSESSIVE_TRIGGERS (used as a job-context confirmation), these
  // matches survive checkJobContext but are contextually meaningless as PII.
  //
  // The check is conservative: every word-boundary occurrence of the title in the
  // text must follow a possessive AND be immediately followed by an action/speech
  // verb. If even one occurrence is NOT in this pattern, the title is kept.
  const POSSESSIVE_ROLE_BEFORE_RE = /\b(?:my|her|his|their|your)\s+$/i;

  // ── Narrative-actor-role suppression ─────────────────────────────────────
  //
  // Pattern: "a/an <title> <action/behaviour verb>" where the title names an
  // unnamed third-party actor in a narrative, fictional, or hypothetical sentence
  // (e.g. "a hacker posts", "a thief stole", "a nurse told me", "an attacker
  // accessed"). The title is not a personal disclosure — no name, no employer, no
  // first-person attribution. It survives checkJobContext because "a " is a valid
  // job trigger (correctly so for "Pedro is a nurse"), but here the article
  // introduces a generic-role subject, not a named individual's occupation.
  //
  // Conservative design (mirrors isPossessiveThirdPartyRole):
  //   - Applies only when EVERY word-boundary occurrence of the title is in this
  //     exact pattern. One occurrence outside it keeps the title.
  //   - Suppressed when a Title-Case personal name token appears anywhere in the
  //     same sentence (the role may then belong to a named person in a record).
  //   - Suppressed when a first-person marker is in the same sentence.
  //   - Suppressed when "at [Org]" or "in [Org]" follows the title (employer tie).
  //   - Action-verb list covers common verbs used immediately after a subject noun
  //     in narrative text; job-role attribution verbs ("is", "works", "serves",
  //     "employed") are intentionally excluded so they do not veto real titles.

  // Verbs that mark an unnamed actor performing an action (not attributing a job).
  // "is", "was", "works", "serves" are excluded — those are attribution verbs.
  const NARRATIVE_ACTION_AFTER_RE = /^\s+(?:posts?|posted|says?|said|tells?|told|claims?|claimed|steal|stole|stolen|hack(?:ed|s|ing)?|access(?:ed|es|ing)?|breach(?:ed|es|ing)?|leak(?:ed|s|ing)?|attack(?:ed|s|ing)?|call(?:ed|s|ing)?|contact(?:ed|s|ing)?|report(?:ed|s|ing)?|mention(?:ed|s|ing)?|not(?:ed|es|ing)?|wrot?e?|writes?|start(?:ed|s|ing)?|enter(?:ed|s|ing)?|tr(?:ied|ies|ying)|attempt(?:ed|s|ing)?|perform(?:ed|s|ing)?|conduct(?:ed|s|ing)?|caus(?:ed|es|ing)?|commit(?:ted|s|ing)?|execut(?:ed|es|ing)?|exploit(?:ed|s|ing)?|obtain(?:ed|s|ing)?|us(?:ed|es|ing)?|provid(?:ed|es|ing)?|send|sent|receiv(?:ed|es|ing)?|replac(?:ed|es|ing)?|upload(?:ed|s|ing)?|download(?:ed|s|ing)?|arrang(?:ed|es|ing)?|present(?:ed|s|ing)?|instruct(?:ed|s|ing)?|reach(?:ed|es|ing)?|threaten(?:ed|s|ing)?|demand(?:ed|s|ing)?|impersonat(?:ed|es|ing)?)\b/i;
  // A personal name token: a Title-Case word that is not a common function word.
  const NARRATIVE_NAME_IN_SENTENCE_RE = /\b[A-Z][a-z]{1,}\b/;
  // First-person markers in the same sentence.
  const NARRATIVE_FIRST_PERSON_RE = /\b(?:i\b|i'm|i've|i was|i am|my |i have|i work|i study)\b/i;
  // Employer tie after the title ("at BDO", "in Meralco").
  const NARRATIVE_EMPLOYER_AFTER_RE = /^\s*(?:at|in|for|with)\s+[A-Z]/;

  /**
   * Returns true when EVERY word-boundary occurrence of `title` in `text`
   * follows an indefinite article ("a/an") and is immediately trailed by a
   * narrative action verb — indicating an unnamed generic-role subject, not a
   * personal job disclosure.
   *
   * Override conditions (keeps the title) checked on the **framing clause** only
   * (the portion of the sentence up to the first colon or quotation that follows
   * the title match, so that quoted content such as "a hacker posts: 'Name: Pedro
   * Ramos...'" does not rescue "hacker" via the name inside the quote):
   *   - A first-person anchor is present in the framing clause.
   *   - A Title-Case personal name token appears in the framing clause.
   *   - "at [Capital word]" follows the title directly (employer tie).
   *
   * @param {string} text  - normalised prompt text
   * @param {string} title - detected job title string
   * @returns {boolean}
   * @private
   */
  function isNarrativeActorRole(text, title) {
    if (!title) return false;
    const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b`, 'gi');
    let match;
    let found = false;
    while ((match = re.exec(text)) !== null) {
      found = true;
      const before = text.slice(Math.max(0, match.index - 60), match.index);
      const after  = text.slice(match.index + match[0].length,
                                Math.min(text.length, match.index + match[0].length + 60));

      // Requirement 1: title must be immediately preceded by "a/an" (allowing up
      // to 3 optional modifier words between the article and the title).
      if (!/\ban?\s+(?:[\w-]+\s+){0,3}$/i.test(before)) return false;

      // Requirement 2: a narrative action verb must follow immediately.
      if (!NARRATIVE_ACTION_AFTER_RE.test(after)) return false;

      // ── Override checks — scoped to the framing clause only ──────────────
      // The framing clause is the text between the sentence start and the first
      // colon / opening quote that appears AFTER the title match.  This prevents
      // names inside a quoted record ("a hacker posts: 'Name: Pedro Ramos...'")
      // from mistakenly rescuing the title.
      const sentStart = Math.max(
        text.lastIndexOf('.', match.index - 1),
        text.lastIndexOf('!', match.index - 1),
        text.lastIndexOf('?', match.index - 1),
        text.lastIndexOf('\n', match.index - 1)
      ) + 1;
      // Framing clause ends at the first colon / opening quote after the title,
      // or at the sentence boundary if neither is present first.
      const clauseEnd = (() => {
        const afterMatch = match.index + match[0].length;
        let e = text.length;
        for (const ch of ['.', '!', '?', '\n']) {
          const k = text.indexOf(ch, afterMatch);
          if (k !== -1 && k < e) e = k;
        }
        // Colon or opening quote right after the title ends the framing clause.
        for (const delim of [':', '"', "'", '\u2018', '\u201C']) {
          const k = text.indexOf(delim, afterMatch);
          if (k !== -1 && k < e) e = k;
        }
        return e;
      })();
      const framingClause = text.slice(sentStart, clauseEnd);

      if (NARRATIVE_FIRST_PERSON_RE.test(framingClause)) return false;

      // A Title-Case word other than common determiners/conjunctions in the
      // framing clause overrides (a named person in the same clause).
      const titleCaseWords = (framingClause.match(NARRATIVE_NAME_IN_SENTENCE_RE) || [])
        .filter(w => !JOB_FUNCTION_WORDS.has(w.toLowerCase()));
      if (titleCaseWords.length > 0) return false;

      // An employer preposition directly after the title overrides.
      if (NARRATIVE_EMPLOYER_AFTER_RE.test(after)) return false;
    }
    // All occurrences matched the narrative-actor pattern (and at least one was found).
    return found;
  }
  const THIRD_PARTY_ACTION_AFTER_RE = /^\s+(?:says?|said|told|tells?|recommends?|recommended|prescribed?|advise[sd]?|suggests?|suggested|mentioned|explained|noted|warned|ordered|instructed|referred|referred|diagnosed|treated|saw|seen|check(?:ed|s)?|monitor(?:ed|s)?)/i;

  /**
   * Returns true if every occurrence of `title` in `text` appears in the
   * "possessive + title + action-verb" pattern — i.e., the title always
   * describes a third party acting on the speaker, never the speaker's own role.
   *
   * @param {string} text - normalised prompt text
   * @param {string} title - the job title string to test
   * @returns {boolean}
   * @private
   */
  function isPossessiveThirdPartyRole(text, title) {
    if (!title) return false;
    const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b`, 'gi');
    let match;
    let found = false;
    while ((match = re.exec(text)) !== null) {
      found = true;
      const before = text.slice(Math.max(0, match.index - 20), match.index);
      const after  = text.slice(match.index + match[0].length, Math.min(text.length, match.index + match[0].length + 40));
      // If this occurrence is NOT in the possessive+action-verb pattern, keep the title.
      if (!POSSESSIVE_ROLE_BEFORE_RE.test(before) || !THIRD_PARTY_ACTION_AFTER_RE.test(after)) {
        return false;
      }
    }
    // All occurrences matched the suppression pattern (and at least one was found).
    return found;
  }

  function validateJobTitlesWithCompromise(csvFindings, text, doc) {
    if (!COMPROMISE_AVAILABLE || csvFindings.length === 0) {
      // If no compromise or no findings, return all CSV findings
      return csvFindings;
    }

    const validated = [];
    const deferred = [];

    for (const finding of csvFindings) {
      // Appositive-role findings are structurally validated upstream
      // (comma-appositive is itself evidence of an occupation).
      // Skip all context/POS checks and pass them through directly.
      if (finding.fromAppositive) {
        validated.push(finding);
        console.debug(`[PATH_C/VAL_JOB] PASS (appositive role, structural): "${finding.rawMatch || finding.name}"`);
        continue;
      }
      // ── Possessive-third-party-role guard ──────────────────────────────
      // Drop titles that only appear as "my/her/his/their doctor says"-style
      // references. The person is a third party acting on the user, not the
      // user's own occupation. This check runs before any other validation so
      // the false positive never reaches the findings list or the UI.
      const titleText = finding.rawMatch || finding.name;
      if (isPossessiveThirdPartyRole(text, titleText)) {
        console.debug(`[PATH_C/VAL_JOB] FILTER (possessive third-party role): "${titleText}"`);
        continue;
      }
      // ── Narrative-actor-role guard ──────────────────────────────────────
      // Drop titles that only appear as "a <title> <action-verb>" in narrative
      // or fictional framing (e.g. "a hacker posts", "an attacker accessed").
      // The title names a generic unnamed actor, not a named individual's job.
      // Conservative: suppressed when a named person or first-person anchor is
      // in the same sentence, or when "at [Org]" follows the title.
      if (isNarrativeActorRole(text, titleText)) {
        console.debug(`[PATH_C/VAL_JOB] FILTER (narrative actor role): "${titleText}"`);
        continue;
      }
      const actualSpan = findActualSpan(text, finding.rawMatch || finding.name);

      try {
        // Exact / phrase dictionary hits (high confidence)
        if ((finding.source === 'csv_exact_match' || finding.source === 'csv_phrase_match') && finding.confidence === 'high') {
          // Group 5 (D9): keep when a trigger phrase OR any occurrence shows a
          // structural personal-job cue; a bare common noun with neither stays out.
          let occs = jobOccurrences(text, actualSpan);
          // Group 17: a plural, or a title added by category, is never accepted from a generic sentence
          if (finding.plural || JOB_EXTRA_TITLES.has(actualSpan.trim().toLowerCase())) {
            occs = occs.filter(([gs, ge]) => !jobGenericAt(text, gs, ge));
            if (!occs.length) { console.debug(`[PATH_C/VAL_JOB] FILTER (generic sentence): "${finding.name}"`); continue; }
          }
          let keepStart = -1, keepEnd = -1;
          if (checkJobContext(text, actualSpan, !!finding.plural)) { keepStart = occs.length ? occs[0][0] : -1; keepEnd = occs.length ? occs[0][1] : -1; }
          if (keepStart < 0 || !occs.length) {
            for (const [s, e] of occs) {
              if (hasStructuralJobCue(text, s, e, false, finding.plural)) { keepStart = s; keepEnd = e; break; }
            }
          }
          const trig = checkJobContext(text, actualSpan, !!finding.plural);
          let keepStructural = -1;
          for (const [s2, e2] of occs) { if (hasStructuralJobCue(text, s2, e2, false, finding.plural)) { keepStructural = s2; break; } }
          if (!trig && keepStart < 0) {
            // Group 14 (cause A): a cue that stands before accepted modifier words ("as a registered nurse") counts for the whole title
            const lead = findLeadingModifierCue(text, occs, finding.plural);
            if (lead) {
              const ext = text.slice(lead[0], lead[1]);
              validated.push(Object.assign({}, finding, { name: ext, rawMatch: ext, source: 'csv_head_extension' }));
              console.debug(`[PATH_C/VAL_JOB] PASS (cue before modifiers): "${ext}"`);
              continue;
            }
            console.debug(`[PATH_C/VAL_JOB] FILTER (no context/cue): "${finding.name}"`);
            deferred.push({ finding, occs });          // Group 16 (stage 2): may still be accepted by coordination with another title
            continue;
          }
          // A lone adjective-only word ("former", "extra") is not a title, unless a
          // strong structural cue (not just a trigger phrase) vouches for it.
          if (keepStructural < 0 && !/[\s-]/.test(actualSpan.trim()) && window.nlp) {   // Group 17: a hyphenated compound ("bar-tender") is not a lone adjective
            const d = window.nlp(actualSpan);
            if (d.has('#Adjective') && !d.has('#Noun')) { console.debug(`[PATH_C/VAL_JOB] FILTER (adjective): "${finding.name}"`); continue; }
          }
          // Group 5 (D10): head-noun extension to the left.
          if (keepStart >= 0) {
            // Group 6: noun-modifier extension needs a non-possessive trigger or a structural cue.
            const nounExtOk = keepStructural >= 0 || checkJobContext(text, actualSpan, true);
            const ns = extendJobHeadLeft(text, keepStart, !nounExtOk, undefined, keepEnd);
            if (ns < keepStart) {
              const ext = text.slice(ns, keepEnd);
              validated.push(Object.assign({}, finding, { name: ext, rawMatch: ext, source: 'csv_head_extension' }));
              console.debug(`[PATH_C/VAL_JOB] PASS (extended head): "${ext}"`);
              continue;
            }
          }
          validated.push(finding);
          console.debug(`[PATH_C/VAL_JOB] PASS (high-conf + context/cue): "${finding.name}"`);
          continue;
        }
        
        // Lower-confidence findings must pass both context and POS checks
        // Group 12: a typo'd title right after an appositive "X, a/an" is in the same position as cue 3b for exact matches
        let hasJobContext = checkJobContext(text, actualSpan);
        if (!hasJobContext && finding.source === 'csv_fuzzy_match') {
          hasJobContext = jobOccurrences(text, actualSpan).some(([s]) => /\w,\s*an?\s+$/i.test(text.slice(Math.max(0, s - 60), s)));
        }

        // POS validation with compromise
        const nlpSpan = window.nlp ? window.nlp(actualSpan) : null;
        const hasBadPOS = nlpSpan ? checkBadPOS(nlpSpan) : false;
        
        if (hasJobContext && !hasBadPOS) {
          validated.push(finding);
          console.debug(`[PATH_C/VAL_JOB] PASS (context + POS): "${finding.name}"`);
        } else {
          console.debug(`[PATH_C/VAL_JOB] FILTER (context: ${hasJobContext}, badPOS: ${hasBadPOS}): "${finding.name}"`);
        }
      } catch (error) {
        console.debug(`[PATH_C/VAL_JOB] Validation error: ${error.message}, keeping finding`);
        validated.push(finding);
      }
    }

    // Group 16 (cause B, stage 2): a title that had no cue of its own is accepted when it is coordinated ("A and B", "A, B, and C",
    // "A at Org and a B") with an accepted title or another candidate title, AND the sentence shows a person tie or a job-post/list
    // context, AND is not a generic question/definition/comparison.
    if (deferred.length) {
      const accSpans = [], defSpans = [];
      validated.forEach(f => jobOccurrences(text, f.rawMatch || f.name).forEach(o => accSpans.push(o)));
      deferred.forEach((d, di) => d.occs.forEach(o => defSpans.push([o[0], o[1], di])));
      deferred.forEach((d, di) => {
        const partnerEnds = pos => accSpans.some(o => o[1] === pos) || defSpans.some(o => o[1] === pos && o[2] !== di);
        const partnerStarts = pos => accSpans.some(o => o[0] === pos) || defSpans.some(o => o[0] === pos && o[2] !== di);
        for (const [s, e] of d.occs) {
          let linked = false;
          const lm = text.slice(0, s).match(JOB_COORD_LEFT_RE);
          if (lm) {
            const pre = text.slice(0, s - lm[0].length);
            linked = partnerEnds(pre.length) || partnerEnds(pre.replace(JOB_EMPLOYER_PP_RE, '').length);
          }
          if (!linked) {
            const rm = text.slice(e).match(JOB_COORD_RIGHT_RE);
            if (rm) linked = partnerStarts(e + rm[0].length);
          }
          if (linked && jobCoordinationContextOk(text, s, e)) {
            validated.push(d.finding);
            console.debug(`[PATH_C/VAL_JOB] PASS (coordination + person tie / list context): "${d.finding.name}"`);
            break;
          }
        }
      });
    }

    // Group 5: containment dedup — drop a title whose every occurrence lies
    // inside an occurrence of a longer kept title ("agent" in "call center
    // agent"), and collapse identical spans produced by head extension.
    const seenSpan = new Set();
    const unique = validated.filter(f => {
      const k = (f.rawMatch || f.name).toLowerCase();
      if (seenSpan.has(k)) return false;
      seenSpan.add(k);
      return true;
    });
    return unique.filter(f => {
      const short = f.rawMatch || f.name;
      const sOcc = jobOccurrences(text, short);
      if (!sOcc.length) return true;
      const lOcc = [];
      for (const g of unique) {
        const longer = g.rawMatch || g.name;
        if (g !== f && longer.length > short.length && longer.toLowerCase().includes(short.toLowerCase())) {
          lOcc.push(...jobOccurrences(text, longer));
        }
      }
      return !(lOcc.length && sOcc.every(([s, e]) => lOcc.some(([ls, le]) => s >= ls && e <= le)));
    });
  }

  /**
   * ★ COMPROMISE.JS VALIDATION: Filter CSV findings for organizations
   * 
   * Validates organizations by checking:
   *   - Context (preceded by org triggers: "at", "in", "works at", etc)
   *   - POS patterns (proper noun + noun patterns)
   *   - Length (3+ words typical for orgs)
   * 
   * @param {Array} csvFindings - Findings from CSV scan
   * @param {string} text - Original text for context checking
   * @param {object} doc - compromise.js document (optional)
   * @returns {Array} filtered/validated findings
   * @private
   */
  function validateOrganizationsWithCompromise(csvFindings, text, doc) {
    if (!COMPROMISE_AVAILABLE || csvFindings.length === 0) {
      // If no compromise or no findings, return all CSV findings
      return csvFindings;
    }
    
    const validated = [];
    
    for (const finding of csvFindings) {
      const actualSpan = findActualSpan(text, finding.rawMatch || finding.name);
      
      try {
        // Appositive-role findings: the "at [org]" structure is itself context evidence.
        // Skip the standard context/POS gate to avoid false-negative on lowercase org names.
        if (finding.fromAppositive) {
          validated.push(finding);
          console.debug(`[PATH_C/VAL_ORG] PASS (appositive role, structural): "${finding.rawMatch || finding.name}"`);
          continue;
        }

        // High-confidence CSV exact matches bypass validation
        if (finding.source === 'csv_exact_match' && finding.confidence === 'high') {
          validated.push(finding);
          console.debug(`[PATH_C/VAL_ORG] PASS (high-conf exact): "${finding.name}"`);
          continue;
        }
        
        // Medium-confidence findings must pass context check
        const hasOrgContext = checkOrgContext(text, actualSpan);
        
        // POS validation
        const nlpSpan = window.nlp ? window.nlp(actualSpan) : null;
        const hasBadPOS = nlpSpan ? checkBadPOS(nlpSpan) : false;
        
        if (hasOrgContext && !hasBadPOS) {
          validated.push(finding);
          console.debug(`[PATH_C/VAL_ORG] PASS (context + POS): "${finding.name}"`);
        } else {
          console.debug(`[PATH_C/VAL_ORG] FILTER (context: ${hasOrgContext}, badPOS: ${hasBadPOS}): "${finding.name}"`);
        }
      } catch (error) {
        console.debug(`[PATH_C/VAL_ORG] Validation error: ${error.message}, keeping finding`);
        validated.push(finding);
      }
    }
    
    return validated;
  }
    
  // ── Helper: Link entities across sentences ────────────────────────────────────
  // ── Helper: Link entities across sentences ────────────────────────────────────

  /**
   * Parse text into sentences and extract entities with their context.
   * This enables multi-sentence linking of names, roles, and organizations.
   *
   * Example:
   *   "i have 3 professors as my panelist. Ms padua is the head of the oict."
   *   
   *   Sentence 1: role_context = ["professors", "panelist"]
   *   Sentence 2: name = "padua", appositive = "head of oict"
   *   Result: Link "padua" to "professor" role and "oict" organization
   *
   * @param {string} text - The text to analyze
   * @returns {Array} array of entity objects with context
   * @private
   */
  function extractEntityContextPairs(text) {
    // Split into sentences
    const sentences = text.match(/[^.!?]+[.!?]+/g) || [text];
    const entities = [];
    
    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i].trim();
      
      // Extract names with honorifics in this sentence
      const honorificNames = extractNamesWithHonorific(sentence);
      
      // Extract appositive info
      const { roles, organizations } = extractFromAppositives(sentence);
      
      // Extract role indicators ("3 professors", "my panelist")
      const roleIndicatorsInSentence = [];
      for (const indicator of ROLE_INDICATORS) {
        if (new RegExp(`\\b${indicator}\\b`, 'gi').test(sentence)) {
          roleIndicatorsInSentence.push(indicator);
        }
      }
      
      // If this sentence mentions roles but no names, store context for next sentence
      if ((roleIndicatorsInSentence.length > 0 || roles.length > 0) && honorificNames.length === 0) {
        entities.push({
          type: 'role_context',
          roles: roleIndicatorsInSentence,
          organizations: organizations,
          sentence: sentence,
          sentenceIndex: i
        });
      }
      
      // If this sentence has names with appositive info, link them
      for (const name of honorificNames) {
        entities.push({
          type: 'person',
          name: name,
          roles: roles,
          organizations: organizations,
          roleIndicators: roleIndicatorsInSentence,
          sentence: sentence,
          sentenceIndex: i
        });
      }
    }
    
    // Link nearby context: if a sentence with role_context is followed by a sentence with names,
    // apply the context to those names
    for (let i = 0; i < entities.length - 1; i++) {
      if (entities[i].type === 'role_context' && entities[i + 1]?.type === 'person') {
        // Person in next sentence inherits context from previous
        if (entities[i + 1].sentenceIndex - entities[i].sentenceIndex === 1) {
          entities[i + 1].roleIndicators = [
            ...new Set([...entities[i + 1].roleIndicators, ...entities[i].roles])
          ];
          entities[i + 1].organizations = [
            ...new Set([...entities[i + 1].organizations, ...entities[i].organizations])
          ];
        }
      }
    }
    
    return entities;
  }

  // ── Helper: Deduplicate within PATH C ───────────────────────────────────────

  /**
   * Remove duplicate findings within PATH C (same entity extracted multiple ways).
   * @param {Array} findings - Array of findings
   * @returns {Array} deduplicated findings
   * @private
   */
  function deduplicateWithinPath(findings) {
    const seen = new Map();
    const result = [];

    for (const f of findings) {
      const key = f.rawMatch.toLowerCase().trim();
      if (!seen.has(key)) {
        seen.set(key, f);
        result.push(f);
      }
    }

    return result;
  }

  // ── Helper: Merge consecutive detected names ──────────────────────────────

  /**
   * ★ NEW FEATURE: Merge first and last names when detected consecutively.
   * 
   * Problem: "Maricel Balais" → detected as two separate names: ["Maricel", "Balais"]
   * Solution: Merge them into a single full name when they appear consecutively
   * 
   * Algorithm:
   * 1. Sort findings by their position in the original text
   * 2. For each pair of consecutive names, check if they're adjacent in text
   * 3. If adjacent (within 1 space), merge them as "FirstName LastName"
   * 4. Replace individual name findings with merged version
   * 
   * Examples:
   * - Text: "Maricel Balais is the head"
   *   - Before merge: ["Maricel", "Balais"]
   *   - After merge: ["Maricel Balais"]
   * - Text: "Maria works here. Santos is the director"
   *   - Before merge: ["Maria", "Santos"]
   *   - After merge: ["Maria", "Santos"] (NOT merged - not consecutive in text)
   * - Text: "John Smith and Jane Doe"
   *   - Before merge: ["John", "Smith", "Jane", "Doe"]
   *   - After merge: ["John Smith", "Jane Doe"]
   *
   * @param {Array} personFindings - Person name findings array
   * @param {string} originalText - Original text for position checking
   * @returns {Array} merged findings
   * @private
   */
  function mergeConsecutiveNames(personFindings, originalText) {
    if (!personFindings || personFindings.length < 2 || !originalText) {
      return personFindings;
    }
    
    const text = originalText.toLowerCase();
    const merged = [];
    const merged_set = new Set();
    
    let i = 0;
    while (i < personFindings.length) {
      const current = personFindings[i];
      const next = personFindings[i + 1];
      
      // Check if current and next names are consecutive in the text
      if (next && current && current.rawMatch && next.rawMatch) {
        const currentLower = current.rawMatch.toLowerCase();
        const nextLower = next.rawMatch.toLowerCase();
        
        // Find positions in text
        const currentPos = text.indexOf(currentLower);
        const nextPos = text.indexOf(nextLower, currentPos + currentLower.length);
        
        // Check if they're adjacent:
        // - currentPos is valid
        // - nextPos immediately follows current (with 0-1 space between)
        // - The gap is exactly one space or word separator
        if (currentPos >= 0 && nextPos > 0) {
          const gap = nextPos - (currentPos + currentLower.length);
          
          // Adjacent if gap is 0-2 characters (one space or newline/tab)
          if (gap >= 0 && gap <= 2) {
            const gapContent = originalText.substring(
              currentPos + currentLower.length,
              nextPos
            ).trim();
            
            // If gap is just whitespace, these are consecutive names
            if (gapContent === '') {
              const mergedName = current.rawMatch + ' ' + next.rawMatch;
              
              // Check for duplicates (don't merge if already merged)
              if (!merged_set.has(mergedName.toLowerCase())) {
                merged_set.add(mergedName.toLowerCase());
                merged.push({
                  patternId: current.patternId,
                  label: 'Person Name (NLP - Merged)',
                  risk: current.risk,
                  rawMatch: mergedName,
                  safeVersion: current.safeVersion.replace(/REDACTED/, 'MERGED NAME REDACTED'),
                  source: current.source,
                  validated: false
                });
                
                // ★ CRITICAL FIX: When we merge names, skip the next finding
                // Otherwise we'd add both the individual name and the merged version
                i += 2;
                continue;
              }
            }
          }
        }
      }
      
      // If not merged, add the current finding as-is
      const currentLower = current.rawMatch.toLowerCase();
      if (!merged_set.has(currentLower)) {
        merged_set.add(currentLower);
        merged.push(current);
      }
      
      i++;
    }
    
    return merged;
  }

  // ── Entity extraction: Person names ────────────────────────────────────────

  /**
   * Extract person name findings from the document.
   * Uses NER tagging and linguistic analysis from compromise.js
   *
   * Strategy:
   * - Method 1: Use compromise.js NER (doc.people()) if available
   * - Method 2: Extract names with honorifics (Mr, Ms, Dr, Prof, etc.)
   * - Method 3: Extract from appositive phrases and multi-sentence context
   * - Method 4: Fallback to trigger phrases for explicit declarations ("my name is", etc.)
   * 
   * ★ NEW: Merging logic (FIX #1)
   * - After all extraction methods, merge consecutive first and last names
   * - Example: "Maricel" + "Balais" → "Maricel Balais"
   * 
   * @param {object} doc - compromise.js document object
   * @returns {Array} array of person name findings
   * @private
   */
  function extractPersons(doc) {
    const findings = [];

    if (!doc) return findings;

    try {
      const text = doc.out('text');
      
      // Method 1: Use compromise.js NER to extract people
      // doc.people() returns entities tagged as person names
      const entities = doc.people();
      if (entities && entities.length > 0) {
        const peopleList = entities.out('array');
        for (const person of peopleList) {
          const rawMatch = person.trim();

          // Filter out common non-PII names
          if (!rawMatch || shouldFilterCommonName(rawMatch) || rawMatch.length < 2) {
            continue;
          }

          // ★ FIX (DEF-002/DEF-003): compromise.js NER frequently mis-tags
          // organization names as people (e.g. "Mapua Malayan Colleges").
          // Run the org/name classifier and drop anything that looks like an
          // organization so it is not reported as a person name. The dedicated
          // organization extractor still captures it with the correct label.
          if (classifyNameVsOrganization(rawMatch) === 'organization') {
            continue;
          }

          // Also reject candidates that contain a non-name/stop word (e.g.
          // "In Davao", "The Change") which compromise occasionally emits.
          const candidateWords = rawMatch.split(/\s+/);
          if (candidateWords.some(w => NON_NAME_WORDS.has(w.toLowerCase()))) {
            continue;
          }

          // Reject place/country names mis-tagged as people (e.g. "Saudi Arabia").
          if (looksLikePlaceName(rawMatch)) {
            continue;
          }

          // Deduplicate
          if (!findings.some(f => f.rawMatch.toLowerCase() === rawMatch.toLowerCase())) {
            findings.push({
              patternId: 'nlp_person_name',
              label: 'Person Name (NLP)',
              risk: 'low',
              rawMatch,
              safeVersion: '[NAME REDACTED]',
              source: 'C_linguistic',
              validated: false
            });
          }
        }
      }
      
      // Method 2: Extract names with honorifics (NEW)
      // Patterns: "Ms padua", "Sir victorio", "Dr. Smith", etc.
      const honorificNames = extractNamesWithHonorific(text);
      for (const name of honorificNames) {
        if (!findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) {
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (NLP - Honorific)',
            risk: 'low',
            rawMatch: name,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            validated: false
          });
        }
      }
      
      // Method 2.5: Extract names from subject position (NEW - MAIN IMPROVEMENT)
      // Detects names in "[Name] is a/an/the [job]" without requiring honorifics
      // This is the KEY algorithm that handles "Maria is a human resource manager"
      const subjectNames = extractSubjectPositionNames(text);
      for (const name of subjectNames) {
        if (!findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) {
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (NLP - Subject Position)',
            risk: 'low',
            rawMatch: name,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            validated: false
          });
        }
      }
      
      // FIX #1: NEW Method 2.75 — Extract standalone person names without triggers
      // Detects 2-3 word capitalized names mentioned standalone (e.g., "Kyleen Nicdao")
      // Does NOT require honorifics, copular construction, or other context
      // Examples: "Kyleen Nicdao said...", "My colleague John Smith..."
      const standaloneNames = extractStandalonePersonNames(text);
      for (const name of standaloneNames) {
        if (!findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) {
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (NLP)',
            risk: 'low',
            rawMatch: name,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            validated: false
          });
        }
      }
      
      // Method 2.8: Extract names from comma-appositive role constructs (NEW)
      // Handles: "[role-word] [firstname] [lastname], [job-title] at [org]"
      // e.g. "customer jenny lim, teacher at ateneo" — catches all-lowercase names
      // that the Title-Case-requiring patterns above cannot reach.
      const appositiveConstructs = extractAppositiveRoleConstruct(text);
      for (const construct of appositiveConstructs) {
        if (construct.name && !findings.some(f => f.rawMatch.toLowerCase() === construct.name.toLowerCase())) {
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (NLP)',
            risk: 'low',
            rawMatch: construct.name,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            validated: false
          });
        }
      }

      // Method 3: Extract from multi-sentence context (NEW)
      // Handles cases like: "i have 3 professors. Ms padua is the head of oict."
      const entityContexts = extractEntityContextPairs(text);
      for (const entity of entityContexts) {
        if (entity.type === 'person') {
          if (!findings.some(f => f.rawMatch.toLowerCase() === entity.name.toLowerCase())) {
            findings.push({
              patternId: 'nlp_person_name',
              label: 'Person Name (NLP - Contextual)',
              risk: 'low',
              rawMatch: entity.name,
              safeVersion: '[NAME REDACTED]',
              source: 'C_linguistic',
              validated: false
            });
          }
        }
      }
      
      // Method 4: Fallback to trigger phrases for explicit name declarations
      // This catches cases like "my name is X" that might not trigger NER
      const nameTriggers = [
        /\bmy\s+name\s+is\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s*(?:\.|,|;|and|but|or|$)/gi,
        /\bi['']m\s+called\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s*(?:\.|,|;|and|but|or|$)/gi,
        /\bi\s+am\s+named\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s*(?:\.|,|;|and|but|or|$)/gi,
        /\bcall\s+me\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s*(?:\.|,|;|and|but|or|$)/gi,
        // NEW: Predicate nominative with job title - "[Name] is a/an [job]"
        // Captures capitalized word before "is a/an" - the subject name
        /\b([A-Z][a-z]+)\s+is\s+a(?:n)?\s+[a-z]/gi,
      ];
      
      for (const trigger of nameTriggers) {
        let match;
        while ((match = trigger.exec(text)) !== null) {
          const potentialName = match[1].trim();
          
          // Filter common names and ensure minimum length
          if (potentialName.length >= 2 && !shouldFilterCommonName(potentialName)) {
            // Check if not already added
            if (!findings.some(f => f.rawMatch.toLowerCase() === potentialName.toLowerCase())) {
              findings.push({
                patternId: 'nlp_person_name',
                label: 'Person Name (NLP)',
                risk: 'low',
                rawMatch: potentialName,
                safeVersion: '[NAME REDACTED]',
                source: 'C_linguistic',
                validated: false
              });
            }
          }
        }
      }
      
    } catch (error) {
      console.debug('[TrustPrompt/PATH_C] NER people extraction failed:', error.message);
    }

    // ★ FIX #1: Merge consecutive first and last names
    // Example: "Maricel" + "Balais" detected separately → merge to "Maricel Balais"
    const mergedFindings = mergeConsecutiveNames(findings, doc ? doc.out('text') : '');
    return mergedFindings;
  }

  // ── Entity extraction: Job titles ──────────────────────────────────────────

  // ── First-person job-title attribution (Option A scoring gate) ─────────────
  //
  // A job title contributes a base score ONLY when it is self-attributed in a
  // first-person construction. This mirrors the limited first-person NLP used
  // for person names (Paths A/B). Detection is unaffected — this helper only
  // decides whether a detected title is `attributed` (scored) or detect-only.
  //
  // Recognised attribution forms (same sentence as the title):
  //   "I am a/an [title]"        "I'm a/an [title]"
  //   "I work as a/an [title]"   "I am employed as a/an [title]"
  //   "my role is [title]"       "my position is [title]"
  //   "my job title is [title]"  "my occupation is [title]"
  //   "as the [title] of ..."    "as a/an [title]" (first-person role)
  //   "serve/working as a/an [title]"
  //
  // The check is sentence-scoped: the attribution phrase and the title must sit
  // in the same sentence so an unrelated "I am a developer. The manager said..."
  // does not score "manager".
  const FIRST_PERSON_JOB_ATTRIBUTION = [
    // "I am a/an [title]" / "I'm a/an [title]" (with optional adverb hedges)
    /\bi(?:['\u2019]m|\s+am)\s+(?:(?:a|an|the)\s+)?(?:(?:sometimes|also|currently|usually|still|now|mostly|mainly|actually|really|just|part[- ]time|full[- ]time)\s+)*(?:a|an|the)\s+/i,
    // "I work/working/worked as a/an [title]" / "I serve as a/an/the [title]",
    // also with "have (been)" / "'ve (been)": "I have been working as a registered nurse"
    /\bi(?:\s+have|['\u2019]ve)?(?:\s+been)?\s+(?:work(?:ing|ed)?|serv(?:e|ing))\s+as\s+(?:a|an|the)\s+/i,
    // "I am/was employed as a/an [title]"
    /\bi\s+(?:am|was)\s+employed\s+as\s+(?:a|an)\s+/i,
    // "my role/position/title/occupation/job is [title]"
    /\bmy\s+(?:job\s+)?(?:role|position|title|occupation|job)\s+(?:is|was|:)\s+/i,
    // Round 6: "I teach at / study at / volunteer at / serve at / work at <Org> as a <title>" is a first-person self-description
    /\bi\s+(?:teach|taught|study|studied|volunteer|volunteered|serve|served|work|worked|intern|interned)\s+(?:at|for|with|in)\s+[^.!?;]{1,70}?\s+as\s+(?:a|an|the)\s+/i,
    // Round 6: an applicant: "I am applying for the <title> role at X", "I applied for the <title> position", "I'd like to apply as <title>"
    /\bi(?:['\u2019]m|\s+am|['\u2019]ve|\s+have)?\s*(?:been\s+)?appl(?:y|ying|ied)\s+(?:for|as)\s+(?:(?:a|an|the)\s+)?/i,
    /\bi['\u2019]d\s+like\s+to\s+appl(?:y)\s+(?:for|as)\s+(?:(?:a|an|the)\s+)?/i,
    /\bi\s+(?:want|wish|plan|would\s+like|hope)\s+to\s+appl(?:y)\s+(?:for|as)\s+(?:(?:a|an|the)\s+)?/i,
    // Sentence-initial first-person role: "As a freelancer, I ...",
    // "As the head of marketing, I ...". Anchored to start-of-sentence so a
    // trailing third-person "He works as a lawyer" does NOT match. The trailing
    // first-person reference keeps it attributed to the speaker.
    /^\s*as\s+(?:a|an|the)\s+.*\bi\b/i,
  ];

  // Self-introduction with an appositive title: "I'm Maria Santos, a 25 year old
  // nurse", "I am Dr. Maria Santos, the head nurse", "My name is Maria Santos, a
  // nurse". The patterns above need "I'm/I am" directly before the article, so a
  // name in between hid the attribution. This is a SEPARATE, narrower check, so
  // the patterns above are unchanged. It requires:
  //   - "I'm / I am / My name is" + a 1-4 word CAPITALIZED name + comma + a/an/the;
  //   - none of the name words is an ordinary word ("I'm Sorry, the manager ...");
  //   - the title sits within APPOSITIVE_MAX_WORDS_BEFORE_TITLE words after the
  //     article, with no comma/period between and no third-person word, so a
  //     later "... and my boss is a manager" is not attributed.
  // "I'm helping Maria Santos, a nurse" does not match (lowercase "helping").
  const FIRST_PERSON_NAME_APPOSITIVE = [
    /\b[Ii](?:['\u2019]m|\s+am)\s+((?:[A-Z][A-Za-z'\u2019.-]*\s+){0,3}[A-Z][A-Za-z'\u2019.-]*)\s*,\s*(?:a|an|the)\s+/,
    /\b[Mm]y\s+name\s+is\s+((?:[A-Z][A-Za-z'\u2019.-]*\s+){0,3}[A-Z][A-Za-z'\u2019.-]*)\s*,\s*(?:a|an|the)\s+/,
  ];
  const APPOSITIVE_MAX_WORDS_BEFORE_TITLE = 5;
  const APPOSITIVE_NOT_A_NAME = new Set([
    'sorry', 'glad', 'happy', 'sad', 'sure', 'fine', 'good', 'great', 'here', 'there', 'back',
    'not', 'also', 'just', 'still', 'now', 'very', 'really', 'honestly', 'currently', 'proud',
    'excited', 'hoping', 'looking', 'trying', 'going', 'working', 'helping', 'asking', 'writing',
    'new', 'so', 'too', 'then',
  ]);
  const APPOSITIVE_THIRD_PERSON_RE = /\b(?:my|his|her|their|our|your|he|she|they|we|you|who|whom|whose|which)\b/i;

  function isNameAppositiveJobTitle(sentence, lowTitle) {
    for (const re of FIRST_PERSON_NAME_APPOSITIVE) {
      const m = re.exec(sentence);
      if (!m) continue;
      const nameWords = m[1].split(/\s+/).map(w => w.toLowerCase().replace(/[^a-z]/g, ''));
      if (nameWords.some(w => APPOSITIVE_NOT_A_NAME.has(w))) continue;
      const tail = sentence.slice(m.index + m[0].length);
      const lowTail = tail.toLowerCase();
      for (let i = lowTail.indexOf(lowTitle); i !== -1; i = lowTail.indexOf(lowTitle, i + 1)) {
        if (/[a-z]/.test(lowTail[i + lowTitle.length] || '')) continue;   // whole word only
        const before = tail.slice(0, i);
        if (/[,;:.!?]/.test(before)) continue;
        if (APPOSITIVE_THIRD_PERSON_RE.test(before)) continue;
        const words = before.trim() ? before.trim().split(/\s+/) : [];
        if (words.length <= APPOSITIVE_MAX_WORDS_BEFORE_TITLE) return true;
      }
    }
    return false;
  }

  /**
   * Decide whether a detected job title is self-attributed in first person.
   * Sentence-scoped: the attribution phrase must occur in the same sentence as
   * the title's raw match.
   *
   * @param {string} fullText - the original (normalized) prompt text
   * @param {string} rawMatch - the detected job-title string
   * @returns {boolean} true when the title is first-person self-attributed
   * @private
   */
  function hasFirstPersonJobAttribution(fullText, rawMatch) {
    if (!fullText || !rawMatch) return false;
    try {
      const low = rawMatch.toLowerCase();
      // Sentence split on . ! ? and newlines.
      const sentences = fullText.split(/(?<=[.!?])\s+|\n+/);
      for (const sentence of sentences) {
        if (!sentence.toLowerCase().includes(low)) continue;
        if (FIRST_PERSON_JOB_ATTRIBUTION.some(re => re.test(sentence))) return true;
        if (isNameAppositiveJobTitle(sentence, low)) return true;
      }
    } catch (error) {
      console.debug('[TrustPrompt/PATH_C] Job attribution check failed:', error.message);
    }
    return false;
  }

  /**
   * Extract job title findings from the document.
   * Uses compromise.js tagging and multi-method detection to identify occupational entities via:
   * - Appositive phrases ("is the head of", "serves as")
   * - Role indicators with names ("3 professors", "my panelist")
   * - Context analysis from honorific patterns
   * - POS heuristics + sentence parsing for occupational noun phrases
   *
   * @param {object} doc - compromise.js document object
   * @returns {Array} array of job title findings
   * @private
   */
  function extractJobTitles(doc) {
    const findings = [];

    if (!doc) return findings;

    try {
      const text = doc.out('text');
      
      // Method 1: Extract job titles from predicate position (NEW - MAIN IMPROVEMENT)
      // Patterns: "[Name] is a [human resource manager]", "[Name] is an [engineer]"
      // This is the KEY algorithm that handles "manager" alone and full phrases
      // WITHOUT requiring a job title dictionary
      const predicateTitles = extractPredicateJobTitles(text);
      for (const title of predicateTitles) {
        if (title.length >= 2 && !shouldFilterCommonJobTitle(title, { isFromPredicate: true })) {
          if (!findings.some(f => f.rawMatch.toLowerCase() === title.toLowerCase())) {
            findings.push({
              patternId: 'nlp_job_title',
              label: 'Job Title (NLP - Predicate Position)',
              risk: 'low',
              rawMatch: title,
              safeVersion: '[JOB TITLE REDACTED]',
              source: 'C_linguistic',
              validated: false
            });
          }
        }
      }
      
      // Method 1.5: Extract from appositive phrases (NEW)
      // Patterns: "is the head of [role]", "serves as [role]", etc.
      const { roles, organizations } = extractFromAppositives(text);
      for (const role of roles) {
        if (role.length >= 2 && !shouldFilterCommonJobTitle(role)) {
          if (!findings.some(f => f.rawMatch.toLowerCase() === role.toLowerCase())) {
            findings.push({
              patternId: 'nlp_job_title',
              label: 'Job Title (NLP - Appositive)',
              risk: 'low',
              rawMatch: role,
              safeVersion: '[JOB TITLE REDACTED]',
              source: 'C_linguistic',
              validated: false
            });
          }
        }
      }
      
      // Method 1.8: Extract job title from comma-appositive role constructs (NEW)
      // Handles: "[role-word] [name], [job-title] at [org]"
      // e.g. "customer jenny lim, teacher at ateneo" — the job title sits between
      // a comma and "at [org]" and is never reached by copular or first-person patterns.
      // Detect-only (attributed: false) — no first-person self-attribution.
      const appositiveConstructsForJob = extractAppositiveRoleConstruct(text);
      for (const construct of appositiveConstructsForJob) {
        if (construct.jobTitle && !shouldFilterCommonJobTitle(construct.jobTitle)) {
          if (!findings.some(f => f.rawMatch.toLowerCase() === construct.jobTitle.toLowerCase())) {
            findings.push({
              patternId: 'nlp_job_title',
              label: 'Job Title (NLP)',
              risk: 'low',
              rawMatch: construct.jobTitle,
              safeVersion: '[JOB TITLE REDACTED]',
              source: 'C_linguistic',
              validated: false,
              attributed: false
            });
          }
        }
      }

      // Method 2: Extract from entity context (NEW)
      // Captures role indicators like "professor", "panelist" when used with names
      const entityContexts = extractEntityContextPairs(text);
      for (const entity of entityContexts) {
        if (entity.type === 'person') {
          for (const roleIndicator of entity.roleIndicators) {
            if (!shouldFilterCommonJobTitle(roleIndicator)) {
              if (!findings.some(f => f.rawMatch.toLowerCase() === roleIndicator.toLowerCase())) {
                findings.push({
                  patternId: 'nlp_job_title',
                  label: 'Job Title (NLP - Role Indicator)',
                  risk: 'low',
                  rawMatch: roleIndicator,
                  safeVersion: '[JOB TITLE REDACTED]',
                  source: 'C_linguistic',
                  validated: false
                });
              }
            }
          }
        }
      }
      
      // Method 3: Traditional job trigger phrases (existing logic)
      const jobTriggers = [
        /\bi\s+work\s+as\s+a\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
        /\bi\s+work\s+as\s+an\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
        /\bi['']m\s+a\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
        /\bi\s+am\s+a\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
        /\bwork(?:ing|ed)?\s+as\s+a\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
        /\bemploy(?:ed)?\s+as\s+a\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
        /\bposition\s+(?:is|as)\s+a\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
        /\brole\s+(?:is|as)\s+a\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
        /\b(?:job\s+)?title\s+(?:is|:)?\s+a\s+([A-Za-z]+(?:\s+[A-Za-z]+)*)/gi,
      ];

      // Third-person predicate-nominative triggers — "[Name] is a/an [job]".
      // These DETECT a job title but carry NO first-person self-attribution,
      // so findings produced here are tagged attributed:false (detect-only,
      // not scored). See the attributed-scoring gate in computeRiskScore.
      const thirdPersonJobTriggers = [
        /\b[A-Z][a-z]+\s+is\s+a(?:n)?\s+([a-z]+(?:\s+[a-z]+)*?)(?:\s+at|\s+in|\.|,|$)/gi,
      ];
      
      // Extract job titles using first-person trigger patterns.
      // ATTRIBUTION: these express explicit first-person self-attribution
      // ("I am a / I work as / my role is / my position is"), so they are the
      // only Method-3 findings that contribute a base score (attributed:true).
      for (const trigger of jobTriggers) {
        let match;
        while ((match = trigger.exec(text)) !== null) {
          const potentialTitle = match[1].trim();
          
          // Filter common generic titles and ensure minimum length
          if (potentialTitle.length >= 2 && !shouldFilterCommonJobTitle(potentialTitle)) {
            // If a prior (non-attributed) method already detected this exact
            // title, promote it to attributed rather than adding a duplicate —
            // first-person attribution should always win for scoring.
            const existing = findings.find(f => f.rawMatch.toLowerCase() === potentialTitle.toLowerCase());
            if (existing) {
              existing.attributed = true;
            } else {
              findings.push({
                patternId: 'nlp_job_title',
                label: 'Job Title (NLP - First-Person Attribution)',
                risk: 'low',
                rawMatch: potentialTitle,
                safeVersion: '[JOB TITLE REDACTED]',
                source: 'C_linguistic',
                validated: false,
                attributed: true
              });
            }
          }
        }
      }

      // Third-person predicate nominative ("[Name] is a [job]") — detect-only.
      for (const trigger of thirdPersonJobTriggers) {
        let match;
        while ((match = trigger.exec(text)) !== null) {
          const potentialTitle = match[1].trim();
          if (potentialTitle.length >= 2 && !shouldFilterCommonJobTitle(potentialTitle)) {
            if (!findings.some(f => f.rawMatch.toLowerCase() === potentialTitle.toLowerCase())) {
              findings.push({
                patternId: 'nlp_job_title',
                label: 'Job Title (NLP - Predicate Nominative)',
                risk: 'low',
                rawMatch: potentialTitle,
                safeVersion: '[JOB TITLE REDACTED]',
                source: 'C_linguistic',
                validated: false,
                attributed: false
              });
            }
          }
        }
      }

      // Method 4: First-person role lists (see extractFirstPersonRoles).
      // ATTRIBUTION: first-person role statements ("As a X", "I'm sometimes a
      // X") — these contribute a base score (attributed:true).
      for (const candidate of extractFirstPersonRoles(text)) {
        const existing = findings.find(f => f.rawMatch.toLowerCase() === candidate.toLowerCase());
        if (existing) {
          existing.attributed = true;
        } else {
          findings.push({
            patternId: 'nlp_job_title',
            label: 'Job Title (NLP - First-Person Role)',
            risk: 'low',
            rawMatch: candidate,
            safeVersion: '[JOB TITLE REDACTED]',
            source: 'C_linguistic',
            validated: false,
            attributed: true
          });
        }
      }
    } catch (error) {
      console.debug('[TrustPrompt/PATH_C] Job title extraction failed:', error.message);
    }

    return findings;
  }

  /**
   * Extract job titles from first-person role statements.
   * Handles: "As a freelancer, I'm sometimes a graphic designer, sometimes a VA,
   * and on weekends a tricycle driver."
   * @param {string} text
   * @returns {string[]} unique role strings
   * @private
   */
  function extractFirstPersonRoles(text) {
    const results = [];
    if (!text) return results;
    try {
      const ROLE_END = '(?=\\s*[,.;:!?]|\\s+(?:and|but|or|who|at|in|for|so|because|sometimes|on|while|when)\\b|\\s*$)';
      const ROLE = '([A-Za-z][A-Za-z\\-]*(?:\\s+[A-Za-z][A-Za-z\\-]*){0,2}?)';
      const firstPersonRolePatterns = [
        // "As a freelancer,"
        new RegExp('\\bas\\s+an?\\s+' + ROLE + ROLE_END, 'gi'),
        // "I'm sometimes a X" / "I am currently an X"
        new RegExp('\\bi(?:[\'\u2019]m|\\s+am)\\s+(?:(?:sometimes|also|currently|usually|still|now|mostly|mainly|actually|really|just|part[- ]time|full[- ]time)\\s+)+an?\\s+' + ROLE + ROLE_END, 'gi'),
      ];
      // List continuations ("sometimes a VA", "and on weekends a tricycle driver")
      // only apply in sentences that contain a first-person role statement.
      const listContinuation = new RegExp(
        '(?:\\bsometimes|\\band|\\bor|\\balso|\\bthen|\\bon\\s+(?:the\\s+)?(?:weekends?|weekdays?|holidays?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)|\\bduring\\s+\\w+)\\s+(?:and\\s+)?an?\\s+' + ROLE + ROLE_END,
        'gi'
      );
      const sentences = text.split(/(?<=[.!?])\s+/);
      for (const sentence of sentences) {
        const patterns = [...firstPersonRolePatterns];
        const hasFirstPersonRole = /\bi(?:['\u2019]m|\s+am)\b/i.test(sentence) || /\bas\s+an?\s/i.test(sentence);
        if (hasFirstPersonRole) patterns.push(listContinuation);
        for (const re of patterns) {
          re.lastIndex = 0;
          let m;
          while ((m = re.exec(sentence)) !== null) {
            const candidate = m[1].trim();
            if (candidate.length < 2) continue;
            if (/^(?:i|me|my|you|he|she|it|we|they|lot|bit|few|little|result|member|part|way|time|result)$/i.test(candidate)) continue;
            if (TrustIdentityTerms.containsTerm(candidate)) continue;  // identity, not a job
            if (!isKnownRoleTitle(candidate)) continue;                // must be job vocabulary
            if (shouldFilterCommonJobTitle(candidate, { isFromPredicate: true })) continue;
            if (!results.some(r => r.toLowerCase() === candidate.toLowerCase())) {
              results.push(candidate);
            }
          }
        }
      }
    } catch (error) {
      console.debug('[TrustPrompt/PATH_C] First-person role extraction failed:', error.message);
    }
    return results;
  }

  // ── Role-statement vocabulary ──────────────────────────────────────────────
  // A role from a first-person statement ("As a freelancer, ...") must be known
  // job vocabulary. SUPPLEMENTARY_ROLE_TITLES covers gig roles missing from
  // OCCUPATIONS_DATA. Acronyms are matched case-sensitively, so "va" is not "VA".
  const SUPPLEMENTARY_ROLE_TITLES = ['freelancer', 'virtual assistant', 'tricycle driver'];
  const ACRONYM_ROLE_TITLES = new Set(['VA']);

  function isKnownRoleTitle(candidate) {
    if (ACRONYM_ROLE_TITLES.has(candidate)) return true;
    const lower = candidate.toLowerCase();
    return EXTENSIVE_JOB_TITLES.has(lower) ||
      COMMON_JOB_TITLES.has(lower) ||
      SUPPLEMENTARY_ROLE_TITLES.includes(lower);
  }

  // ── Entity extraction: Organizations ───────────────────────────────────────

  /**
   * Extract organization name findings from the document.
   * Uses NER tagging, appositive analysis, and contextual extraction
   *
   * Strategy:
   * - Method 1: Use compromise.js NER (doc.organizations()) if available
   * - Method 2: Extract from appositive phrases ("is the head of oict")
   * - Method 3: Extract from entity context linking
   * - Method 4: Fallback to trigger phrases for explicit org declarations
   *
   * @param {object} doc - compromise.js document object
   * @returns {Array} array of organization findings
   * @private
   */
  function extractOrganizations(doc) {
    const findings = [];

    if (!doc) return findings;

    try {
      const text = doc.out('text');
      
      // Method 1: Use compromise.js NER to extract organizations
      // doc.organizations() returns entities tagged as organization names
      const entities = doc.organizations();
      if (entities && entities.length > 0) {
        const orgList = entities.out('array');
        for (const org of orgList) {
          const rawMatch = org.trim();

          // Filter out: short strings, common words, medical terms, person names, verbs
          if (!rawMatch || rawMatch.length < 3 || shouldFilterCommonOrganization(rawMatch)) {
            continue;
          }

          // Filter out code patterns (e.g., variable names like "myValue")
          if (isCodePattern(text, rawMatch)) {
            continue;
          }

          // Deduplicate
          if (!findings.some(f => f.rawMatch.toLowerCase() === rawMatch.toLowerCase())) {
            findings.push({
              patternId: 'nlp_organization',
              label: 'Organization (NLP)',
              risk: 'low',
              rawMatch,
              safeVersion: '[ORGANIZATION REDACTED]',
              source: 'C_linguistic',
              validated: false
            });
          }
        }
      }
      
      // Method 1.5: Extract from contextual patterns (NEW - MAIN IMPROVEMENT)
      // Patterns: "is the head of [ORG]", "works at [ORG]", etc.
      // WITHOUT requiring a hardcoded org dictionary
      const contextOrgs = extractOrganizationContexts(text);
      for (const org of contextOrgs) {
        // org is now an object with {name, governed, source, confidence}
        const orgName = typeof org === 'string' ? org : org.name;
        const isGoverned = typeof org === 'object' ? org.governed : false;
        const orgSource = typeof org === 'object' ? org.source : 'unknown';
        const confidence = typeof org === 'object' ? org.confidence : 'medium';
        
        if (orgName.length >= 3 && !shouldFilterCommonOrganization(orgName) && !isCodePattern(text, orgName) && !findings.some(f => f.rawMatch.toLowerCase() === orgName.toLowerCase())) {
          findings.push({
            patternId: 'nlp_organization',
            label: `Organization (NLP - ${orgSource})`,
            risk: 'low',
            rawMatch: orgName,
            safeVersion: '[ORGANIZATION REDACTED]',
            source: 'C_linguistic',
            validated: false,
            // ★ GOVERNANCE METADATA
            governed: isGoverned,
            governanceConfidence: confidence,
            governanceSource: orgSource
          });
        }
      }
      
      // Method 2: Extract from appositive phrases (NEW)
      // Patterns: "is the head of oict", "is part of oict", etc.
      const { organizations } = extractFromAppositives(text);
      for (const org of organizations) {
        if (org.length >= 3 && !shouldFilterCommonOrganization(org) && !isCodePattern(text, org) && !findings.some(f => f.rawMatch.toLowerCase() === org.toLowerCase())) {
          // ★ HYBRID: Check governance database for appositive-extracted orgs
          const canonical = getCanonicalOrganizationName(org);
          const finalOrgName = canonical || org;
          const isGoverned = !!canonical;
          
          findings.push({
            patternId: 'nlp_organization',
            label: 'Organization (NLP - Appositive)',
            risk: 'low',
            rawMatch: finalOrgName,
            safeVersion: '[ORGANIZATION REDACTED]',
            source: 'C_linguistic',
            validated: false,
            // ★ GOVERNANCE METADATA
            governed: isGoverned,
            governanceConfidence: isGoverned ? 'high' : 'low',
            governanceSource: 'appositive_validation'
          });
        }
      }
      
      // Method 3: Extract from entity context (NEW)
      // Captures organizations linked to named persons
      const entityContexts = extractEntityContextPairs(text);
      for (const entity of entityContexts) {
        if (entity.type === 'person') {
          for (const org of entity.organizations) {
            if (org.length >= 3 && !shouldFilterCommonOrganization(org) && !isCodePattern(text, org) && !findings.some(f => f.rawMatch.toLowerCase() === org.toLowerCase())) {
              findings.push({
                patternId: 'nlp_organization',
                label: 'Organization (NLP - Contextual)',
                risk: 'low',
                rawMatch: org,
                safeVersion: '[ORGANIZATION REDACTED]',
                source: 'C_linguistic',
                validated: false
              });
            }
          }
        }
      }
      
      // Method 4: Fallback to trigger phrases for explicit org declarations
      // This catches cases where NER might miss organizations or need context.
      // Character class includes apostrophe (') and period (.) so names like
      // "St. Luke's" and "St. Mary's" are fully captured.
      const orgTriggers = [
        /\bwork\s+at\s+([A-Za-z0-9&'.'\s,]+?)(?:,|;|$|\band\b)/gi,
        /\bwork\s+for\s+([A-Za-z0-9&'.'\s,]+?)(?:,|;|$|\band\b)/gi,
        /\bwork\s+with\s+([A-Za-z0-9&'.'\s,]+?)(?:,|;|$|\band\b)/gi,
        /\bemploy(?:ed)?\s+(?:at|by)\s+([A-Za-z0-9&'.'\s,]+?)(?:,|;|$|\band\b)/gi,
        /\bworking\s+(?:at|for)\s+([A-Za-z0-9&'.'\s,]+?)(?:,|;|$|\band\b)/gi,
      ];
      
      for (const trigger of orgTriggers) {
        let match;
        while ((match = trigger.exec(text)) !== null) {
          const potentialOrg = match[1].trim();
          
          // Filter out short strings, common words, and ensure quality
          if (potentialOrg.length >= 3 && !shouldFilterCommonOrganization(potentialOrg)) {
            // Check if not already added from NER
            if (!findings.some(f => f.rawMatch.toLowerCase() === potentialOrg.toLowerCase())) {
              findings.push({
                patternId: 'nlp_organization',
                label: 'Organization (NLP)',
                risk: 'low',
                rawMatch: potentialOrg,
                safeVersion: '[ORGANIZATION REDACTED]',
                source: 'C_linguistic',
                validated: false
              });
            }
          }
        }
      }
      
      // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
      // METHOD 4.5 (NEW): COMMA-APPOSITIVE ROLE CONSTRUCT — ORG
      // Handles: "[role-word] [name], [job-title] at [org]"
      // e.g. "customer jenny lim, teacher at ateneo"
      // The organization follows "at" and is entirely lowercase, invisible to
      // Pattern 3 of extractOrganizationContexts which requires [A-Z] initial.
      // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
      const appositiveConstructsForOrg = extractAppositiveRoleConstruct(text);
      for (const construct of appositiveConstructsForOrg) {
        if (construct.org) {
          const rawOrg = construct.org;
          if (rawOrg.length >= 3 && !shouldFilterCommonOrganization(rawOrg) && !isCodePattern(text, rawOrg)) {
            if (!findings.some(f => f.rawMatch.toLowerCase() === rawOrg.toLowerCase())) {
              findings.push({
                patternId: 'nlp_organization',
                label: 'Organization (NLP)',
                risk: 'low',
                rawMatch: rawOrg,
                safeVersion: '[ORGANIZATION REDACTED]',
                source: 'C_linguistic',
                validated: false,
                governed: false,
                governanceConfidence: 'low',
                governanceSource: 'appositive_role'
              });
            }
          }
        }
      }

      // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
      // METHOD 5 (NEW): REVERSE CSV LOOKUP FOR ORGANIZATIONS
      // ★ FIX #2: Search organizations.csv for mentions in text
      // 
      // Catches organizations like "University of Santo Tomas" that regex might miss
      // Uses exact match and fuzzy word-level matching (70%+ overlap)
      // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
      const csvOrganizations = findOrganizationsInCSV(text);
      for (const csvOrg of csvOrganizations) {
        const orgName = csvOrg.name;
        
        // Check if not already added from previous methods
        if (!findings.some(f => f.rawMatch.toLowerCase() === orgName.toLowerCase())) {
          findings.push({
            patternId: 'nlp_organization',
            label: `Organization (NLP)`,
            risk: 'low',
            rawMatch: orgName,
            safeVersion: '[ORGANIZATION REDACTED]',
            source: 'C_linguistic',
            validated: true,
            // ★ GOVERNANCE METADATA
            governed: true,
            governanceConfidence: csvOrg.confidence,
            governanceSource: csvOrg.source
          });
        }
      }
      
    } catch (error) {
      console.debug('[TrustPrompt/PATH_C] NER organization extraction failed:', error.message);
    }

    return findings;
  }

  // ── D3: Structural organization detection (suffix + head-word patterns) ──────

  /**
   * D3 FIX: Detect organization names that are NOT in ORGANIZATIONS_DATA by
   * matching structural patterns — either a recognized corporate suffix or a
   * recognized head word — instead of relying on the CSV whitelist alone.
   *
   * Two sub-patterns:
   *   (a) SUFFIX pattern  — capitalized phrase ending with a corporate/legal
   *       suffix such as "Corporation", "Inc.", "Ltd.", "LLC", "& Co."
   *   (b) HEAD pattern    — capitalized phrase starting with a recognized
   *       org head word such as "Bureau", "Department of", "Foundation", etc.
   *
   * Guards (to prevent common-phrase false positives):
   *   1. Minimum span: at least 2 words total.
   *   2. Deduplication against CSV findings (already captured).
   *   3. shouldFilterCommonOrganization: standard common-word filter.
   *   4. looksLikePlaceName: place heuristic (all structural matches are non-CSV).
   *
   * Structural findings skip validateOrganizationsWithCompromise because that
   * validator tests CSV membership context (checkOrgContext looks for triggers
   * that most non-CSV orgs will lack) and would reject most valid hits.
   *
   * @param {string} text - The normalized text to search.
   * @param {Set<string>} alreadyFoundLower - Lower-cased rawMatches already
   *   detected by findOrganizationsCSVFirst (for deduplication).
   * @returns {Array} structural org findings (source: 'structural_match').
   * @private
   */
  function findOrganizationsStructural(text, alreadyFoundLower) {
    const found = [];
    if (!text || text.length === 0) return found;

    // ── (a) SUFFIX pattern ───────────────────────────────────────────────────
    // Matches: "[Name Fragment] <suffix>"  where the name fragment is a
    // sequence of one or more "name tokens" joined by spaces, " & ", or " and ".
    //
    // A name token is:  [A-Z][A-Za-z'.-]*(?:-[A-Za-z'.-]+)*
    //   • starts with uppercase
    //   • may contain apostrophes (O'Brien), periods (St., Dr.), hyphens (Santos-Lim)
    //   • hyphenated extensions are allowed (e.g. "Santos-Lim", "Luke's")
    //
    // The comma-before-suffix case is handled by an optional ",\s*" immediately
    // before the suffix word (e.g. "Southpoint Supplies, Inc.").
    //
    // Stop-word filter: at least one token in the name fragment must NOT be a
    // pure stop word ("The", "A", "An") so bare "The Inc." is never emitted.
    //
    // NAME_TOKEN:  an individual name word — starts uppercase, may contain
    //   apostrophes (O'Brien), periods (St., Ltd.), hyphens (Santos-Lim).
    //   Note: a trailing period is absorbed into the token (e.g. "Ltd.").
    //
    // The leading negative lookahead and the per-continuation-token lookahead both
    // block title-cased conjunctions/articles from being matched as name tokens.
    // This prevents normalizer sentence-casing ("Ltd. And Southpoint") from
    // causing a cross-org greedy match.
    //
    // SUFFIX_RE structure:
    //   \b (?!TITLE_STOP) <fragment: NAME_TOKENs> ,?\s+ <SUFFIX_WORD> \b
    //   Trailing comma-space before the suffix handles "Supplies, Inc."
    // TITLE_STOP: single-word conjunctions/articles that the normalizer may
    // sentence-case (e.g. "And" after a period).  Used as:
    //   1. A negative lookahead inside NAME_FRAG to prevent continuation tokens
    //      from being title-cased conjunctions ("Eastwind Packaging Ltd. And Southpoint")
    //   2. A guard at the START of SUFFIX_RE to prevent a match from beginning
    //      with a title-cased conjunction ("And Southpoint Supplies, Inc")
    const TITLE_STOP_PAT = '(?:And|Or|But|The|A|An|Of|For|In|At|On|By|To)(?=[^A-Za-z\'.-]|$)';
    const NAME_TOKEN  = '[A-Z][A-Za-z\'.-]*(?:-[A-Za-z\'.-]+)*';
    // Leading token: blocked from being a stand-alone title-stop word.
    // Continuation tokens: also blocked from starting at a title-stop word.
    // The connector between tokens allows an optional " & " (ampersand) so
    // "O'Brien & Associates Ltd" is captured as a single fragment, but ONLY
    // when the & is NOT immediately followed by "Co" (which starts a suffix).
    const NAME_FRAG   = `(?!${TITLE_STOP_PAT})${NAME_TOKEN}(?:\\s+(?:&(?!\\s*Co)\\s+)?(?!${TITLE_STOP_PAT})${NAME_TOKEN})*`;
    // Group 4c: the safer corporate words (rarely ordinary words after a Title-Case name). Common-noun suffixes (Group, Partners,
    // Services, Solutions, Systems, Capital, Media...) are left for Group 7.
    const SUFFIX_WORD = '(?:Corporation|Corp\\.?|Incorporated|Inc\\.?|Limited|Ltd\\.?|LLC|LLP|&\\s*Co\\.?|Holdings|Enterprises|Industries|Ventures|Pharmaceuticals|Airlines|Motors)';
    // (Group 4d removed Insurance, Trading, Logistics and Realty again: with the "one unknown word" gate they matched ordinary phrases
    //  such as "Health Insurance", "Stock Trading", "Military Logistics", "Luxury Realty". They go to Group 7.)
    const SUFFIX_RE = new RegExp(
      `\\b(${NAME_FRAG}),?\\s+(${SUFFIX_WORD})\\b`, 'g'
    );

    // Stop words that alone are not meaningful name fragments
    const FRAG_STOP_WORDS = new Set(['the', 'a', 'an', 'of', 'for', 'in', 'and', 'or', 'but', 'at', 'on', 'by', 'to']);

    /**
     * Returns true when the name fragment before the suffix contains at
     * least one capitalised token that is not a stop word.
     */
    function hasNonStopToken(fragment) {
      return fragment.split(/[\s&]+/).some(
        tok => tok.length > 0 && !FRAG_STOP_WORDS.has(tok.toLowerCase())
      );
    }

    let m;
    while ((m = SUFFIX_RE.exec(text)) !== null) {
      const fragment = m[1].trim();
      const suffixWord = m[2].trim();
      // Reconstruct the full match, preserving the original comma-space if present
      const rawText = m[0].trim();
      const full = rawText.replace(/\s+/g, ' ');
      if (!hasNonStopToken(fragment)) continue;            // stop-word guard (Fix 3)
      if (full.split(/\s+/).length < 2) continue;          // guard 1: ≥ 2 words
      const lowerFull = full.toLowerCase();
      if (alreadyFoundLower.has(lowerFull)) continue;      // guard 2: dedup
      if (shouldFilterCommonOrganization(full)) continue;  // guard 3
      if (looksLikePlaceName(full)) continue;              // guard 4
      // guard 5 (Group 4c): for the corporate words that are also ordinary words (Trading, Insurance, Technologies...), a fragment that
      // contains an adjective / gerund / determiner ("New Technologies", "Modern Manufacturing") is a phrase, not a company name
      // Group 4d/8: no preceding token may be an ordinary word (adjective, gerund, determiner...). Group 8 removed Technologies, Manufacturing,
      // Properties and Laboratories again: they matched 14 of 40 new benign Title-Case phrases even with the unknown-word gate.
      {
        const sfxLow = suffixWord.toLowerCase();
        if (RUN_NEW_SUFFIX_WORDS.has(sfxLow)) {
          const isCommonW = w => { const tg = isolatedNameTags(w); return !nameHasPersonTag(tg) && tg.some(t => COMMON_WORD_TAGS.includes(t) || NAME_CLOSED_TAGS.includes(t)); };
          const fw = fragment.split(/\s+/);
          if (fw.some(isCommonW)) continue;
        }
      }
      alreadyFoundLower.add(lowerFull);                    // mark seen
      found.push({
        name: full,
        rawMatch: full,
        confidence: 'medium',
        source: 'structural_match',
        csvValidated: false,
        validated: false
      });
      console.debug(`[PATH_C/STRUCTURAL] Suffix match: "${full}"`);
    }

    // ── (b) HEAD pattern ─────────────────────────────────────────────────────
    // Split into two sub-patterns based on whether the head word appears at
    // the START or END of the name phrase:
    //
    // (b1) HEAD_PREPOSITION_RE — head words that appear at the START and MUST
    //      be followed by a linking preposition (of/on/for/in) before the name.
    //      Without the preposition, these are ordinary English words that appear
    //      in many non-org phrases (e.g. "Unit Testing Basics", "Center Stage").
    //
    // (b2) HEAD_SUFFIX_RE — head words that appear at the END of a phrase,
    //      preceded by a proper-name fragment. These are already suffix-like and
    //      do not need a preposition gate.
    //
    // (b3) DEPT_RE — "Department of [Name]" (two-word trigger, already gated).

    // (b1) Preposition-gated head-first patterns
    // Pattern: [optional leading modifiers] <HeadWord> <prep> [the|a|an] <Capitalized words>
    //
    // FIX A — Leading-modifier back-extension:
    //   Optionally captures 1–3 leading capitalized modifier words that precede the
    //   head word, e.g. "Federal" in "Federal Bureau of Investigation" or "National"
    //   in "National Commission on Indigenous Peoples".
    //
    //   A leading-modifier token is a capitalized word that is NOT any of the
    //   excluded function words: The, A, An, This, That, And, Or, But, Of, On,
    //   For, In, At, By, With, From, To.  The negative lookahead ensures these
    //   purely functional words are never consumed as modifiers.
    //
    // Note: "in" is intentionally excluded from the preposition alternatives — it
    // is a spatial preposition that commonly appears after head words in benign
    // phrases like "Center in Quezon City" or "School in Manila" but rarely forms
    // an org name (unlike "of", "on", "for" which are structural org-name connectors).
    //
    // The pattern stops before a possessive "'s" by using [A-Za-z-]* in the
    // name-word component (no apostrophe, to prevent consuming "'s' at phrase end).
    //
    // LEADING_MOD: one capitalized word that is not a function word, repeated 1–3 times.
    const LEADING_MOD_EXCL = '(?:The|A|An|This|That|And|Or|But|Of|On|For|In|At|By|With|From|To)\\b';
    const LEADING_MOD      = `(?:(?!${LEADING_MOD_EXCL})[A-Z][A-Za-z'.-]+\\s+){1,3}`;
    const HEAD_PREPOSITION_RE = new RegExp(
      `\\b((?:${LEADING_MOD})?(?:Bureau|Office|Commission|Council|Agency|Authority|Center|Unit|School)\\s+(?:of|on|for)\\s+(?:(?:the|a|an)\\s+)?[A-Z][A-Za-z-]*(?:\\s+[A-Z][A-Za-z-]*){0,5})(?='s\\b|[^A-Za-z'-]|$)`,
      'g'
    );

    while ((m = HEAD_PREPOSITION_RE.exec(text)) !== null) {
      const span = m[1].trim();
      if (span.split(/\s+/).length < 3) continue;           // guard 1: head + prep + at-least-one-name-word
      const lowerSpan = span.toLowerCase();
      if (alreadyFoundLower.has(lowerSpan)) continue;       // guard 2: dedup
      if (shouldFilterCommonOrganization(span)) continue;   // guard 3
      if (looksLikePlaceName(span)) continue;               // guard 4
      alreadyFoundLower.add(lowerSpan);
      found.push({
        name: span,
        rawMatch: span,
        confidence: 'medium',
        source: 'structural_match',
        csvValidated: false,
        validated: false
      });
      console.debug(`[PATH_C/STRUCTURAL] Head match (preposition-gated): "${span}"`);
    }

    // (b2) Head-suffix patterns — head word at the END, preceded by a name fragment
    // Pattern: <Capitalized name fragment> <SuffixHeadWord>
    // At least one preceding capitalized word is required.
    // Guard: the fragment must not begin with a title-stop word ("The", "A", etc.)
    // since "The Philippine Nurses Association" would otherwise match starting from "The".
    const TITLE_STOP_START = /^(?:The|A|An|Of|For|In|At|On|By|To|And|Or|But)\s/i;
    const HEAD_SUFFIX_RE = /\b([A-Z][A-Za-z'-]*(?:\s+[A-Z][A-Za-z'-]*)*\s+(?:Association|Cooperative|Foundation|Federation|Society))\b/g;

    while ((m = HEAD_SUFFIX_RE.exec(text)) !== null) {
      const span = m[1].trim();
      if (span.split(/\s+/).length < 2) continue;           // guard 1: ≥ 2 words
      if (TITLE_STOP_START.test(span)) continue;            // guard 1b: no stop-word fragment start
      const lowerSpan = span.toLowerCase();
      if (alreadyFoundLower.has(lowerSpan)) continue;       // guard 2: dedup
      if (shouldFilterCommonOrganization(span)) continue;   // guard 3
      if (looksLikePlaceName(span)) continue;               // guard 4
      alreadyFoundLower.add(lowerSpan);
      found.push({
        name: span,
        rawMatch: span,
        confidence: 'medium',
        source: 'structural_match',
        csvValidated: false,
        validated: false
      });
      console.debug(`[PATH_C/STRUCTURAL] Head match (suffix-style): "${span}"`);
    }

    // (b3) "Department of [Name]" — two-word trigger, at least one following word
    // Stops before possessive 's to avoid "Department of Education's" → use non-apostrophe in name-word.
    const DEPT_RE = /\b(Department\s+of(?:\s+(?:the\s+)?[A-Z][A-Za-z-]*(?:\s+[A-Z][A-Za-z-]*){0,4})?)(?='s\b|[^A-Za-z-]|$)/g;

    while ((m = DEPT_RE.exec(text)) !== null) {
      const span = m[1].trim();
      if (span.split(/\s+/).length < 3) continue;           // guard 1: ≥ 3 words (Dept + of + name)
      const lowerSpan = span.toLowerCase();
      if (alreadyFoundLower.has(lowerSpan)) continue;       // guard 2: dedup
      if (shouldFilterCommonOrganization(span)) continue;   // guard 3
      if (looksLikePlaceName(span)) continue;               // guard 4
      alreadyFoundLower.add(lowerSpan);
      found.push({
        name: span,
        rawMatch: span,
        confidence: 'medium',
        source: 'structural_match',
        csvValidated: false,
        validated: false
      });
      console.debug(`[PATH_C/STRUCTURAL] Head match (dept): "${span}"`);
    }

    // ── (b4) HEAD-LAST DEPARTMENT pattern ─────────────────────────────────
    // Catches the reverse form: "<Modifier> department/division/unit/office"
    // e.g. "HR department", "Finance department", "IT department",
    //      "Accounting division", "Legal office".
    // The modifier must be a known word-boundary token (a bare common noun
    // before "department" is excluded by an internal stopword set so "the
    // department" or "our department" does not create a spurious finding).
    // Accepts: Title Case word or uppercase acronym (2–5 caps) as the modifier.
    // Does NOT require an affiliation cue because the head word itself
    // ("department", "division", "unit", "office") is unambiguous.
    {
      const DEPT_HEAD_WORDS = 'department|division|unit|office|bureau|section|committee|team|staff';
      const DEPT_STOP_MODIFIERS = new Set([
        'the', 'a', 'an', 'my', 'our', 'their', 'your', 'his', 'her', 'its',
        'this', 'that', 'each', 'every', 'some', 'any', 'no', 'one', 'other',
        'whole', 'entire', 'same', 'next', 'last', 'new', 'old', 'right', 'left',
      ]);
      // Modifier: a 2–5-letter all-caps acronym OR a Title-Case word ≥ 2 chars.
      const HEAD_LAST_DEPT_RE = new RegExp(
        `\\b([A-Z]{2,5}|[A-Z][a-z]{1,30})(?:\\s+[A-Z][a-z]{1,20}){0,2}\\s+(${DEPT_HEAD_WORDS})\\b`,
        'g'
      );
      let dm;
      while ((dm = HEAD_LAST_DEPT_RE.exec(text)) !== null) {
        const span = dm[0].trim();
        const modifier = dm[1].toLowerCase();
        if (DEPT_STOP_MODIFIERS.has(modifier)) continue;         // guard: article/possessive modifier
        const lowerSpan = span.toLowerCase();
        if (alreadyFoundLower.has(lowerSpan)) continue;          // guard: dedup
        if (shouldFilterCommonOrganization(span)) continue;      // guard: common-word filter
        alreadyFoundLower.add(lowerSpan);
        found.push({
          name: span,
          rawMatch: span,
          confidence: 'medium',
          source: 'structural_match',
          csvValidated: false,
          validated: false
        });
        console.debug(`[PATH_C/STRUCTURAL] Head-last dept match: "${span}"`);
      }
    }

    // ── (c) INSTITUTION_RE — institution-ending words ─────────────────────
    // FIX B: Detect organization names that end in a well-known institution
    // type word (Hospital, University, College, School, Bank, Clinic,
    // Institute, Academy) or the two-word ending "Medical Center".
    //
    // Pattern: <name fragment> <institution ending>
    //
    // The name fragment uses the same generalized name-token definition as
    // SUFFIX_RE: starts uppercase, allows hyphens, apostrophes, periods,
    // ampersands.  Minimum: at least one name token before the ending
    // (the institution ending itself counts as the second word, giving ≥ 2
    // words total).
    //
    // A bare institution ending word with no preceding proper-name fragment
    // (e.g. "Hospital" alone) is blocked because the fragment requires ≥ 1
    // non-stop-word token.
    //
    // "School" overlap: HEAD_PREPOSITION_RE captures "School of X" (head first).
    // INSTITUTION_RE captures "X School" (ending last).  Both can fire
    // independently; deduplication handles the rare overlap.
    //
    // "Medical Center" is a two-word ending handled by an alternative branch.
    //
    // INST_ENDING: the institution-type keyword (single or two-word).
    const INST_NAME_TOKEN = '[A-Z][A-Za-z\'.-]*(?:-[A-Za-z\'.-]+)*';
    // Connector between name tokens: space, or " & " (ampersand connector).
    const INST_NAME_FRAG  = `(?!${TITLE_STOP_PAT})${INST_NAME_TOKEN}(?:\\s+(?:&(?!\\s*Co)\\s+)?(?!${TITLE_STOP_PAT})${INST_NAME_TOKEN})*`;
    const INST_ENDING_PAT = '(?:Hospital|University|College|School|Bank|Clinic|Institute|Academy|Medical\\s+Center)';
    const INSTITUTION_RE  = new RegExp(
      // Optional "of/for/on [the] Name…" tail (group 2) completes names like "X Institute of Y";
      // it is kept only for endings that take such a complement (see EXT_ENDINGS below).
      `\\b(${INST_NAME_FRAG}\\s+${INST_ENDING_PAT})(\\s+(?:of|for|on)\\s+(?:(?:the|a|an)\\s+)?[A-Z][A-Za-z-]*(?:\\s+[A-Z][A-Za-z-]*){0,3})?\\b`,
      'g'
    );

    while ((m = INSTITUTION_RE.exec(text)) !== null) {
      const span = m[1].trim();                            // name fragment + ending word
      const extTail = (m[2] || '').replace(/\s+/g, ' ').trim();   // optional "of/for/on …" tail
      const EXT_ENDINGS = /(?:University|College|School|Bank|Institute|Academy)$/;
      // Guard 1: require ≥ 2 words total
      if (span.split(/\s+/).length < 2) continue;
      // Guard 2: the name fragment (everything before the ending word) must
      // contain at least one non-stop-word token, to block bare endings.
      // Extract fragment by removing the ending from the tail.
      const endingMatch = span.match(new RegExp(`\\s+${INST_ENDING_PAT}$`));
      if (!endingMatch) continue;
      const fragment = span.slice(0, span.length - endingMatch[0].length).trim();
      if (!fragment || !hasNonStopToken(fragment)) continue;
      // Guard 3 (Group 2c fix): an institution ending cannot directly follow
      // another institution ending ("X University College"): the earlier ending
      // already closed the name.  Emit the shorter span instead of the run-on.
      // Guard 4: bound the name fragment to its last 4 tokens so the match
      // cannot absorb an unbounded run of capitalised words (e.g. a person's
      // name written on the line before the org).
      const fragTokens = fragment.split(/\s+/);
      const followsEnding = new RegExp(`^${INST_ENDING_PAT}$`).test(fragTokens[fragTokens.length - 1]);
      let finalSpan;
      if (followsEnding) {
        if (fragTokens.length < 2) continue;               // bare ending alone
        finalSpan = fragTokens.slice(-5).join(' ');        // up to 4 name tokens + their ending
      } else {
        finalSpan = fragTokens.slice(-4).join(' ') + endingMatch[0];
      }
      // Guard 5: if the span ends with an org already verified by an earlier
      // pass (dictionary), cut it back to that verified org; the leading
      // tokens are then more likely neighbouring text than part of the name.
      const lowerFinal = finalSpan.toLowerCase();
      for (const known of alreadyFoundLower) {
        if (known.length < lowerFinal.length && lowerFinal.endsWith(' ' + known)) {
          finalSpan = finalSpan.slice(finalSpan.length - known.length);
          break;
        }
      }
      // Complement tail ("X Institute of Y"): only when the span was not cut back
      // to a verified org and the ending is one that takes an "of" complement.
      if (extTail && !followsEnding && finalSpan.toLowerCase() === (fragTokens.slice(-4).join(' ') + endingMatch[0]).toLowerCase() && EXT_ENDINGS.test(finalSpan)) {
        finalSpan = finalSpan + ' ' + extTail;
      }
      const lowerSpan = finalSpan.toLowerCase();
      if (alreadyFoundLower.has(lowerSpan)) continue;      // guard: dedup
      if (shouldFilterCommonOrganization(finalSpan)) continue;  // common-word guard
      if (looksLikePlaceName(finalSpan)) continue;              // place guard
      alreadyFoundLower.add(lowerSpan);
      found.push({
        name: finalSpan,
        rawMatch: finalSpan,
        confidence: 'medium',
        source: 'structural_match',
        csvValidated: false,
        validated: false
      });
      console.debug(`[PATH_C/STRUCTURAL] Institution match: "${finalSpan}"`);
    }

    // ── (d) GROUP 7 stage 1 ──────────────────────────────────────────────────
    const pushG7 = (span, tag) => {
      const lowerSpan = span.toLowerCase();
      // dedupe against this pass only: a dictionary (CSV) hit with the same text can still be dropped later by its context check, and the
      // D3 loop below removes the structural twin when the CSV finding survives
      if (found.some(x => x.name.toLowerCase() === lowerSpan)) return;
      // a longer span replaces a shorter structural finding it contains ("Reyes & Associates" inside "Reyes & Associates Law Offices")
      for (let i = found.length - 1; i >= 0; i--) { const fl = found[i].name.toLowerCase(); if (fl !== lowerSpan && lowerSpan.includes(fl)) found.splice(i, 1); }
      alreadyFoundLower.add(lowerSpan);
      // g7: the place word is part of the name (checked by the rule itself), so the generic place filter must not drop it, and a
      // person finding with the same text must not hide it (the person finding is removed later as "inside an organization")
      found.push({ name: span, rawMatch: span, confidence: 'medium', source: 'structural_match', csvValidated: false, validated: false, g7: true });
      console.debug(`[PATH_C/STRUCTURAL] ${tag}: "${span}"`);
    };
    findOrgsLawFirms(text, pushG7);
    findOrgsInstitutionOfPlace(text, pushG7);
    findOrgsBrandDescriptor(text, pushG7);
    findOrgsGroupAgency(text, pushG7);
    findOrgsUnitDivision(text, pushG7);
    findOrgsBusinessHead(text, pushG7);

    return found;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // CAUSE A: a Title Case run that ends in an ordinary BUSINESS NOUN is an organization candidate, never a person.
  //   - HEAD LIST, built by category (language-level; no organization names): retail, food, transport, health, education, professional
  //     services, construction, media, hospitality, general trade. Heads handled elsewhere (Group, Agency, Unit, Division, Section, Inc, Corp,
  //     Holdings...) are not repeated here. Plural agent nouns in -ers (Printers, Movers, Surveyors...) are a morphological, weaker head.
  //   - An organization is emitted ONLY with evidence: an affiliation cue before it, an "at / for / from / by / via" frame, a billing /
  //     field label ("Bill to:", "Company:"), a signature line (after a job title and a comma / bar), or "is hiring / opened / announced"
  //     right after it. With no evidence the run is neither a person nor an organization.
  //   - Never an organization: inside a Title Case heading line (unless a cue exists); followed by a heading word, "for", a number or another
  //     capitalised word; or when every word before the head is a generic modifier / common noun ("Customer Services", "Storage Solutions").
  //   - dropPersonsEndingInBusinessHead() removes the person finding for such a run (a weak head only when no word carries name evidence).
  // ═══════════════════════════════════════════════════════════════════════
  const CA_HEADS_BY_CATEGORY = {
    retail: 'grocers grocery groceries supermarket supermart minimart mart store stores shop shops shoppe boutique emporium bookstore hardware pharmacy drugstore market outlet wholesale mercantile',
    food: 'restaurant restaurants cafe café coffeehouse bakery bistro diner eatery canteen catering brewery pizzeria steakhouse carinderia tavern',
    transport: 'transport transportation logistics freight cargo shipping trucking courier couriers movers express taxi cabs ferry shuttle towing forwarding',
    health: 'clinic clinics dental dentistry optical laboratory laboratories diagnostics wellness therapy rehabilitation counseling healthcare hospice veterinary',
    education: 'academy college institute library libraries tutorial tutorials tutoring preschool kindergarten nursery',
    professional: 'services solutions consulting consultancy consultants associates partners advisors advisory accounting bookkeeping engineering architects staffing recruitment insurance brokerage auditing payroll translation',
    construction: 'construction builders contractors developers realty properties plumbing electrical roofing welding repair repairs machinery masonry carpentry excavation demolition landscaping janitorial',
    media: 'media studios studio productions publishing publishers press broadcasting radio films pictures entertainment printing graphics advertising communications animation',
    hospitality: 'hotel hotels resort resorts inn lodge suites hostel travel tours travels spa salon barbershop fitness gym hospitality villas',
    trade: 'trading supply supplies distributors distribution manufacturing wholesalers retailers',
    // ── expansion by industry section (PSIC / ISIC section and division names), generic nouns and plural / agent forms only ──
    agriculture: 'farm farms farming agriculture agricultural agribusiness agri plantation plantations ranch ranches orchards nurseries poultry livestock piggery cattle dairy creamery hatchery fishery fisheries aquaculture forestry lumber sawmill sawmills feeds fertilizer fertilizers seeds hacienda agrochemicals',
    mining: 'mining mines minerals quarry quarries drilling petroleum oil gas coal aggregates exploration',
    manufacturing: 'manufacturers factory factories fabrication bottling canning packaging packing plastics chemicals chemical textile textiles garments apparel clothing footwear furniture furnishings woodworks cabinetry ceramics paper rubber metals metalworks cement concrete electronics appliances equipment tools fasteners cables wires paints coatings cosmetics detergents beverages foods confectionery chocolates snacks noodles refinery refineries distillery winery wines tannery tanneries toys jewelry instruments devices components automotive fabrics',
    utilities: 'electric electricity energy renewables solar hydro geothermal biomass utilities generation fuels fuel waterworks sewerage sanitation waste recycling disposal remediation',
    construction2: 'infrastructure architecture designs interiors interior renovation remodeling painting paving flooring glazing steelworks scaffolding surveying homes housing townhomes residences condominium condominiums landholdings development developments',
    motortrade: 'auto autos dealership dealerships garage garages carwash tires tyres batteries parts spareparts salvage surplus imports exports merchandise gadgets shoes bags gifts books stationery florist florists lighting petshop agrivet',
    transport2: 'airlines airline airways aviation railways railway bus buses shipyard shipyards ports terminal terminals warehouse warehousing warehouses depot depots delivery deliveries parcel parcels haulage hauling limousine limousines rentals rental leasing cruises cruise ferries transit',
    accommodation: 'motel motels pension lodging lodgings homestay homestays bnb inns cottages cabins campground kitchens cafeteria cafeterias grill grille barbecue bbq bars pub pubs lounge lounges roastery coffeeshop teahouse chicken burgers burger pizza pizzas ramen sushi bakeshop bakeshops patisserie deli delicatessen foods fastfood buffet dining rotisserie smokehouse botica panaderia bodega karinderya talyer ferreteria',
    information: 'telecom telecoms telecommunications broadband internet wireless networks systems software technologies technology interactive digital analytics hosting computing computers games gaming apps newspaper newspapers magazine magazines publications television news times herald tribune gazette chronicle journal bulletin observer inquirer telegraph cinema cinemas',
    finance: 'banking bancorp savings credit lending loans financing finance financial financials fintech microfinance pawnshop pawnshops remittance remittances forex securities investments investment equity equities funds assurance mutual wealth',
    realestate: 'estates landlords apartments apartment mall malls',
    professional2: 'law lawyers attorneys legal notary notaries accountants auditors tax taxation research testing inspection inspections design branding creative creatives photography photographers photo photos sciences innovations management managers',
    admin: 'manpower employment placement outsourcing security guards investigation investigations detective detectives cleaning cleaners pest maintenance facilities events planners exhibitions conventions telemarketing secretarial translations',
    education2: 'learning training trainings education educational childcare daycare playschool seminary conservatory lyceum montessori tutors vocational',
    health2: 'medical medicine medicines pharma drugs hospitals polyclinic polyclinics infirmary dentists optometry orthodontics orthopedics dermatology cardiology pediatrics physiotherapy therapeutics imaging radiology dialysis maternity nursing homecare eldercare ambulance ambulances rehab caregivers physicians technicians electricians mechanics therapists pharmacists chemists specialists practitioners',
    arts: 'theater theatre theaters theatres museum museums gallery galleries arts crafts music recordings orchestra circus amusement amusements arcade arcades casino casinos lottery bowling billiards sports athletics gymnasium yoga pilates dojo dance zoo gardens aquarium stadium arena recreation adventures adventure expeditions golf racing speedway karaoke videoke',
    otherservices: 'laundry laundries laundromat upholstery funeral funerals mortuary crematorium parlor parlour beauty nails tattoo tattoos massage cosmetology aesthetics skincare haircare grooming kennels locksmith locksmiths ministries fellowship parish congregation federation federations foundation foundations charities orphanage shelters',
    agents: 'agents professionals artisans craftsmen fishermen tradesmen handymen seamen',
    // small additions after the head-list audit (a diagnosed gap: these were absent). Kitchen / Company / Union are also in CA_WEAK_HEADS.
    additions: 'district house center centre church mill lines kitchen company union works storage marketing hardware press terminal forwarders trading insurance colleges schools universities institutes academies'
  };
  const CA_STRONG_HEADS = new Set(Object.values(CA_HEADS_BY_CATEGORY).join(' ').split(' '));
  // heads that are also surnames or ordinary words: a person finding is dropped only if no word carries name evidence
  const CA_WEAK_HEADS = new Set(['lodge', 'press', 'inn', 'district', 'house', 'spa', 'market', 'express', 'mart', 'studio', 'travel', 'store', 'outlet', 'pictures', 'films',
    // expansion: heads that are also surnames, first names or very common words
    'law', 'herald', 'estates', 'gas', 'oil', 'mines', 'coal', 'casino', 'arena', 'books', 'cottages', 'cabins', 'seeds', 'lumber', 'parish', 'cruises', 'cruise', 'ports', 'beauty', 'gardens', 'ranch', 'farms', 'bars', 'music', 'arts', 'times', 'gallery', 'depot', 'wealth', 'mutual', 'savings', 'credit', 'equity', 'parts', 'nails', 'dance', 'golf', 'racing',
    'kitchen', 'company', 'union']);
  function caHeadKind(word) {
    const w = word.toLowerCase().replace(/[.,;:!?)]+$/, '');
    if (CA_STRONG_HEADS.has(w)) return CA_WEAK_HEADS.has(w) ? 'weak' : 'strong';
    if (/^[a-zà-ÿ]{4,}ers$/.test(w) && !/^(?:numbers|letters|flowers|others|powers|summers|winters|sisters|brothers|fathers|mothers|wonders|fingers|cinders|waters|rivers|towers)$/.test(w)) return 'weak';   // plural agent noun
    return '';
  }
  // generic modifiers / common nouns that, alone, make "<Mod> <Head>" an ordinary phrase (Customer Services, Storage Solutions, Appliance Repair)
  const CA_COMMON_MODS = new Set((
    'customer client member student patient tenant visitor user guest staff employee storage appliance household home house garden kitchen bathroom bedroom office car auto bike bicycle ' +
    'computer laptop phone mobile pet baby child kids family personal business commercial residential domestic general technical public private online local basic advanced ' +
    'mail data cloud water air fire building property project product service support help repair'
  ).split(' '));
  function caEligibleToken(tok) {
    if (!/^[A-Z]/.test(tok) || G7_STOP_RE.test(tok) || G7_HONORIFIC_RE.test(tok)) return false;
    const tg = isolatedNameTags(tok);
    if (nameHasPersonTag(tg)) return true;
    // only a word that Compromise's own lexicon lists as a verb / closed-class word is rejected; tags GUESSED from an unknown word's ending
    // ("Stonehaven" -> Verb, "Nettlebed" -> Verb) are not evidence against a name
    try {
      let lt = window.nlp.world().model.one.lexicon[tok.toLowerCase()];
      if (lt) { lt = Array.isArray(lt) ? lt : [lt]; if (lt.some(t => CA_NOT_NAME_LEX_TAGS.includes(t))) return false; }
    } catch (_) { /* lexicon unavailable: accept */ }
    return true;
  }
  const CA_NOT_NAME_LEX_TAGS = ['Verb', 'Gerund', 'Infinitive', 'PresentTense', 'PastTense', 'Modal', 'Auxiliary', 'Determiner', 'Pronoun', 'Preposition', 'Conjunction', 'QuestionWord', 'Adverb', 'Expression'];
  // true when Compromise's own lexicon lists the word ONLY as a gerund / past tense / participle (Running, Roasted, Hidden), not as a base verb
  function caParticipleStart(tok) {
    try {
      let lt = window.nlp.world().model.one.lexicon[tok.toLowerCase()];
      if (!lt) return false;
      lt = Array.isArray(lt) ? lt : [lt];
      return lt.length > 0 && lt.every(t => ['Gerund', 'PastTense', 'Participle'].includes(t));
    } catch (_) { return false; }
  }
  // words directly in front of a name part that belong to the organization's name (case-insensitive, so ALL-CAPS text works too)
  const CA_NAME_PREFIX_RE = /(?:(?:our\s+lady\s+of(?:\s+the)?|our\s+lord\s+of|mother\s+of|queen\s+of|holy\s+\p{L}+\s+of|saint|st\.?|san|santa|santo|sta\.?|sto\.?)\s+)$/iu;
  const CA_KIN_HOME_RE =/^(?:mom|mother|mommy|dad|daddy|father|grandma|grandpa|grandmother|grandfather|nana|nanay|tatay|lola|lolo|mama|papa|auntie|aunt|uncle|home|my|our|your|his|her|their)(?:['’]s)?$/i;
  function caIsGenericToken(tok) {
    const l = tok.toLowerCase();
    return G7_SECTOR_WORDS.has(l) || G7_GENERIC_MODS.has(l) || CA_COMMON_MODS.has(l) || CA_STRONG_HEADS.has(l);
  }
  const CA_FRAME_BEFORE_RE = /(?:^|[\s,;:(])(?:at|for|from|by|via)\s+(?:the\s+)?$/i;
  const CA_BILLING_BEFORE_RE = /(?:bill(?:ed)?\s+to|invoice(?:d)?\s+(?:to|from)|payable\s+to|remit(?:tance)?\s+to|company|employer|organization|organisation|vendor|supplier|merchant|payee|business\s+name|store|branch|firm|client)\s*[:=-]?\s*(?:the\s+)?$/i;
  const CA_SUBJECT_AFTER_RE = /^\s*,?\s*(?:(?:is|are|was|were|has|have|had|will|just|now|recently|also)\s+)*(?:hiring|opened|opening|announced|announcing|launched|closed|closing|offers|offered|provides|provided|sells|sold|accepts|accepting|recruiting|expanded|released|posted|reported|requires)\b/i;
  function caHasEvidence(text, start, end) {
    const raw = text.slice(Math.max(0, start - 90), start);
    const before = raw.replace(/\.?\s*$/, ' ');                                   // the normalizer may have put a period before the capital
    if (hasOrgAffiliationCue(text, start)) return true;
    const fm = before.match(/([\w'’-]+)\s+(?:at|for|from|by|via)\s+(?:the\s+)?$/i);
    if (fm && CA_FRAME_BEFORE_RE.test(before) && !PERSON_DIRECTED_VERB_RE.test(fm[1])) return true;
    if (CA_BILLING_BEFORE_RE.test(before)) return true;
    // "<honorific> <Name> of <Org>": the contact's organization ("Dr. Ferdinand Aquino of Palmgrove Insurance Company")
    if (/(?:^|[\s,;:(])(?:Mr|Mrs|Ms|Miss|Dr|Engr|Atty|Arch|Prof|Sir|Madam|Mx)\.?\s+(?:[A-Z][\w'’-]*\s+){1,3}of\s+(?:the\s+)?$/.test(before)) return true;
    const sm = raw.match(/([\w' ]{2,50}?)\s*[,|;:–—-]\s*\.?\s*$/);                // signature: "<Name>, <Job title>, <Org>"
    if (sm) {
      const w = sm[1].toLowerCase().split(/\s+/).filter(Boolean).slice(-3);
      for (let n = 1; n <= w.length; n++) if (EXTENSIVE_JOB_TITLES.has(w.slice(w.length - n).join(' '))) return true;
    }
    if (CA_SUBJECT_AFTER_RE.test(text.slice(end, end + 60))) return true;
    return false;
  }
  function findOrgsBusinessHead(text, push) {
    const RE = /\b([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ'’-]*)\b/g; let m;
    while ((m = RE.exec(text)) !== null) {
      const head = m[1], hs = m.index, he = hs + head.length;
      if (!/^[A-Z]/.test(head)) continue;
      const kind = caHeadKind(head);
      if (!kind) continue;
      // capitalised words right before the head (single spaces), up to 4, nearest first; "of" / "of the" may stand between two of them
      // ("Pearl of the Orient Foundation")
      const seg = text.slice(Math.max(0, hs - 80), hs);
      const lm = seg.match(/((?:(?:[A-Z][A-Za-zÀ-ÿ'’-]*|of|the)\s+){1,7})$/);
      if (!lm) continue;
      const base = hs - lm[1].length, toks = []; const TR = /[A-Z][A-Za-zÀ-ÿ'’-]*|\b(?:of|the)\b/g; let t;
      while ((t = TR.exec(lm[1])) !== null) toks.push({ w: t[0], i: base + t.index, conn: /^[a-z]/.test(t[0]) });
      let keep = [], pend = [], capsKept = 0;
      for (let k = toks.length - 1; k >= 0 && capsKept < 4; k--) {
        if (toks[k].conn) { if (!keep.length) break; pend.push(toks[k]); continue; }
        if (!caEligibleToken(toks[k].w) && !(!pend.length && /^(?:Printing|Packaging|Trading|Marketing|Hardware|Insurance|Forwarding|Logistics|Catering|Publishing|Manufacturing|Engineering|Construction|Consulting)$/.test(toks[k].w))) {
          // a gerund / past participle ("Roasted", "Running", "Flying") may START the name part, but only directly after at / for / from / with
          // (the frame itself is the evidence; an imperative such as "Call Dental Clinic" has no such frame). The head is already in the list here.
          if (!(k === 0 && !pend.length && caParticipleStart(toks[k].w) && /(?:^|[\s,;:(])(?:at|for|from|with)\s+(?:the\s+)?$/i.test(text.slice(Math.max(0, toks[k].i - 14), toks[k].i)))) break;
        }
        if (pend.length) { const pw = pend.map(x => x.w).reverse().join(' '); if ((pw !== 'of' && pw !== 'of the') || /^(?:Lady|Lord|Mother|Queen|King|Holy|Saint|Santa|Santo|San|Sister|Brother)$/.test(toks[k].w)) break;
          // "Engr. Delfin Cortez of Pacific Rim Construction", "Ms. Reyes of Acme Printing": a person in front of "of" is the contact, not part of the name
          if ((k > 0 && !toks[k - 1].conn && isKnownGivenName(toks[k - 1].w)) || /(?:^|\s)(?:Mr|Mrs|Ms|Miss|Dr|Engr|Atty|Arch|Prof|Sir|Madam|Ma'am|Mx)\.?\s+(?:[A-Z][\w'’-]*\s+){0,2}$/i.test(text.slice(Math.max(0, toks[k].i - 40), toks[k].i))) break;
          keep = [toks[k], ...pend.reverse(), ...keep]; pend = []; }
        else keep.unshift(toks[k]);
        capsKept++;
      }
      const capKeep = keep.filter(x => !x.conn);
      if (!keep.length) continue;
      // "Mom's Kitchen", "Grandma's Kitchen", "Home Kitchen": a kin / home word alone in front of the head is a recipe or a room, not a business
      if (capKeep.length === 1 && CA_KIN_HOME_RE.test(capKeep[0].w)) continue;
      if (capKeep.every(x => caIsGenericToken(x.w))) continue;                    // "Customer Services", "Storage Solutions"
      // "<Phrase> for Small Homes" is a heading / title (a capitalised word follows "for"); "notice from <Phrase> for the group" is running prose
      if (/^\s+for\s+(?:(?:the|a|an|our|your|my)\s+)?[A-Z]/.test(text.slice(he, he + 30)) || g7BadFollower(text, he)) continue;
      // leading words that belong to the name ("Our Lady of Fatima ...", "Saint Luke ...", "St. Anne ..."): the span starts at them, and the evidence
      // frame ("signed by", "works at") is looked for in front of them
      let start = keep[0].i;
      { const pm = text.slice(Math.max(0, start - 30), start).match(CA_NAME_PREFIX_RE); if (pm) start -= pm[0].length; }
      const cue = caHasEvidence(text, start, he);
      if (!cue) continue;
      if (g7InHeadingLine(text, start, he) && !hasOrgAffiliationCue(text, start)) continue;
      // an institution head followed by "of <Place>" keeps the place ("Technological Institute of Southern Luzon")
      let end = he;
      if (/^(?:institutes?|colleges?|academy|academies|schools?|hospital|center|centre|universit(?:y|ies)|foundation)$/i.test(head)) {
        const em = text.slice(he).match(/^\s+of\s+(?:the\s+)?([A-Z][\w'’-]*(?:\s+[A-Z][\w'’-]*){0,2})/);
        if (em) end = he + em[0].replace(/\s+$/, '').length;   // the evidence frame is required anyway (caHasEvidence below)
        else {
          // a trailing campus or place word ("Mapua Malayan Colleges Laguna"): one or two capitalised words that are known places
          const rest = text.slice(he), pm = rest.match(/^(\s+[A-Z][\w'’-]*)(\s+[A-Z][\w'’-]*)?(?![\w'’-])/);
          if (pm) {
            const isPl = w => isKnownPlaceWord(w.trim()) || g2TypeOf(w.trim()) === 'place';
            if (pm[2] && isPl(pm[1]) && isPl(pm[2])) end = he + pm[0].length;
            else if (isPl(pm[1])) end = he + pm[1].length;
          }
        }
      }
      push(text.slice(start, end).replace(/\s+/g, ' '), 'Business-head organization');
    }
  }
  // person findings that are really "<name> <business noun>" runs (METHOD 3 / 4 / 4.5 and the trigger methods have no such check)
  function dropPersonsEndingInBusinessHead(findings, text) {
    const drop = new Set();
    findings.forEach((f, idx) => {
      if (f.patternId !== 'nlp_person_name' || !f.rawMatch) return;
      const words = f.rawMatch.trim().split(/\s+/);
      if (words.length < 2) return;
      const kind = caHeadKind(words[words.length - 1]);
      if (!kind) return;
      const occs = jobOccurrences(text, f.rawMatch.trim());
      if (occs.some(([s, e]) => hasPersonCueAround(text, s, e))) return;
      // weak head: a name-evidence word before it keeps the person ("Anna Summers"); for a plural agent noun the head itself may be the surname
      const ev = w => isKnownNameWord(w) || nameHasPersonTag(isolatedNameTags(w));
      if (kind === 'weak' && (words.slice(0, -1).some(ev) || (!CA_STRONG_HEADS.has(words[words.length - 1].toLowerCase()) && ev(words[words.length - 1])))) return;
      drop.add(idx); console.debug(`[PATH_C/CAUSE_A] Dropped person ending in a business noun: "${f.rawMatch}"`);
    });
    return findings.filter((_, i) => !drop.has(i));
  }

  // ═══════════════════════════════════════════════════════════════════════
  // GROUP 7 (stage 2): "Group" / "Agency" and "Unit" / "Division" / "Section" as organization head words.
  // These are very common ordinary words, so each rule needs capitalised words in front of the head that include a sector word
  // (Medical, Security, Cardiology...) or a known place; "Group" / "Agency" are also accepted after capitalised name-like words
  // (not generic modifiers such as Age, Study, Focus) when an affiliation cue stands before them. Never flagged:
  //   - a head in a Title Case HEADING line (>= 80% of the content words capitalised, >= 4 words) unless the line is just the name or a cue exists;
  //   - a head followed by a heading ending (Guide, Topics, Rules...), a number / letter / roman numeral ("Unit 4"), or another capitalised
  //     word ("Unit Test", "Group Discussion"), or by "of the <lower-case noun>" ("Finance Section of the newspaper").
  // The sector list is language-level (departments and industries), not organization names.
  // ═══════════════════════════════════════════════════════════════════════
  const G7_SECTOR_WORDS = new Set((
    'medical health healthcare dental pharmaceutical pharmacy nursing clinical surgical cardiology pediatrics paediatrics oncology radiology pathology laboratory emergency intensive care ' +
    'security safety insurance financial finance banking investment capital energy power electric utility water telecom telecommunications communications media broadcasting publishing ' +
    'education educational logistics shipping transport transportation aviation maritime construction engineering manufacturing industrial mining agricultural agri food retail trading ' +
    'marketing advertising consulting staffing recruitment placement employment manpower realty property hospitality tourism technology software digital cyber legal accounting audit ' +
    'human resources payroll procurement operations sales customer service services research development planning administration maintenance environmental forestry fisheries ' +
    'records management quality assurance information fire prevention rural public relations compliance risk treasury training'
  ).split(' '));
  // modifiers that make "<modifier> Group / Agency" an ordinary phrase (Age Group, Study Group, News Agency...); they never count as a name
  const G7_GENERIC_MODS = new Set((
    'age blood focus support study peer reading control discussion working travel news government user target pressure ethnic minority social tour family friends class team project ' +
    'interest action self task work math science history english sports sub work-study prayer book chat'
  ).split(' '));
  const G7_HEADING_ENDINGS = new Set((
    'list lists guide guides schedule checklist menu plan plans report reports directory handbook roster chart table calendar form template registry index catalog catalogue topics topic ' +
    'notes basics tips examples activities overview summary exercises rules policies procedures lesson lessons quiz test tests worksheet outline syllabus curriculum questions answers ' +
    'review meeting meetings discussion discussions'
  ).split(' '));
  const G7_NEXT_LOWER_BLOCK = new Set(['test', 'tests', 'plan', 'price', 'prices', 'cost', 'costs', 'conversion', 'rate', 'rates', 'chat', 'discussion', 'activity', 'activities']);
  const G7_ORG_AFTER_OK = /^(?:Inc|Corp|Corporation|Ltd|Limited|LLC|LLP|Co|Holdings|Enterprises|Industries)\b/;

  function g7SectorOrPlace(tok) { return G7_SECTOR_WORDS.has(tok.toLowerCase()) || isKnownPlaceWord(tok); }
  function g7SectorOnly(tok) { return G7_SECTOR_WORDS.has(tok.toLowerCase()); }
  // true when the word can stand in the name part: a sector word, a known place, or a capitalised word that is not a common word
  function g7Eligible(tok) {
    if (!/^[A-Z]/.test(tok)) return false;
    if (g7SectorOrPlace(tok)) return true;
    return tok.length >= 3 && !g7IsCommonWord(tok) && !G7_GENERIC_MODS.has(tok.toLowerCase());
  }
  // the run of eligible capitalised words (and "and" / "&" between two of them) right before position s: { tokens, start }
  function g7LeftRun(text, s, maxTokens) {
    const seg = text.slice(Math.max(0, s - 90), s);
    const m = seg.match(/((?:[A-Z][A-Za-z'’-]*\s+(?:(?:and|&)\s+)?){1,6})$/);
    if (!m) return null;
    const base = s - m[1].length;
    const parts = []; const re = /[A-Z][A-Za-z'’-]*|and|&/g; let t;
    while ((t = re.exec(m[1])) !== null) parts.push({ w: t[0], i: base + t.index });
    const keep = []; let count = 0;
    for (let k = parts.length - 1; k >= 0 && count < maxTokens; k--) {
      const p = parts[k];
      if (p.w === 'and' || p.w === '&') {
        const before = parts[k - 1];
        if (keep.length && before && g7SectorOnly(before.w) && g7SectorOnly(keep[0].w)) { keep.unshift(p); continue; }
        break;
      }
      if (!g7Eligible(p.w)) break;
      keep.unshift(p); count++;
    }
    while (keep.length && (keep[0].w === 'and' || keep[0].w === '&')) keep.shift();
    if (!keep.length) return null;
    return { tokens: keep.map(x => x.w), start: keep[0].i };
  }
  function g7InHeadingLine(text, s, e) {
    const ss = Math.max(text.lastIndexOf('.', s - 1), text.lastIndexOf('?', s - 1), text.lastIndexOf('!', s - 1), text.lastIndexOf('\n', s - 1)) + 1;
    let se = text.length;
    for (const ch of ['.', '?', '!', '\n']) { const k = text.indexOf(ch, e); if (k !== -1 && k < se) se = k; }
    const seg = text.slice(ss, se).trim();
    if (seg.replace(/[\s,;:!?.]+$/, '') === text.slice(s, e).trim()) return false;           // the line is only the name
    const words = (seg.match(/[A-Za-z][A-Za-z'’-]*/g) || []).filter(w => !G7_STOP_RE.test(w));
    if (words.length < 4) return false;
    return words.filter(w => /^[A-Z]/.test(w)).length / words.length >= 0.8;
  }
  // shared checks on what follows the head word; returns true when the head must NOT be taken as an organization
  function g7BadFollower(text, he) {
    const after = text.slice(he, he + 60);
    if (/^['’]s\b/.test(after)) return false;
    const nm = after.match(/^\s+([A-Za-z0-9][\w'’-]*)/);
    if (nm) {
      const w = nm[1];
      if (/^\d/.test(w) || /^[A-Z]$/.test(w) || /^[IVX]+$/.test(w)) return true;                              // Unit 4, Section A, Division II
      // an institution head followed by a campus / place word ("Mapua Malayan Colleges Laguna") is the whole name, not a longer phrase
      const instHead = /(?:institutes?|colleges?|academy|academies|schools?|hospital|center|centre|universit(?:y|ies)|foundation)\s*$/i.test(text.slice(Math.max(0, he - 14), he));
      if (instHead && /^[A-Z]/.test(w) && (isKnownPlaceWord(w) || g2TypeOf(w) === 'place')) return false;
      if (/^[A-Z]/.test(w) && !G7_ORG_AFTER_OK.test(w) && !G7_STOP_RE.test(w)) return true;                   // another capitalised word: a longer phrase
      if (G7_HEADING_ENDINGS.has(w.toLowerCase())) return true;
      if (G7_NEXT_LOWER_BLOCK.has(w.toLowerCase())) return true;
    }
    if (/^\s+of\s+(?:the|a|an|this|our|my|his|her)\s+[a-z]/.test(after)) return true;                          // "Finance Section of the newspaper"
    return false;
  }

  function findOrgsGroupAgency(text, push) {
    const RE = /\b(Group|Agency)\b/g; let m;
    while ((m = RE.exec(text)) !== null) {
      const he = m.index + m[0].length;
      const run = g7LeftRun(text, m.index, 3);
      if (!run) continue;
      const span = text.slice(run.start, he).replace(/\s+/g, ' ');
      if (g7BadFollower(text, he)) continue;
      const qualified = run.tokens.some(g7SectorOrPlace);
      const cue = hasOrgAffiliationCue(text, run.start);
      if (!qualified && !cue) continue;
      if (!cue && g7InHeadingLine(text, run.start, he)) continue;
      push(span, qualified ? 'Group/Agency (sector)' : 'Group/Agency (cue)');
    }
  }
  function findOrgsUnitDivision(text, push) {
    const RE = /\b(Unit|Division|Section)\b/g; let m;
    while ((m = RE.exec(text)) !== null) {
      const he = m.index + m[0].length;
      const run = g7LeftRun(text, m.index, 3);
      if (!run) continue;
      if (!run.tokens.some(g7SectorOnly)) continue;
      if (g7BadFollower(text, he)) continue;
      if (g7InHeadingLine(text, run.start, he) && !hasOrgAffiliationCue(text, run.start)) continue;
      push(text.slice(run.start, he).replace(/\s+/g, ' '), 'Unit/Division/Section');
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // GROUP 7 (stage 1): three structural organization rules
  //   (a) law / audit firm: a run of capitalised surnames joined by "&" / "and" that either ends in a firm suffix
  //       (Law Offices, Law Firm, & Associates, & Co) or has a firm / affiliation cue before it;
  //   (b1) "<institution head> of <Place>": Archdiocese, Diocese, Prelature, Vicariate always; Province, Municipality unless
  //       the phrase is used as a location ("born in the Province of ...");
  //   (b2) "<known brand> <descriptor> [<Place>]": descriptor Unibank (alone) or City / Mall / Malls (place required).
  // None of these uses a list of firm or brand names. Brands come from the organization dictionary (see getOrgBrandTokens).
  // ═══════════════════════════════════════════════════════════════════════
  const G7_SURNAME_TOKEN = "[A-Z][A-Za-zÀ-ÿ'’-]*";
  const G7_HONORIFIC_RE = /^(?:mr|mrs|ms|miss|mx|dr|prof|atty|engr|arch|sir|madam|hon|fr|rev|sen|gov|st)\.?$/i;
  const G7_STOP_RE = /^(?:the|a|an|of|for|in|at|on|by|to|and|or|but|with|from|this|that|our|my|your|their|his|her)$/i;
  // a word that cannot be a surname: a closed-class or verb/adjective-class word with no person-name tag ("Call", "Best", "Your")
  function g7IsCommonWord(w) {
    if (G7_STOP_RE.test(w) || G7_HONORIFIC_RE.test(w)) return true;
    if (/^(?:Associates|Partners|Company|Brothers|Sons)$/.test(w)) return false;   // ordinary plural nouns, but normal inside a firm name
    const tg = isolatedNameTags(w);
    return !nameHasPersonTag(tg) && !!tg && tg.some(t => COMMON_WORD_TAGS.includes(t) || NAME_CLOSED_TAGS.includes(t));
  }
  // cue words before a firm name that mean "a firm" in plain words (used for the "and" joiner and as an extra cue for "&")
  const G7_FIRM_CUE_RE = /(?:\b(?:partners?|associates?|counsel|attorneys?|lawyers?|solicitors?|litigators?|auditors?|accountants?|paralegals?)\s+(?:at|of|from)\s+(?:the\s+)?(?:(?:law|audit|accounting)\s+(?:firm|offices?)\s+(?:of\s+)?)?|\b(?:law|audit|accounting|legal)\s+(?:firm|offices?)\s+(?:of\s+|called\s+|named\s+)?|\bfirm\s+(?:of\s+|called\s+|named\s+)?|\b(?:represented|audited|advised|retained|sued|handled|drafted)\s+by\s+(?:the\s+)?(?:(?:law|audit)\s+(?:firm|offices?)\s+(?:of\s+)?)?)$/i;
  const G7_FIRM_SUFFIX_RE = /^(?:Law\s+(?:Offices?|Firms?|Group)|LLP|CPAs?)$/;

  function findOrgsLawFirms(text, push) {
    // maximal run of capitalised words with "&", "and" and commas between them
    const RUN = new RegExp(`${G7_SURNAME_TOKEN}\\.?(?:(?:,?\\s+(?:&|and)\\s+|,\\s+|\\s+)${G7_SURNAME_TOKEN}\\.?)+`, 'g');
    let m;
    while ((m = RUN.exec(text)) !== null) {
      const run = m[0], runStart = m.index;
      if (!/(?:&|\band\b)/.test(run) && !/\bLaw\s+(?:Offices?|Firms?|Group)\b/.test(run)) continue;
      // tokens with positions: words, "&"/"and" connectors, commas
      const toks = [];
      const TK = new RegExp(`(${G7_SURNAME_TOKEN}\\.?)|(&)|(\\band\\b)|(,)`, 'g');
      let t;
      while ((t = TK.exec(run)) !== null) toks.push({ w: t[0], word: !!t[1], conn: !!(t[2] || t[3]), amp: !!t[2], s: t.index, e: t.index + t[0].length });
      // 0. a firm name ends at its first suffix; the run may go on into the next name ("... Law Offices and Santos-Lim Trading")
      for (let i = 0; i < toks.length; i++) {
        const w1 = toks[i].word ? toks[i].w.replace(/\.$/, '') : '', w0 = i > 0 && toks[i - 1].word ? toks[i - 1].w : '';
        const closes = G7_FIRM_SUFFIX_RE.test(w1) || (w0 && G7_FIRM_SUFFIX_RE.test(w0 + ' ' + w1)) ||
          (i > 0 && toks[i - 1].conn && /^(?:Associates|Partners|Co|Company)$/.test(w1) && (toks[i - 1].amp || /^(?:Associates|Partners)$/.test(w1)));
        const lawNext = toks[i + 2] && toks[i + 1].word && toks[i + 2].word && G7_FIRM_SUFFIX_RE.test(toks[i + 1].w + ' ' + toks[i + 2].w);
        if (closes && !lawNext) { toks.length = i + 1; break; }
      }
      // a dotted company suffix ("Co.", "Inc.", "Corp.", "Ltd.") after "<Name> & <Name>" closes the name: the normalizer capitalises the word that follows the dot
      // ("Harbor & Pike Co. Since 2019"), which must not stay in the run
      for (let i = 3; i < toks.length; i++) {
        if (toks[i].word && /^(?:Co|Inc|Corp|Ltd|LLC)\.$/.test(toks[i].w) && toks[i - 1].word && toks.slice(0, i).some(x => x.amp)) { toks.length = i + 1; break; }
      }
      // 1. firm suffix at the end
      let end = toks.length, kind = '';
      const words = i => toks[i] && toks[i].word ? toks[i].w.replace(/\.$/, '') : '';
      const lastW = end - 1;
      let ampCorp = false;   // "<Name> & <Name> Co." / "Inc." / "Corp." / "Ltd.": two names joined by "&" and closed by a company suffix
      if (/^Co(?:mpany)?$/.test(words(lastW)) && toks[lastW - 1] && toks[lastW - 1].amp) { kind = 'co'; end = lastW - 1; }
      else if (/^(?:Co|Inc|Corp|Ltd|LLC|Company)$/.test(words(lastW)) && lastW >= 3 && toks.slice(0, lastW).some(x => x.amp) && toks[lastW - 1].word) { kind = 'co'; end = lastW; ampCorp = true; }
      else if (/^(?:Associates|Partners)$/.test(words(lastW)) && toks[lastW - 1] && toks[lastW - 1].conn) { kind = 'assoc'; end = lastW - 1; }
      else if (lastW >= 1 && G7_FIRM_SUFFIX_RE.test(words(lastW - 1) + ' ' + words(lastW))) { kind = 'law'; end = lastW - 1; }
      else if (G7_FIRM_SUFFIX_RE.test(words(lastW))) { kind = 'law'; end = lastW; }
      // 2. name part: trim leading words that cannot be surnames; commas between names are dropped from the count
      let begin = 0;
      while (begin < end && (!toks[begin].word || g7IsCommonWord(toks[begin].w))) begin++;
      // trailing connectors / commas
      while (end > begin && !toks[end - 1].word) end--;
      const nameToks = toks.slice(begin, end).filter(x => x.word);
      if (nameToks.length < 1) continue;
      if (!ampCorp && nameToks.some(x => g7IsCommonWord(x.w) || x.w.length < 2)) {
        // a common word inside the run: keep only the last stretch of surname-like words
        let k = end - 1; while (k >= begin && (!toks[k].word || !g7IsCommonWord(toks[k].w))) k--;
        begin = k + 1; while (begin < end && !toks[begin].word) begin++;
      }
      const names = toks.slice(begin, end).filter(x => x.word);
      const hasConn = toks.slice(begin, end).some(x => x.conn);
      let spanEnd;
      if (kind === 'co' || kind === 'assoc') {
        if (names.length < 1 || names.length > 4) continue;
        if (kind === 'assoc' && names.length < 1) continue;
        spanEnd = toks[toks.length - 1].e;
      } else if (kind === 'law') {
        if (names.length < 2 || names.length > 5) continue;   // "Best Law Firm", "Family Law Firm": one stray word is not a firm name
        spanEnd = toks[toks.length - 1].e;
      } else {
        // no suffix: at least two surnames joined by a connector, and a cue before the run
        if (names.length < 2 || names.length > 5 || !hasConn) continue;
        const ends = toks[end - 1].e, s0 = runStart + toks[begin].s;
        const before = text.slice(Math.max(0, s0 - 90), s0);
        const usesAmp = toks.slice(begin, end).some(x => x.amp);
        // affiliation cue: "&" accepts any of them; "and" only the employer prepositions (at / for / by), because "works with A and B" names people
        const affil = hasOrgAffiliationCue(text, s0) && (usesAmp || /\b(?:at|for|by)\s+(?:the\s+)?$/i.test(before));
        if (!(G7_FIRM_CUE_RE.test(before) || affil)) continue;
        spanEnd = ends;
      }
      if (kind === 'law' || kind === 'co' || kind === 'assoc') {
        // the surnames of a suffixed firm have to be real words of a name: reject if the first one is a person's given name followed by a verb etc.
        if (!ampCorp && names.some(x => g7IsCommonWord(x.w))) continue;
      }
      let span = text.slice(runStart + toks[begin].s, runStart + spanEnd).replace(/\s+/g, ' ').replace(/\s+,/g, ',');
      if (/[.]$/.test(span) && !/\b(?:Co|Inc|Ltd)\.$/.test(span)) span = span.replace(/\.$/, '');
      if (span.split(/\s+/).length < 2) continue;
      push(span, 'Law/audit firm');
    }
  }

  // religious bodies always; civic bodies unless used as a location
  const G7_HEAD_RE = /\b(Archdiocese|Diocese|Prelature|Vicariate|Eparchy|Province|Municipality)\s+of\s+((?:the\s+)?)([A-Z][A-Za-zñÑ'’-]*(?:\s+(?:(?:de|del|dela|ng|la|las)\s+)*[A-Z][A-Za-zñÑ'’-]*){0,3})/g;
  const G7_LOCATIVE_BEFORE_RE = /\b(?:in|within|near|across|around|throughout|outside|inside|to|into|through|toward|towards|visit(?:ed|ing)?|born)\s+(?:the\s+)?$/i;
  function g7PlaceKnown(phrase) {
    try { if (typeof PH_ADDRESS_DB !== 'undefined' && PH_ADDRESS_DB && PH_ADDRESS_DB.isPlaceNameExact && PH_ADDRESS_DB.isPlaceNameExact(phrase)) return true; } catch (_) { /* optional */ }
    return PLACE_NAME_WORDS.has(phrase.toLowerCase());
  }
  // the longest prefix of a capitalised word run that is a place; returns the number of words (0 = none)
  function g7PlacePrefix(ws, allowUnknownFirst) {
    for (let k = ws.length; k >= 1; k--) if (g7PlaceKnown(ws.slice(0, k).join(' '))) return k;
    if (allowUnknownFirst && ws.length && !g7IsCommonWord(ws[0]) && ws[0].length >= 3) {
      let k = 1;
      while (k < ws.length && g7PlaceKnown(ws[k])) k++;
      return k;
    }
    return 0;
  }
  function findOrgsInstitutionOfPlace(text, push) {
    let m;
    G7_HEAD_RE.lastIndex = 0;
    while ((m = G7_HEAD_RE.exec(text)) !== null) {
      const head = m[1], religious = /^(?:Archdiocese|Diocese|Prelature|Vicariate|Eparchy)$/.test(head);
      const ws = m[3].split(/\s+/);
      const k = g7PlacePrefix(ws, religious);
      if (!k) continue;
      if (!religious && G7_LOCATIVE_BEFORE_RE.test(text.slice(Math.max(0, m.index - 30), m.index)) && !hasOrgAffiliationCue(text, m.index)) continue;
      const placeText = ws.slice(0, k).join(' ');
      push(`${head} of ${m[2]}${placeText}`, 'Institution of place');
    }
  }

  // ── known brand + descriptor ───────────────────────────────────────────
  let G7_BRANDS = null;
  // Brand evidence from the organization dictionary (built once): (1) a complete single-word entry; (2) the first word of at least 2 entries;
  // (3) a short upper-case first word of an entry or of a parenthetical alternate name ("Banco de Oro (BDO Unibank)" gives "bdo").
  function getOrgBrandTokens() {
    if (G7_BRANDS) return G7_BRANDS;
    const single = new Set(), firstCount = new Map(), caps = new Set();
    for (const org of EXTENSIVE_ORGANIZATIONS_ARRAY) {
      const o = String(org);
      const words = o.split(/\s+/);
      const w0 = words[0].toLowerCase();
      if (words.length === 1) single.add(w0);
      else firstCount.set(w0, (firstCount.get(w0) || 0) + 1);
      const pm = o.match(/\(([^)]+)\)/);
      if (pm) { const w = pm[1].trim().split(/\s+/)[0]; if (/^[A-Z]{2,6}$/.test(w)) caps.add(w.toLowerCase()); }
      if (/^[A-Z]{2,6}$/.test(words[0]) && words.length > 1) caps.add(w0);
    }
    G7_BRANDS = { single, firstCount, caps };
    return G7_BRANDS;
  }
  function g7IsKnownBrand(tok) {
    if (!tok || tok.length < 2) return false;
    const low = tok.toLowerCase(), B = getOrgBrandTokens();
    const upper = tok === tok.toUpperCase();
    if (upper) return B.caps.has(low) || B.single.has(low);
    if (!/^[A-Z][a-z]/.test(tok)) return false;
    if (g7IsCommonWord(tok) || g7PlaceKnown(tok)) return false;
    return B.single.has(low) || (B.firstCount.get(low) || 0) >= 2;
  }
  const G7_BRAND_DESC_RE = /\b([A-Za-z][A-Za-z0-9&'’-]*)\s+(Unibank|City|Malls?)\b(?:\s+([A-Z][A-Za-zñÑ'’-]*(?:\s+(?:(?:de|del|dela|ng|la|las)\s+)*[A-Z][A-Za-zñÑ'’-]*){0,2}))?/g;
  function findOrgsBrandDescriptor(text, push) {
    let m;
    G7_BRAND_DESC_RE.lastIndex = 0;
    while ((m = G7_BRAND_DESC_RE.exec(text)) !== null) {
      const brand = m[1], desc = m[2];
      if (!g7IsKnownBrand(brand)) continue;
      if (desc === 'Unibank') { push(`${brand} ${desc}`, 'Brand + descriptor'); continue; }
      if (!m[3]) continue;
      const ws = m[3].split(/\s+/);
      const k = g7PlacePrefix(ws, true);
      if (!k) continue;
      push(`${brand} ${desc} ${ws.slice(0, k).join(' ')}`, 'Brand + descriptor + place');
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // GROUP 1 (D1/D2): organizations and places must not ALSO be person names
  // ═══════════════════════════════════════════════════════════════════════
  // One post-pass over all person findings (METHOD 1-4.5), run after every
  // organization detector has finished, so the organization findings can be used as
  // evidence. A person finding is dropped when one of these holds for ALL of its
  // occurrences and no PERSON CUE protects the occurrence:
  //   (a) the occurrence lies inside the span of an nlp_organization finding
  //   (b) the phrase ends in an unambiguous street/campus head word (Street, Avenue, Campus...)
  //   (c) a multi-word phrase has an internal preposition/conjunction/determiner
  //       ("... Without ..."); surname particles (de, dela, van, von, bin, al, el, y...) are exempt
  //   (e) the phrase contains an unmistakable institutional head word (STRONG_ORG_HEAD_WORDS). The full
  //       classifyNameVsOrganization() is NOT used here: its explicit-org list also contains Bank, Group,
  //       Foundation, Center, Office, Team..., which can be real surnames; those need organization evidence (a).
  //   (d) a single word that is a known place name AND is used locatively
  //       ("relocate to <Place>", "in <Place>") with no person cue
  // PERSON CUES (keep the person finding): an honorific before, "my name is / I am / call me"
  // before, a dictionary job title right before ("nurse Grace Cruz"), or an appositive job
  // after ("Maria Santos, a nurse"). A cue does NOT override an organization found by the
  // structural suffix pass (Inc, Corp, Foundation...), which is stronger evidence.
  const PERSON_SURNAME_PARTICLES = new Set([
    'de', 'del', 'dela', 'la', 'los', 'las', 'van', 'von', 'bin', 'al', 'el', 'y', 'der', 'den', 'di', 'da', 'le', 'du'
  ]);
  // Closed-class words that cannot be inside a person name. Auxiliaries and pronouns are left
  // out on purpose: "Will", "May" are real given names.
  const INTERNAL_FUNCTION_WORDS = new Set((
    'the a an this that these those of in on at to from by with without for and or but nor over under into onto upon ' +
    'about after before between through during within against among toward towards versus via'
  ).split(' '));
  // Head words that are never part of a person's name.
  const STRONG_ORG_HEAD_WORDS = new Set([
    'hospital', 'hospitals', 'university', 'universities', 'college', 'colleges', 'school', 'schools', 'academy', 'academies',
    'institute', 'institutes', 'clinic', 'clinics', 'association', 'associations', 'cooperative', 'cooperatives',
    'corporation', 'corporations', 'company', 'companies', 'department', 'dept', 'ministry', 'agency', 'administration',
    'authority', 'organization', 'organizations', 'incorporated', 'inc', 'corp', 'ltd', 'llc', 'llp', 'gmbh', 'enterprises'
  ]);
  const STREET_HEAD_WORDS = new Set([
    'street', 'avenue', 'boulevard', 'blvd', 'highway', 'road', 'expressway', 'campus', 'barangay', 'subdivision',
    // Street types from the address validator (patterns.js PH_STREET_TYPES) that
    // are not listed above. Without them "Ayala Lane" was tagged as a person.
    'lane', 'ln', 'drive', 'extension', 'ext', 'circle', 'parkway',
    // abbreviated forms ("Rizal St", "Mabini Ave"): when the address itself is
    // filtered as a directions/title mention, the street used to leak through as
    // a person name.
    'st', 'ave', 'rd', 'hwy'
  ]);
  const GENERIC_PLACE_WORDS = new Set(['paris', 'london', 'tokyo', 'seoul', 'beijing', 'georgia', 'california', 'texas', 'new york']);
  const PLACE_MOTION_WORDS = /\b(?:travel(?:l?ing)?|trip|route|relocat\w*|mov(?:e|es|ed|ing)|fly(?:ing)?|flight|driv(?:e|es|ing)|commut\w*|visit\w*|ship\w*|migrat\w*|transfer\w*|head(?:ing)?|go(?:ing)?|located|based|liv(?:e|es|ed|ing)|resid\w*)\b/i;

  function isKnownPlaceWord(word) {
    const lw = word.toLowerCase();
    if (PLACE_NAME_WORDS.has(lw) || GENERIC_PLACE_WORDS.has(lw)) return true;
    try {
      if (typeof PH_ADDRESS_DB !== 'undefined' && PH_ADDRESS_DB && PH_ADDRESS_DB.isPlaceNameExact) {
        return !!PH_ADDRESS_DB.isPlaceNameExact(word);
      }
    } catch (_) { /* optional data */ }
    return false;
  }

  function isJobPhrase(words) {
    // any contiguous window of 1-3 words is a dictionary job title
    for (let i = 0; i < words.length; i++) {
      for (let n = 1; n <= 3 && i + n <= words.length; n++) {
        if (EXTENSIVE_JOB_TITLES.has(words.slice(i, i + n).join(' '))) return true;
      }
    }
    return false;
  }

  function hasPersonCueAround(text, s, e) {
    const before = text.slice(Math.max(0, s - 40), s);
    if (/\b(?:mr|mrs|ms|miss|mx|dr|prof|atty|engr|arch|sir|madam|hon|fr|rev|sen|gov)\.?\s+$/i.test(before)) return true;      // honorific
    if (/\b(?:my\s+name\s+is|name\s+is|i\s+am|i['’]m|im|call\s+me)\s+$/i.test(before)) return true;                           // self-introduction
    if (R5_REL_BEFORE_RE.test(before) || R5_HEADER_BEFORE_RE.test(before)) return true;                                       // Round 5: roommate, landlord ... / "To:", "Cc:" ...
    // job title right before ("nurse Grace Cruz"; the normalizer may have inserted a period: "nurse. Grace Cruz")
    const beforeTrim = before.replace(/\.?\s+$/, '');
    const prev = /[,;:!?]$/.test(beforeTrim) ? [] : beforeTrim.split(/\s+/).slice(-3).map(w => w.toLowerCase().replace(/[^a-z-]/g, '')).filter(Boolean);
    for (let n = 1; n <= prev.length; n++) {
      if (EXTENSIVE_JOB_TITLES.has(prev.slice(prev.length - n).join(' '))) return true;
    }
    // appositive job after the name ("Maria Santos, a nurse")
    const am = text.slice(e, e + 70).match(/^\s*,\s*(?:an?|the)\s+([A-Za-z][A-Za-z -]*)/);
    if (am) {
      const w = am[1].toLowerCase().split(/\s+/).slice(0, 4).map(x => x.replace(/[^a-z-]/g, '')).filter(Boolean);
      if (isJobPhrase(w)) return true;
    }
    return false;
  }

  function hasLocativeCue(text, s, e) {
    if (/^['’]s\b/.test(text.slice(e, e + 2))) return false;                                    // possessive: a person
    const before = text.slice(Math.max(0, s - 90), s);
    if (/\b(?:in|at|near|around|within|outside|inside|toward|towards)\s+$/i.test(before)) return true;
    if (/\b(?:to|from)\s+$/i.test(before)) {
      const sentence = before.split(/[.!?]\s/).pop();
      return PLACE_MOTION_WORDS.test(sentence);
    }
    return false;
  }

  // Group 4d: words people address with "Ask/Tell/Thank/Call/Email ..." that are not a person's name
  // Group 8: shrunk from 78 entries to the 4 that are still needed. With the dictionary anchor, a word after a person-directed verb is
  // accepted only if it has a Person tag or is a dictionary name, so words such as 'permission', 'home', 'mom', 'support', 'technology' are
  // rejected without being listed. What remains are words that DO carry a Person tag / dictionary entry but are addressed as a
  // thing: a voice assistant (Alexa), an AI model (Claude), a deity (Jesus), a form of address (sir).
  const ADDRESSEE_NON_NAME_WORDS = new Set(['alexa', 'claude', 'jesus', 'sir']);
  // true when the word following a person-directed verb is evidently not a person's name (see ADDRESSEE_NON_NAME_WORDS)
  function isAddresseeNonName(word) {
    const lc = word.toLowerCase(), tg = isolatedNameTags(word);
    if (ADDRESSEE_NON_NAME_WORDS.has(lc)) return true;
    if (nameHasPersonTag(tg)) return false;
    // Group 8: any single word after a person-directed verb needs an anchor (Compromise Person tag or dictionary name)
    if (NAMES_DICT_AVAILABLE) return true;
    return EXTENSIVE_JOB_TITLES.has(lc) || tg.includes('Plural') || tg.some(t => NAME_CLOSED_TAGS.includes(t));
  }
  const PERSON_DIRECTED_VERB_RE =/^(?:thank(?:s|ed|ing)?|contact(?:s|ed|ing)?|e-?mail(?:s|ed|ing)?|tell(?:s|ing)?|told|ask(?:s|ed|ing)?|call(?:s|ed|ing)?|meet(?:s|ing)?|met|remind(?:s|ed|ing)?|invite[sd]?|inviting)$/i;
  const PERSON_DIRECTED_LEAD_RE = /^(?:thank(?:s|ed|ing)?|contact(?:s|ed|ing)?|e-?mail(?:s|ed|ing)?|tell(?:s|ing)?|told|ask(?:s|ed|ing)?|call(?:s|ed|ing)?|meet(?:s|ing)?|met|remind(?:s|ed|ing)?|invite[sd]?|inviting|sent|send(?:s|ing)?|gave|give[sn]?|giving|help(?:ed|s|ing)?|named?|names)$/i;
  const PERSON_DIRECTED_BEFORE_RE =/\b(?:thank(?:s|ed|ing)?|contact(?:s|ed|ing)?|e-?mail(?:s|ed|ing)?|tell(?:s|ing)?|told|ask(?:s|ed|ing)?|call(?:s|ed|ing)?|meet(?:s|ing)?|met|remind(?:s|ed|ing)?|invite[sd]?|inviting)\s+(?:(?:to|with|for|that)\s+)?$/i;
  // ═══════════════════════════════════════════════════════════════════════
  // GROUP 13: occurrence-level filters for dictionary organizations (no policy change)
  //   (a) an occurrence inside an e-mail address ("ramon@meralco.com.ph") is not a mention of the organization;
  //   (b) a SINGLE-WORD organization written entirely in lowercase is kept only if an affiliation cue stands right before it, or if it
  //       shows no sign of being an ordinary word. The only sign is that Compromise's own lexicon lists the word with a verb/adjective/
  //       etc. tag ("target", "smart", "wise"). A determiner or possessive before the word is NOT a sign: "the shopee app", "my gcash
  //       account" are brands (measured: a determiner-based sign lost 100% of real lowercase brands in the/my/our/a frames).
  //       A Title Case or UPPER CASE occurrence is always kept.
  //   A finding survives while at least one occurrence survives.
  // ═══════════════════════════════════════════════════════════════════════
  // true only for a word that Compromise's own lexicon lists with a verb/adjective/etc. tag (unknown words get guessed tags from their
  // suffix: "harpic" -> Adjective, "chowking" -> Gerund; those guesses are not evidence of an ordinary word)
  function isLexiconOrdinaryWord(w) {
    try {
      const lex = window.nlp.world().model.one.lexicon, t = lex[w.toLowerCase()];
      return !!t && COMMON_WORD_TAGS.includes(t);
    } catch (_) { return false; }
  }
  function hasOrgAffiliationCue(text, s) {
    const before = text.slice(Math.max(0, s - 80), s);
    // Round 6: "<unit> at / of <Org>" ("the IT department at X", "the Procurement department of X")
    if (/\b(?:department|dept\.?|division|office|unit|section|team|branch)\s+(?:at|of)\s+(?:the\s+)?$/i.test(before)) return true;
    // "works at / worked for / employed by / interning with / formerly with / now at / joined / left ..."
    if (/\b(?:student|study|studies|studied|studying|graduat(?:e|ed|es|ing)|enrolled)\s+(?:at|in|from|of)\s+(?:the\s+)?$/i.test(before)) return true;
    if (/\b(?:work(?:s|ed|ing)?|employed|hired|intern(?:s|ed|ing)?|joined|left|resigned|formerly|previously|currently|now|staff|seaman)\s+(?:\w+\s+){0,2}?(?:at|for|with|by|from|of|in)\s+(?:the\s+)?$/i.test(before)) return true;
    // "applied to X", "applying to X", "transferred to X"
    if (/\b(?:appl(?:y|ied|ies|ying)|transfer(?:red|ring)?|reported|belongs?)\s+to\s+(?:the\s+)?$/i.test(before)) return true;
    // "the HR department of X", "the office of X", "staff of X"
    if (/\b(?:department|dept|office|division|branch|staff|employees?|management|team|hr)\s+of\s+(?:the\s+)?$/i.test(before)) return true;
    // "my employer is / our company, ..."
    if (/\b(?:my|our|his|her|their)\s+(?:current\s+|former\s+|previous\s+|prospective\s+)?(?:employer|company|firm|workplace)\b[^.]{0,25}$/i.test(before)) return true;
    // "<job title> at / of / for / with / from <Org>"
    const jm = before.replace(/[\s,]+$/, '').match(/((?:[\w'-]+\s+){0,2}[\w'-]+)\s+(?:at|of|for|with|from)\s*(?:the\s*)?$/i);
    if (jm) {
      const w = jm[1].toLowerCase().split(/\s+/);
      for (let n = 1; n <= w.length; n++) if (EXTENSIVE_JOB_TITLES.has(w.slice(w.length - n).join(' '))) return true;
    }
    // "<First> <Last> from / of <Org>"
    if (/\b[A-Z][\w'’-]+\s+[A-Z][\w'’-]+,?\s+(?:from|of)\s+(?:the\s+)?$/.test(before)) return true;
    // the same in lowercase chat ("rodel aquino of pldt"): one of the two words must be an anchored name
    const lm = before.match(/([a-z][\w'’-]*)\s+([a-z][\w'’-]*),?\s+(?:from|of)\s+(?:the\s+)?$/i);
    if (lm && (nameHasPersonTag(isolatedNameTags(lm[1])) || nameHasPersonTag(isolatedNameTags(lm[2])))) return true;
    // header / record fields: "From: Name, Org", "Employer: Org", "\"employer\": \"Org\""
    if (/(?:^|\n)\s*(?:from|employer|company|organization|affiliation)\s*[:=]\s*[^\n]{0,60}$/i.test(before) || /"(?:employer|company|organization)"\s*:\s*"$/i.test(before)) return true;
    return false;
  }
  function refineOrganizationFindings(findings, text) {
    // normalizePath_C may already have split an address ("ramon. Dizon@meralco. Com. Ph"), so an occurrence counts as "inside an e-mail
    // address" when the whitespace-delimited token that contains it also contains an "@".
    const inEmail = (s, e) => /\S*@\S*$/.test(text.slice(Math.max(0, s - 120), s)) || /^\S*@/.test(text.slice(e, e + 120));
    const drop = new Set();
    findings.forEach((f, idx) => {
      if (f.patternId !== 'nlp_organization' || !f.rawMatch) return;
      const raw = f.rawMatch.trim();
      let occs = jobOccurrences(text, raw);
      if (!occs.length) return;
      occs = occs.filter(([s, e]) => !inEmail(s, e));
      if (!occs.length) { drop.add(idx); console.debug(`[PATH_C/G13] Dropped organization inside e-mail address: "${raw}"`); return; }
      if (/\s/.test(raw)) return;
      const commonTag = isLexiconOrdinaryWord(raw);
      occs = occs.filter(([s, e]) => {
        const seg = text.slice(s, e);
        if (seg !== seg.toLowerCase()) return true;                                  // Title Case / UPPER CASE
        if (hasOrgAffiliationCue(text, s)) return true;
        return !commonTag;
      });
      if (!occs.length) { drop.add(idx); console.debug(`[PATH_C/G13] Dropped lowercase ordinary-word organization: "${raw}"`); }
    });
    return findings.filter((_, i) => !drop.has(i));
  }

  // Small item 5. Appositive / descriptive frame "a / an / the <job title> from | at | of <Capitalised run>": the run is the person's organization.
  // The frame itself is the evidence, so an organization that no dictionary or head-word rule knows is still reported. Not reported: a place,
  // a weekday / month / holiday, a run that reads as a person's name (no organization head word), a single word after "of" (the mayor of <Place>,
  // the head of <Department word> are too often places or functions), anything inside a Title Case heading.
  // A leading imperative verb is not part of an organization name ("Call Dental Clinic tomorrow", "Visit Eye Clinic"). The verb is cut off; if what is
  // left is only ordinary words before the head ("Dental Clinic", "Pet Clinic") the finding is dropped, otherwise it is kept without the verb. Untouched:
  // a name that is itself a dictionary organization, a remainder with a corporate suffix ("Call Center Solutions Inc"), a remainder of one word.
  const G_IMPERATIVE_VERBS = new Set(['call', 'visit', 'book', 'contact', 'ask', 'see', 'email', 'e-mail']);
  const G_CORP_SUFFIX_RE = /^(?:inc|inc\.|corp|corp\.|corporation|co|co\.|company|ltd|ltd\.|llc|plc|gmbh|opc|incorporated|limited|holdings|enterprises|industries|group)$/i;
  function stripLeadingImperativeFromOrganizations(findings, text) {
    const drop = new Set();
    findings.forEach((f, idx) => {
      if (f.patternId !== 'nlp_organization' || !f.rawMatch) return;
      const m = f.rawMatch.trim().match(/^(\S+)\s+(.+)$/);
      if (!m || !/^\p{Lu}/u.test(m[1]) || !G_IMPERATIVE_VERBS.has(m[1].toLowerCase())) return;
      if (EXTENSIVE_ORGANIZATIONS.has(f.rawMatch.trim().toLowerCase())) return;
      // the phrase is the SUBJECT of "announced / is hiring / opened ...": a real organization, not an imperative
      if (jobOccurrences(text, f.rawMatch.trim()).some(([, e]) => CA_SUBJECT_AFTER_RE.test(text.slice(e, e + 60)))) return;
      const rest = m[2].trim(), toks = rest.split(/\s+/);
      if (toks.length < 2 || G_CORP_SUFFIX_RE.test(toks[toks.length - 1].replace(/[.,]+$/, ''))) return;
      const ordinary = t => { try { return window.nlp.world().model.one.lexicon[t.toLowerCase()] !== undefined; } catch (_) { return false; } };
      const generic = toks.slice(0, -1).every(t => caIsGenericToken(t) || G7_SECTOR_WORDS.has(t.toLowerCase()) || (ordinary(t) && !nameHasPersonTag(isolatedNameTags(t))));
      if (generic) drop.add(idx); else f.rawMatch = rest;
    });
    return findings.filter((_, i) => !drop.has(i));   // always a new array (the caller clears and refills `findings`)
  }

  // one-word "organizations" that are really a time, a place or a state ("at night", "at home", "at heart")
  const G_ORG_WORD_STOP = new Set('night nights noon midnight dawn dusk dinner lunch breakfast home work school heart once times hours weekends weekdays days mornings evenings present first last most best all least large length risk odds peace ease war play rest sea sunrise sunset university college church'.split(' '));
  function addAppositiveOrganizations(findings, text) {
    const W = String.raw`\p{Lu}[\p{L}\p{M}'’&-]*`;
    // the preposition may be capitalised ("A Civil Engineer At Megaworld": ALL CAPS text arrives Title-Cased)
    const W2 = String.raw`\p{Lu}[\p{L}\p{M}'’&-]+`;   // a later word has 2+ letters ("... Orbalis and I need" must not take the pronoun I)
    const reAfter = new RegExp(String.raw`^\s*(?:,\s*)?([Ff][Rr][Oo][Mm]|[Aa][Tt]|[Oo][Ff])\s+(?:the\s+)?(${W}(?:\s+(?:(?:of|and|&|for)\s+)?${W2}){0,3})(?![\p{L}\p{M}\d_])`, 'u');
    const reAfterLower = new RegExp(String.raw`^\s*(?:,\s*)?(at|for|from)\s+(?:the\s+)?(\p{Ll}[\p{L}\p{M}'’&-]{3,})(?![\p{L}\p{M}\d_'’-])`, 'u');
    const jobs = new Set(findings.filter(f => f.patternId === 'nlp_job_title' && f.rawMatch).map(f => f.rawMatch.trim()));
    const added = [];
    const lexKnown = w => { try { return window.nlp.world().model.one.lexicon[w.toLowerCase()] !== undefined; } catch (_) { return false; } };
    for (const raw of jobs) {
      for (const [s, e] of jobOccurrences(text, raw)) {
        if (!/\b(?:an?|the)\s+$/i.test(text.slice(Math.max(0, s - 8), s))) continue;
        // a personal statement: "I'm a <job> at X", "I work as a <job> at X", "<Name>, a <job> at X" (any letter case). Only there is a ONE-word
        // organization accepted ("Looking for an engineer at Home" is not a statement about the writer).
        const beforeDet = text.slice(Math.max(0, s - 40), s).replace(/\b(?:an?|the)\s+$/i, '');
        const personal = /\b(?:i['’]?m|i\s*am|i\s+was|i\s+work(?:ed|ing)?\s+as|work(?:s|ed|ing)?\s+as)\s*$/i.test(beforeDet) || /\p{L},\s*$/u.test(beforeDet);
        let m = text.slice(e, e + 120).match(reAfter);
        if (!m && personal) { const lm = text.slice(e, e + 120).match(reAfterLower); if (lm && !lexKnown(lm[2]) && !G_ORG_WORD_STOP.has(lm[2].toLowerCase())) m = lm; }
        if (!m) continue;
        let run = m[2].replace(/\s+(?:of|and|&|for)$/i, '');
        if (!/\s/.test(run) && (lexKnown(run) || G_ORG_WORD_STOP.has(run.toLowerCase()))) continue;   // a single word must be unfamiliar to the lexicon ("Home", "School", "Night" are not organizations)
        const toks = run.split(/\s+/).filter(t => /^\p{L}/u.test(t));
        if (!toks.length) continue;
        if (m[1].toLowerCase() === 'of' && toks.length < 2) continue;
        if (isKnownPlaceWord(run) || looksLikePlaceName(run) || toks.every(t => isKnownPlaceWord(t) || looksLikePlaceName(t) || isolatedNameTags(t).some(g => ['City', 'Country', 'Region'].includes(g)))) continue;
        { let cityLike = false; try { cityLike = window.nlp(run).has('#City') || window.nlp(run).has('#Country') || window.nlp(run).has('#Region'); } catch (_) { /* no nlp */ } if (cityLike) continue; }
        // the first word decides (later words may be ordinary: Harbor Light); a word that Compromise's own lexicon lists as a verb / closed-class
        // word is refused, a tag guessed from an unknown word's ending is not (caEligibleToken)
        if (G_INTRO_NOT_NAMES.has(toks[0].toLowerCase()) || NON_NAME_WORDS.has(toks[0].toLowerCase()) || (/^\p{Lu}/u.test(toks[0]) && !caEligibleToken(toks[0])) ||
            isolatedNameTags(toks[0]).some(t => ['Place', 'City', 'Country', 'Region', 'Date', 'Month', 'WeekDay', 'Holiday', 'Demonym'].includes(t))) continue;
        { let lt; try { lt = window.nlp.world().model.one.lexicon[toks[0].toLowerCase()]; } catch (_) { lt = null; }
          if (lt && [].concat(lt).includes('Adjective') && !nameHasPersonTag(isolatedNameTags(toks[0]))) continue; }   // English, Spanish, Green...
        const hasHead = toks.some(t => STRONG_ORG_HEAD_WORDS.has(t.toLowerCase()) || RUN_ORG_HEAD_WORDS.has(t.toLowerCase()));
        // "of" can introduce a person (the teacher of <Name>); "from / at" only when every word of a 2+ word run is an anchored name
        const allAnchored = toks.length >= 2 && toks.every(t => isKnownNameWord(t) || nameHasPersonTag(isolatedNameTags(t)));
        if (!hasHead && ((m[1].toLowerCase() === 'of' && looksLikePersonNameRun(toks)) || allAnchored)) continue;
        const rs = text.indexOf(run, e);
        if (!personal && inTitleCaseRun(text, rs, rs + run.length)) continue;
        if (findings.some(f => f.patternId === 'nlp_organization' && f.rawMatch && f.rawMatch.toLowerCase().includes(run.toLowerCase())) ||
            added.some(a => a.rawMatch.toLowerCase() === run.toLowerCase())) continue;
        added.push({ patternId: 'nlp_organization', label: 'Organization (title frame)', risk: 'low', rawMatch: run, safeVersion: '[ORGANIZATION REDACTED]', source: 'C_linguistic', extractionMethod: 'title_frame_org', validated: false });
      }
    }
    findings.push(...added);
  }

  // Item 3: a single capitalised word is reported as an organization only inside an evidence frame ("my employer, X", "a delivery rider for X",
  // "works for X"); a bare mention is not. The word must not be an ordinary word, a place, a name, a job title, a language or a placeholder.
  function addFramedSingleBrands(findings, text) {
    const W = String.raw`(\p{Lu}[\p{L}\p{M}&'’-]{2,})(?![\p{L}\p{M}\d_'’-])(?!\s+\p{Lu})`;
    const frames = [
      new RegExp(String.raw`\b[Mm]y\s+(?:current\s+|former\s+|previous\s+)?(?:employer|company|bank|school|workplace|firm)\s*(?:is|was|,|:)?\s*${W}`, 'gu'),
      new RegExp(String.raw`\b(?:rider|driver|agent|employee|staff|worker|intern|member|technician|cashier|clerk|engineer|nurse|teacher|manager|supervisor)\s+for\s+${W}`, 'gu'),
      new RegExp(String.raw`\b(?:work(?:s|ed|ing)?|employed|hired|resigned|transferred)\s+(?:\w+\s+){0,1}(?:at|for|by|with|from)\s+${W}`, 'gu')
    ];
    for (const re of frames) {
      let m;
      while ((m = re.exec(text)) !== null) {
        const x = m[1], k = x.toLowerCase();
        if (findings.some(f => f.patternId === 'nlp_organization' && f.rawMatch && f.rawMatch.toLowerCase().includes(k))) continue;
        let nlpPlace = false;
        try { const d = window.nlp(x); nlpPlace = d.has('#Place') || d.has('#City') || d.has('#Country') || d.has('#Region') || d.has('#Holiday') || d.has('#Month') || d.has('#WeekDay'); } catch (_) { /* no nlp */ }
        if (nlpPlace || g2TypeOf(x) || G_INTRO_NOT_NAMES.has(k) || isKnownPlaceWord(x) || G_LANG_NAT.has(k) || G_RELIGION.has(k) || EXTENSIVE_JOB_TITLES.has(k) || NON_NAME_WORDS.has(k) || G_PLACEHOLDER_WORDS.has(k) || G_NAT_EXTRA.has(k)) continue;
        if (isLexiconOrdinaryWord(x) || isOrdinaryNonNameWord(x) || isKnownGivenName(x) || /^(?:The|A|An|My|Our|Your|His|Her|Their|This|That|Some)$/.test(x)) continue;
        findings.push({ patternId: 'nlp_organization', label: 'Organization (evidence frame)', risk: 'low', rawMatch: x, safeVersion: '[ORGANIZATION REDACTED]', source: 'C_linguistic', extractionMethod: 'framed_single_brand', validated: false });
      }
    }
  }

  // A dictionary / structural organization is often only the LEADING part of the full legal name: "Manila Bulletin" is in the dictionary,
  // the text says "Manila Bulletin Publishing Corporation". The METHOD 4 run for the full name is discarded because it starts with a place
  // word, so the report stopped at "Manila Bulletin". When the finding is directly followed by up to three Title-Case words and then a
  // Title-Case corporate suffix, the finding is extended to the suffix. Only that frame extends it: a suffix is required, every word
  // between must be Title Case, and a finding that already ends in a suffix is left alone.
  const G_ORG_TAIL_RE = new RegExp(
    String.raw`^((?:\s+\p{Lu}[\p{L}\p{M}&'’-]*){0,3}?\s+(?:Corporation|Corp|Incorporated|Inc|Limited|Ltd|LLC|LLP|Company|Co|Holdings|Group|Enterprises|Industries|Ventures))(?![\p{L}\p{M}\d'’-])`, 'u');
  function extendOrganizationsToCorporateSuffix(findings, text) {
    const orgs = findings.filter(f => f.patternId === 'nlp_organization' && f.rawMatch);
    for (const f of orgs) {
      const raw = f.rawMatch.trim();
      if (G_CORP_SUFFIX_RE.test(raw.split(/\s+/).pop().replace(/[.,]+$/, ''))) continue;
      for (const [, e] of jobOccurrences(text, raw)) {
        const m = text.slice(e, e + 80).match(G_ORG_TAIL_RE);
        if (!m) continue;
        f.rawMatch = text.slice(e - raw.length, e + m[1].length);   // an exact duplicate this creates is removed below
        f.extensionMethod = 'corporate_suffix_tail';
        break;
      }
    }
    // drop exact duplicates created by the extension
    const seen = new Set();
    return findings.filter(f => {
      if (f.patternId !== 'nlp_organization' || !f.rawMatch) return true;
      const k = f.rawMatch.trim().toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  // A single capitalised word that is a dictionary organization, is not a known personal name and has no person cue is the organization,
  // not a person ("Ramon Dizon of Meralco", "an email from Meralco"). The directive ("from X") and subject-position passes only look at
  // the word's shape, so they reported it as a person; the organization finding that would have absorbed it can be absent (the
  // single-word organization filter keeps only affiliation frames). A cue (honorific, "my name is", job title) still wins.
  function dropPersonsThatAreDictionaryOrganizations(findings, text) {
    const drop = new Set();
    findings.forEach((f, idx) => {
      if (f.patternId !== 'nlp_person_name' || !f.rawMatch) return;
      const raw = f.rawMatch.trim();
      if (/\s/.test(raw) || !EXTENSIVE_ORGANIZATIONS.has(raw.toLowerCase()) || isKnownNameWord(raw)) return;
      const occs = jobOccurrences(text, raw);
      if (!occs.length || occs.some(([s, e]) => hasPersonCueAround(text, s, e))) return;
      drop.add(idx);
      console.debug(`[PATH_C/ORGPERSON] Dropped person that is a dictionary organization: "${raw}"`);
    });
    return findings.filter((_, i) => !drop.has(i));   // always a new array (the caller clears and refills `findings`)
  }

  // Philippine government agencies and funds are never a person ("I owe 45,000 to Pag-IBIG", "my SSS contribution", "paid to DepEd"): compared without
  // case, hyphens or spaces, so Pag-IBIG / Pag-ibig / PAG-IBIG / Pagibig are all the same word.
  const G_PH_AGENCY_KEYS = new Set(('pagibig pag pagibigfund hdmf sss gsis philhealth bir deped dswd dole dilg dti doh dost dpwh dfa dof lto nbi pnp afp ched tesda psa prc pagasa bsp comelec lgu').split(' '));
  // A generic "<function> department" ("our HR department", "the accounting department") names no organization: only a named one does ("Department of
  // Education", "Cardiology Department of Lakeside Hospital" is kept because it carries a name). Every word before "department" must be a sector word,
  // a common function word or an acronym such as HR / IT.
  const G_DEPT_GENERIC_EXTRA = new Set(('hr it ict qa pr admin administrative sales billing payroll purchasing legal records registrar customer service support ' +
    'facilities general main central regional local branch head office store warehouse production quality inventory logistics and the our your my their its this that').split(' '));
  function dropGenericDepartments(findings) {
    return findings.filter(f => {
      if (f.patternId !== 'nlp_organization' || !f.rawMatch) return true;
      const m = f.rawMatch.trim().match(/^(.+?)\s+(?:department|dept\.?)$/i);
      if (!m) return true;
      const ws = m[1].toLowerCase().split(/\s+/);
      return !ws.every(w => G7_SECTOR_WORDS.has(w) || G_DEPT_GENERIC_EXTRA.has(w));
    });
  }
  function dropAgencyPersons(findings) {
    return findings.filter(f => !(f.patternId === 'nlp_person_name' && f.rawMatch && G_PH_AGENCY_KEYS.has(f.rawMatch.toLowerCase().replace(/[^\p{L}]/gu, ''))));
  }

  function suppressPersonsAsOrganizationsOrPlaces(findings, text) {
    const orgs = findings
      .filter(f => f.patternId === 'nlp_organization' && f.rawMatch)
      .map(o => ({ o, spans: jobOccurrences(text, o.rawMatch) }));
    const drop = new Set();
    findings.forEach((f, idx) => {
      if (f.patternId !== 'nlp_person_name' || !f.rawMatch) return;
      const raw = f.rawMatch.trim();
      const occs = jobOccurrences(text, raw);
      if (!occs.length) return;
      const words = raw.split(/\s+/);
      const cued = occs.map(([s, e]) => hasPersonCueAround(text, s, e));
      // (a) inside an organization span
      const absorbed = occs.every(([s, e], i) => orgs.some(({ o, spans }) =>
        spans.some(([os, oe]) => s >= os && e <= oe) && !(cued[i] && o.source !== 'structural_match')));
      if (absorbed) { drop.add(idx); console.debug(`[PATH_C/G1] Dropped person inside organization: "${raw}"`); return; }
      if (cued.some(Boolean)) return;
      // (b) street / campus head word
      if (words.length >= 2 && STREET_HEAD_WORDS.has(words[words.length - 1].toLowerCase())) {
        drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (street/campus head): "${raw}"`); return;
      }
      // (b2) a locality head glued to the next word ("Angeles Cityplease", typed without a
      //      space before "please"). "City" / "Province" / "Municipality" plus extra letters is
      //      a place, not a surname. The exact words ("Angeles City") are already handled by the
      //      place checks, so only a longer word that starts with the head is matched here.
      if (words.length >= 2 && /^(?:city|province|municipality|municipal)[\p{L}]{2,}$/iu.test(words[words.length - 1])) {
        drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (locality head glued to next word): "${raw}"`); return;
      }
      // (c) internal function word (not a surname particle)
      if (words.length >= 2 && words.slice(1).some(w => {
        const lw = w.toLowerCase();
        return !PERSON_SURNAME_PARTICLES.has(lw) && INTERNAL_FUNCTION_WORDS.has(lw);
      })) {
        drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (internal function word): "${raw}"`); return;
      }
      // (e) an unmistakable institutional head word (Hospital, University, Inc...) closes the question even when
      //     no organization finding exists (METHOD 1/2/3/4.5 had no such guard).
      if (words.length >= 2 && words.some(w => STRONG_ORG_HEAD_WORDS.has(w.toLowerCase().replace(/\.$/, '')))) {
        drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (institutional head word): "${raw}"`); return;
      }
      // (e2) Group 11: a candidate that is ONLY a head word, with or without a determiner ("University", "The Bank"), is not a person.
      //      (A cue above, or a second word such as "Hannah Bank", keeps the finding.)
      //      Uses the existing organization head-word lists. STRONG_ORG_HEAD_WORDS alone omits Bank/Office/Bureau/Group/Foundation (they can be
      //      real surnames, so they must not close a two-word case such as "Hannah Bank"), but a bare one of them is not a name.
      if (words.length === 1 && (w0 => STRONG_ORG_HEAD_WORDS.has(w0) || RUN_ORG_HEAD_WORDS.has(w0))(words[0].toLowerCase().replace(/\.$/, ''))) {
        drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (bare head word): "${raw}"`); return;
      }
      // (g) a name directly after an area marker is a locality, not a person
      //     ("Brgy. San Roque", "Sitio Maligaya"). A person cue (checked above)
      //     still wins.
      if (occs.every(([s]) => /\b(?:barangay|brgy|sitio|purok|subd|subdivision)\.?\s+$/i.test(text.slice(Math.max(0, s - 16), s)))) {
        drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (follows area marker): "${raw}"`); return;
      }
      // (g2) "Sto." / "Sta." (Santo/Santa) alone is an abbreviation, never a name
      //      ("Sto. Domingo church" produced a person "Sto").
      if (words.length === 1 && /^(?:sto|sta)\.?$/i.test(raw)) {
        drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (Sto./Sta. abbreviation): "${raw}"`); return;
      }
      // (d) single-word place used locatively
      if (words.length === 1 && isKnownPlaceWord(raw) && occs.every(([s, e]) => hasLocativeCue(text, s, e))) {
        drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (place in locative context): "${raw}"`); return;
      }
      // (f) Group 4c: a 1-2 word finding that IS an exact place name ("Baguio", "Nueva Ecija", "Compare Tarlac" = verb + place) and has no
      //     cue is a place, not a person. A person-directed verb (thank, contact, email, tell, ask, call, meet, remind, invite) right
      //     before it, or as its own first word, protects it; place verbs (visit, go to, travel to, compare) do not.
      if (words.length <= 2) {
        const tk = words.map(w => w.replace(/[.,]$/, ''));
        // a place verb (visit, compare, travel...) or any ordinary word without a Person tag in front of the place
        const leadVerb = tk.length === 2 && !nameHasPersonTag(isolatedNameTags(tk[0])) &&
          (isOrdinaryNonNameWord(tk[0]) || /^(?:compar\w*|visit\w*|explor\w*|tour\w*|see|seeing|trip|travel\w*|go|going|fly|flying|drive|driving|mov\w*|relocat\w*)$/i.test(tk[0]));
        const placePart = leadVerb ? tk[1] : tk.join(' ');
        if (isKnownPlaceWord(placePart) && !(leadVerb && PERSON_DIRECTED_VERB_RE.test(tk[0])) &&
            !occs.some(([s]) => PERSON_DIRECTED_BEFORE_RE.test(text.slice(Math.max(0, s - 30), s)))) {
          drop.add(idx); console.debug(`[PATH_C/G1] Dropped person (exact place name, no person cue): "${raw}"`);
        }
      }
    });
    return findings.filter((_, i) => !drop.has(i));   // always a new array (the caller replaces the contents in place)
  }

  // ═══════════════════════════════════════════════════════════════════════
  // GROUP 3 (D6): names that are not names
  // ═══════════════════════════════════════════════════════════════════════
  // One post-pass over the person findings (METHOD 1-4.5), run before the Group 1 pass.
  //   R1  a bare honorific (Mr, Dr, Ms...) is never a name; a leading honorific is stripped from a span.
  //   R3  a leading verb is stripped from a span ("Tell X Y", "Thank X"): Compromise tags the first token as a
  //       Verb and NOT as a Person, either in context or on its own. Real first names that are also verbs
  //       (Mark, Will, Grace, Hope...) are tagged Person by Compromise and are kept.
  //   R4  a leading dictionary job title is stripped ("Nurse X", "Engineer X Y") unless the word is itself tagged
  //       Person (Mason, Miller, Taylor...), and only when at least two tokens remain or the next token is a
  //       first name. A trailing "<level word> <title>" ("Senior Accountant") is stripped; a trailing title that
  //       is already reported as a nlp_job_title span of 2+ words is stripped; a span lying wholly inside a
  //       nlp_job_title finding is dropped. A single trailing title word is NEVER stripped (it may be a surname).
  //   Re-bound: after leading tokens were stripped, the span is extended to the right by the same number of
  //       Title-Case tokens, because the extractor's 3-word cap had cut the name ("Thank Nurse Karen" Tiongson).
  //   R5  label words (Section, Grade, Class...) before a name-like word, or a single word followed by a digit
  //       ("Grade 6"), are designations, not names.
  //   R2  a single-word candidate is rejected when Compromise tags the lowercase word as a question word,
  //       determiner, pronoun, preposition, conjunction, adverb, expression, number, weekday, month or date, or
  //       when it is an indefinite pronoun (someone, everybody...). Month names that are also first names
  //       (May, April, June, August, March, Jun) are rejected only after a date preposition or before a digit;
  //       otherwise they are kept ("write to May"). A PERSON CUE (honorific before, "my name is", title before,
  //       appositive job after) always keeps the candidate.
  //   R6  heading guard: a candidate inside a run of Title-Case words (3+ other capitalised content words, run
  //       broken by commas, periods, pipes, digits or lowercase content words) is dropped unless a person cue
  //       exists or at least half of its tokens carry a Compromise Person/FirstName/LastName tag.
  //       KNOWN LIMIT: in a prompt written ENTIRELY in Title Case, a name Compromise does not know (many Filipino
  //       first names: measured recall about 0.66 on a fictional list) is dropped by this guard. Set
  //       PERSON_HEADING_GUARD_ENABLED to false to disable it.
  //   R7  a finding whose every occurrence lies inside a longer person finding is a duplicate fragment: dropped.
  //   R8  a multi-word phrase made mostly of ordinary dictionary words, with no Person tag on any token and no cue, is
  //       dropped ("Quarterly Report Template"). Compromise gives an unknown name only Noun/Singular and a known ordinary
  //       word an extra Verb/Adjective/Uncountable/... tag; test-compromise-pin.js fails if that behaviour changes.
  //   3b  Filipino honorific / kinship prefixes (Aling, Mang, Kapitan, Tita, Kuya...) and a leading preposition ("Per X Y")
  //       are stripped like R1; Don, Dona, Ka, Kap are stripped only when Compromise does not tag them as a Person.
  //       A span that is only honorifics / prefixes is re-bounded onto the Title-Case tokens that follow it.
  //
  //   3c  METHOD 4 no longer rejects a candidate whose ONLY non-name word is a leading person-directed verb (LEAD_PERSON_VERBS:
  //       contact, email, called, told, asked, sent, gave, helped, named, thanked, met) when Compromise tags at least one
  //       remaining word as a Person; the leading strip removes that verb (it also uses the list, because Compromise tags
  //       "Email" as a noun). R10: after a verb strip, a 3+ token remainder with no Person tag and no cue is dropped.
  //       A month name after "from" is a date only if a digit, a dash, or a range word + month/digit/date word follows.
  //
  // KNOWN LIMITATIONS (measured; see test-group3-names.js, test-group3b-r8.js, test-group3b-prefixes.js):
  //   - Surname-as-leading-title: a leading word that is a dictionary title and not Person-tagged by Compromise
  //     (Baker, Cook, Porter, Butler, Sawyer, Archer, Carpenter...) is stripped when two or more tokens follow, so
  //     "Baker Anne Reyes" is reported as "Anne Reyes". Surname-last order ("Anne Reyes Baker") is not affected.
  //   - Title Case-only prompts: the extractors do not find names at all in a prompt written entirely in Title Case
  //     (the METHOD 4 regex consumes the words into overlapping chunks that the non-name filter then rejects). This was
  //     0 of 16 before Group 3 and is still 0 of 16; Group 3 did not cause it and does not fix it.
  //   - R6 (heading guard) depends on Compromise for Title Case recall: inside a Title-Case run a name survives only if
  //     a cue exists or at least half of its tokens are Person-tagged, and Compromise misses about a third of Filipino
  //     first names (measured recall about 0.66 on a fictional list). Set PERSON_HEADING_GUARD_ENABLED to false to disable.
  //   - R8 can drop a real two-word name made only of ordinary words with no Person tag (measured: 2 of 140 findable
  //     frames, e.g. Faith Hope and Ruby Rain in Title Case).
  //   - Month names that are also first names are rejected only after a date preposition or before a digit: "Is May
  //     the hottest month" style subjects are kept. "from <Month> until/through <non-date word>" is also kept as a possible name.
  //   - Leading person-directed verb + a name Compromise does not know ("Contact Marites Dalisay"): not found, because a Person
  //     tag on the remainder is required to keep headings like "Contact Lens Care Guide" out (measured: 4 of 22 frames for an
  //     unknown name against 22 of 22 for names Compromise knows).
  const PERSON_HEADING_GUARD_ENABLED = true;
  const NAME_HONORIFIC_TOKENS = new Set([
    'mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'atty', 'engr', 'arch', 'sir', 'madam', 'hon', 'fr', 'rev', 'sen', 'gov', 'esq'
  ]);
  const NAME_LABEL_WORDS = new Set([
    'section', 'grade', 'class', 'chapter', 'level', 'room', 'unit', 'batch', 'block', 'lot', 'phase', 'year', 'week',
    'module', 'lesson', 'topic', 'item', 'column', 'figure', 'table'
  ]);
  const INDEFINITE_PRONOUNS = new Set([
    'someone', 'somebody', 'anyone', 'anybody', 'everyone', 'everybody', 'nobody', 'something', 'anything', 'everything',
    'nothing', 'whoever', 'whomever', 'whatever', 'whichever', 'somewhere', 'anywhere', 'everywhere', 'nowhere',
    // quantifiers and discourse words that Compromise does not tag with a closed-class tag on their own
    'many', 'most', 'other', 'another', 'several', 'few', 'some', 'any', 'all', 'both', 'each', 'every', 'here', 'there',
    'still', 'sorry', 'dear', 'thanks', 'regards', 'tonight'
  ]);
  const AMBIGUOUS_MONTH_NAMES = new Set(['may', 'april', 'june', 'august', 'march', 'jun']);
  const DATE_PREPOSITION_BEFORE = /\b(?:in|on|by|until|since|during|before|after|of|this|next|last)\s+$/i;
  // "from <Month>" is a date only when, within the next two tokens, there is a digit, a dash, or a range word
  // (to / until / through / till) that is itself followed by a month name, a digit or another date word:
  // "from May to June", "from May 5", "from May - June" are dates; "from May to the team" and "a message from May"
  // may be a person.
  const MONTH_RANGE_DATE_WORD = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|today|tomorrow|yesterday|tonight)\.?$|^\d/i;
  function monthFromIsDate(text, s, e) {
    if (!/\bfrom\s+$/i.test(text.slice(Math.max(0, s - 8), s))) return false;
    const toks = (text.slice(e, e + 60).match(/\S+/g) || []).map(t => t.replace(/[.,;:]+$/, ''));
    if (toks.slice(0, 2).some(t => /^[-–—]/.test(t) || /^\d/.test(t))) return true;                   // dash or digit
    const i = toks.slice(0, 2).findIndex(t => /^(?:to|until|through|till)$/i.test(t));                // range word ...
    return i >= 0 && !!toks[i + 1] && MONTH_RANGE_DATE_WORD.test(toks[i + 1]);                         // ... followed by a date word
  }
  const TITLE_LEVEL_WORDS = new Set([
    'senior', 'junior', 'chief', 'head', 'assistant', 'associate', 'lead', 'deputy', 'executive', 'staff', 'general', 'principal'
  ]);
  const NAME_CLOSED_TAGS = ['QuestionWord', 'Determiner', 'Pronoun', 'Preposition', 'Conjunction', 'Adverb', 'Expression',
    'Value', 'Negative', 'Date', 'WeekDay', 'Month', 'Time'];
  // Filipino honorifics and kinship / title prefixes. UNAMBIGUOUS ones are always stripped from a name span. The AMBIGUOUS
  // ones are also real given names (Don, Dona, Ka, Kap): they are stripped only when Compromise does not tag the word as a
  // Person, so "Don Santiago" keeps its first name while "Ka Ramon" loses the prefix.
  const FILIPINO_NAME_PREFIXES = new Set([
    'aling', 'aleng', 'mang', 'manong', 'manang', 'kapitan', 'ate', 'kuya', 'tita', 'tito', 'lola', 'lolo', 'ninong', 'ninang'
  ]);
  const FILIPINO_AMBIGUOUS_PREFIXES = new Set(['don', 'dona', 'ka', 'kap']);
  // Person-directed verbs (several are on NON_NAME_WORDS because they are also nouns: "emergency contact", "his email").
  // Used as a leading verb they introduce a person ("Contact Maria Santos about..."): see METHOD 4 and the Group 3 leading strip.
  const LEAD_PERSON_VERBS = new Set(['contact', 'email', 'called', 'told', 'asked', 'sent', 'gave', 'helped', 'named', 'thanked', 'met', 'tell', 'thank', 'ask', 'remind', 'invite', 'notify', 'call', 'suppose', 'imagine', 'assume', 'consider', 'picture']);
  const G_HYPO_LEAD_VERBS = new Set(['suppose', 'imagine', 'assume', 'consider', 'picture']);
  const COMMON_WORD_TAGS = ['Verb', 'Adjective', 'Adverb', 'Preposition', 'Uncountable', 'Gerund', 'Conjunction', 'Determiner', 'Pronoun', 'Modal', 'Auxiliary'];
  const PERSON_TAG_NAMES =['Person', 'FirstName', 'LastName', 'MaleName', 'FemaleName'];
  const RUN_FUNCTION_WORDS = new Set('of for and the a an to in on at by with from na ng sa y de del la los las or nor but vs'.split(' '));
  const _isolatedTagCache = new Map();
  const _contextTagCache = new Map();

  function nameHasPersonTag(tags) { return !!tags && tags.some(t => PERSON_TAG_NAMES.includes(t)); }

  function isolatedNameTags(word) {
    const lw = word.toLowerCase();
    if (_isolatedTagCache.has(lw)) return _isolatedTagCache.get(lw);
    let tags = [];
    try {
      if (typeof window !== 'undefined' && window.nlp) {
        const j = window.nlp(lw).json({ terms: { tags: true } });
        tags = (j[0] && j[0].terms[0] && j[0].terms[0].tags) || [];
      }
    } catch (_) { tags = []; }
    // Group 8: a word in the common-names dictionary counts as a Person word, exactly like Compromise's own Person tag
    if (isKnownNameWord(word) && !tags.includes('Person')) tags = tags.concat(['Person', 'NameDictionary']);
    // Small item 2: a hyphenated pair ("Mary-Ann", "Jay-Rose") is a Person word when one half is a dictionary given name or has a Person tag and
    // the other half is not an ordinary word (a verb, adjective, closed-class word...). "Rose-Colored", "Will-Call" stay ordinary.
    if (!nameHasPersonTag(tags) && /^\p{L}[\p{L}\p{M}]*-\p{L}[\p{L}\p{M}]*$/u.test(word)) {
      const hs = word.split('-').map(h => { const ht = isolatedNameTags(h); return { given: isKnownGivenName(h) || (!ht.includes('NameDictionary') && ht.some(t => PERSON_TAG_NAMES.includes(t))), common: !nameHasPersonTag(ht) && ht.some(t => COMMON_WORD_TAGS.includes(t) || NAME_CLOSED_TAGS.includes(t)) }; });
      if (hs.some(h => h.given) && !hs.some(h => h.common)) tags = tags.concat(['Person', 'HyphenatedName']);
    }
    _isolatedTagCache.set(lw, tags);
    return tags;
  }

  // Compromise tags of the terms in the sentence window that contains [s, e)
  function contextNameTerms(text, s, e) {
    const from = Math.max(0, Math.max(text.lastIndexOf('. ', s - 1), text.lastIndexOf('? ', s - 1), text.lastIndexOf('! ', s - 1), text.lastIndexOf('"', s - 1)) + 1);
    const win = text.slice(from, Math.min(text.length, e + 60)).trim();
    if (_contextTagCache.has(win)) return _contextTagCache.get(win);
    let terms = [];
    try {
      if (typeof window !== 'undefined' && window.nlp) {
        terms = window.nlp(win).json({ terms: { tags: true } }).reduce((acc, sent) => acc.concat(sent.terms || []), []);
      }
    } catch (_) { terms = []; }
    _contextTagCache.set(win, terms);
    return terms;
  }

  function nameTagsFor(terms, word) {
    const t = terms.find(x => x.text === word) || terms.find(x => (x.text || '').toLowerCase() === word.toLowerCase());
    const tags = (t && t.tags) || [];
    return isKnownNameWord(word) && !tags.includes('Person') ? tags.concat(['Person', 'NameDictionary']) : tags;   // Group 8
  }

  // true when [s, e) sits in a run of Title-Case words with 3+ OTHER capitalised content words
  function inTitleCaseRun(text, s, e) {
    const TOK = /[A-Za-z][A-Za-z'’-]*|:|[,.;!?|•\n\r\t]+|[0-9]+|[^\sA-Za-z0-9]/g;
    const walk = (chunk, backwards) => {
      const toks = chunk.match(TOK) || [];
      if (backwards) toks.reverse();
      let n = 0;
      for (const t of toks) {
        if (t === ':') continue;
        if (/^[A-Za-z]/.test(t)) {
          if (/^[A-Z]/.test(t)) { if (!RUN_FUNCTION_WORDS.has(t.toLowerCase())) n++; continue; }
          if (RUN_FUNCTION_WORDS.has(t)) continue;
        }
        break;
      }
      return n;
    };
    const others = walk(text.slice(Math.max(0, s - 220), s), true) + walk(text.slice(e, e + 220), false);
    return others >= 3;
  }

  function refinePersonCandidates(findings, text) {
    const persons = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
    if (!persons.length) return findings.slice();   // always a new array: the caller clears and refills the original in place
    const core = w => w.replace(/^["'“‘(]+/, '').replace(/[.,;:!?)"”’]+$/, '');
    const jobSpans = findings.filter(f => f.patternId === 'nlp_job_title' && f.rawMatch)
      .flatMap(j => jobOccurrences(text, j.rawMatch).map(([s, e]) => [s, e]));
    const orgSpans = findings.filter(f => f.patternId === 'nlp_organization' && f.rawMatch)
      .flatMap(o => jobOccurrences(text, o.rawMatch).map(([s, e]) => [s, e]));
    const clipSpans = jobSpans.concat(orgSpans);   // a person span stops where a job-title or organization span begins
    const drop = new Set();
    const strippedVerbOf = new WeakMap();   // finding -> the leading verb that was stripped from it

    persons.forEach(f => {
      const raw = f.rawMatch.trim();
      const occs = jobOccurrences(text, raw);
      if (!occs.length) return;
      const [s0, e0] = occs[0];
      const toks = []; { const re = /\S+/g, sub = text.slice(s0, e0); let m; while ((m = re.exec(sub)) !== null) toks.push({ w: core(m[0]), s: s0 + m.index, e: s0 + m.index + m[0].length }); }
      if (!toks.length) return;
      const cuedAt = (s, e) => hasPersonCueAround(text, s, e);
      let a = 0, b = toks.length, verbStripped = false;
      const terms = contextNameTerms(text, s0, e0);
      // ── leading strip: honorific (R1), label (R5), verb (R3), dictionary title (R4)
      while (b - a >= 1) {
        const w = toks[a].w, lw = w.toLowerCase();
        if (!w) { a++; continue; }
        if (NAME_HONORIFIC_TOKENS.has(lw) || FILIPINO_NAME_PREFIXES.has(lw)) { a++; continue; }
        if (b - a >= 2) {
          if (NAME_LABEL_WORDS.has(lw)) { b = a; break; }
          const ctx = nameTagsFor(terms, w);
          const iso = isolatedNameTags(w);
          if (FILIPINO_AMBIGUOUS_PREFIXES.has(lw) && !nameHasPersonTag(ctx) && !nameHasPersonTag(iso)) { a++; continue; }
          // a leading preposition ("Per Elena Cruz") is stripped when at least two tokens remain ("Per Andersson" is kept)
          if (b - a >= 3 && iso.includes('Preposition') && !nameHasPersonTag(iso)) { a++; continue; }
          if ((ctx.includes('Verb') || iso.includes('Verb') || LEAD_PERSON_VERBS.has(lw) || (b - a >= 3 && R7_MESSAGE_LEAD_WORDS.has(lw))) && !nameHasPersonTag(ctx) && !nameHasPersonTag(iso)) {
            // "Hope Santiago will review it": the name is a subject (a verb follows it), so the first word is not an imperative
            const ti = terms.findIndex(x => x.text === toks[0].w);
            const nt = ti >= 0 ? terms[ti + toks.length] : null;
            // Round 5: "Suppose / Imagine / Assume X" is never a name, whatever follows
            const subjectUse = !G_HYPO_LEAD_VERBS.has(lw) && nt && (nt.tags || []).some(x => ['Verb', 'Modal', 'Auxiliary', 'Copula'].includes(x));
            if (!subjectUse) { a++; verbStripped = true; strippedVerbOf.set(f, lw); continue; }
          }
          if (EXTENSIVE_JOB_TITLES.has(lw) && !nameHasPersonTag(isolatedNameTags(w))) {
            const next = nameTagsFor(terms, toks[a + 1].w);
            // tokens that remain after the title, counting adjacent Title-Case tokens beyond the extractor's 3-word cap
            let follow = 0, fEnd = toks[b - 1].e, fm;
            while (follow < 2 && (fm = text.slice(fEnd).match(/^ +(\p{Lu}[\p{Ll}\p{M}'’-]+)(?![\p{L}\p{M}'’])/u))) { follow++; fEnd += fm[0].length; }
            if (b - a - 1 + follow >= 2 || next.includes('FirstName')) { a++; continue; }
          }
        }
        break;
      }
      if (b - a < 1) {
        // Only honorifics / prefixes were captured (METHOD 4.5 takes one word: "to Dr.", "call Tita"): the Title-Case
        // tokens that follow them (up to two) are the name, so re-bound onto those instead of dropping the finding.
        if (a >= toks.length) {
          let end = toks[toks.length - 1].e, startPos = -1, got = 0, fm;
          while (got < 2 && (fm = text.slice(end).match(/^\.?[ ]+(\p{Lu}[\p{Ll}\p{M}'’-]+)(?![\p{L}\p{M}'’])/u))) {
            const lw2 = fm[1].toLowerCase();
            if (NAME_HONORIFIC_TOKENS.has(lw2) || FILIPINO_NAME_PREFIXES.has(lw2) || NAME_LABEL_WORDS.has(lw2) || NON_NAME_WORDS.has(lw2) ||
                EXTENSIVE_JOB_TITLES.has(lw2) || isolatedNameTags(fm[1]).some(t => NAME_CLOSED_TAGS.includes(t))) break;
            if (startPos < 0) startPos = end + fm[0].length - fm[1].length;
            end += fm[0].length; got++;
          }
          if (got) { console.debug(`[PATH_C/G3] Re-bounded bare prefix "${raw}" -> "${text.slice(startPos, end)}"`); f.rawMatch = text.slice(startPos, end); return; }
        }
        drop.add(f); console.debug(`[PATH_C/G3] Dropped person (title/label/honorific only): "${raw}"`); return;
      }
      // ── trailing strip (R4): "<level word> <title>" or a 2+ word nlp_job_title span at the end
      if (b - a >= 2) {
        const last = toks[b - 1].w.toLowerCase();
        let k = b - 1;
        if (EXTENSIVE_JOB_TITLES.has(last)) {
          while (k - 1 >= a && TITLE_LEVEL_WORDS.has(toks[k - 1].w.toLowerCase())) k--;
        }
        if (k < b - 1 && k > a) b = k;
        else {
          for (const [js, je] of clipSpans) {
            // Stage d: ANY job or organization span that starts inside the person span (not only one ending exactly at its end)
            // ends the name there.
            if (je > js && js > toks[a].s && js < toks[b - 1].e) {
              const kk = toks.findIndex((t, i) => i >= a && t.s === js);
              if (kk > a) { b = kk; break; }
            }
          }
        }
      }
      // ── span wholly inside a nlp_job_title finding (e.g. "Safety Officer"), no person cue
      const sA = toks[a].s, eB = toks[b - 1].e;
      if (jobSpans.some(([js, je]) => sA >= js && eB <= je) && !cuedAt(sA, eB)) {
        drop.add(f); console.debug(`[PATH_C/G3] Dropped person (inside a job-title span): "${raw}"`); return;
      }
      let newRaw = text.slice(sA, eB).replace(/[.,;:!?]+$/, '');
      // ── re-bound: restore the token budget the stripped leading tokens used
      if (a > 0) {
        let extra = a, end = eB;
        while (extra > 0) {
          const m = text.slice(end).match(/^ +(\p{Lu}[\p{Ll}\p{M}'’-]+)(?![\p{L}\p{M}'’])/u);
          if (!m) break;
          const lw = m[1].toLowerCase();
          if (NAME_HONORIFIC_TOKENS.has(lw) || NAME_LABEL_WORDS.has(lw) || NON_NAME_WORDS.has(lw) || EXTENSIVE_JOB_TITLES.has(lw) ||
              isolatedNameTags(m[1]).some(t => NAME_CLOSED_TAGS.includes(t))) break;
          end += m[0].length; extra--;
        }
        newRaw = text.slice(sA, end);
      }
      // R10: after a leading verb was stripped, capitalisation is the only evidence left. A remainder of 3+ tokens with no
      // Person tag on any token and no cue is a phrase of ordinary words ("Thanked Donors Appreciation Letter"), not a name.
      if (verbStripped && newRaw.split(/\s+/).length >= 3 && !cuedAt(sA, eB) &&
          !newRaw.split(/\s+/).some(w => nameHasPersonTag(nameTagsFor(terms, core(w))))) {
        drop.add(f); console.debug(`[PATH_C/G3] Dropped person (no Person tag after leading verb strip): "${raw}"`); return;
      }
      if (newRaw !== raw) { console.debug(`[PATH_C/G3] Re-bounded person: "${raw}" -> "${newRaw}"`); f.rawMatch = newRaw; }
    });

    // ── single-word rules (R5 digit, R2) and heading guard (R6) on the (possibly trimmed) findings
    persons.forEach(f => {
      if (drop.has(f)) return;
      const raw = f.rawMatch.trim();
      const occs = jobOccurrences(text, raw);
      if (!occs.length) return;
      const cued = occs.some(([s, e]) => hasPersonCueAround(text, s, e));
      const words = raw.split(/\s+/);
      const lw = raw.toLowerCase();
      // Group 4c: a single word left after an ordinary (not person-directed) verb was stripped ("Install Python", "Order Burger") has no
      // evidence of being a name: keep it only with a Person tag or a cue. "Thank Hazel", "Contact Hope", "Thank Grace" are protected by the verb.
      // (and after a person-directed verb the word must not be an evident non-name addressee: "Ask Alexa", "Call Mom", "Thank God")
      if (words.length === 1 && strippedVerbOf.has(f) && PERSON_DIRECTED_LEAD_RE.test(strippedVerbOf.get(f)) && isAddresseeNonName(raw)) {
        drop.add(f); console.debug(`[PATH_C/G3] Dropped person (addressee that is not a name after a person-directed verb): "${raw}"`); return;
      }
      if (words.length === 1 && !cued && strippedVerbOf.has(f) && !PERSON_DIRECTED_LEAD_RE.test(strippedVerbOf.get(f)) && !nameHasPersonTag(isolatedNameTags(raw))) {
        drop.add(f); console.debug(`[PATH_C/G3] Dropped person (single word after an ordinary verb, no Person tag): "${raw}"`); return;
      }
      if (words.length === 1 && !cued) {
        let why = null;
        if (NAME_HONORIFIC_TOKENS.has(lw)) why = 'honorific';
        else if (NAME_LABEL_WORDS.has(lw)) why = 'label word';
        else if (occs.every(([s, e]) => /^\s*\d/.test(text.slice(e, e + 4)))) why = 'followed by a digit';
        else if (INDEFINITE_PRONOUNS.has(lw)) why = 'indefinite pronoun';
        else {
          const t = isolatedNameTags(raw);
          // (the set is used directly: Compromise 14.12.0 tags april/june/august/jun as Month but NOT "may" (Modal) or "march" (Noun))
          if (AMBIGUOUS_MONTH_NAMES.has(lw)) {
            if (occs.every(([s, e]) => /^\s*\d/.test(text.slice(e, e + 4)) || DATE_PREPOSITION_BEFORE.test(text.slice(Math.max(0, s - 14), s)) || monthFromIsDate(text, s, e))) why = 'month/date use';
          } else if (t.some(x => NAME_CLOSED_TAGS.includes(x))) why = 'function/question/date word';
        }
        if (why) { drop.add(f); console.debug(`[PATH_C/G3] Dropped person (${why}): "${raw}"`); return; }
      }
      // R8: a multi-word phrase made mostly of ordinary dictionary words and with no Person tag on any token
      // ("Quarterly Report Template", "Rice Without"). Compromise gives an unknown name only Noun/Singular, and a
      // known ordinary word an extra Verb/Adjective/Uncountable/... tag. A single Person tag or a cue protects.
      if (words.length >= 2 && !cued) {
        const terms8 = contextNameTerms(text, occs[0][0], occs[0][1]);
        const per = words.map(w => ({ ctx: nameTagsFor(terms8, core(w)), iso: isolatedNameTags(w) }));
        const anyPerson = per.some(t => nameHasPersonTag(t.ctx) || nameHasPersonTag(t.iso));
        const common = per.filter(t => t.iso.some(x => COMMON_WORD_TAGS.includes(x))).length;
        if (!anyPerson && common * 2 > words.length) { drop.add(f); console.debug(`[PATH_C/G3] Dropped person (phrase of ordinary words): "${raw}"`); return; }
      }
      // Inside a Title-Case run a job word before the name ("How To Cook Sinigang...") is not evidence, so only the strong
      // cues count there: honorific, self-introduction, or a sign-off line ("Best regards, <Name>").
      const strongCue = occs.some(([s, e]) => {
        const before = text.slice(Math.max(0, s - 40), s);
        return /\b(?:mr|mrs|ms|miss|mx|dr|prof|atty|engr|arch|sir|madam|hon|fr|rev|sen|gov)\.?\s+$/i.test(before) ||
          /\b(?:my\s+name\s+is|name\s+is|i\s+am|i['’]m|im|call\s+me)\s+$/i.test(before) ||
          /\b(?:regards|sincerely|thanks|thank\s+you|cheers|respectfully|yours\s+truly|best|warmly|faithfully|gratefully)[,!]?\s*$/i.test(before) ||
          (R5_HEADER_BEFORE_RE.test(before) && !words.some(w => { const lw = w.toLowerCase(); return RUN_ORG_HEAD_WORDS.has(lw) || STRONG_ORG_HEAD_WORDS.has(lw) || NON_NAME_WORDS.has(lw) || EXTENSIVE_JOB_TITLES.has(lw) ||
            (isOrdinaryNonNameWord(w) && !nameHasPersonTag(isolatedNameTags(w)) && !isKnownNameWord(w)); }));   // Round 6: "From: Priya Venkataraman To: Mateo Fuentes" (but not "From: Human Resources")
      });
      // only occurrences written exactly like the finding count: a lowercase mention elsewhere is not evidence about a Title-Case one
      const exactOccs = occs.filter(([s, e]) => text.slice(s, e) === raw);
      if (PERSON_HEADING_GUARD_ENABLED && !strongCue && exactOccs.length && exactOccs.every(([s, e]) => inTitleCaseRun(text, s, e))) {
        const terms = contextNameTerms(text, occs[0][0], occs[0][1]);
        const tagged = words.filter(w => nameHasPersonTag(nameTagsFor(terms, core(w)))).length;
        if (tagged < Math.ceil(words.length / 2)) { drop.add(f); console.debug(`[PATH_C/G3] Dropped person (Title-Case heading run, no person evidence): "${raw}"`); }
      }
    });

    // ── R7: exact duplicates, and fragments lying wholly inside a longer person finding
    const live = persons.filter(f => !drop.has(f));
    const seen = new Set();
    live.forEach(f => { const k = f.rawMatch.trim().toLowerCase(); if (seen.has(k)) drop.add(f); else seen.add(k); });
    const liveOcc = live.filter(f => !drop.has(f)).map(f => ({ f, occs: jobOccurrences(text, f.rawMatch.trim()) }));
    liveOcc.forEach(({ f, occs }) => {
      if (!occs.length) return;
      const inside = occs.every(([s, e]) => liveOcc.some(o => o.f !== f && o.occs.some(([os, oe]) => s >= os && e <= oe && (oe - os) > (e - s))));
      if (inside) { drop.add(f); console.debug(`[PATH_C/G3] Dropped person fragment inside a longer person finding: "${f.rawMatch}"`); }
    });
    return findings.filter(f => !drop.has(f));
  }

  // ── Main scanning function ─────────────────────────────────────────────────

  /**
   * Scan normalized text for linguistic PII using compromise.js NLP.
   *
   * Pipeline (WITH compromise.js):
   *   1. Initialize compromise.js document from normalized text
   *   2. Extract person names via NER + honorifics + context
   *   3. Extract job titles via POS/context analysis + appositive phrases
   *   4. Extract organizations via NER + context linking
   *   5. Deduplicate findings
   *
   * Fallback Pipeline (WITHOUT compromise.js):
   *   - Uses enhanced trigger phrase regex patterns for person, job, and org extraction
   *   - Includes honorific detection, appositive patterns, and multi-sentence context
   *   - Provides robust detection without NLP library
   *
   * @param {string} textNLP - Linguistic-normalized text view from Normalizer
   * @returns {Array} array of finding objects with structure:
   *   {
   *     patternId: string (nlp_person_name, nlp_job_title, nlp_organization),
   *     label: string,
   *     risk: 'low',
   *     rawMatch: string,
   *     safeVersion: string,
   *     source: 'C_linguistic',
   *     validated: false
   *   }
   * @public
   */
  // Small item 1: a salutation word right before an honorific ("Dear Mr. <Name>", "Hi Dr <Name>", "Hello Ms,") is never part of a name, and an
  // honorific with no name after it ("Dear Mr", "Dear Sir or Madam", "Hi Dr,") is a fragment, not a person. Both are blanked with spaces (the
  // length is kept, so every index is unchanged) before any pass runs. The honorific is kept when a capitalised word follows it, because the
  // honorific passes read it as the cue for that name. Rule: salutation + honorific, case as written (capitalised), whole words only.
  const G_SALUTE_RE = /(?<![\p{L}\p{N}])((?:Dear|Hi|Hello|Hey|Greetings|Good\s+(?:morning|afternoon|evening|day))\s+)((?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof|Atty|Engr|Sir|Madam)\.?)(?![\p{L}\p{N}])/gu;
  function maskSalutationFragments(text) {
    if (typeof text !== 'string' || !/(?:Dear|Hi|Hello|Hey|Greetings|Good)\s/.test(text)) return text;
    return text.replace(G_SALUTE_RE, (m, sal, hon, off) => {
      const after = text.slice(off + m.length);
      const named = /^\s+\p{Lu}/u.test(after) && !/^(?:Sir|Madam)$/.test(hon.replace(/\.$/, '')) || (/^Sir$/.test(hon) && /^\s+\p{Lu}\p{Ll}/u.test(after) && !/^\s+(?:Or|And)\b/.test(after));
      return ' '.repeat(sal.length) + (named ? hon : ' '.repeat(hon.length));
    });
  }

  // Small item 2: the normalizer's sentence splitter writes a period after a hyphenated first name that is followed by a surname
  // ("Mei-ling Silva" -> "Mei-ling. Silva"). When the hyphenated word is a name (either half a given name / Person word, see
  // isolatedNameTags) or a dictionary surname follows, that period is not a sentence end: it is dropped.
  const G_HYPHEN_SPLIT_RE = /(?<![\p{L}\p{M}\d_])(\p{Lu}[\p{L}\p{M}]*-\p{L}[\p{L}\p{M}]*)\.(\s+)(\p{Lu}[\p{L}\p{M}]*)(?![\p{L}\p{M}\d_])/gu;
  function repairHyphenatedNameSplit(text) {
    if (typeof text !== 'string' || !/\p{L}-\p{L}[\p{L}\p{M}]*\.\s/u.test(text)) return text;
    return text.replace(G_HYPHEN_SPLIT_RE, (m, tok, sp, nxt) => {
      const k = nxt.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      return (NAMES_DICT_AVAILABLE && NAMES_SURNAMES.has(k)) || nameHasPersonTag(isolatedNameTags(tok)) ? tok + sp + nxt : m;
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // PHASE 2: entity TYPE vetoes for person findings.
  // A person finding must not be a place, street, disease, food, festival / holiday, weekday, question word, pronoun, nationality, language or
  // religion word. Data are small closed lists of public geographic / cultural vocabulary (no personal data; see docs/data-sources.md, section 5).
  // A candidate that is also a surname or a given name (Ayala, Quezon, Victoria, Jordan...) stays a person only with a cue: an honorific, a
  // self-introduction, a job title before / appositive after, or a person-directed verb right before it. A given name that is also a place is
  // dropped only with a locative cue (in / at / to / from + a motion or residence word).
  // Every drop is logged as "suppressed_by: <rule>" and kept in G_SUPPRESSED (TrustLinguisticDetector.getSuppressed()).
  // ═══════════════════════════════════════════════════════════════════════
  let G_SUPPRESSED = [];
  function g2Log(rule, f) {
    G_SUPPRESSED.push({ rule, patternId: f.patternId, rawMatch: f.rawMatch });
    console.log(`[TrustPrompt/PATH_C] suppressed_by: ${rule} | ${f.patternId}:${f.rawMatch}`);
  }
  const g2Set = s => new Set(s.split('|').map(x => x.trim()).filter(Boolean));
  // Philippine cities, municipalities, districts and well-known localities (authored from general knowledge; the PH address data holds only
  // the 82 provinces and the largest cities).
  const G_PLACES_PH = g2Set(
    'manila|quezon city|caloocan|las pinas|makati|malabon|mandaluyong|marikina|muntinlupa|navotas|paranaque|pasay|pasig|san juan|taguig|valenzuela|pateros|binondo|intramuros|ermita|malate|sampaloc|tondo|santa cruz|quiapo|paco|pandacan|divisoria|ortigas|alabang|cubao|novaliches|fairview|commonwealth|bgc|fort bonifacio|eastwood|greenhills|katipunan|diliman|' +
    'baguio|la trinidad|laoag|vigan|candon|dagupan|alaminos|urdaneta|angeles|mabalacat|olongapo|subic|balanga|malolos|meycauayan|san jose del monte|cabanatuan|gapan|palayan|batangas city|lipa|tanauan|calamba|santa rosa|binan|san pablo|cabuyao|lucena|tayabas|antipolo|cainta|taytay|tagaytay|dasmarinas|bacoor|imus|cavite city|general trias|tuguegarao|ilagan|cauayan|santiago|bayombong|naga|legazpi|iriga|sorsogon city|masbate city|tabaco|puerto princesa|calapan|boac|romblon|capas|paniqui|camiling|tarlac city|san fernando|candelaria|sariaya|pagsanjan|los banos|' +
    'iloilo city|bacolod|kalibo|boracay|cebu city|mandaue|lapu-lapu|talisay|toledo|danao|carcar|bogo|tagbilaran|dumaguete|bais|siquijor|tacloban|ormoc|baybay|maasin|catbalogan|calbayog|borongan|' +
    'davao city|tagum|digos|mati|panabo|general santos|koronadal|kidapawan|cotabato city|marawi|iligan|cagayan de oro|valencia|malaybalay|oroquieta|ozamiz|pagadian|zamboanga|zamboanga city|dipolog|dapitan|butuan|surigao|tandag|bislig|cabadbaran|bayugan|' +
    'luzon|visayas|mindanao|metro manila|ncr|ilocos|bicol|cagayan valley|central luzon|calabarzon|mimaropa|caraga|soccsksargen|' +
    'ayala|concepcion|quezon|rizal|roxas|osmena|laurel|luna|burgos|aguinaldo|mabini|bonifacio|magsaysay|aquino|quirino|marcos|aurora|isabela|tarlac|zambales|bataan|bulacan|pampanga');
  // countries, continents, regions, major world cities, US states and Canadian provinces
  const G_PLACES_WORLD = g2Set(
    'afghanistan|albania|algeria|andorra|angola|argentina|armenia|australia|austria|azerbaijan|bahamas|bahrain|bangladesh|barbados|belarus|belgium|belize|benin|bhutan|bolivia|bosnia|botswana|brazil|brunei|bulgaria|burkina faso|burundi|cambodia|cameroon|canada|chad|chile|china|colombia|congo|costa rica|croatia|cuba|cyprus|czechia|denmark|djibouti|dominica|ecuador|egypt|el salvador|eritrea|estonia|ethiopia|fiji|finland|france|gabon|gambia|georgia|germany|ghana|greece|grenada|guatemala|guinea|guyana|haiti|honduras|hungary|iceland|india|indonesia|iran|iraq|ireland|israel|italy|jamaica|japan|jordan|kazakhstan|kenya|kiribati|korea|south korea|north korea|kosovo|kuwait|kyrgyzstan|laos|latvia|lebanon|lesotho|liberia|libya|liechtenstein|lithuania|luxembourg|madagascar|malawi|malaysia|maldives|mali|malta|mauritania|mauritius|mexico|moldova|monaco|mongolia|montenegro|morocco|mozambique|myanmar|namibia|nauru|nepal|netherlands|new zealand|nicaragua|niger|nigeria|norway|oman|pakistan|palau|palestine|panama|papua new guinea|paraguay|peru|poland|portugal|qatar|romania|russia|rwanda|samoa|saudi arabia|senegal|serbia|seychelles|sierra leone|singapore|slovakia|slovenia|somalia|south africa|spain|sri lanka|sudan|suriname|sweden|switzerland|syria|taiwan|tajikistan|tanzania|thailand|timor-leste|togo|tonga|tunisia|turkey|turkmenistan|tuvalu|uganda|ukraine|uruguay|uzbekistan|vanuatu|vatican|venezuela|vietnam|yemen|zambia|zimbabwe|united states|united kingdom|england|scotland|wales|uae|united arab emirates|hong kong|macau|' +
    'europe|asia|africa|antarctica|oceania|north america|south america|latin america|middle east|southeast asia|east asia|scandinavia|the caribbean|' +
    'paris|london|tokyo|osaka|kyoto|seoul|busan|beijing|shanghai|shenzhen|guangzhou|dubai|abu dhabi|doha|riyadh|jeddah|kuwait city|manama|muscat|singapore|bangkok|hanoi|jakarta|kuala lumpur|taipei|delhi|new delhi|mumbai|dhaka|karachi|toronto|vancouver|montreal|ottawa|calgary|madrid|barcelona|lisbon|rome|milan|florence|venice|berlin|munich|frankfurt|vienna|zurich|geneva|amsterdam|brussels|dublin|oslo|stockholm|copenhagen|helsinki|moscow|athens|istanbul|cairo|nairobi|lagos|sydney|melbourne|brisbane|perth|auckland|wellington|new york|los angeles|chicago|houston|dallas|austin|seattle|boston|miami|denver|las vegas|san francisco|san diego|honolulu|washington|' +
    'alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new hampshire|new jersey|new mexico|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|rhode island|south carolina|south dakota|tennessee|texas|utah|vermont|virginia|west virginia|wisconsin|wyoming|ontario|quebec|british columbia|alberta|manitoba|saskatchewan|victoria|tasmania|queensland');
  // Round 5 (item 6): more cities, several of them also given names (Madison, Lincoln, Verona ...). A name in this list is a place only where
  // the sentence says so (see vetoPersonEntityTypes), so adding a given name here does not hide a person.
  ['verona', 'madison', 'lincoln', 'jackson', 'charlotte', 'orlando', 'phoenix', 'savannah', 'brooklyn', 'adelaide', 'alexandria', 'charleston', 'raleigh', 'kingston', 'lima', 'santiago',
    'valencia', 'siena', 'nashville', 'memphis', 'portland', 'sacramento', 'atlanta', 'columbus', 'cleveland', 'pittsburgh', 'sevilla', 'seville', 'naples', 'pisa', 'bologna', 'turin', 'lyon',
    'marseille', 'cannes', 'bordeaux', 'hamburg', 'cologne', 'prague', 'budapest', 'warsaw', 'krakow', 'porto', 'granada', 'bilbao'].forEach(c => G_PLACES_WORLD.add(c));
  // Filipino dishes and festivals / holidays (a closed list: a dish or festival name is not a person)
  const G_FOOD_EVENT = g2Set(
    'sinigang|adobo|kare-kare|karekare|lechon|pancit|halo-halo|sisig|bulalo|tapsilog|lumpia|biko|bibingka|puto|mechado|kaldereta|caldereta|tinola|pinakbet|laing|bicol express|dinuguan|lechon kawali|tocino|longganisa|tapa|silog|sinampalukan|nilaga|paksiw|escabeche|menudo|afritada|embutido|kutsinta|suman|turon|ensaymada|pandesal|leche flan|bagnet|ukoy|kinilaw|balut|' +
    'sinulog|pahiyas|ati-atihan|masskara|kadayawan|panagbenga|dinagyang|moriones|higantes|flores de mayo|santacruzan|simbang gabi|christmas|easter|lent|holy week|advent|ramadan|eid|diwali|halloween|thanksgiving|hanukkah|new year|valentines|pentecost|undas|todos los santos|' +
    'monday|tuesday|wednesday|thursday|friday|saturday|sunday');
  const G_DISEASE = g2Set(
    'hypertension|hypotension|diabetes|asthma|dengue|malaria|cholera|measles|tuberculosis|pneumonia|influenza|flu|covid|cancer|leukemia|epilepsy|migraine|anemia|arthritis|gout|psoriasis|eczema|typhoid|leptospirosis|hepatitis|depression|anxiety|obesity|stroke|diarrhea|chickenpox|mumps|rabies|polio|tetanus|scabies|glaucoma|cataract|dementia|alzheimer|parkinson|schizophrenia|autism|adhd|ptsd|hiv|aids|lupus|sepsis|shingles|rickets|jaundice');
  const G_RELIGION = g2Set(
    'catholic|roman catholic|christian|born-again christian|born again christian|muslim|islam|buddhist|buddhism|hindu|hinduism|jewish|judaism|protestant|evangelical|orthodox|anglican|methodist|baptist|adventist|mormon|sikh|atheist|agnostic|iglesia ni cristo|pentecostal|christianity|catholicism');
  // well-known company / product brands that the organization dictionary lacks (so a bare mention is not read as a first name)
  const G_BRAND_WORDS = g2Set('amazon|google|apple|microsoft|facebook|meta|netflix|tesla|nike|adidas|samsung|toyota|honda|nissan|hyundai|ford|shell|petron|caltex|uber|grab|lazada|shopee|gcash|maya|jollibee|mcdonalds|starbucks|ibm|intel|oracle|adobe|zoom|tiktok|youtube|whatsapp|instagram|twitter|linkedin|paypal|mastercard|globe|smart|pldt|meralco|ayala|lenovo|dell|asus|sony|panasonic|nokia|huawei|xiaomi|oppo|vivo|spotify|airbnb|booking|expedia|walmart|costco|ikea|zara|gucci|prada');
  const G_PLACEHOLDER_WORDS = new Set(['example', 'sample', 'test', 'abc', 'xyz', 'demo', 'dummy', 'foo', 'bar', 'lorem', 'ipsum', 'acme', 'placeholder', 'untitled', 'company', 'organization']);
  const G_STREET_SUFFIX = new Set(['street', 'st', 'avenue', 'ave', 'blvd', 'boulevard', 'road', 'rd', 'lane', 'ln', 'heights', 'subdivision', 'village', 'drive', 'highway', 'hwy', 'plaza', 'expressway', 'alley', 'extension']);
  function g2Key(s) { return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\./g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, ' ').trim(); }
  const G_DISEASE_SUFFIX_RE = /^[a-z]+(?:itis|osis|emia|pathy|tension)$/;
  // the class of a person finding that is really something else; null when it is not one of the closed classes
  function g2TypeOf(raw) {
    const k = g2Key(raw), ws = k.split(' ');
    if (!k) return null;
    if (G_FOOD_EVENT.has(k)) return 'food_or_event';
    if (ws.length === 1 && (G_DISEASE.has(k) || G_DISEASE_SUFFIX_RE.test(k))) return 'disease';
    if (G_RELIGION.has(k)) return 'religion';
    if (ws.every(w => G_LANG_NAT.has(w) || g2IsEthnic(w))) return 'nationality_or_language';
    if (ws.length >= 2 && G_STREET_SUFFIX.has(ws[ws.length - 1]) && ws.slice(0, -1).every(w => /^[\p{L}-]+$/u.test(w))) return 'street';
    if (G_PLACES_PH.has(k) || G_PLACES_WORLD.has(k)) return 'place';
    // a single word that is a dictionary organization and not a name ("Amazon", "Apple", "Shell", "Google") is a brand, not a person
    if (ws.length === 1 && k.length >= 3 && (EXTENSIVE_ORGANIZATIONS.has(k) || G_BRAND_WORDS.has(k)) && !isKnownGivenName(k) && !NAMES_SURNAMES.has(k)) return 'organization_word';
    // a one-letter slip of a question word ("Waht", "Whcih", "Wat") at the start of a sentence
    if (ws.length === 1 && k.length >= 3 && g2IsQuestionWordTypo(k)) return 'question_word_typo';
    return null;
  }
  const G2_QWORDS = ['what', 'which', 'who', 'whom', 'whose', 'when', 'where', 'why', 'how'];
  function g2IsQuestionWordTypo(k) {
    for (const q of G2_QWORDS) {
      if (k === q) return false;                    // the exact word is handled by the closed-class tags
      if (Math.abs(k.length - q.length) > 1) continue;
      if (levenshteinDistance(k, q) <= 1) return true;
      if (k.length === q.length) { for (let i = 0; i < k.length - 1; i++) if (k[i] === q[i + 1] && k[i + 1] === q[i] && k.slice(0, i) === q.slice(0, i) && k.slice(i + 2) === q.slice(i + 2)) return true; }
    }
    return false;
  }
  // a place name in a list of places ("Tarlac City, Capas, and Concepcion"): the neighbour across a comma / "and" / "or" is a known place
  function g2PlaceNeighbor(text, s, e) {
    const before = text.slice(Math.max(0, s - 40), s).match(/([\p{L}-]+(?:\s[\p{L}-]+)?)\s*(?:,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)$/u);
    const after = text.slice(e, e + 40).match(/^\s*(?:,\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)([\p{L}-]+(?:\s[\p{L}-]+)?)/u);
    const isPl = w => { if (!w) return false; const t = w.trim(); const k2 = g2Key(t), one = k2.split(' ').slice(-1)[0]; return G_PLACES_PH.has(k2) || G_PLACES_WORLD.has(k2) || G_PLACES_PH.has(one) || G_PLACES_WORLD.has(one) || isKnownPlaceWord(t); };
    return (before && isPl(before[1])) || (after && isPl(after[1]));
  }
  // Round 5 (item 6): the sentence is about a trip, a route, a ranking or a comparison of places (trip, route, rank, walkable, drive, visit ...)
  const R5_TRAVEL_RE = /\b(?:trips?|routes?|rank(?:s|ed|ing)?|walkable|walkability|driv(?:e|es|ing)|drove|visit(?:s|ed|ing)?|travel(?:s|ed|ing|l?ing)?|itinerary|compar(?:e|es|ed|ing|ison)|versus|vs\.?)\b/i;
  function r5TravelContext(text, s, e) {
    const [a, b] = linkSentenceSpan(text, s, e);
    return R5_TRAVEL_RE.test(text.slice(a, b));
  }
  function linkSentenceSpan(text, s, e) {
    let a = s; while (a > 0 && !/[.?!\n]/.test(text[a - 1])) a--;
    let b = e; while (b < text.length && !/[.?!\n]/.test(text[b])) b++;
    return [a, b];
  }
  function g2StrictCue(text, s, e) {
    const before = text.slice(Math.max(0, s - 40), s);
    return /\b(?:mr|mrs|ms|miss|mx|dr|prof|atty|engr|arch|sir|madam|hon|fr|rev|sen|gov)\.?\s+$/i.test(before) || PERSON_DIRECTED_BEFORE_RE.test(text.slice(Math.max(0, s - 30), s));
  }
  const G_NAT_EXTRA = new Set(['filipina', 'pinoy', 'pinay', 'asian', 'african', 'european', 'arab', 'latino', 'latina', 'hispanic', 'caucasian']);
  // "Muslim Filipina nurse": a nationality, language or religion word in front of a job title is an attribute of the person, not part of the title.
  function trimJobNationalityPrefix(findings) {
    for (const f of findings) {
      if (f.patternId !== 'nlp_job_title' || !f.rawMatch) continue;
      const ws = f.rawMatch.trim().split(/\s+/);
      let n = 0;
      while (n < ws.length - 1 && (G_LANG_NAT.has(g2Key(ws[n])) || G_RELIGION.has(g2Key(ws[n])) || G_NAT_EXTRA.has(g2Key(ws[n])))) n++;
      if (n > 0) { const was = f.rawMatch; f.rawMatch = ws.slice(n).join(' '); g2Log('job_prefix_trim', { patternId: f.patternId, rawMatch: was + ' -> ' + f.rawMatch }); }
    }
  }
  function vetoPersonEntityTypes(findings, text) {
    const drop = new Set();
    findings.forEach((f, idx) => {
      if (f.patternId !== 'nlp_person_name' || !f.rawMatch) return;
      const raw = f.rawMatch.trim();
      // "Mang Berto's Dumplings", "Don Benito's Hardware Store": a name followed by 's and a business noun names a business, not a person
      {
        const oc = jobOccurrences(text, raw);
        if (oc.length && oc.every(([s, e]) => {
          const m = text.slice(e, e + 70).match(/^['’]s\s+((?:\p{Lu}[\p{L}'’-]*\s+){0,2}\p{Lu}[\p{L}]*)/u);
          return !!m && m[1].split(/\s+/).some(w => caHeadKind(w) !== '') && !g2StrictCue(text, s, e);
        })) { drop.add(idx); g2Log('type_veto:possessive_business_name', f); return; }
      }
      // Round 5 (item 6): a run that ends in a landmark head (Opera House, Tower, Bridge, Palace, Stadium, Museum, Park) is a place. "Park" is also
      // a surname, so it counts only when the word before it is not a given name ("Central Park" is a place, "Grace Park" a person).
      {
        const ws0 = raw.split(/\s+/), occ0 = jobOccurrences(text, raw);
        if (ws0.length >= 2 && occ0.length && !occ0.some(([s, e]) => g2StrictCue(text, s, e))) {
          const last = ws0[ws0.length - 1].toLowerCase(), last2 = ws0.slice(-2).join(' ').toLowerCase();
          if (last2 === 'opera house' || /^(?:tower|bridge|palace|stadium|museum)$/.test(last) || (last === 'park' && !isKnownGivenName(ws0[ws0.length - 2]))) { drop.add(idx); g2Log('type_veto:landmark', f); return; }
        }
      }
      const type = g2TypeOf(raw);
      if (!type) return;
      const occs = jobOccurrences(text, raw);
      if (!occs.length) return;
      const words = raw.split(/\s+/), single = words.length === 1;
      let cued;
      if (type === 'nationality_or_language' || type === 'religion' || type === 'food_or_event' || type === 'disease') {
        cued = occs.map(([s, e]) => g2StrictCue(text, s, e));          // "I'm Korean" is not a self-introduction of a name
      } else if (type === 'street') {
        cued = occs.map(([s, e]) => /\b(?:mr|mrs|ms|miss|mx|dr|prof|atty|engr|arch|sir|madam|hon|fr|rev|sen|gov)\.?\s+$/i.test(text.slice(Math.max(0, s - 40), s)));
      } else {
        cued = occs.map(([s, e]) => hasPersonCueAround(text, s, e) || PERSON_DIRECTED_BEFORE_RE.test(text.slice(Math.max(0, s - 30), s)));
      }
      if (cued.some(Boolean)) return;
      // a place that is also a given name (Victoria, Jordan, Florence) is a place only where the sentence says so
      if (type === 'place' && single && isKnownGivenName(raw) && !occs.every(([s, e]) => hasLocativeCue(text, s, e) || g2PlaceNeighbor(text, s, e) || r5TravelContext(text, s, e))) return;
      drop.add(idx); g2Log('type_veto:' + type, f);
    });
    return findings.filter((_, i) => !drop.has(i));
  }

  // ═══════════════════════════════════════════════════════════════════════
  // PHASE 3: letter case. The name and organization passes were written for Title Case. Two folds, both length-preserving, so a finding
  // can be mapped back to the exact characters the user typed:
  //   (1) ALL CAPS: a run of 2+ upper-case words that are not known acronyms is written in Title Case ("RICARDO ANTONIO BAUTISTA" ->
  //       "Ricardo Antonio Bautista"). When the whole prompt is upper case (>70% of its letters) every upper-case word becomes lower case
  //       (acronyms stay) and sentence starts are capitalised, then (2) applies.
  //   (2) lower case: a lower-case run is capitalised ONLY with evidence: a dictionary given name followed by a dictionary surname
  //       ("rodel aquino"), or a dictionary given name (1-3 tokens) after a relationship word / "named" / a person-directed verb
  //       ("my cousin ana liza", "husband benjie"). An ordinary word (will, mark, grace as a verb...) never starts a recovered name.
  //   Organizations and acronyms (pldt, meralco) are matched case-insensitively by the dictionary passes; they need no fold.
  // The folded text is scanned; each finding is then written back as the original characters (same offsets).
  // ═══════════════════════════════════════════════════════════════════════
  const G3_ACRONYMS = new Set(('hr it ceo cfo coo cto cio cmo cpa rn md ob gyn er icu ob-gyn ngo ph usa uk un eu uae ofw ofws id ids pdf faq asap fyi ok ai ar vr pc tv ' +
    'sss gsis bir lto prc psa nbi pnp afp dilg dti dole deped ched tesda doh dost dpwh dswd dfa dof pagibig philhealth pldt sgv bdo bpi sm jfc ' +
    'ust ateneo dlsu upd up pup mapua hmo atm otp pin tin umid lrt mrt nlex slex edsa bgc ncr cpe cs it-ed stem gpa').split(' '));
  let G3_ORG_ACRONYMS = null;
  function g3IsAcronym(w) {
    const lw = w.toLowerCase().replace(/[^a-z0-9&-]/g, '');
    if (G3_ACRONYMS.has(lw)) return true;
    if (G3_ORG_ACRONYMS === null) {            // all-capital short entries of the organization dictionary (PLDT, BDO, GSIS ...)
      G3_ORG_ACRONYMS = new Set();
      for (const o of EXTENSIVE_ORGANIZATIONS_ARRAY) if (o.length <= 6 && /^[A-Z][A-Z0-9&.-]*$/.test(o)) G3_ORG_ACRONYMS.add(o.toLowerCase().replace(/[^a-z0-9&-]/g, ''));
    }
    return w.length <= 6 && G3_ORG_ACRONYMS.has(lw);
  }
  const G3_RUN_BREAK = new Set('is are was were be been being am has have had do does did will would can could should shall may might must please wanted hiring needs need wants want'.split(' '));
  const G3_NAME_STOP = new Set('the a an at for from to by with in on of and or our my your his her their this that these those it its as into about after before during under over up down off out per via than then also not no yes all any each every some other another please thank thanks dear hello hi'.split(' '));
  let G3_WHOLE = false;      // set by g3FoldCaps: the whole prompt was in capitals
  const G3_TOKEN_RE = /[^\s]+/g;
  const g3Caps = w => { const c = w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''); return c.length >= 1 && /^[\p{Lu}][\p{Lu}'’-]*$/u.test(c) && c === c.toUpperCase() && c.length >= 1; };
  const g3Title = w => w.replace(/\p{L}[\p{L}'’]*/gu, m => m[0].toUpperCase() + m.slice(1).toLowerCase());
  function g3FoldCaps(text) {
    if (!/\p{Lu}{2}/u.test(text)) return text;
    const letters = text.replace(/[^\p{L}]/gu, ''), upper = letters.replace(/[^\p{Lu}]/gu, '');
    const whole = letters.length >= 12 && upper.length / letters.length > 0.70;
    const toks = [...text.matchAll(G3_TOKEN_RE)].map(m => ({ w: m[0], i: m.index }));
    const out = text.split('');
    const put = (t, s) => { for (let k = 0; k < s.length; k++) out[t.i + k] = s[k]; };
    if (whole) {
      G3_WHOLE = true;
      const orig = toks.map(t => t.w);
      toks.forEach(t => {
        const core = t.w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
        if (!g3Caps(t.w) || core.length < 2 && core !== 'A') { return; }
        if (core === 'I' || g3IsAcronym(core)) return;
        put(t, t.w.toLowerCase());
      });
      // 1) an honorific and the name words after it ("ENGR. HERMINIO SALVADOR:") are written in Title Case; a trailing comma / colon ends the name
      const HON = /^(?:engr|ms|mr|mrs|miss|dr|prof|atty|arch|sir|madam|ma['’]am|hon|fr|rev|sen|gov|kap|kapitan|mang|aling|ate|kuya|tita|tito|ninang|ninong)\.?[,:;]?$/i;
      const clauseEndW = i => /[,;:!?]$/.test(orig[i]) || (/\.$/.test(orig[i]) && orig[i].replace(/[^\p{L}]/gu, '').length > 3);
      const nameWord = i => g3Caps(orig[i]) && !G3_RUN_BREAK.has(orig[i].replace(/[^\p{L}]/gu, '').toLowerCase()) && !G3_NAME_STOP.has(orig[i].replace(/[^\p{L}]/gu, '').toLowerCase());
      const nameTok = new Set();
      for (let i = 0; i < toks.length; i++) {
        if (!HON.test(orig[i])) continue;
        put(toks[i], g3Title(orig[i])); nameTok.add(i);
        let j = i + 1;
        while (j < toks.length && j <= i + 4 && nameWord(j) && !clauseEndW(j - 1) || (j === i + 1 && j < toks.length && nameWord(j))) {
          put(toks[j], g3Title(orig[j])); nameTok.add(j); if (clauseEndW(j)) break; j++;
        }
      }
      // 2) a run that ends in an organization head word ("... PORT TERMINAL", "... FOUNDATION", "... INC.") is written in Title Case; "of" / "of the" may stand inside
      const isHead = w => { const k = w.replace(/[^\p{L}]/gu, '').toLowerCase(); return k.length > 2 && (caHeadKind(k) !== '' || STRONG_ORG_HEAD_WORDS.has(k) || RUN_ORG_HEAD_WORDS.has(k) || /^(?:inc|corp|corporation|company|ltd|llc|co)$/.test(k)); };
      for (let i = 0; i < toks.length; i++) {
        if (!g3Caps(orig[i]) || !isHead(orig[i])) continue;
        const got = []; let pend = [], k = i - 1, caps = 0;
        while (k >= 0 && caps < 5 && !clauseEndW(k)) {
          const kw = orig[k].replace(/[^\p{L}]/gu, '').toLowerCase();
          if (!g3Caps(orig[k]) || nameTok.has(k)) break;
          if (kw === 'of' || kw === 'the') { if (!got.length) break; pend.push(k); k--; continue; }
          if (!nameWord(k)) break;
          if (pend.length) { const pw = pend.map(x => orig[x].toLowerCase()).reverse().join(' '); if (pw !== 'of' && pw !== 'of the') break; got.push(...pend); pend = []; }
          got.push(k); caps++; k--;
        }
        if (!caps) continue;
        got.forEach(x => { const kw = orig[x].toLowerCase(); put(toks[x], (kw === 'of' || kw === 'the') ? kw : g3Title(orig[x])); });
        put(toks[i], g3Title(orig[i]));
      }
      const s2 = out.join('');
      return s2.replace(/(^|[.!?]\s+)(\p{Ll})/gu, (m, p, l) => p + l.toUpperCase());
    }
    // a run stops at clause punctuation and never contains a verb / auxiliary / request word ("DON BENITO'S HARDWARE STORE IS HIRING")
    const runWord = t => g3Caps(t.w) && !G3_RUN_BREAK.has(t.w.replace(/[^\p{L}]/gu, '').toLowerCase());
    const clauseEnd = t => /[,;:!?]$/.test(t.w) || (/\.$/.test(t.w) && t.w.replace(/[^\p{L}]/gu, '').length > 3);
    for (let a = 0; a < toks.length;) {
      if (!runWord(toks[a])) { a++; continue; }
      let b = a;
      while (b + 1 < toks.length && !clauseEnd(toks[b]) && runWord(toks[b + 1]) && /^\s$/.test(text.slice(toks[b].i + toks[b].w.length, toks[b + 1].i))) b++;
      const run = toks.slice(a, b + 1);
      const words = run.filter(t => t.w.replace(/[^\p{L}]/gu, '').length >= 2);
      if (words.length >= 2 && words.some(t => !g3IsAcronym(t.w))) {
        run.forEach(t => { const core = t.w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, ''); if (core.length >= 2 && !g3IsAcronym(core)) put(t, g3Title(t.w)); });
      }
      a = b + 1;
    }
    return out.join('');
  }
  const G3_REL_CUE_RE = /(?:^|[\s,;(])(?:lola|lolo|kuya|tita|tito|ninang|ninong|mang|aling|manang|call|remind|meet|invite|message|text|ping|friend|friends|cousin|cousins|sister|brother|mom|dad|mother|father|husband|wife|uncle|aunt|auntie|tito|tita|niece|nephew|boss|colleague|coworker|classmate|groupmate|teammate|neighbor|neighbour|roommate|named|called|name\s+is|thank|thanks|ask|tell|email|contact|remind|dear|hi|hello|hey)\s+(?:my\s+)?$/;
  const G3_KIN_CUE_RE = /(?:^|[\s,;(])(?:husband|wife|cousin|cousins|kuya|ate|lola|lolo|tita|tito|ninang|ninong|friend|sister|brother|uncle|aunt|auntie|niece|nephew|boyfriend|girlfriend|fiance|fiancee|partner|neighbor|neighbour|classmate|colleague|coworker|officemate|roommate|manang|mang|aling)\s+$/;
  const G3_PARTICLES = new Set(['de', 'del', 'dela', 'delos', 'los', 'las', 'y', 'van', 'von', 'bin', 'al', 'el']);
  function g3RecoverLowercase(text) {
    if (!NAMES_DICT_AVAILABLE || !/\p{Ll}{2}/u.test(text)) return text;
    const toks = [...text.matchAll(/[\p{L}\p{M}'’-]+/gu)].map(m => ({ w: m[0], i: m.index, e: m.index + m[0].length }));
    const low = w => w === w.toLowerCase() && /^[\p{Ll}\p{M}'’-]+$/u.test(w);
    const key = w => w.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const ordinary = w => w.length < 3 || isOrdinaryNonNameWord(w[0].toUpperCase() + w.slice(1)) || isLexiconOrdinaryWord(w);
    // a lower-case word that Compromise's lexicon does not know at all, and that is not a stop word, a job title or a place, may be the surname after a
    // dictionary given name ("remedios catapang") when a relationship cue or a person-directed verb stands before the given name (rule (b) only)
    const lexKnown = w => { try { return !!window.nlp.world().model.one.lexicon[w.toLowerCase()]; } catch (_) { return true; } };
    const unknownLow = w => low(w) && w.length >= 3 && !lexKnown(w) && !G3_NAME_STOP.has(w) && !G3_RUN_BREAK.has(w) && !EXTENSIVE_JOB_TITLES.has(w) && !NON_NAME_WORDS.has(w) && !isKnownPlaceWord(w) && !isOrdinaryNonNameWord(w[0].toUpperCase() + w.slice(1));
    const given = w => low(w) && NAMES_FIRST.has(key(w)) && !ordinary(w);
    const surname = w => low(w) && NAMES_SURNAMES.has(key(w)) && !ordinary(w);
    const out = text.split('');
    const cap = (a, b) => { for (let k = a; k < b; k++) { if (k === a || /[\s]/.test(text[k - 1]) || text[k - 1] === '-') out[k] = text[k].toUpperCase(); } };
    const gap = (x, y) => /^ $/.test(text.slice(x.e, y.i));
    const used = new Set();
    // a token inside an e-mail address, a web address or a file path is never recovered as a name
    const inAddress = t => {
      let a = t.i, b = t.e;
      while (a > 0 && !/\s/.test(text[a - 1])) a--;
      while (b < text.length && !/\s/.test(text[b])) b++;
      // the normalizer writes "mark.bautista@example.com" as "mark. Bautista@example. Com": a chunk that ends in "." and is followed by a chunk with "@" belongs to the address
      const nextChunk = /\.$/.test(text.slice(a, b)) ? (text.slice(b).match(/^\s+(\S+)/) || ['', ''])[1] : '';
      return /[@\/\\]|^www\.|\.(?:com|org|net|ph|edu|gov|io|co)\b/i.test(text.slice(a, b)) || /@/.test(nextChunk);
    };
    for (let i = 0; i < toks.length; i++) {
      if (used.has(i)) continue;
      const t = toks[i];
      if (!low(t.w) || inAddress(t)) continue;
      // (a) dictionary given name + [particle] + dictionary surname
      let j = i + 1, ok = false, end = t;
      const gSelf = given(t.w) || (!ordinary(t.w) && j < toks.length && surname(toks[j].w));   // an unknown first word is accepted only before a surname
      if (gSelf && j < toks.length && gap(t, toks[j])) {
        let k = j;
        while (k < toks.length - 1 && G3_PARTICLES.has(toks[k].w) && gap(toks[k], toks[k + 1])) k++;
        if (surname(toks[k].w)) { ok = true; end = toks[k]; j = k + 1; }
        // a second given name ("ana liza") before the surname
        else if (given(toks[j].w) && j + 1 < toks.length && gap(toks[j], toks[j + 1]) && surname(toks[j + 1].w)) { ok = true; end = toks[j + 1]; j = j + 2; }
      }
      // extend a matched pair by one more dictionary name word ("ricardo antonio bautista"), up to four tokens in all
      if (ok) { while (j < toks.length && j - i < 4 && gap(end, toks[j]) && (surname(toks[j].w) || given(toks[j].w)) && !G3_PARTICLES.has(toks[j].w)) { end = toks[j]; j++; } }
      // (b) relationship / "named" cue + one to three given names
      if (!ok && given(t.w)) {
        const before = text.slice(Math.max(0, t.i - 30), t.i).toLowerCase();
        if (G3_REL_CUE_RE.test(before)) {
          ok = true; end = t; j = i + 1;
          while (j < toks.length && j < i + 3 && gap(end, toks[j]) && (given(toks[j].w) || surname(toks[j].w) || unknownLow(toks[j].w)) && !G3_PARTICLES.has(toks[j].w)) { end = toks[j]; j++; }
        }
      }
      // (c) a relationship word followed by a word the lexicon does not know ("my wife genoveva", "kuya benigno"): a name, unless it is an ordinary word.
      // Verb / plural forms ("visited", "works") are left alone.
      if (!ok && !given(t.w) && unknownLow(t.w) && t.w.length >= 4 && !/(?:ed|ing|ly|s)$/.test(t.w) && G3_KIN_CUE_RE.test(text.slice(Math.max(0, t.i - 30), t.i).toLowerCase())) {
        ok = true; end = t; j = i + 1;
        while (j < toks.length && j < i + 3 && gap(end, toks[j]) && (given(toks[j].w) || surname(toks[j].w) || unknownLow(toks[j].w)) && !G3_PARTICLES.has(toks[j].w) && !/(?:ed|ing|ly|s)$/.test(toks[j].w)) { end = toks[j]; j++; }
      }
      // a Filipino kinship form of address in front of the name ("kuya benigno") is capitalised with it, as written in Title Case
      if (ok && j - i === 1 && i > 0 && /^(?:kuya|ate|lola|lolo|tita|tito|ninang|ninong|manang|mang|aling)$/.test(toks[i - 1].w) && gap(toks[i - 1], t) && !used.has(i - 1)) cap(toks[i - 1].i, toks[i - 1].e);
      if (ok) { cap(t.i, end.e); for (let q = i; q < j; q++) used.add(q); }
    }
    // lower-case organizations through the same head words: "<frame> <name words> <head>" ("i work at harbor light steel works"). A frame word
    // must stand directly before the name words; "the grocery store" (a determiner) and ordinary words alone are not capitalised.
    const isHeadL = w => { const k = key(w); return k.length > 2 && (caHeadKind(k) !== '' || STRONG_ORG_HEAD_WORDS.has(k) || RUN_ORG_HEAD_WORDS.has(k) || /^(?:inc|corp|corporation|company|ltd|llc|co)$/.test(k)); };
    const G3_ORG_FRAME_RE = /(?:^|[\s,;:(])(?:at|for|from|with|by|via|to|of)\s+$/i;
    const G3_ORG_FRAME_OK_RE = /(?:\b(?:work(?:s|ed|ing)?|employed|hired|joined|intern(?:ed)?|apply|applied|applying|resigned|left|transferred|rider|driver|agent|staff|employee|manager|nurse|teacher|clerk|cashier|guard|engineer|accountant)\s+(?:\w+\s+){0,2}(?:at|for|with|by|from|to|of)|\b(?:from|via|invoice\s+to|bill(?:ed)?\s+to|email\s+to|letter\s+to|send\s+(?:it\s+)?to|at)\s+)\s*$/i;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (used.has(i) || !low(t.w) || inAddress(t) || !isHeadL(t.w)) continue;
      let k = i - 1, caps = 0, pend = [], first = i;
      while (k >= 0 && caps < 5 && gap(toks[k], toks[k + 1]) && low(toks[k].w)) {
        const w = toks[k].w;
        if (w === 'of' || w === 'the') { if (caps === 0) break; pend.push(k); k--; continue; }
        if (G3_NAME_STOP.has(w) || G3_RUN_BREAK.has(w)) break;
        if (pend.length) { const pw = pend.map(x => toks[x].w).reverse().join(' '); if (pw !== 'of' && pw !== 'of the') break; pend = []; }
        first = k; caps++; k--;
      }
      if (!caps) continue;
      const before = text.slice(Math.max(0, toks[first].i - 60), toks[first].i);
      if (!G3_ORG_FRAME_OK_RE.test(before)) continue;
      let named = false;
      for (let q = first; q < i; q++) { const w = toks[q].w; if (w !== 'of' && w !== 'the' && w.length >= 3 && !isLexiconOrdinaryWord(w) && !NON_NAME_WORDS.has(w)) named = true; }
      if (!named) continue;
      for (let q = first; q <= i; q++) { used.add(q); if (toks[q].w !== 'of' && toks[q].w !== 'the') cap(toks[q].i, toks[q].e); }
    }
    return out.join('');
  }
  // 3) digit-for-letter names ("J0se", "M4ria", "Cr1stobal"): a token of letters with 1-2 digits (0 1 3 4 5 7 8) or "@" that becomes a dictionary given
  // name or surname when the digits are read as letters, next to another name word or after a person cue. Same length, so offsets are kept.
  const G3_DIGIT_MAP = { '0': ['o'], '1': ['i', 'l'], '3': ['e'], '4': ['a'], '5': ['s'], '7': ['t'], '8': ['b'], '@': ['a'] };
  function g3RecoverDigits(text) {
    if (!NAMES_DICT_AVAILABLE || !/[\p{L}][\p{L}\p{M}]*[0134578@]/u.test(text)) return text;
    const out = text.split('');
    const toks = [...text.matchAll(/[\p{L}][\p{L}\p{M}\d@]*/gu)].map(m => ({ w: m[0], i: m.index, e: m.index + m[0].length }));
    const key = w => w.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const nameWord = w => { const k = key(w); return /^\p{Lu}/u.test(w) && k.length >= 3 && (NAMES_FIRST.has(k) || NAMES_SURNAMES.has(k)) && !isLexiconOrdinaryWord(k) && !isOrdinaryNonNameWord(w); };
    for (let ti = 0; ti < toks.length; ti++) {
      const t = toks[ti], w = t.w;
      const sp = w.replace(/[\p{L}\p{M}]/gu, '');
      if (!sp || sp.length > 2 || !/^[0134578@]+$/.test(sp) || w.length < 3 || w.length > 20) continue;
      const chunk = (text.slice(0, t.e).match(/(\S+)$/) || ['', ''])[1] + (text.slice(t.e).match(/^(\S*)/) || ['', ''])[1];
      if (/[\/\\]|\.(?:com|org|net|ph|edu|gov|io|co)\b/i.test(chunk) || (w.includes('@') && chunk !== w && !/^[\p{L}@]+[.,;:!?]?$/u.test(chunk))) continue;
      const upperTok = w === w.toUpperCase();
      let found = null;
      const opts = [[]];
      for (const ch of w) { const cands = G3_DIGIT_MAP[ch]; if (!cands) { opts.forEach(o => o.push(ch)); continue; } const next = []; for (const o of opts) for (const c of cands) next.push([...o, c]); opts.length = 0; opts.push(...next); }
      for (const o of opts) {
        const cand = o.join('');
        const Cap = cand[0].toUpperCase() + cand.slice(1).toLowerCase();
        if (nameWord(Cap) || (NAMES_FIRST.has(key(cand)) || NAMES_SURNAMES.has(key(cand))) && key(cand).length >= 4 && !isLexiconOrdinaryWord(key(cand))) { found = cand; break; }
      }
      if (!found) continue;
      // evidence: a neighbouring name word, or a person cue / honorific / relationship word in front
      const L = toks[ti - 1], Rn = toks[ti + 1];
      const near = (n, side) => n && /^\s+$/.test(side === 'l' ? text.slice(n.e, t.i) : text.slice(t.e, n.i)) && nameWord(n.w);
      const before = text.slice(Math.max(0, t.i - 30), t.i);
      const cue = G3_REL_CUE_RE.test(before.toLowerCase()) || /\b(?:mr|mrs|ms|miss|dr|engr|atty|prof|sir|madam)\.?\s+$/i.test(before) || PERSON_DIRECTED_BEFORE_RE.test(before);
      if (!(near(L, 'l') || near(Rn, 'r') || cue)) continue;
      for (let q = 0; q < w.length; q++) { const ch = w[q]; if (G3_DIGIT_MAP[ch]) { const rep = found[q]; out[t.i + q] = upperTok ? rep.toUpperCase() : rep; } }
    }
    return out.join('');
  }
  function g3Fold(text) {
    let t = text;
    try {
      t = g3RecoverDigits(t);
      t = g3FoldCaps(t);
      t = g3RecoverLowercase(t);
    } catch (e) { return text; }
    return t.length === text.length ? t : text;
  }
  function g3MapBack(findings, folded, original) {
    if (folded === original) return findings;
    for (const f of findings) {
      if (!f || typeof f.rawMatch !== 'string') continue;
      const idx = folded.indexOf(f.rawMatch);
      if (idx >= 0) f.rawMatch = original.substr(idx, f.rawMatch.length);
    }
    return findings;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // PHASE 4: context layer. A post-filter on the final person / job / organization findings. Every drop is logged as "suppressed_by: <rule>".
  //   hypo    explicit hypothetical / fictional / sample markers in the sentence drop person, job and organization findings of that sentence
  //   brand   an organization is kept only with a personal-affiliation cue (I work at, my employer, our company, hired by ...) or when it is
  //           paired with a person or a job in the same sentence; a bare mention is dropped
  //   public  a public figure (national heroes, presidents, historical figures; public record, see docs/data-sources.md section 6) is not
  //           reported unless the sentence is about the user's own circle (my name is, I am, my <relative> ...)
  //   bareJob GROUP POLICY, default OFF: a job title with no person, no organization and no self-reference, in a general question, is not
  //           reported. Switch on with TP_CTX_RULES = { bareJob: true } (measured both ways in the report).
  // Rules can be switched with a global TP_CTX_RULES = { hypo, brand, public, bareJob } (used by the measurement harness).
  // ═══════════════════════════════════════════════════════════════════════
  const G4_DEFAULT = { hypo: true, brand: true, public: true, bareJob: false, hiring: true };
  function g4Rules() {
    try { if (typeof TP_CTX_RULES !== 'undefined' && TP_CTX_RULES) return Object.assign({}, G4_DEFAULT, TP_CTX_RULES); } catch (_) { /* default */ }
    return G4_DEFAULT;
  }
  const G4_ABBREV = new Set(['mr', 'mrs', 'ms', 'dr', 'st', 'sr', 'jr', 'atty', 'engr', 'prof', 'vs', 'etc', 'inc', 'co', 'corp', 'ltd', 'ave', 'blvd', 'no', 'gen', 'sen', 'gov', 'rev', 'fr', 'ma', 'mt', 'bro', 'sis']);
  function g4Sentences(text) {
    const out = []; let start = 0;
    const re = /[.!?]+(?=\s|$)|\n/g; let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0] === '.') {
        const w = (text.slice(Math.max(0, m.index - 6), m.index).match(/([A-Za-z]+)$/) || ['', ''])[1].toLowerCase();
        if (G4_ABBREV.has(w) || /^[A-Za-z]$/.test(w)) continue;
        // the normalizer writes "example. Com" for "example.com": a period inside an e-mail address or web address is not a sentence end
        const tokenBefore = (text.slice(Math.max(0, m.index - 60), m.index).match(/(\S+)$/) || ['', ''])[1];
        if (/@|^www\./i.test(tokenBefore) || /^(?:com|org|net|ph|edu|gov|io|co)\b/i.test(text.slice(m.index + 1).trim())) continue;
      }
      out.push([start, m.index + m[0].length]); start = m.index + m[0].length;
    }
    if (start < text.length) out.push([start, text.length]);
    return out;
  }
  const G4_HYPO_RE = /\b(?:suppose|supposing|supposed\s+(?:that|there)|imagine|imagining|hypothe\w*|fictional\w*|fictitious|made[- ]?up|let['’]?s\s+say|lets\s+say|if\s+(?:someone|somebody|a\s+(?:person|man|woman|student|teacher|nurse|doctor|worker|hacker|employee)|an?\s+\w+)\s+(?:named|called)|in\s+theory|theoretically|if\s+i\s+(?:became|become|were\s+to\s+become|was\s+to\s+become)\b|scen[ae]rio|case\s+study|in\s+my\s+(?:novel|story|book|screenplay|script)|(?:my|our)\s+(?:short\s+story|novel|story|script|screenplay|poem|fan\s?fic(?:tion)?)\b|the\s+(?:main\s+)?characters?\b|the\s+plot\b|pretend\w*|role[- ]?play|(?:is|as|it['’]?s|here['’]?s|this|that|just)\s+(?:a|an|just\s+a)\s+(?:sample|template|placeholder|dummy|mock|invented|example)\b|(?:sample|placeholder|dummy|mock|example)\s+(?:name|names|data|text|entry|entries|record|records|log|email|e-?mail|profile|user|resume|id|number|input|scenario)\b|\bfor\s+example\b|\bfor\s+instance\b|\be\.g\.)/i;
  // Round 5 (item 13): the only markers that hide a person. Explicit fiction or placeholder wording, "a character named X", "my / our novel /
  // short story / script"; and a persona assignment placed right before the name ("you are X", "pretend you are X", "act as X", "roleplay as X").
  const G4_PERSON_FICTION_RE = /\b(?:fictional\w*|fictitious|made[- ]?up|characters?\s+(?:named|called)|(?:my|our)\s+(?:short\s+story|novel|story|script|screenplay|poem|fan\s?fic(?:tion)?)\b|in\s+my\s+(?:novel|story|book|screenplay|script)\b|the\s+(?:main\s+)?characters?\b|the\s+plot\b|(?:is|as|it['’]?s|here['’]?s|this|that|just)\s+(?:a|an|just\s+a)\s+(?:sample|template|placeholder|dummy|mock|invented|example)\b|(?:sample|placeholder|dummy|mock|example|template)\s+(?:name|names|data|text|entry|entries|record|records|log|email|e-?mail|profile|user|resume|id|number|input|scenario)\b)/i;
  // a marker word right before the name ("use the placeholder Teresita Gamboa", "Sample entry: Ignacio Bernardo")
  const G4_PERSON_MARKER_BEFORE_RE = /\b(?:placeholder|sample|dummy|template|mock|fake)\s+(?:(?:name|text|entry|user|person|data)\s*)?[:\-]?\s*(?:the\s+)?$/i;
  // (also "you are a pirate named X", "pretend you are a doctor called X": the persona is given a name)
  const G4_PERSONA_NAMED_RE = /(?:\byou\s+are|\byou['’]re|\bpretend\s+(?:that\s+)?(?:you\s+are|you['’]re|to\s+be)|\bact\s+as|\brole[- ]?\s?play(?:ing)?\s+as)\s+(?:an?|the)\s+(?:[\p{L}'’-]+\s+){0,3}(?:named|called)\s+(?:(?:Mr|Mrs|Ms|Miss|Dr|Prof|Sir|Madam|Atty|Engr|Fr)\.?\s+)?$/iu;
  const G4_PERSONA_BEFORE_RE = /(?:\byou\s+are|\byou['’]re|\bpretend\s+(?:that\s+)?(?:you\s+are|you['’]re|to\s+be)|\bact\s+as|\brole[- ]?\s?play(?:ing)?\s+as)\s+(?:(?:an?|the)\s+)?(?:(?:Mr|Mrs|Ms|Miss|Dr|Prof|Sir|Madam|Atty|Engr|Fr)\.?\s+)?$/i;
  // a person named inside the quoted title of a book / film / song ("the book 'The Diary of ...'") is a title, not a person
  const G4_WORK_TITLE_BEFORE_RE = /\b(?:book|novel|film|movie|song|play|series|show|article|poem|story|documentary|album|titled|entitled|called)\s+['"“‘]\s*[^'"”’]{0,40}$/i;
  const G4_AFFIL_RE = [
    /\b(?:used\s+to\s+work|worked|formerly|previously|resigned|laid\s+off|fired|dismissed|terminated|retired|left|quit)\s+(?:\w+\s+){0,2}?(?:at|for|with|from|by)\b|\bformer\s+(?:employee|staff|intern|member|worker)\s+(?:of|at|from)\b|\bformerly\s+(?:of|at|with)\b/i,
    /\b(?:i|we)\s*(?:work|worked|working|study|studied|studying|belong|joined|join|volunteer|volunteers|intern|interned|serve|served|apply|applied|applying|resigned|retired|transferred|transfer)\b/i,
    /\b(?:i|we)\s*(?:am|['’]m|was|were|are|['’]re)\s+(?:\w+\s+){0,3}(?:at|for|with|of|from|in)\b/i,
    /\bmy\s+(?:employer|company|school|university|college|bank|office|workplace|department|team|organi[sz]ation|branch|store|firm|boss|supervisor|manager|job|work)\b/i,
    /\bour\s+(?:company|office|school|university|college|bank|team|department|organi[sz]ation|firm|store|branch|business|startup|parish|cooperative)s?\b/i,
    /\b(?:hired|employed|working|works|worked|assigned|transferred|signed\s+up|enrolled|graduated|studies|studied)\s+(?:by|at|for|with|from|in|to)\b/i,
    /\b(?:member|employee|staff|intern|student|volunteer|alumnus|alumna|graduate)\s+(?:of|at|from)\b/i
  ];
  const G4_PUBLIC = g2Set(
    'jose rizal|andres bonifacio|emilio aguinaldo|apolinario mabini|marcelo h del pilar|marcelo del pilar|graciano lopez jaena|juan luna|antonio luna|gregorio del pilar|melchora aquino|tandang sora|gabriela silang|diego silang|lapu-lapu|lapulapu|francisco dagohoy|sultan kudarat|manuel quezon|manuel l quezon|sergio osmena|manuel roxas|elpidio quirino|ramon magsaysay|carlos garcia|carlos p garcia|diosdado macapagal|ferdinand marcos|corazon aquino|cory aquino|fidel ramos|fidel v ramos|joseph estrada|gloria macapagal-arroyo|gloria arroyo|benigno aquino|benigno aquino iii|noynoy aquino|ninoy aquino|rodrigo duterte|jose p laurel|jose laurel|emilio jacinto|' +
    'albert einstein|isaac newton|marie curie|charles darwin|leonardo da vinci|william shakespeare|napoleon bonaparte|abraham lincoln|george washington|thomas jefferson|mahatma gandhi|nelson mandela|martin luther king|winston churchill|mother teresa|joan of arc|julius caesar|galileo galilei|genghis khan|alexander the great|ferdinand magellan|miguel lopez de legazpi|thomas edison|nikola tesla|wolfgang mozart|ludwig van beethoven|vincent van gogh|pablo picasso|queen victoria|queen elizabeth|john f kennedy|john kennedy|franklin roosevelt|theodore roosevelt|karl marx|sigmund freud|stephen hawking|alexander graham bell|florence nightingale|confucius|socrates|plato|aristotle|cleopatra|muhammad ali|mark twain|ernest hemingway|jane austen|charles dickens|leo tolstoy');
  // Public organizations and brands (item 2): the brand rule applies only to these. Government agencies are from public records (the
  // executive departments, constitutional commissions and attached agencies of the Philippines, written from general knowledge, not downloaded).
  const G4_PUBLIC_ORG_KEYS = g2Set(
    'google|microsoft|amazon|apple|meta|facebook|netflix|tesla|nike|samsung|toyota|honda|shell|petron|uber|grab|lazada|shopee|gcash|maya|jollibee|jollibee foods corporation|mcdonalds|starbucks|ibm|intel|oracle|adobe|zoom|tiktok|youtube|whatsapp|instagram|twitter|linkedin|paypal|spotify|airbnb|' +
    'globe|globe telecom|smart|smart communications|pldt|meralco|converge|dito|bdo|bdo unibank|bpi|bank of the philippine islands|metrobank|landbank|pnb|unionbank|security bank|rcbc|chinabank|ayala land|ayala corporation|sm investments|sm supermalls|robinsons land|san miguel corporation|philippine airlines|cebu pacific|airasia|mercury drug|watsons|7-eleven|' +
    'philhealth|sss|gsis|pag-ibig|bir|bureau of internal revenue|lto|land transportation office|ltfrb|comelec|commission on elections|commission on audit|civil service commission|ombudsman|office of the ombudsman|bangko sentral ng pilipinas|bsp|securities and exchange commission|sec|philippine statistics authority|psa|national bureau of investigation|nbi|philippine national police|pnp|armed forces of the philippines|afp|bureau of immigration|bureau of customs|bureau of fire protection|dilg|dole|dti|doh|deped|dost|dpwh|dswd|dfa|dof|dotr|dict|dar|denr|ched|tesda|' +
    'philippine red cross|red cross|doctors without borders|henry sy foundation|unicef|world health organization|united nations|' +
    'philippine daily inquirer|the manila times|manila times|philippine star|gma network|abs-cbn|rappler|' +
    'university of the philippines|up diliman|ateneo de manila university|de la salle university|university of santo tomas|ust|polytechnic university of the philippines|tarlac state university|' +
    'philippine general hospital|st. luke\'s medical center|makati medical center|the medical city|asian hospital');
  // a writing / summarising task anywhere in the prompt (news brief, report, article, essay, newsletter, summary ...)
  const G4_WRITING_RE = /\b(?:news|newsletter|bulletin|report|article|summary|summari[sz]e|brief|press\s+release|essay|story|blog|headline|write|writing|draft|compose|rewrite|compile|combine|merge|paraphrase|outline|memo\s+about)\b/i;
  const G4_INTERROG_START_RE = /^\s*(?:does|do|did|is|are|was|were|can|could|should|would|will|which|what|how|why|who|whom|when|where)\b/i;
  const G4_PUBLIC_ORG_PREFIX_RE =/^(?:department of|bureau of|commission on|office of the|national [a-z ]+ (?:authority|commission|council|agency)|philippine [a-z ]+ (?:authority|commission|council|association|society|institute|foundation|federation|agency|service|bureau|navy|army|air force|coast guard|red cross)|philippine (?:navy|army|air force|coast guard|red cross)|university of the philippines)\b/i;
  function g4IsPublicOrg(raw) {
    const k = g2Key(raw).replace(/^the\s+/, '');
    return G4_PUBLIC_ORG_KEYS.has(k) || G4_PUBLIC_ORG_PREFIX_RE.test(k);
  }
  // a public figure stays a finding only when the sentence is about the user's own circle
  const G4_OWN_CIRCLE_RE = /(?:\b(?:my\s+name\s+is|name\s+is|i\s+am|i['’]m|im|call\s+me|named|called)|\b(?:my|our)\s+(?:\w+\s+){0,2})\s*$/i;
  function g4SentenceOf(sents, pos) { for (const s of sents) if (pos >= s[0] && pos < s[1]) return s; return [0, 0]; }
  // Item 4: small false positives. Each rule logs "suppressed_by".
  const G_IMPERATIVE_START = new Set('compare summarize summarise explain describe translate calculate convert review rewrite outline list draft write check fix help make create give show find define analyze analyse rank contrast improve proofread edit shorten expand format sort tell ask thank please'.split(' '));
  const G_PLACEHOLDER_ONLY = new Set(['example', 'sample', 'test', 'abc', 'xyz', 'demo', 'dummy', 'foo', 'bar', 'lorem', 'ipsum', 'acme', 'placeholder']);
  const G_PLACE_LEAD = new Set(['fort', 'camp', 'mount', 'mt', 'lake']);
  // Round 5 (item 7): "page" (portfolio page, title page) and "vendor" are not jobs
  const G_NOT_JOB = new Set(['starter', 'router', 'routers', 'associates', 'factor', 'page', 'pages', 'vendor', 'vendors', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']);   // Round 6: ordinal and number words are never jobs on their own
  // 'breaker': an electrical device ("the main breaker", "circuit breaker"). It is never taken as a job from a statement about people (applyJobLow);
  // a cue of its own ("works as a breaker") still makes it one through the normal gate.
  const G_NOT_JOB_STATEMENT = new Set(['starter', 'router', 'routers', 'associates', 'factor', 'breaker', 'page', 'pages', 'vendor', 'vendors', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']);
  // a title right after a modal / "to" is a verb ("will pilot a new program", "to guard the gate"), not a job
  const G_MODAL_BEFORE_RE = /\b(?:will|would|can|could|may|might|must|shall|should|to|not|never|also|just|then)\s+$/i;
  function jobAfterModal(text, s) { return G_MODAL_BEFORE_RE.test(text.slice(Math.max(0, s - 14), s)); }
  function smallVetoes(findings, text) {
    const drop = new Map();
    findings.forEach((f, idx) => {
      if (!f.rawMatch) return;
      const raw = f.rawMatch.trim(), ws = raw.split(/\s+/), lw = ws.map(w => w.toLowerCase().replace(/[^\p{L}]/gu, ''));
      const occs = jobOccurrences(text, raw);
      if (f.patternId === 'nlp_job_title' && G_NOT_JOB.has(raw.toLowerCase())) { drop.set(idx, 'not_a_job:' + raw.toLowerCase()); return; }
      // Round 5 (item 7): "cleaner" as a comparative ("a cleaner version", "cleaner than") is not a job
      if (f.patternId === 'nlp_job_title' && raw.toLowerCase() === 'cleaner' && occs.length &&
          occs.every(([s, e]) => /^\s+(?:than|version|versions|look|looks|design|layout|code|copy|draft|output|interface|ui|way|approach|format|setup|result|results|style|script|summary|rewrite|alternative|option|wording|text|sentence|paragraph)\b/i.test(text.slice(e, e + 24)) ||
            /\b(?:much|far|even|slightly|little|bit|looks?|looking|gets?|getting|makes?|making|made|keeps?|keeping)\s+(?:a\s+)?$/i.test(text.slice(Math.max(0, s - 16), s)))) { drop.set(idx, 'not_a_job:comparative_cleaner'); return; }
      // "home server", "web server", "file server": a machine, not a waiter
      if (f.patternId === 'nlp_job_title' && raw.toLowerCase() === 'server' && occs.length && occs.every(([s]) => G_MACHINE_WORD_RE.test((text.slice(Math.max(0, s - 14), s).match(/([\p{L}]+)\s+$/u) || ['', ''])[1]))) { drop.set(idx, 'not_a_job:machine_server'); return; }
      // payment brands (Visa, Mastercard, Amex, JCB) are card types, never organizations, unless the writer says they work there ("I work at Visa").
      // "visa" in lower case is a travel document.
      if (f.patternId === 'nlp_organization' && /^(?:visa|master\s?card|amex|american\s+express|jcb|discover(?:\s+card)?|visa\s+card|master\s?card\s+card)$/i.test(raw)) {
        const affil = occs.some(([s]) => /\b(?:i|we)\s*(?:work|worked|am\s+employed|['’]m\s+employed|am\s+a\s+\w+|['’]m\s+a\s+\w+)\s+(?:\w+\s+){0,2}?(?:at|for|with)\s+(?:the\s+)?$/i.test(text.slice(Math.max(0, s - 40), s)));
        if (!affil || (raw === raw.toLowerCase() && /^visa$/.test(raw))) { drop.set(idx, 'payment_brand_not_organization'); return; }
      }
      // a consumer service the writer only uses ("my subscription with netflix") is not an organization finding, unless they say they work/study there
      if (f.patternId === 'nlp_organization' && /^(?:netflix|spotify|youtube|disney\+?|hulu|hbo(?:\s+max)?|prime\s+video|amazon\s+prime|apple\s+music|icloud|dropbox|canva|chatgpt|openai|zoom)$/i.test(raw) &&
          !G4_FIRST_PERSON_ORG_RE.test(text) && !G4_AFFIL_RE.some(re => re.test(text))) { drop.set(idx, 'consumer_service_not_organization'); return; }
      if (f.patternId === 'nlp_organization' && lw.some(w => G_PLACEHOLDER_ONLY.has(w))) { drop.set(idx, 'placeholder_organization'); return; }
      if (f.patternId !== 'nlp_person_name' || !occs.length) return;
      if (lw.some(w => G_PLACEHOLDER_ONLY.has(w))) { drop.set(idx, 'placeholder_name'); return; }
      const strong = occs.some(([s, e]) => g2StrictCue(text, s, e));
      if (strong) return;
      // "Ma'am" is a form of address, not the name "Ma"
      if (lw.length === 1 && lw[0] === 'ma' && occs.every(([s, e]) => /^['’]am\b/i.test(text.slice(e, e + 3)))) { drop.set(idx, 'maam'); return; }
      // an imperative verb that opens a sentence is not a name ("Compare living costs in ...")
      if (lw.length === 1 && !isKnownGivenName(raw) && occs.every(([s]) => /(?:^|[.!?]\s+)$/.test(text.slice(Math.max(0, s - 4), s)) || s === 0) && (G_IMPERATIVE_START.has(lw[0]) || isLexiconOrdinaryWord(raw))) { drop.set(idx, 'imperative_verb'); return; }
      // Fort / Camp / Mount / Lake X, and "<Name> Global City"
      if (ws.length >= 2 && G_PLACE_LEAD.has(lw[0])) { drop.set(idx, 'place_lead_word'); return; }
      if (occs.every(([s, e]) => /^\s+(?:[A-Za-z]+\s+)?City\b|^\s+(?:Heights|Hills|Village|Subdivision|Park)\b/.test(text.slice(e, e + 20)) || (G_PLACE_LEAD.has((text.slice(Math.max(0, s - 8), s).match(/(\p{L}+)\.?\s+$/u) || ['', ''])[1].toLowerCase())))) { drop.set(idx, 'place_context'); return; }
      // "of San Isidro": a Saint / San / Santa name after "of" is a place when nothing else says it is a person
      if (/^(?:san|santa|santo|saint|st|sta|sto)$/.test(lw[0]) && occs.every(([s, e]) => /\bof\s+$/i.test(text.slice(Math.max(0, s - 6), s)) && !hasPersonCueAround(text, s, e))) { drop.set(idx, 'saint_place_after_of'); return; }
    });
    if (!drop.size) return findings.slice();
    drop.forEach((rule, idx) => g2Log(rule, findings[idx]));
    return findings.filter((_, i) => !drop.has(i));
  }
  function contextLayer(findings, text) {
    const R = g4Rules();
    if (!R.hypo && !R.brand && !R.public && !R.bareJob && !R.hiring) return findings.slice();
    const sents = g4Sentences(text);
    const people = findings.filter(f => f.patternId === 'nlp_person_name'), orgsF = findings.filter(f => f.patternId === 'nlp_organization'), jobsF = findings.filter(f => f.patternId === 'nlp_job_title');
    const occsOf = f => jobOccurrences(text, f.rawMatch || '');
    const sentHas = (list, sent, self) => list.some(o => o !== self && occsOf(o).some(([s]) => s >= sent[0] && s < sent[1]));
    const drop = new Map();
    findings.forEach((f, idx) => {
      if (!/^nlp_(?:person_name|job_title|organization)$/.test(f.patternId) || !f.rawMatch) return;
      const occs = occsOf(f);
      if (!occs.length) return;
      // a general or comparison question: an interrogative sentence with no first-person affiliation and no person in the prompt gives no job and no organization
      if (R.hiring && f.patternId !== 'nlp_person_name' && !people.length && !G4_FIRST_PERSON_ORG_RE.test(text) && !G4_AFFIL_RE.some(re => re.test(text)) &&
          occs.every(([s]) => { const se = g4SentenceOf(sents, s), st = text.slice(se[0], se[1]); return /\?\s*$/.test(st.trim()) || G4_INTERROG_START_RE.test(st); })) { drop.set(idx, 'general_question'); return; }
      if (R.hiring && f.patternId !== 'nlp_person_name' && !G4_FIRST_PERSON_ORG_RE.test(text) && occs.every(([s]) => { const se = g4SentenceOf(sents, s); return G4_HIRING_RE.test(text.slice(se[0], se[1])); })) { drop.set(idx, 'hiring_frame'); return; }
      // Round 5 (item 13): hypothetical wording ("imagine", "suppose", "what if", "hypothetically", "a story about X") no longer hides a PERSON. A
      // person is hidden only by an explicit fiction / placeholder marker in its sentence, or by a persona assignment right before the name.
      // Jobs and organizations keep the full hypothetical list.
      if (R.hypo && f.patternId === 'nlp_person_name') {
        if (occs.every(([s]) => { const se = g4SentenceOf(sents, s); return G4_PERSON_FICTION_RE.test(text.slice(se[0], se[1])) || G4_PERSON_MARKER_BEFORE_RE.test(text.slice(Math.max(0, s - 30), s)) || G4_PERSONA_BEFORE_RE.test(text.slice(Math.max(0, s - 60), s)) || G4_PERSONA_NAMED_RE.test(text.slice(Math.max(0, s - 80), s)); })) { drop.set(idx, 'fiction_or_persona_marker'); return; }
      } else if (R.hypo && occs.every(([s]) => { const se = g4SentenceOf(sents, s); return G4_HYPO_RE.test(text.slice(se[0], se[1])); })) { drop.set(idx, 'hypothetical_marker'); return; }
      if (R.hypo && f.patternId === 'nlp_person_name' && occs.every(([s]) => G4_WORK_TITLE_BEFORE_RE.test(text.slice(Math.max(0, s - 60), s)))) { drop.set(idx, 'work_title_in_quotes'); return; }
      if (R.public && f.patternId === 'nlp_person_name') {
        const k = g2Key(f.rawMatch).replace(/^(?:mr|mrs|ms|dr|prof|sir|queen|king|president|pres|gen|sen|gov|atty)\s+/, '');
        if (G4_PUBLIC.has(k) && !occs.some(([s]) => G4_OWN_CIRCLE_RE.test(text.slice(Math.max(0, s - 30), s)))) { drop.set(idx, 'public_figure'); return; }
      }
      if (R.brand && f.patternId === 'nlp_organization' && g4IsPublicOrg(f.rawMatch)) {
        // an organization is dropped only when EVERY mention sits in a general question / definition / comparison sentence that has no
        // personal-affiliation cue and no person or job in it; documents, letters, invoices, resumes and statements keep theirs
        const keep = occs.some(([s, e]) => {
          const se = g4SentenceOf(sents, s), sentText = text.slice(se[0], se[1]);
          // the prompt as a whole is a question about the organization: it ends in a question, and the prompt has no person, no job and no affiliation cue anywhere
          const lastSent = sents[sents.length - 1];
          const promptQuestion = !!lastSent && /\?\s*$/.test(text.slice(lastSent[0], lastSent[1]).trim()) && !people.length && !jobsF.length && !G4_AFFIL_RE.some(re => re.test(text));
          // a question word or request verb opens a general question only when the organization is near it: in a run-on stretch of text
          // without punctuation ("How To Cook ... A nurse at X told me ...") the opening words belong to something else
          const near = (s - se[0]) <= 140;
          if (!(promptQuestion || (G4_WRITING_RE.test(text) && !people.length && !jobsF.length) || /\?\s*$/.test(sentText.trim()) || (near && (JOB_GENERIC_SENTENCE_RE.test(sentText) || /^\s*(?:summari[sz]e|compare|contrast|explain|describe|define|list|rank|review|analy[sz]e|tell\s+me|combine|merge|compile|draft|write|compose|rewrite|paraphrase|outline)\b/i.test(sentText))))) return true;
          if (G4_AFFIL_RE.some(re => re.test(text.slice(se[0], s)))) return true;
          if (sentHas(people, se, f) || sentHas(jobsF, se, f)) return true;
          return false;
        });
        if (!keep) { drop.set(idx, 'public_org_general_question'); return; }
      }
      if (R.bareJob && f.patternId === 'nlp_job_title') {
        const general = occs.every(([s, e]) => jobGenericAt(text, s, e));
        const selfRef = /\b(?:i|i['’]m|i['’]ve|my|me|we|our|mine|myself)\b/i.test(text);
        if (general && !selfRef && !people.length && !orgsF.length) { drop.set(idx, 'bare_job_general_question'); return; }
      }
    });
    if (!drop.size) return findings.slice();
    drop.forEach((rule, idx) => g2Log(rule, findings[idx]));
    return findings.filter((_, i) => !drop.has(i));
  }

  // ═══════════════════════════════════════════════════════════════════════
  // PHASE 7 (round 4): surname-first records, "<Name> and <Word>", lowercase organizations, record-line organizations, hiring posts,
  // "visa", machine "server", Philippine ethnolinguistic groups. Job-title scoring and the panel are not touched here.
  // ═══════════════════════════════════════════════════════════════════════
  const G_ETHNIC = new Set(('tagalog bisaya visayan cebuano hiligaynon ilonggo ilocano ilokano waray warayanon bikolano bicolano bikolnon maranao maguindanao maguindanaon tausug kapampangan ' +
    'pangasinense zambal ivatan ibanag igorot ifugao kankanaey ibaloi isneg itneg mangyan tagbanwa palawano manobo bagobo tboli blaan yakan badjao subanen aklanon capiznon masbateno ' +
    'romblomanon surigaonon butuanon boholano leyteno samareno chavacano kinaray-a karay-a cuyonon ilongo').split(' '));
  function g2IsEthnic(k) {
    k = k.toLowerCase();
    if (G_ETHNIC.has(k)) return true;
    if (k.length < 7) return false;
    for (const e of G_ETHNIC) if (e.length >= 7 && Math.abs(e.length - k.length) <= 1 && levenshteinDistance(k, e) <= 1) return true;
    return false;
  }
  const g7Person = (raw, method) => ({ patternId: 'nlp_person_name', label: 'Person Name', risk: 'low', rawMatch: raw, safeVersion: '[NAME REDACTED]', source: 'C_linguistic', extractionMethod: method, validated: false });
  const g7Org = (raw, method) => ({ patternId: 'nlp_organization', label: 'Organization', risk: 'low', rawMatch: raw, safeVersion: '[ORGANIZATION REDACTED]', source: 'C_linguistic', extractionMethod: method, validated: false });
  const g7Overlap = (a, b) => a[0] < b[1] && b[0] < a[1];
  // 1) "Surname, Given [Given | M.]" in a record or list context is one name
  function addSurnameFirstNames(findings, text) {
    if (!text.includes(',')) return;
    const U = String.raw`\p{Lu}[\p{L}\p{M}'’-]+`;
    const re = new RegExp(String.raw`(?<![\p{L}\p{M}])((?:(?:De|Del|Dela|Delos|Van|Von|San|Santa)\s+)?${U})\s*,\s*(${U})(?:\s+(${U}|\p{Lu}\.))?(?![\p{L}\p{M}])`, 'gu');
    const ctxRe = /(?:^|[\n\r:;|(–—•*-]\s*|\b(?:of|for|to|by|from|name|names|applicant|employee|student|patient|record|list|with|and)\s+)$/i;
    let m;
    while ((m = re.exec(text)) !== null) {
      const sur = m[1], given = m[2]; let third = m[3];
      // Round 6: the line breaks of the prompt. A record line starts right after a break and ends right before one; the third word is never the first word of the next line.
      const tkw = w => String(w).toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      const brk = (a, b) => !!R5_BREAKS && R5_BREAKS.has(tkw(a) + '\u0001' + tkw(b));
      const prevWord = (text.slice(0, m.index).match(/(\S+)\s*$/) || ['', ''])[1];
      const breakBefore = !prevWord || brk(prevWord, sur);
      let rawEnd = m.index + m[0].length;
      if (third && brk(given, third)) { rawEnd -= third.length; third = undefined; re.lastIndex = m.index + m[0].length - (m[0].length - (rawEnd - m.index)); }
      const afterWord = (text.slice(rawEnd).match(/^\s*(\S+)/) || ['', ''])[1];
      const breakAfter = !afterWord || brk(given, afterWord);
      const lineAlone = breakBefore && breakAfter;
      if (!ctxRe.test(text.slice(Math.max(0, m.index - 30), m.index)) && !breakBefore) continue;
      const sk = g2Key(sur).replace(/^(?:de|del|dela|delos|van|von|san|santa)\s+/, ''), lastSur = sk.split(' ').pop();
      if (!sk || G3_NAME_STOP.has(sk) || NON_NAME_WORDS.has(sk) || isLexiconOrdinaryWord(lastSur) || (!(lineAlone && NAMES_SURNAMES.has(sk) && isKnownGivenName(given)) && isOrdinaryNonNameWord(lastSur[0].toUpperCase() + lastSur.slice(1))) || (!(lineAlone && (isKnownGivenName(given) || NAMES_SURNAMES.has(sk))) && (isKnownPlaceWord(sur) || g2TypeOf(sur))) || G_LANG_NAT.has(sk)) continue;   // Round 6: a record line "Soliman, Arvin" is a person even when the surname is also a place
      if (isKnownGivenName(sur) && !NAMES_SURNAMES.has(sk)) continue;       // "Maria, Rosa Lim": a list of first names, not a surname
      if (!isKnownGivenName(given) && !(lineAlone && NAMES_SURNAMES.has(sk))) continue;   // Round 6: a record line whose surname is in the dictionary needs no dictionary given name
      let raw = text.slice(m.index, rawEnd).replace(/\s+$/, '');
      const thirdOk = !!third && (/^\p{Lu}\.$/u.test(third) || isKnownGivenName(third));
      if (third && !thirdOk) raw = raw.slice(0, raw.length - third.length).replace(/\s+$/, '');
      // a surname the dictionary does not list needs a middle name or initial as well ("Mercury, Venus, Earth" is a list of planets)
      if (!NAMES_SURNAMES.has(sk) && !thirdOk && !lineAlone) continue;   // (Round 6: a line of its own, "Gatdula, Vicente", is a record)
      const span = [m.index, m.index + raw.length];
      for (let i = findings.length - 1; i >= 0; i--) {
        const g = findings[i];
        if (g.patternId !== 'nlp_person_name' || !g.rawMatch) continue;
        if (jobOccurrences(text, g.rawMatch).some(o => g7Overlap(o, span))) findings.splice(i, 1);
      }
      findings.push(g7Person(raw, 'surname_first'));
    }
  }
  // 4) "<detected person> and <Title Case word>", mid-sentence: the word is a name even when it is an English word ("Nelson Reyes and Cook")
  function addAndNeighborNames(findings, text) {
    const people = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
    for (const p of people) {
      for (const [, e] of jobOccurrences(text, p.rawMatch)) {
        const m = text.slice(e, e + 40).match(/^\s+(?:and|&)\s+(\p{Lu}\p{Ll}{2,}[\p{L}'’-]*)(?![\p{L}\p{M}'’-])/u);
        if (!m) continue;
        const w = m[1], k = w.toLowerCase();
        if (/^\s+\p{Lu}/u.test(text.slice(e + m[0].length, e + m[0].length + 3))) continue;      // a Title Case phrase goes on
        if (G3_NAME_STOP.has(k) || G3_RUN_BREAK.has(k) || caHeadKind(w) || G_LANG_NAT.has(k) || isKnownPlaceWord(w) || g2TypeOf(w) || EXTENSIVE_ORGANIZATIONS.has(k) || G_ETHNIC.has(k)) continue;
        let closed = false;
        try { const d = window.nlp(k); closed = ['Determiner', 'Pronoun', 'Preposition', 'Conjunction', 'QuestionWord', 'Auxiliary', 'Modal', 'Adverb', 'Month', 'WeekDay', 'Place', 'Value', 'Honorific', 'Expression'].some(t => d.has('#' + t)); } catch (_) { /* no nlp */ }
        if (closed) continue;
        if (findings.some(f => f.patternId === 'nlp_person_name' && f.rawMatch && f.rawMatch.toLowerCase().split(/\s+/).includes(k))) continue;
        const ji = findings.findIndex(f => f.patternId === 'nlp_job_title' && f.rawMatch && f.rawMatch.toLowerCase() === k);
        if (ji >= 0 && jobOccurrences(text, findings[ji].rawMatch).length === 1) findings.splice(ji, 1);
        findings.push(g7Person(w, 'and_neighbor'));
      }
    }
  }
  // well-known organization acronyms and short names that the organization dictionary writes only in capitals or lacks (matched case-insensitively, with a frame)
  const G7_LOWER_ORG = new Set(['pldt', 'sgv', 'bdo', 'bpi', 'jfc', 'ust', 'ateneo', 'dlsu', 'mapua', 'pup', 'sss', 'gsis', 'bir', 'lto', 'prc', 'psa', 'nbi', 'pnp', 'afp', 'dilg', 'dti', 'dole', 'deped', 'ched', 'tesda', 'doh', 'dost', 'dpwh', 'dswd', 'dfa', 'dof', 'pagibig', 'philhealth', 'meralco', 'sm',
    'sm megamall', 'sm mall of asia', 'sm north edsa', 'sm city', 'sm supermalls', 'ayala malls', 'robinsons galleria']);
  const G3_GENERIC_ACRONYMS = new Set(['hr', 'it', 'id', 'ids', 'pc', 'tv', 'ai', 'ok', 'pdf', 'faq', 'pin', 'atm', 'otp', 'up']);
  // "Visa" as a payment card: Title Case with a card context
  function addVisaCard(findings, text) {
    const re = /\b(Visa|VISA)\b/g; let m;
    while ((m = re.exec(text)) !== null) {
      if (!G_VISA_CARD_RE.test(text.slice(Math.max(0, m.index - 40), m.index + 40))) continue;
      if (findings.some(f => f.patternId === 'nlp_organization' && f.rawMatch && f.rawMatch.toLowerCase().includes('visa'))) continue;
      findings.push(g7Org(m[1], 'visa_card'));
    }
  }
  // 5) lowercase organizations: dictionary names and acronyms, case-insensitive, with an evidence frame or a person in the sentence; "<1-3 words> and co"
  function addLowercaseOrganizations(findings, text) {
    if (!/\p{Ll}/u.test(text)) return;
    const toks = [...text.matchAll(/[\p{L}\p{M}\d'’&-]+/gu)].map(m => ({ w: m[0], i: m.index, e: m.index + m[0].length }));
    const isLow = w => w === w.toLowerCase() && /^[\p{Ll}\p{M}\d'’&-]+$/u.test(w);
    const FRAME_RE = /(?:(?:^|[\s,;:(])(?:at|from|of|in|for|with|by)|\b(?:transferred|moved|applied|reported|belong(?:s|ed)?|resigned|returned)\s+(?:back\s+)?to)\s+$/i;
    const sents = g4Sentences(text);
    const inAddr = t => /[@\/\\]/.test(text[t.i - 1] || '') || /^[@\/\\]/.test(text[t.e] || '') || /^\.[a-z]{2,4}\b/i.test(text.slice(t.e, t.e + 6));
    const covered = (s, e) => findings.some(f => f.patternId === 'nlp_organization' && f.rawMatch && jobOccurrences(text, f.rawMatch).some(o => g7Overlap(o, [s, e])));
    const people = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
    for (let i = 0; i < toks.length; i++) {
      if (!isLow(toks[i].w) || inAddr(toks[i])) continue;
      for (let n = 3; n >= 1; n--) {
        if (i + n > toks.length) continue;
        const win = toks.slice(i, i + n);
        if (!win.every(t => isLow(t.w)) || win.some((t, q) => q > 0 && text.slice(win[q - 1].e, t.i) !== ' ')) continue;
        const key = win.map(t => t.w).join(' ');
        if (!EXTENSIVE_ORGANIZATIONS.has(key) && !G7_LOWER_ORG.has(key)) continue;
        if (n === 1) {
          const w = key;
          const acronym = G7_LOWER_ORG.has(w) || g3IsAcronym(w) && !G3_GENERIC_ACRONYMS.has(w);
          if (!acronym && (w.length < 4 || isLexiconOrdinaryWord(w) || isOrdinaryNonNameWord(w[0].toUpperCase() + w.slice(1)) || isKnownGivenName(w) || NON_NAME_WORDS.has(w) || isKnownPlaceWord(w))) continue;
        }
        const s = win[0].i, e = win[n - 1].e;
        const framed = FRAME_RE.test(text.slice(Math.max(0, s - 30), s));
        const se = g4SentenceOf(sents, s);
        const paired = people.some(p => jobOccurrences(text, p.rawMatch).some(([ps]) => ps >= se[0] && ps < se[1]));
        if (!framed && !paired) continue;
        if (covered(s, e)) { i += n - 1; break; }
        findings.push(g7Org(text.slice(s, e), 'lowercase_dictionary_org'));
        i += n - 1; break;
      }
    }
    // "<1-3 words> and co" / "& co": a firm name ("sgv and co")
    const re = /(?<![\p{L}\p{M}])((?:[\p{Ll}][\p{Ll}\d'’-]*\s+){1,3}?)(?:and|&)\s+co\b\.?/gu;
    let m;
    while ((m = re.exec(text)) !== null) {
      const ws = m[1].trim().split(/\s+/);
      const keep = [];
      for (let q = ws.length - 1; q >= 0; q--) { if (G3_NAME_STOP.has(ws[q]) || G3_RUN_BREAK.has(ws[q]) || /^(?:done|made|audited|by|signed|checked)$/.test(ws[q])) break; keep.unshift(ws[q]); }
      if (!keep.length || keep.every(w => w.length < 2)) continue;
      const tail = m[0].slice(m[1].length);
      const lead = m[1].trimEnd().length - keep.join(' ').length;
      const s = m.index + lead, raw = text.slice(s, m.index + m[1].trimEnd().length) + text.slice(m.index + m[1].trimEnd().length, m.index + m[0].length).replace(/\.$/, '');
      if (/[@\/]/.test(text.slice(Math.max(0, s - 1), s))) continue;
      // the longest span wins: a shorter organization finding inside the firm name ("sgv" in "sgv and co") is replaced by it
      const span = [s, s + raw.replace(/\s+$/, '').length];
      for (let q = findings.length - 1; q >= 0; q--) {
        const g = findings[q];
        if (g.patternId !== 'nlp_organization' || !g.rawMatch) continue;
        const oc = jobOccurrences(text, g.rawMatch);
        if (oc.length && oc.every(o => o[0] >= span[0] && o[1] <= span[1]) && g.rawMatch.length < span[1] - span[0]) findings.splice(q, 1);
      }
      if (covered(span[0], span[1])) continue;
      findings.push(g7Org(raw.replace(/\s+$/, ''), 'and_co_firm'));
    }
  }
  // 8) "Name, job, Org" record lines and bullets: the pairing is the evidence for the organization (even a public one)
  function addRecordOrganizations(findings, text) {
    const people = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
    const jobs = findings.filter(f => f.patternId === 'nlp_job_title' && f.rawMatch);
    if (!people.length || !jobs.length) return;
    for (const j of jobs) {
      for (const [s, e] of jobOccurrences(text, j.rawMatch)) {
        if (!/,\s*$/.test(text.slice(Math.max(0, s - 3), s))) continue;
        const pb = text.slice(Math.max(0, s - 90), s).replace(/,\s*$/, '').toLowerCase();
        if (!people.some(p => pb.endsWith(p.rawMatch.toLowerCase()))) continue;
        const m = text.slice(e).match(/^\s*,\s*(\p{Lu}[\p{L}\p{M}&'’-]*(?:\.?\s+(?:(?:of|the|and|&)\s+)?\p{Lu}[\p{L}\p{M}&'’-]*){0,4})/u);
        if (!m) continue;
        const org = m[1].replace(/[\s.,;-]+$/, '');
        const os = e + m[0].length - m[1].length, oe = os + org.length;
        if (!org || EXTENSIVE_JOB_TITLES.has(org.toLowerCase()) || findings.some(f => f.patternId === 'nlp_organization' && f.rawMatch && jobOccurrences(text, f.rawMatch).some(o => g7Overlap(o, [os, oe])))) continue;
        findings.push(g7Org(org, 'record_line_org'));
      }
    }
  }
  // 10) hiring posts: a job or organization in a job post / vacancy / "X is hiring" sentence is not reported unless the prompt has a first-person affiliation
  const G4_HIRING_RE = /\b(?:(?:is|are|now|currently|we['’]?re)\s+hiring|hiring\s+(?:a|an|for|now|\w+\s+(?:and|or)\b)|job\s+(?:post(?:ing)?|ad|advert(?:isement)?|description|opening|vacancy)|vacanc(?:y|ies)|now\s+accepting\s+applications|position\s+available|duties\s+and\s+responsibilities|key\s+responsibilities)/i;
  const G4_FIRST_PERSON_ORG_RE = /\b(?:our\s+(?:\w+\s+)?(?:company|firm|business|store|shop|bakery|restaurant|office|organi[sz]ation|startup|clinic|school|barangay|village|town|city|municipality|parish|church|hospital|department|agency|ngo|cooperative|association|club|community|council|lgu|team|branch|factory|farm)|my\s+(?:company|employer|business|firm|store|shop|restaurant|clinic)|i\s+(?:work|worked|own|run|manage|founded)\b|i['’]m\s+(?:the|an?)\s+\w+\s+(?:at|of)\b)/i;
  const G_VISA_CARD_RE = /\b(?:card|debit|credit|paid|pay|payment|charged?|checkout|swipe)\b/i;
  const G_MACHINE_WORD_RE = /^(?:home|web|file|mail|email|database|proxy|game|cloud|print|dns|vpn|backup|sql|app|application|ftp|local|remote|dedicated|virtual)$/i;

  // ═══════════════════════════════════════════════════════════════════════
  // PHASE 8 (round 5): which job titles count as Low. A title is flagged `lowQualifying` when it stands in an actual statement about real
  // people (a relative or friend, a work scenario, an affiliation) or in a first-person self-description (student, volunteer). It is NOT
  // flagged in a job post / vacancy (third-party employer), a general, comparison or definition question, an instruction, a modal
  // statement, a request ("I need a plumber") or a possessive service provider ("my doctor adjusted ..."). scanner.js lifts a prompt from
  // "none" to "low" for such a title and never changes a prompt that is already Low or higher. Job-title scoring itself (`attributed`) is untouched.
  // ═══════════════════════════════════════════════════════════════════════
  const G9_KIN = 'mother|father|mom|dad|mama|papa|parents?|son|daughter|brother|sister|uncle|aunt|auntie|tito|tita|lolo|lola|grandfather|grandmother|grandpa|grandma|cousin|nephew|niece|husband|wife|spouse|partner|boyfriend|girlfriend|fianc[eé]e?|in-laws?|stepfather|stepmother|friend|neighbou?r|classmate|roommate|boss|supervisor|coworker|co-worker|colleague|teammate|landlord|landlady|kuya|ate|ninong|ninang|kumpare|kumare|mentor|ex|child|children|kids?|baby|housemate|tenant|employee|employer|client|patient|student|teacher';
  const G9_KIN_RE = new RegExp(String.raw`\b(?:my|our|his|her|their|your)\s+(?:[\w-]+\s+){0,1}(?:${G9_KIN})\b`, 'i');
  const G9_SERVICE = new Set(['doctor', 'dentist', 'lawyer', 'attorney', 'accountant', 'mechanic', 'plumber', 'electrician', 'barber', 'hairdresser', 'therapist', 'pharmacist', 'vet', 'veterinarian', 'nurse', 'physician', 'surgeon', 'cardiologist', 'optometrist', 'counselor', 'counsellor', 'psychologist', 'psychiatrist', 'tutor', 'driver', 'dermatologist', 'pediatrician', 'obgyn', 'midwife', 'chiropractor', 'doctors', 'banker', 'agent', 'broker', 'landlord', 'contractor', 'carpenter', 'technician', 'professor', 'teacher', 'instructor', 'coach', 'trainer', 'adviser', 'advisor', 'mentor', 'principal', 'counselor']);
  const G9_GENERIC_START_RE = /^\s*(?:please\s+)?(?:write|draft|compose|explain|describe|compare|contrast|summari[sz]e|list|define|rank|rewrite|create|generate|give|tell\s+me|suggest|recommend|outline|translate|help|show|what|how|why|when|where|which|who|whom|can|could|does|do|did|is|are|should|would|will|if|imagine|suppose|make|fix|edit|improve|proofread|format|check)\b/i;
  const G9_GENERIC_ANY_RE = /\b(?:should|must|can|could|may|might|typically|usually|generally|on\s+average|average|salary|salaries|earns?|how\s+much|responsible\s+for|duties|role\s+of|job\s+of|qualifications?|requirements?|skills?\s+(?:needed|required)|to\s+become|compared\s+to|versus|vs\.?)\b|\b(?:is|are)\s+(?:a|an|the)\s+(?:person|people|someone|somebody|professional|worker|specialist|individual)\b|\b(?:i|we)\s+(?:need|want|require|am\s+looking\s+for|are\s+looking\s+for|would\s+like|am\s+hiring|am\s+seeking|wish)\b|\blooking\s+for\b/i;
  function g9Qualifies(text, s, e, sents, people, nJobs, strict) {
    const se = g4SentenceOf(sents, s), sent = text.slice(se[0], se[1]);
    if (G4_HYPO_RE.test(sent)) return false;
    // first-person self-description: "I'm the barangay captain of ...", "I am a kagawad in ..." (a request or question later in the sentence does not cancel it)
    if (/\b(?:i|we)\s*(?:am|['’]m|was|were|are|['’]re)\s+(?:currently\s+|now\s+|still\s+)?(?:the|a|an)\s+(?:[\w-]+\s+){0,2}$/i.test(text.slice(Math.max(0, s - 50), s))) return true;
    // "our barangay needs a ...", "my company is hiring a ...": a first-person organization that needs a title overrides the job-post / job-description wording
    if (/\b(?:our|my)\s+(?:[\w-]+\s+){0,2}?(?:barangay|school|office|company|firm|business|team|department|city\s+hall|hospital|church|community|lgu|village|town|city|municipality|parish|agency|cooperative|association|club|council|clinic|store|shop|factory|farm|bakery|restaurant|startup|organi[sz]ation)\s+(?:\w+\s+){0,2}?(?:needs?|is\s+hiring|are\s+hiring|hires?|is\s+looking\s+for|are\s+looking\s+for|wants?|requires?|is\s+seeking|is\s+recruiting)\b/i.test(text.slice(se[0], s))) return true;
    // an instruction opener ends at its colon: "summarize this ticket in two sentences: customer jenny lim, teacher at ateneo, says ..." (the statement after the colon is judged on its own)
    const colonAt = sent.slice(0, Math.max(0, s - se[0])).lastIndexOf(':');
    const sentR = colonAt >= 0 && colonAt < 90 && !/\d\s*:\s*\d/.test(sent.slice(Math.max(0, colonAt - 2), colonAt + 3)) ? sent.slice(colonAt + 1) : sent;
    // a title right after a named person and a comma ("jenny lim, teacher at ateneo") is that person's title, also under an imperative opener
    const apposOfPerson = people.some(p => jobOccurrences(text, p.rawMatch).some(([ps, pe]) => pe <= s && /^\s*,\s*(?:(?:an?|the)\s+)?(?:[\w-]+\s+){0,3}$/i.test(text.slice(pe, s))));
    if (/\?\s*$/.test(sentR.trim()) || (!apposOfPerson && G9_GENERIC_START_RE.test(sentR)) || G9_GENERIC_ANY_RE.test(sentR) || JOB_GENERIC_SENTENCE_RE.test(sentR)) return false;
    const firstPersonOrg = G4_FIRST_PERSON_ORG_RE.test(text);
    if (G4_HIRING_RE.test(sent) && !firstPersonOrg) return false;
    const before = text.slice(se[0], s), pre = text.slice(Math.max(0, s - 14), s);
    const last = text.slice(s, e).toLowerCase().split(/\s+/).pop();
    // "my doctor adjusted my medication": a possessive service provider with no description is not a statement about a person
    if (G9_SERVICE.has(last) && /\b(?:my|your|our|the)\s+(?:[\w-]+\s+)?$/i.test(pre) && !(nJobs >= 2 && /\bthe\s+$/i.test(pre)) && !/\b(?:is|was|as)\s+(?:an?\s+)?$/i.test(pre)) return false;
    // (a) a relative or friend: "my uncle is a seaman", "her brother is a pilot"
    // the relative must be the subject of the title: nothing but a copula / "works as" / an appositive comma between them
    // ("my uncle is a seaman", "my aunt, a midwife"), not another clause ("my grandmother's notebook is full of notes, and a cashier ...")
    {
      const kinRe = new RegExp(G9_KIN_RE.source, 'gi'); let km, lastEnd = -1;
      const win = before.slice(-90);
      while ((km = kinRe.exec(win)) !== null) lastEnd = km.index + km[0].length;
      if (lastEnd >= 0) {
        const gap = win.slice(lastEnd).replace(/^\s*,\s*(?=(?:an?|the)\s)/i, ' ');
        if (gap.length <= 45 && !/[,;:.]|['’]s\s|\b(?:and|but|when|while|once|because|who|which)\b/i.test(gap)) return true;
      }
    }
    // a staff introduction: "Welcome our new cashier, Pilar, ..."
    if (/\b(?:welcome|meet|introducing|congratulations\s+to)\s+(?:our|the|my)\s+new\s+(?:[\w-]+\s+)?$/i.test(before) || /^\s*,\s*\p{Lu}\p{Ll}+\s*[,.]/u.test(text.slice(e, e + 30)) && /\b(?:our|my|the)\s+(?:new\s+)?(?:[\w-]+\s+)?$/i.test(pre)) return true;
    // (c) an affiliation: "our barangay needs a health worker"
    if (firstPersonOrg && G4_FIRST_PERSON_ORG_RE.test(before)) return true;
    // a named person in the same statement
    if (!strict && people.some(p => jobOccurrences(text, p.rawMatch).some(([ps]) => ps >= se[0] && ps < se[1]))) return true;
    // (b) a work scenario: two or more titles, a finite verb in the sentence
    if (nJobs < 2) return false;
    if (/\byou(?:r|rs)?\b/i.test(sent)) return false;       // addressed to "you": a service interaction, not a statement about people
    {   // two or more titles in a declarative sentence: every title is part of the scenario (an article or a possessive in front of each is not required)
      try { const d = window.nlp(sent); if (d.has('#PastTense') || d.has('#PresentTense') || d.has('#Copula') || d.has('#Verb')) return true; } catch (_) { /* no nlp */ }
    }
    return false;
  }
  // first-person self-description: "I'm a college student", "I am a student", "I volunteer at X", "I'm a volunteer"
  function g9SelfDescribed(text) {
    const out = [];
    // "I'm a <role> and a <role>": every role in the first-person clause counts; the clause ends at punctuation or at another subject
    const head = /\b(?:i|we)\s*(?:am|['’]m|was|were|are|['’]re)\s+(?:currently\s+|now\s+|still\s+)?(?=(?:a|an)\s)/giu;
    const roleRe = /\b(?:a|an)\s+(?:[\p{L}-]+\s+){0,3}?(college student|senior high school student|high school student|graduate student|student|volunteer|intern)\b(?!\s+(?:council|discount|loan|loans|id|body|union|government|organization|organisation|housing|affairs|handbook|visa))/giu;
    let h;
    while ((h = head.exec(text)) !== null) {
      const start = h.index + h[0].length;
      let clause = text.slice(start, start + 140);
      const stop = clause.search(/[.?!;\n]|\b(?:my|his|her|their|our|he|she|they|and\s+i|but)\b/i);
      clause = clause.slice(0, stop > 0 ? stop : clause.length);
      let m; roleRe.lastIndex = 0;
      while ((m = roleRe.exec(clause)) !== null) { const at = start + m.index + m[0].toLowerCase().lastIndexOf(m[1].toLowerCase()); out.push(text.slice(at, at + m[1].length)); }
    }
    const reVol = /\b(?:i|we)\s+(?:also\s+|currently\s+|regularly\s+)?(volunteer)s?\s+(?:at|for|with|in)\b/giu;
    let vm2;
    while ((vm2 = reVol.exec(text)) !== null) { const at = vm2.index + vm2[0].toLowerCase().indexOf('volunteer'); out.push(text.slice(at, at + 9)); }
    return out;
  }
  // a coordination "a X, a Y, and a Z": when two or more items are job titles, the other items are job titles too ("a barangay health worker, a tanod, and a secretary")
  const G11_ITEM_RE = /\b(?:an?|the)\s+([\p{L}-]+(?:\s+[\p{L}-]+){0,2}?)(?=\s*(?:,|\s+and\s+|\s+or\s+|[.;:?!]|$|\s+(?:for|to|of|in|at|on|who|that|with|from|so|because|which|when)\b))/giu;
  const G11_NOT_TITLE = new Set(['lot', 'time', 'thing', 'things', 'way', 'bit', 'few', 'day', 'week', 'month', 'year', 'plan', 'idea', 'budget', 'schedule', 'list', 'place', 'home', 'house', 'car', 'phone', 'story', 'problem', 'question', 'gift', 'cake', 'pet', 'dog', 'cat']);
  function g11CoordinatedTitles(text, spans) {
    const items = []; let m; G11_ITEM_RE.lastIndex = 0;
    while ((m = G11_ITEM_RE.exec(text)) !== null) { const s = m.index + m[0].length - m[1].length; items.push([s, s + m[1].length]); }
    const out = []; let i = 0;
    while (i < items.length) {
      let j = i;
      while (j + 1 < items.length && /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)$/i.test(text.slice(items[j][1], items[j + 1][0]).replace(/\b(?:an?|the)\s*$/i, ''))) j++;
      const grp = items.slice(i, j + 1); i = j + 1;
      if (grp.length < 3) continue;
      const isTitle = it => spans.some(([a, b]) => a >= it[0] && b === it[1] || (a <= it[0] && b >= it[1] && b - a <= (it[1] - it[0]) + 12 && b === it[1]));
      const flags = grp.map(isTitle), n = flags.filter(Boolean).length;
      if (n < 2 || n === grp.length) continue;
      grp.forEach((it, k) => {
        if (flags[k]) return;
        const word = text.slice(it[0], it[1]).trim(), last = word.toLowerCase().split(/\s+/).pop();
        if (G11_NOT_TITLE.has(last) || G_NOT_JOB_STATEMENT.has(last)) return;
        try { const d = window.nlp(word); if (!d.has('#Noun') || (d.has('#Adjective') && !d.has('#Noun'))) return; } catch (_) { /* no nlp */ }
        out.push(it);
      });
    }
    return out;
  }
  function applyJobLow(findings, text) {
    const sents = g4Sentences(text);
    const people = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
    // titles the validation gate left out because they have no cue of their own, but that stand in a qualifying statement
    let cands = [];
    try { cands = findJobTitlesCSVFirst(text); } catch (_) { cands = []; }
    // every title span in the text (existing findings and dictionary candidates), to count the titles in a sentence
    const spans = [];
    for (const f of findings) if (f.patternId === 'nlp_job_title' && f.rawMatch) for (const o of jobOccurrences(text, f.rawMatch)) spans.push(o);
    for (const c of cands) { if (c.plural) continue; const r = String(c.rawMatch || c.name || '').trim(); if (r) for (const o of jobOccurrences(text, r)) spans.push(o); }
    const coord = g11CoordinatedTitles(text, spans.slice());
    for (const o of coord) spans.push(o);
    const nJobsAt = s => { const se = g4SentenceOf(sents, s); const inS = spans.filter(([a]) => a >= se[0] && a < se[1]).sort((x, y) => x[0] - y[0] || y[1] - x[1]); let n = 0, end = -1; for (const [a, b] of inS) { if (a >= end) { n++; end = b; } else if (b > end) end = b; } return n; };
    for (const c of cands) {
      if (c.plural || !(c.source === 'csv_exact_match' || c.source === 'csv_phrase_match') || c.confidence !== 'high') continue;
      const raw = String(c.rawMatch || c.name || '').trim();
      if (!raw || findings.some(f => f.patternId === 'nlp_job_title' && f.rawMatch && f.rawMatch.toLowerCase().includes(raw.toLowerCase()))) continue;
      if (G_NOT_JOB_STATEMENT.has(raw.toLowerCase()) || /^(?:server|factor|former|extra|senior|junior|chief|head|lead)$/i.test(raw)) continue;
      if (!/[\s-]/.test(raw)) { try { const d = window.nlp(raw); if (d.has('#Adjective') && !d.has('#Noun')) continue; } catch (_) { /* no nlp */ } }
      const taken = findings.filter(f => (f.patternId === "nlp_person_name" || f.patternId === "nlp_organization") && f.rawMatch).flatMap(f => jobOccurrences(text, f.rawMatch));
      const occ = jobOccurrences(text, raw).filter(([s, e]) => !taken.some(o => g7Overlap(o, [s, e])) && !jobAfterModal(text, s) && g9Qualifies(text, s, e, sents, people, nJobsAt(s), true));
      if (!occ.length) continue;
      const [s, e] = occ[0];
      findings.push({ patternId: 'nlp_job_title', label: 'Job Title (statement)', risk: 'low', rawMatch: text.slice(s, e), safeVersion: '[JOB TITLE REDACTED]', source: 'C_linguistic', confidence: 'medium', csvValidated: true, attributed: false, lowQualifying: true });
    }
    for (const [s, e] of coord) {
      const taken = findings.filter(f => (f.patternId === 'nlp_person_name' || f.patternId === 'nlp_organization' || f.patternId === 'nlp_job_title') && f.rawMatch).flatMap(f => jobOccurrences(text, f.rawMatch));
      if (taken.some(o => g7Overlap(o, [s, e])) || jobAfterModal(text, s) || !g9Qualifies(text, s, e, sents, people, nJobsAt(s), true)) continue;
      findings.push({ patternId: 'nlp_job_title', label: 'Job Title (statement)', risk: 'low', rawMatch: text.slice(s, e), safeVersion: '[JOB TITLE REDACTED]', source: 'C_linguistic', confidence: 'medium', csvValidated: false, attributed: false, lowQualifying: true });
    }
    for (const f of findings) {
      if (f.patternId !== 'nlp_job_title' || !f.rawMatch || f.lowQualifying) continue;
      if (jobOccurrences(text, f.rawMatch).some(([s, e]) => g9Qualifies(text, s, e, sents, people, nJobsAt(s)))) f.lowQualifying = true;
    }
    for (const raw of g9SelfDescribed(text)) {
      if (findings.some(f => f.patternId === 'nlp_job_title' && f.rawMatch && f.rawMatch.toLowerCase() === raw.toLowerCase())) { findings.filter(f => f.patternId === 'nlp_job_title' && f.rawMatch.toLowerCase() === raw.toLowerCase()).forEach(f => { f.lowQualifying = true; }); continue; }
      findings.push({ patternId: 'nlp_job_title', label: 'Job Title (self-description)', risk: 'low', rawMatch: raw, safeVersion: '[JOB TITLE REDACTED]', source: 'C_linguistic', confidence: 'medium', csvValidated: false, attributed: false, lowQualifying: true });
    }
  }

  // PHASE 9 (round 6): a role noun in front of a name is not part of the name; a job after "<person>," ("jenny lim, teacher at ateneo"); a Saint-name organization
  const G9_LEAD_ROLE_RE = /^(customer|client|patient|employee|member|user|guest|visitor|buyer|seller|owner|resident|tenant|applicant|candidate|passenger|caller)\s+(.+)$/i;
  function trimLeadingRoleNoun(findings) {
    for (const f of findings) {
      if (f.patternId !== 'nlp_person_name' || !f.rawMatch) continue;
      const m = f.rawMatch.trim().match(G9_LEAD_ROLE_RE);
      if (!m) continue;
      const rest = m[2].trim(), first = rest.split(/\s+/)[0];
      if (rest.split(/\s+/).length >= 2 || isKnownGivenName(first)) { g2Log('lead_role_noun_trim', { patternId: f.patternId, rawMatch: f.rawMatch + ' -> ' + rest }); f.rawMatch = rest; }
    }
  }
  // "<person>, <job>[ at <org>]": a title right after a person and a comma is that person's title, also in lower case and with a one-edit typo ("secuity guard")
  function addAppositiveJobs(findings, text) {
    const people = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
    if (!people.length || !text.includes(',')) return;
    let cands = [];
    try { cands = findJobTitlesCSVFirst(text); } catch (_) { cands = []; }
    for (const c of cands) {
      if (c.plural) continue;
      const raw = String(c.rawMatch || c.name || '').trim();
      if (!raw || G_NOT_JOB_STATEMENT.has(raw.toLowerCase()) || /^(?:server|factor|former|extra|senior|junior|chief|head|lead)$/i.test(raw)) continue;
      if (!/[\s-]/.test(raw)) { try { const d = window.nlp(raw); if (d.has('#Adjective') && !d.has('#Noun')) continue; } catch (_) { /* no nlp */ } }
      for (const [s, e] of jobOccurrences(text, raw)) {
        const pb = text.slice(Math.max(0, s - 100), s);
        if (!/,\s*$/.test(pb)) continue;
        const before = pb.replace(/,\s*$/, '').toLowerCase();
        if (!people.some(p => before.endsWith(p.rawMatch.toLowerCase()))) continue;
        if (findings.some(f => f.patternId === 'nlp_job_title' && f.rawMatch && jobOccurrences(text, f.rawMatch).some(o => g7Overlap(o, [s, e])))) continue;
        findings.push({ patternId: 'nlp_job_title', label: 'Job Title (after a person)', risk: 'low', rawMatch: text.slice(s, e), safeVersion: '[JOB TITLE REDACTED]', source: 'C_linguistic', confidence: 'medium', csvValidated: true, attributed: false, lowQualifying: true });
        break;
      }
    }
  }
  // "nurse at ST. LUKE'S": a Saint name after at / from / of / with, after a job or a first-person affiliation, is an organization ("St. Luke's Street" and "the feast of St. Joseph" are not)
  const G9_SAINT_TAIL = new Set(['medical', 'general', 'memorial', 'regional', 'hospital', 'center', 'centre', 'school', 'college', 'academy', 'university', 'institute', 'foundation', 'clinic', 'parish', 'church']);
  const G9_STREET_AFTER_RE = /^(?:street|st|ave|avenue|road|rd|lane|ln|drive|dr|boulevard|blvd|subdivision|village|heights|plaza|bridge|park)\b/i;
  function addSaintOrganizations(findings, text) {
    if (!/\b(?:st|sta|sto|saint|santa|santo)\b/i.test(text)) return;
    // a dictionary Saint-name organization ("St. Luke's") followed by a street word is an address, not an organization ("St. Luke's Street")
    for (let k = findings.length - 1; k >= 0; k--) {
      const f = findings[k];
      if (f.patternId !== 'nlp_organization' || !f.rawMatch || !/^(?:st|sta|sto|saint|santa|santo)\b\.?\s/i.test(f.rawMatch.trim())) continue;
      const occ = jobOccurrences(text, f.rawMatch);
      if (occ.length && occ.every(([, e]) => G9_STREET_AFTER_RE.test(text.slice(e).replace(/^\s+/, '')))) findings.splice(k, 1);
    }
    const re = /\b(?:at|from|of|with)\s+((?:st|sta|sto|saint|santa|santo)\.?\s+[\p{L}][\p{L}'’-]*)/giu;
    let m;
    while ((m = re.exec(text)) !== null) {
      const sIdx = m.index + m[0].length - m[1].length;
      let end = sIdx + m[1].length;
      // head words after the name ("St. Luke's Medical Center"), up to three
      for (let q = 0; q < 3; q++) {
        const nm = text.slice(end).match(/^\s+([\p{L}][\p{L}'’-]*)/u);
        if (!nm) break;
        const w = nm[1].toLowerCase();
        if (G9_STREET_AFTER_RE.test(w)) return;
        if (!(G9_SAINT_TAIL.has(w) || (caHeadKind(w) !== '' && !G3_NAME_STOP.has(w)))) break;
        end += nm[0].length;
      }
      if (G9_STREET_AFTER_RE.test(text.slice(end).replace(/^\s+/, ''))) continue;
      const se = g4SentenceOf(g4Sentences(text), sIdx), before = text.slice(se[0], sIdx);
      if (!(hasOrgAffiliationCue(text, sIdx) || G4_AFFIL_RE.some(r => r.test(before)))) continue;
      const span = [sIdx, end];
      if (findings.some(f => f.patternId === 'nlp_organization' && f.rawMatch && jobOccurrences(text, f.rawMatch).some(o => g7Overlap(o, span)))) continue;
      findings.push(g7Org(text.slice(sIdx, end), 'saint_name_org'));
    }
  }

  // Log-only place-name report. Tries 4-word down to 1-word windows at each word (longest first, so
  // "Tarlac City" wins over "Tarlac") and checks each against PH_ADDRESS_DB.isPlaceNameExact. A place
  // name alone is not a street address, so this adds no finding and changes no score or risk level.
  function logPlaceNames(text) {
    try {
      if (!text || typeof PH_ADDRESS_DB === 'undefined' || !PH_ADDRESS_DB || !PH_ADDRESS_DB.isPlaceNameExact) return [];
      const words = [];
      const re = /[\p{L}\p{M}][\p{L}\p{M}.'’-]*/gu;
      for (let m; (m = re.exec(text)) !== null;) words.push(m[0].replace(/[.'’-]+$/, ''));
      const found = [];
      for (let i = 0; i < words.length;) {
        let hit = 0;
        for (let n = Math.min(4, words.length - i); n >= 1; n--) {
          if (PH_ADDRESS_DB.isPlaceNameExact(words.slice(i, i + n).join(' '))) { hit = n; break; }
        }
        // a lowercase one-word hit under 5 letters ("car" = CAR region) is far more likely an ordinary word
        if (hit === 1 && words[i].length < 5 && words[i] === words[i].toLowerCase()) hit = 0;
        if (hit) { found.push(words.slice(i, i + hit).join(' ')); i += hit; } else { i++; }
      }
      if (found.length) console.log('[TrustPrompt/PATH_C] Place names detected (log only, not scored):', found.join(', '));
      return found;
    } catch (_) { return []; }
  }

  // ══════════════════════════════════════════════════════════════════════════════════════════════════════════════
  // OWNER OBSERVATIONS, items 1-10: one post-filter layer on the final findings of scan() (see scan() below).
  // ══════════════════════════════════════════════════════════════════════════════════════════════════════════════
  const OB_TYPE = { P: 'nlp_person_name', J: 'nlp_job_title', O: 'nlp_organization' };

  // item 6: Filipino / Cebuano particles and function words. Written in lowercase they never belong to a name span.
  var OB_FIL_PARTICLES = new Set(('ang ng nang kung kong ko mo na naman lang daw raw po opo sa mga si ni kay at o pa rin din ba ay yung iyong mong ' +
    'niyang kaya kasi dahil para pero ito iyan iyon ayon sino ano saan kailan bakit paano kapag habang bago pagkatapos hindi wala may mayroon ' +
    'ako ikaw siya kami tayo kayo sila namin natin ninyo nila akin iyo kanya amin atin inyo kanila dito diyan doon nga pala ata yata sana lamang ' +
    'og ug nga sa si ni kang ra lang man gyud kay mao ang').split(' '));

  // item 4: programming languages and software. ALWAYS = never a person. AMBIGUOUS = also a given name, so a programming context is needed.
  const OB_SOFTWARE_ALWAYS = new Set(['python', 'java', 'javascript', 'typescript', 'excel', 'linux', 'docker', 'git', 'github', 'gitlab', 'kubernetes',
    'powershell', 'matlab', 'photoshop', 'powerpoint', 'ubuntu', 'debian', 'android', 'windows', 'macos', 'mysql', 'postgresql', 'mongodb', 'nodejs',
    'php', 'html', 'css', 'sql', 'jupyter', 'tensorflow', 'pytorch', 'photoshop', 'figma', 'jira', 'bash']);
  const OB_SOFTWARE_AMBIGUOUS = new Set(['julia', 'ruby', 'rust', 'swift', 'dart', 'scala', 'kotlin', 'crystal', 'perl', 'lua', 'elixir', 'go', 'node', 'react', 'rails', 'django', 'flask', 'spring']);
  const OB_PROGRAMMING_CONTEXT_RE = /```|\b(?:script|scripts|function|functions|library|libraries|package|packages|compile[rd]?|syntax|framework|programming|programmer|code|coding|repo|repository|module|runtime|interpreter|api|cli|terminal|pip|npm|cargo|gem|import|variable|class|method|language|developer|dev|benchmark|dataframe|notebook|stack\s*overflow)\b/i;

  // item 2 and 8: generic units and positions are not organizations
  const OB_UNIT_WORDS = new Set(['office', 'team', 'teams', 'desk', 'desks', 'hotline', 'hotlines', 'helpdesk', 'section', 'sections']);
  const OB_POSITION_ORG_RE = /^(?:the\s+)?(?:office\s+of\s+(?:the\s+)?)?(?:(?:university|college|school|campus|graduate|undergraduate|associate|assistant|vice|deputy|senior)\s+)*(?:registrar|dean|treasurer|provost|chancellor|librarian|principal|bursar|comptroller|cashier|auditor)(?:['’]s)?(?:\s+(?:office|of\s+students|of\s+\w+))?(?:\s+office)?$/i;

  // item 10: own-credential organizations, by category. Rationale and the excluded agencies (SSS, GSIS, Pag-IBIG, BIR) are documented in
  // docs/data-sources.md and .agents/tasks/known-limitations.md.
  const OB_CRED_ORGS = {
    payment_network: ['Visa', 'Mastercard', 'American Express', 'Amex', 'JCB'],
    developer_platform: ['GitHub', 'GitLab', 'Bitbucket', 'AWS', 'Azure', 'Google Cloud'],
    health_insurer: ['PhilHealth', 'Maxicare', 'Intellicare', 'Medicard', 'PhilCare', 'Pacific Cross', 'Avega', 'Cocolife', 'Insular Health Care', 'Caritas Health Shield', 'ValuCare', 'EastWest Healthcare'],
  };
  const OB_CRED_WORDS = 'cards?|numbers?|ids?|accounts?|tokens?|keys?|passwords?|memberships?|records?|workflows?';
  const OB_CRED_VALUE_RES = [
    /(?<![\d])\d{9,}(?![\d])/,                                           // digit run of 9 or more
    /\b\d{4}(?:[ -]\d{4}){2,3}\b/,                                       // grouped card-style number
    /\b\d{2,4}-\d{4,}(?:-\d+)+\b|\b\d{2,4}-\d{6,}-\d\b/,                // ID pattern with dashes
    /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,})/,
    /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/, // long mixed token
  ];

  const R7_BUSINESS_TAILS = new Set(['corner', 'cafe', 'café', 'bakery', 'bistro', 'diner', 'grill', 'garden', 'gardens', 'place', 'shop', 'store', 'kitchen', 'eatery', 'canteen', 'carinderia', 'salon', 'boutique', 'pizzeria', 'pharmacy', 'lounge', 'tavern', 'restaurant', 'barbershop', 'laundromat', 'bookstore', 'courier', 'couriers', 'express', 'logistics', 'cargo', 'trucking', 'movers', 'hardware', 'mart', 'market', 'bar', 'pub', 'studio', 'spa']);
  const R7_PERSON_CUE_BEFORE_RE = /\b(?:mr|mrs|ms|miss|mx|dr|prof|atty|engr|sir|madam|dear|hi|hello|hey|my\s+name\s+is|name\s+is|i['’]m|i\s+am|this\s+is|call\s+me)\.?\s+$/i;
  const R7_SENIORITY_WORDS = new Set(['senior', 'junior', 'lead', 'chief', 'head', 'assistant', 'associate', 'acting', 'former', 'new', 'part', 'full', 'general', 'deputy', 'executive', 'regional', 'district', 'sales', 'customer', 'delivery']);
  function obEsc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function obOccurrences(text, raw) {
    const out = [], low = text.toLowerCase(), r = String(raw || '').toLowerCase();
    if (!r) return out;
    for (let i = low.indexOf(r); i !== -1; i = low.indexOf(r, i + 1)) {
      const b = i > 0 ? low[i - 1] : ' ', a = i + r.length < low.length ? low[i + r.length] : ' ';
      if (/[\p{L}\p{N}]/u.test(b) || /[\p{L}\p{N}]/u.test(a)) continue;
      out.push([i, i + r.length]);
    }
    return out;
  }
  // a finding is dropped when it occurs and EVERY occurrence satisfies the predicate
  function obAllOcc(text, f, pred) {
    const occ = obOccurrences(text, f.rawMatch);
    return occ.length > 0 && occ.every(([s, e]) => pred(s, e));
  }
  function obSentenceBefore(text, s) {
    let i = s; while (i > 0 && !/[.?!\n]/.test(text[i - 1])) i--;
    return text.slice(i, s);
  }

  // item 1: a spoken e-mail address ("marites at gmail dot com") is not a person
  function obSpokenEmailSpans(text) {
    // local part: one word, or words joined by "dot" ("juan dot cruz"); quotes and apostrophes around it are not part of the span
    const spans = [], re = /[\w+-]+(?:\s+dot\s+[\w+-]+)*\s+at\s+[\w-]+(?:\s+dot\s+[\w-]+)+/gi;
    let m; while ((m = re.exec(text)) !== null) spans.push([m.index, m.index + m[0].length]);
    return spans;
  }
  // "<name> at <word> dot <word>": a finding that ends right before this tail is the local part of a spoken address, whatever its length
  const OB_SPOKEN_TAIL_RE = /^["'”’)\]]?\s+at\s+[\w-]+(?:\s+dot\s+[\w-]+)+/i;
  // "<word> dot <word>" directly before or after a finding: the finding is a piece of a spoken local part ("dot cruz")
  // the sentence around a spoken address talks about the way of saying it (generic / example), not about the user's own address
  const OB_GENERIC_SPOKEN_RE = /\b(?:if\s+(?:he|she|they|someone|somebody|a\s+person|one|you|people|anyone)\s+(?:says?|said|dictates?|spells?|reads?)|how\s+(?:do|does|should|can|could|would|to)\s+(?:i|you|we|one|people)?\s*(?:say|spell|read|dictate|pronounce|write)|(?:say|saying|spell|spelling|read|reading|dictate|dictating|pronounce|pronouncing)\s+(?:out|aloud|it|an?\s+e-?mail|the\s+(?:e-?mail|address|@))|out\s+loud|aloud|over\s+the\s+phone|instead\s+of\s+(?:using|typing|the)|the\s+@\s*(?:sign|symbol)|symbols?|for\s+example|for\s+instance|e\.g\.|such\s+as|(?:is|are)\s+it\s+(?:ok|okay|safe|fine|correct|valid)|will\s+(?:they|he|she|the\s+person)\s+understand)\b/i;
  function obGenericSpokenSentence(text, s, e) {
    let a = s; while (a > 0 && !/[.?!\n]/.test(text[a - 1])) a--;
    let z = e; while (z < text.length && !/[.?!\n]/.test(text[z])) z++;
    return OB_GENERIC_SPOKEN_RE.test(text.slice(a, z + 1));
  }
  const OB_DOT_JOIN_BEFORE_RE = /\bdot\s+$/i, OB_DOT_JOIN_AFTER_RE = /^\s+dot\b/i;

  // naming topic (second version): a first-person statement in the prompt keeps the name; otherwise a name that stands right next to a
  // naming word, or in a "short for / be named / how common is" frame, is the topic of the question and not a person
  const OB_FIRST_PERSON_STMT_RE = /\b(?:my\s+(?:full\s+|first\s+|last\s+|real\s+)?name\s+is|call\s+me|i\s+am|i['’]m|i\s+was\s+named|my\s+(?:friend|classmate|cousin|brother|sister|mother|mom|mother-in-law|father|dad|teacher|boss|colleague|neighbou?r|daughter|son|wife|husband|aunt|uncle|student|patient|client|landlord|landlady)\b)/i;
  const OB_NAMING_NOUN = String.raw`(?:first\s+|last\s+|given\s+|family\s+|middle\s+|baby\s+|pet\s+|real\s+|common\s+|popular\s+|filipino\s+|spanish\s+|chinese\s+)?(?:names?|surnames?|nicknames?)`;
  const OB_NAMING_BEFORE_RES = [
    new RegExp(String.raw`\b${OB_NAMING_NOUN}\s*(?:of\s+|like\s+|such\s+as\s+|called\s+)?["'“‘]?$`, 'i'),                      // "the name X", "surname X", "names like X"
    /\b(?:meaning|origin|origins|etymology|pronunciation|spelling|popularity)\s+of\s+(?:the\s+)?(?:(?:first|last|given|family)\s+)?(?:name\s+)?["'“‘]?$/i,
    /\b(?:short\s+for|nickname\s+for|diminutive\s+of|derived\s+from|variant\s+of|spelled\s+like|same\s+as)\s+["'“‘]?$/i,
    /\b(?:to\s+be|be|being)\s+named\s+["'“‘]?$/i,                                                                             // "is named X" states a fact, "to be named X" asks about naming
    /\b(?:whether|if|is|are|was|were|does|do|did|check\s+if|check\s+whether)\s+["'“‘]?$/i,                                       // narrowed below: needs a naming noun after
    /\bhow\s+(?:common|popular|rare|unusual|old|frequent)\s+(?:is|are)\s+(?:the\s+)?["'“‘]?$/i,
    /\b(?:more|less|most|least)\s+(?:common|popular)\s+(?:as\s+an?\s+\w+\s*,?\s*)?["'“‘]?$/i,
  ];
  const OB_NAMING_AFTER_RE = new RegExp(String.raw`^["'”’]?[,\s]+(?:(?:is|are|was|were|as|sounds?|really|actually|still|more|less|very|so|too|also|even|a|an|the|common|real|rare|popular|good|nice|valid|filipino|spanish|chinese|boy['’]s|girl['’]s|unisex|male|female|first|last|given|family|baby|pet)\s+){0,8}${OB_NAMING_NOUN}\b`, 'i');
  const OB_NAMING_AFTER2_RE = /^["'”’]?\s+(?:short\s+for|mean|means|come\s+from|comes\s+from|originat\w*|derive\w*|sound\s+like|stand\s+for|stands\s+for)\b/i;
  function obNamingTopic(text, s, e) {
    if (OB_FIRST_PERSON_STMT_RE.test(text.replace(/\s+/g, ' '))) return false;
    const line0 = text.lastIndexOf('\n', s - 1) + 1;
    const before = text.slice(Math.max(line0, s - 90), s);
    let after = text.slice(e, e + 90).replace(/\n[\s\S]*$/, '');
    // a name that ends in an abbreviation keeps its dot in the text ("Roberto Villanueva Jr. Is a common name"): step over it
    if (after[0] === '.' && /(?:^|\s)(?:jr|sr|ii|iii|iv|ma|mr|mrs|ms|dr)$/i.test(text.slice(Math.max(0, e - 4), e))) after = after.slice(1);
    const nounAfter = new RegExp(String.raw`^["'”’]?[,\s]+(?:[\w'’-]+\s+){0,8}?${OB_NAMING_NOUN}\b`, 'i').test(after);
    for (const re of OB_NAMING_BEFORE_RES) {
      if (!re.test(before)) continue;
      // the bare "is / whether / if" frames count only when a naming noun follows the name ("is X a common name")
      if (/\b(?:whether|if|is|are|was|were|does|do|did)\s+["'“‘]?$/i.test(before) && re === OB_NAMING_BEFORE_RES[4] && !(nounAfter || OB_NAMING_AFTER2_RE.test(after))) continue;
      return true;
    }
    if (OB_NAMING_AFTER_RE.test(after) && /\b(?:is|are|was|were|does|do|did|whether|if|check|how|what|which|why)\b/i.test(before + ' ' + after.slice(0, 40))) return true;
    if (OB_NAMING_AFTER2_RE.test(after) && /\b(?:name|surname|nickname|does|what|how|is)\b/i.test(before)) return true;
    return false;
  }

  function obProgrammingContext(text) {
    if (OB_PROGRAMMING_CONTEXT_RE.test(text)) return true;
    return text.toLowerCase().split(/[^\p{L}\p{N}#+]+/u).some(w => OB_SOFTWARE_ALWAYS.has(w));
  }

  function obKnownOrg(name) {
    try { return typeof EXTENSIVE_ORGANIZATIONS !== 'undefined' && EXTENSIVE_ORGANIZATIONS.has(name.toLowerCase()); } catch (_) { return false; }
  }

  // item 9: line-break pairs recorded by normalizePath_C for the text that is being scanned
  function obBreakPairs(text) {
    try {
      const nz = (typeof TrustNormalizer !== 'undefined' && TrustNormalizer) || globalThis.TrustNormalizer;
      const lb = nz && nz.normalizePath_C && nz.normalizePath_C.lastBreaks;
      return lb && lb.out === text && lb.pairs && lb.pairs.size ? lb.pairs : null;
    } catch (_) { return null; }
  }
  const obTok = w => String(w).toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

  function applyOwnerObservations(findings, text, opts) {
    if (!Array.isArray(findings) || !text) return findings;
    const cloneWith = (f, raw) => Object.assign({}, f, { rawMatch: raw });
    let out = [];
    // line-break pairs: the caller's own list (scanner.js passes the pairs of the raw text) wins over the normalizer's last-call record,
    // which a second scan that starts before this one ends would overwrite
    const spoken = obSpokenEmailSpans(text), breaks = (opts && opts.breaks && opts.breaks.size ? opts.breaks : null) || obBreakPairs(text);
    const progCtx = obProgrammingContext(text);
    const cased = r5CasedWords(text, opts);
    for (let f of findings) {
      let raw = String(f.rawMatch || '').trim(); const id = f.patternId;
      if (!raw) { out.push(f); continue; }
      // item 6: a person marker or particle that the sentence-case step capitalised at the start of the span ("Si Marites Dumalagan", "Kay Ligaya Mercado")
      if (id === OB_TYPE.P) { const t0 = raw.split(/\s+/); if (t0.length >= 2 && /^\p{Lu}/u.test(t0[0]) && /^(?:si|ni|kay|ang|ng|nang|mga|sa|po)$/i.test(t0[0])) { raw = t0.slice(1).join(' '); f = cloneWith(f, raw); } }
      // item 1
      if (id === OB_TYPE.P) {
        // a name that overlaps a spoken address, ends right before "at <domain> dot <tld>", or sits next to a "dot" is a piece of the address
        // a fragment of the address itself ("dot cruz", "juan dot") is never a person, whatever the sentence says
        if (spoken.length && (/(?:^|\s)dot(?:\s|$)/i.test(raw) || obAllOcc(text, f, (s, e) => spoken.some(([a, b]) => s < b && e > a) && OB_DOT_JOIN_BEFORE_RE.test(text.slice(Math.max(0, s - 6), s))))) continue;
        // only a generic or example sentence ("if he says ...", "how do I say ...") drops the name; a first-person or instruction sentence keeps it
        if (obAllOcc(text, f, (s, e) => obGenericSpokenSentence(text, s, e) && (spoken.some(([a, b]) => s < b && e > a) || OB_SPOKEN_TAIL_RE.test(text.slice(e, e + 80)) ||
            OB_DOT_JOIN_BEFORE_RE.test(text.slice(Math.max(0, s - 6), s)) || (OB_DOT_JOIN_AFTER_RE.test(text.slice(e, e + 6)) && OB_SPOKEN_TAIL_RE.test(text.slice(e).replace(/^(?:\s+dot\s+[\w'’-]+)+/i, '')))))) continue;
      } else if (spoken.length && obAllOcc(text, f, (s, e) => spoken.some(([a, b]) => s >= a && e <= b))) continue;
      if (id === OB_TYPE.P) {
        const toks = raw.split(/\s+/);
        // Round 5 (item 1): a single word that only the sentence-case step capitalised ("exam is on ...", "anniversary is on ...") and that is an
        // ordinary English word is not a name, unless a name or relationship cue is present
        if (cased && cased.size && toks.length === 1 && cased.has(obTok(raw)) && r5OrdinaryWord(raw) &&
            obAllOcc(text, f, (s, e) => r5SentenceStart(text, s) && !r5NameCueAt(text, s, e))) { g2Log('sentence_cased_ordinary_word', f); continue; }
        // Round 6: a single word with no name cue and no dictionary-name / Person-tag evidence is a common noun when the prompt also uses it as an ordinary
        // lower-case word ("... is not soil or water ... Soil comes third"), or when Compromise knows it as a common word and it only stands at the start of sentences
        if (toks.length === 1) {
          const lw = obTok(raw), occs = [], nameWord = isKnownNameWord(raw) || nameHasPersonTag(isolatedNameTags(raw)); const re = new RegExp(String.raw`(?<![\p{L}\p{M}\d])${obEsc(lw)}(?![\p{L}\p{M}\d])`, 'giu'); let om;
          while ((om = re.exec(text)) !== null) occs.push([om.index, om.index + om[0].length, om[0]]);
          // (the word must be CAPITALISED at a sentence start and written in lower case in the middle of a sentence elsewhere: an all-lower-case prompt says nothing)
          const capStart = occs.some(([a, , w]) => w !== w.toLowerCase() && r5SentenceStart(text, a));
          const lowerSeen = capStart && occs.some(([a, , w]) => w === w.toLowerCase() && !r5SentenceStart(text, a));
          const allStarts = occs.length > 0 && occs.every(([a, , w]) => w === w.toLowerCase() || r5SentenceStart(text, a));
          if (occs.length && !occs.some(([a, b]) => r5NameCueAt(text, a, b)) && ((lowerSeen && allStarts) || (!nameWord && capStart && allStarts && isLexiconOrdinaryWord(raw)))) { g2Log('common_noun_not_name', f); continue; }
        }
        // Round 7: a run that ends in a business word ("Jasmine Corner", "Rosal Kitchen") is a business name, not a person, unless a person cue stands right before it
        if (toks.length >= 2 && R7_BUSINESS_TAILS.has(obTok(toks[toks.length - 1])) && obAllOcc(text, f, (s, e) => !R7_PERSON_CUE_BEFORE_RE.test(text.slice(Math.max(0, s - 40), s)))) { g2Log('business_name_not_person', f); continue; }
        // item 4
        const sw = toks.map(t => obTok(t));
        if (sw.every(t => OB_SOFTWARE_ALWAYS.has(t) || (OB_SOFTWARE_AMBIGUOUS.has(t) && progCtx)) && sw.some(t => OB_SOFTWARE_ALWAYS.has(t) || OB_SOFTWARE_AMBIGUOUS.has(t))) continue;
        // item 7
        if (obAllOcc(text, f, (s, e) => obNamingTopic(text, s, e))) continue;
        // item 6: particles inside a name span written in lowercase
        if (toks.some(t => OB_FIL_PARTICLES.has(t) && t === t.toLowerCase())) {
          // the span is cut at every lowercase particle; a piece survives only with name evidence of its own: a capitalised word, two or
          // more dictionary name words, or one dictionary given name right after the person markers si / ni / kay
          const pieces = []; let cur = [], prev = '';
          for (const t of toks) {
            if (OB_FIL_PARTICLES.has(t) && t === t.toLowerCase()) { if (cur.length) pieces.push({ w: cur, prev }); cur = []; prev = t; } else cur.push(t);
          }
          if (cur.length) pieces.push({ w: cur, prev });
          for (const { w: p, prev: pv } of pieces) {
            const bare = p.map(w => w.replace(/[^\p{L}\p{M}'-]/gu, ''));
            const known = bare.length > 0 && bare.every(w => isKnownNameWord(w));
            const sentInit = obOccurrences(text, p.join(' ')).every(([s0]) => /^\s*$/.test(obSentenceBefore(text, s0)));
            const ok = known && ((p.some(w => /^\p{Lu}/u.test(w)) && !(sentInit && bare.length === 1)) || bare.length >= 2 ||(isKnownGivenName(bare[0]) && /^(?:si|ni|kay)$/.test(pv)));
            if (ok) out.push(cloneWith(f, p.join(' ')));
          }
          continue;
        }
      }
      // Round 7: a job word that ends a business name ("Phoenix Courier") is never a job: every occurrence is Title Case, mid-sentence, right after a Title-Case word
      // that is a place or an unknown word (not an honorific, a job or a seniority word, not a dictionary name)
      if (id === OB_TYPE.J && !/\s/.test(raw) && R7_BUSINESS_TAILS.has(obTok(raw)) && obAllOcc(text, f, (s, e) => {
        if (!/^\p{Lu}/u.test(text.slice(s, e)) || r5SentenceStart(text, s)) return false;
        const pm = /(?<![\p{L}\p{M}'’-])(\p{Lu}[\p{L}\p{M}'’-]*)\s+$/u.exec(text.slice(Math.max(0, s - 40), s)); if (!pm) return false;
        const pw = pm[1], lp = pw.toLowerCase();
        if (EXTENSIVE_JOB_TITLES.has(lp) || R7_SENIORITY_WORDS.has(lp) || NAME_HONORIFIC_TOKENS.has(lp) || NON_NAME_WORDS.has(lp)) return false;
        return isKnownPlaceWord(pw) || !(isKnownNameWord(pw) || nameHasPersonTag(isolatedNameTags(pw)));
      })) { g2Log('job_ends_business_name', f); continue; }
      if (id === OB_TYPE.O) {
        const toks = raw.split(/\s+/), lastLow = obTok(toks[toks.length - 1]);
        // item 8
        if (OB_POSITION_ORG_RE.test(raw.replace(/^the\s+/i, ''))) continue;
        // Round 5 (item 3): "IT staff" is a job, never an organization
        if (/^(?:the\s+|our\s+|my\s+)?it\s+staff$/i.test(raw)) continue;
        // item 2
        if (!(toks.length >= 2 && /^(?:law|legal|dental|medical|eye|clinic|insurance|accounting|tax)$/i.test(toks[toks.length - 2])) && OB_UNIT_WORDS.has(lastLow) || (toks.length >= 2 && /^help$/i.test(toks[toks.length - 2]) && lastLow === 'desk')) {
          const rest = toks.slice(0, -1).filter((w, i, a) => !(/^help$/i.test(w) && i === a.length - 1)).join(' ').replace(/^(?:the|local|our|my|your|their|main)\s+/i, '');
          const restToks = rest.split(/\s+/).filter(Boolean);
          const named = restToks.length >= 3 && /\b(?:of|for)\b/i.test(rest);
          if (rest && (named || obKnownOrg(rest))) { out.push(cloneWith(f, rest)); }
          continue;
        }
        // item 9: an organization never spans a line break
        if (breaks && toks.length > 1) {
          const segs = []; let cur = [toks[0]];
          for (let i = 1; i < toks.length; i++) {
            if (breaks.has(obTok(toks[i - 1]) + '\u0001' + obTok(toks[i]))) { segs.push(cur); cur = []; }
            cur.push(toks[i]);
          }
          segs.push(cur);
          if (segs.length > 1) {
            // each line keeps only what is itself an organization: not a one-word line, not a job title, not a bare person name
            for (const sg of segs) {
              if (sg.length < 2) continue;
              const seg = sg.join(' '), low = seg.toLowerCase().replace(/^(?:senior|junior|lead|chief|assistant|associate)\s+/, '');
              const hasHead = sg.some(w => RUN_ORG_HEAD_WORDS.has(obTok(w)) || STRONG_ORG_HEAD_WORDS.has(obTok(w)));
              if (EXTENSIVE_JOB_TITLES.has(low) || EXTENSIVE_JOB_TITLES.has(seg.toLowerCase())) continue;
              if (!hasHead && !obKnownOrg(seg) && sg.every(w => isKnownNameWord(w.replace(/[^\p{L}\p{M}'-]/gu, '')))) continue;
              out.push(cloneWith(f, seg));
            }
            continue;
          }
        }
      }
      out.push(f);
    }

    // organization overlap: when two organization spans share a word of the text ("Tarlac State University" and "University College" in
    // "... Tarlac State University College of Education"), the span that is not accepted is dropped. Accepted: more words, then a
    // dictionary organization, then the earlier one. This does not need the line break.
    {
      const orgs = out.filter(f => f.patternId === OB_TYPE.O && f.rawMatch).map(f => {
        const occ = obOccurrences(text, f.rawMatch);
        return { f, occ, n: String(f.rawMatch).trim().split(/\s+/).length, known: obKnownOrg(String(f.rawMatch)) };
      });
      const drop = new Set();
      for (let i = 0; i < orgs.length; i++) for (let j = i + 1; j < orgs.length; j++) {
        const A = orgs[i], B = orgs[j];
        if (drop.has(A.f) || drop.has(B.f) || String(A.f.rawMatch).toLowerCase() === String(B.f.rawMatch).toLowerCase()) continue;
        const hit = A.occ.some(([a0, a1]) => B.occ.some(([b0, b1]) => a0 < b1 && b0 < a1));
        if (!hit) continue;
        const aWins = A.n !== B.n ? A.n > B.n : (A.known !== B.known ? A.known : A.occ[0][0] <= B.occ[0][0]);
        drop.add(aWins ? B.f : A.f);
      }
      if (drop.size) out = out.filter(f => !drop.has(f));
    }

    out = r5DropContained(out, text);   // Round 5 (item 3)

    // item 5: a title next to a named person (before or after the name) is a Low finding
    const people = out.filter(f => f.patternId === OB_TYPE.P && f.rawMatch);
    if (people.length) {
      for (const j of out) {
        if (j.patternId !== OB_TYPE.J || j.lowQualifying || !j.rawMatch) continue;
        const adj = obOccurrences(text, j.rawMatch).some(([js, je]) => people.some(p => obOccurrences(text, p.rawMatch).some(([ps, pe]) => {
          if (pe <= js) return /^\s*,\s*(?:(?:my|our|his|her|their|the|a|an|former|current|late|retired|new|old|previous|dear)\s+)*$/i.test(text.slice(pe, js));
          if (je <= ps) return /^\s*,?\s*(?:(?:Mr|Mrs|Ms|Miss|Dr|Atty|Engr|Prof|Sir|Madam|Ma['’]am|Fr|Rev)\.?\s+)?$/i.test(text.slice(je, ps));
          return false;
        })));
        if (adj) j.lowQualifying = true;
      }
    }

    // item 10: own-credential organizations
    const credVal = OB_CRED_VALUE_RES.some(re => re.test(text));
    if (credVal) {
      const have = new Set(out.filter(f => f.patternId === OB_TYPE.O).map(f => String(f.rawMatch).toLowerCase()));
      const add = (name, cat, how) => {
        if (have.has(name.toLowerCase())) return; have.add(name.toLowerCase());
        out.push({ patternId: OB_TYPE.O, label: 'Organization (own credential)', risk: 'low', rawMatch: name, safeVersion: '[ORGANIZATION REDACTED]', source: 'C_linguistic', extractionMethod: 'own_credential_org', confidence: 'high', category: cat });
      };
      for (const [cat, names] of Object.entries(OB_CRED_ORGS)) {
        for (const n of names) {
          const e = obEsc(n).replace(/\\ /g, '\\s+');
          const a = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:my|our)\s+(${e})(?:\s+[\p{L}-]+){0,2}?\s+(?:${OB_CRED_WORDS})(?![\p{L}\p{N}])`, 'iu').exec(text);
          if (a) { add(a[1], cat, 'a'); continue; }
          if (cat === 'health_insurer') {
            const b = new RegExp(String.raw`(?<![\p{L}\p{N}])(${e})(?:\s+[\p{L}-]+)?\s+(?:numbers?|ids?|membership|transcription)(?![\p{L}\p{N}])`, 'iu').exec(text);
            if (b) add(b[1], cat, 'b');
          }
        }
      }
    }
    r5FirstPersonAdditions(out, text);   // Round 5 (items 8, 9, 10)
    return out;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // ROUND 5 (items 1, 3, 8, 9, 10). Post-filters and additions that run at the very end of scan(), with the finished finding list.
  // ═══════════════════════════════════════════════════════════════════════
  // item 1: the words (lower case) that the normalizer capitalised, because the writer typed them in lower case
  function r5CasedWords(text, opts) {
    if (opts && opts.cased && opts.cased.size !== undefined) return opts.cased;
    try {
      const nz = (typeof TrustNormalizer !== 'undefined' && TrustNormalizer) || globalThis.TrustNormalizer;
      const lb = nz && nz.normalizePath_C && nz.normalizePath_C.lastBreaks;
      return lb && lb.out === text && lb.cased ? lb.cased : null;
    } catch (_) { return null; }
  }
  function r5SentenceStart(text, s) { return s === 0 || /[.!?]\s+$/.test(text.slice(Math.max(0, s - 8), s)); }
  // a name cue at this place: honorific / self-introduction / relationship word / "Dear" ... before, or "said", "works", ", a nurse" ... after
  function r5NameCueAt(text, s, e) {
    const before = text.slice(Math.max(0, s - 50), s), after = text.slice(e, e + 50);
    return hasPersonCueAround(text, s, e) || G_B_BEFORE_CUE_RE.test(before) || PERSON_DIRECTED_BEFORE_RE.test(before) || G_B_AFTER_CUE_RE.test(after) || /^\s*,\s*(?:an?|the)\s/i.test(after);
  }
  // an ordinary English word: Compromise knows it as a common word, or nothing says it is a name (no dictionary name, no Person tag)
  function r5OrdinaryWord(w) { return isLexiconOrdinaryWord(w) || !(isKnownNameWord(w) || nameHasPersonTag(isolatedNameTags(w))); }

  // Damerau distance 1: every string one insertion, deletion, substitution or adjacent transposition away from w (lower case a-z)
  const R5_ALPHA = 'abcdefghijklmnopqrstuvwxyz'.split('');
  function r5Edits1(w) {
    const out = new Set();
    for (let i = 0; i <= w.length; i++) {
      if (i < w.length) {
        out.add(w.slice(0, i) + w.slice(i + 1));                                                    // deletion
        if (i + 1 < w.length) out.add(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2));            // transposition
        for (const c of R5_ALPHA) if (c !== w[i]) out.add(w.slice(0, i) + c + w.slice(i + 1));      // substitution
      }
      for (const c of R5_ALPHA) out.add(w.slice(0, i) + c + w.slice(i));                            // insertion
    }
    out.delete(w);
    return out;
  }
  function r5LexiconKnows(w) {
    try { const lex = window.nlp.world().model.one.lexicon; return !!lex[w.toLowerCase()]; } catch (_) { return false; }
  }
  // a word that is itself a real word or a name is never read as a typo
  function r5TypoCandidateOk(w) {
    return w.length >= 6 && /^[\p{L}]+$/u.test(w) && !r5LexiconKnows(w) && !isKnownNameWord(w) && !nameHasPersonTag(isolatedNameTags(w)) && !EXTENSIVE_JOB_TITLES.has(w.toLowerCase()) && !EXTENSIVE_ORGANIZATIONS.has(w.toLowerCase());
  }
  const R5_FP_BEFORE_RE = /(?<![\p{L}\p{M}])(?:I|we)\s*(?:['’]m|am|work|worked|works|working|study|studied|studying|teach|taught|intern|interned|volunteer|volunteered|serve|served|joined|transferred|graduated|enrolled|applied)\b[^.!?\n]*?\b(?:at|for|with|in|from|by|to|of|into)\s+(?:the\s+)?$/i;
  const R5_NOT_BRAND_RE = /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December|Home|School|Work|Night|Day|Least|Most|Once|Times)$/;

  function r5FirstPersonAdditions(out, text) {
    const add = (id, raw, how, extra) => {
      const k = raw.toLowerCase();
      if (out.some(f => f.patternId === id && String(f.rawMatch || '').trim().toLowerCase() === k)) return;
      out.push(Object.assign({ patternId: id, label: id === OB_TYPE.O ? 'Organization (first-person frame)' : 'Job Title (first-person typo)', risk: 'low', rawMatch: raw,
        safeVersion: id === OB_TYPE.O ? '[ORGANIZATION REDACTED]' : '[JOB TITLE REDACTED]', source: 'C_linguistic', extractionMethod: how, confidence: 'medium' }, extra || {}));
    };
    const orgOverlaps = raw => out.some(f => f.patternId === OB_TYPE.O && f.rawMatch && String(f.rawMatch).toLowerCase().includes(raw.toLowerCase()));
    // ── item 8: "I'm / I am / I work as a <job, up to 3 words> at / for <Brand>". The brand is the writer's organization even when it is a public
    // brand or in the lexicon (Shopee, Dell, Lazada). Capitalised, CamelCase or ALL CAPS, one word. Third-person sentences are not touched.
    const reBrand = new RegExp(String.raw`(?<![\p{L}\p{M}])(I['’]m|I\s+am|I\s+work(?:ed)?\s+as|I\s+was)\s+(?:(?:an?|the)\s+)?((?:[\p{L}][\p{L}\p{M}'’-]*\s+){0,2}[\p{L}][\p{L}\p{M}'’-]*)\s+(?:at|for)\s+(?:the\s+)?(\p{Lu}[\p{L}\p{M}\d&]{2,})(?![\p{L}\p{M}\d'’&])(?!\s+\p{Lu})`, 'gu');
    let m;
    while ((m = reBrand.exec(text)) !== null) {
      const brand = m[3], words = m[2].toLowerCase().split(/\s+/);
      if (!(/^I\s+work/i.test(m[1]) || isJobPhrase(words))) continue;
      const brandType = g2TypeOf(brand);   // a brand that the dictionary knows ('organization_word') is exactly what this rule reports; a place, language or food is not
      if (R5_NOT_BRAND_RE.test(brand) || JOB_NOT_NAME_START.test(brand) || NON_NAME_WORDS.has(brand.toLowerCase()) || (brandType && brandType !== 'organization_word') || orgOverlaps(brand)) continue;
      add(OB_TYPE.O, brand, 'first_person_brand');
    }
    // ── item 9: one typo (Damerau distance 1) in a first-person frame
    // (a) a job: "I work as a desginer", "I'm a cordinator"
    const reJob = new RegExp(String.raw`(?<![\p{L}\p{M}])(?:I['’]m|I\s+am|I\s+work(?:ed)?\s+as|I\s+was|my\s+(?:job|role|position)\s+is)\s+(?:(?:an?|the)\s+)?((?:[\p{L}][\p{L}\p{M}'’-]*\s+)?([\p{L}][\p{L}\p{M}'’-]{5,}))(?=\s+(?:at|for|in|with|of|from|and)\b|[.,;!?]|$)`, 'gu');
    while ((m = reJob.exec(text)) !== null) {
      const phrase = m[1], last = m[2], prefix = phrase.slice(0, phrase.length - last.length);
      if (EXTENSIVE_JOB_TITLES.has(phrase.toLowerCase()) || !r5TypoCandidateOk(last)) continue;
      let hit = false; for (const v of r5Edits1(last.toLowerCase())) { if (EXTENSIVE_JOB_TITLES.has((prefix + v).toLowerCase())) { hit = true; break; } }
      if (hit) add(OB_TYPE.J, phrase, 'first_person_typo_job', { attributed: true, lowQualifying: true, csvValidated: false });
    }
    // (b) an organization head ("Univeristy of Northvale") and (c) a known organization ("Unilevr"), after a first-person affiliation verb
    const reRun = /(?<![\p{L}\p{M}])\p{Lu}[\p{L}\p{M}'’&-]+(?:\s+(?:of|de|the|and|&|\p{Lu}[\p{L}\p{M}'’&-]+)){0,5}/gu;
    const heads = [...new Set([...RUN_ORG_HEAD_WORDS, ...STRONG_ORG_HEAD_WORDS])].filter(h => h.length >= 6);
    while ((m = reRun.exec(text)) !== null) {
      const run = m[0].replace(/\s+(?:of|de|the|and|&)$/, ''), s0 = m.index;
      if (!R5_FP_BEFORE_RE.test(text.slice(Math.max(0, s0 - 90), s0))) continue;
      if (orgOverlaps(run)) continue;
      const toks = run.split(/\s+/); let found = false;
      const shorter = () => { for (let i = out.length - 1; i >= 0; i--) { const f = out[i]; if (f.patternId === OB_TYPE.O && f.rawMatch && run.toLowerCase().includes(String(f.rawMatch).toLowerCase()) && String(f.rawMatch).trim().length < run.length) out.splice(i, 1); } };
      if (out.some(f => f.patternId === OB_TYPE.O && f.rawMatch && run.toLowerCase().includes(String(f.rawMatch).toLowerCase()) && !toks.some(t => r5TypoCandidateOk(t)))) continue;
      for (const t of toks) {                                   // (b)
        if (found || !r5TypoCandidateOk(t) || t.length > 14) continue;
        const lt = t.toLowerCase();
        if (heads.includes(lt) || heads.includes(lt + 's') || heads.includes(lt.replace(/s$/, ''))) continue;   // a head word or its singular / plural is not a typo of one
        if (heads.some(h => Math.abs(h.length - lt.length) <= 1 && h !== lt && r5Edits1(lt).has(h))) { found = true; shorter(); add(OB_TYPE.O, run, 'first_person_typo_org_head'); }
      }
      if (!found && toks.length <= 3) {                         // (c)
        for (let i = 0; i < toks.length && !found; i++) {
          const t = toks[i]; if (!r5TypoCandidateOk(t) || t.length > 14) continue;
          for (const v of r5Edits1(t.toLowerCase())) {
            const cand = toks.map((x, k) => k === i ? v : x.toLowerCase()).join(' ');
            if (EXTENSIVE_ORGANIZATIONS.has(cand)) { found = true; add(OB_TYPE.O, run, 'first_person_typo_org'); break; }
          }
        }
      }
    }
    // ── item 10: the writer's own unit. "I work in / for the <X> department", "my department, the <X> Office", "I'm from the <X> department of <Org>"
    const unitName = String.raw`((?:\p{Lu}[\p{L}\p{M}&'’-]*\s+){1,3}(?:[Dd]epartment|[Dd]ept\.?|[Dd]ivision|[Oo]ffice|[Uu]nit|[Ss]ection))(?![\p{L}\p{M}])`;
    for (const re of [
      new RegExp(String.raw`(?<![\p{L}\p{M}])I\s+(?:work|worked|am\s+working|['’]m\s+working)\s+(?:in|for)\s+(?:the\s+)?${unitName}`, 'gu'),
      new RegExp(String.raw`(?<![\p{L}\p{M}])[Mm]y\s+department,?\s+(?:the\s+)?${unitName}`, 'gu'),
      // Round 6: "I'm in the Logistics department at X", "I'm Clarisse Dagohoy from the Procurement department of X" (an optional name, 1-3 words, after I'm)
      new RegExp(String.raw`(?<![\p{L}\p{M}])I(?:['’]m|\s+am)\s+(?:(?:\p{Lu}[\p{L}\p{M}'’.-]*\s+){1,3})?(?:in|from)\s+(?:the\s+)?${unitName}`, 'gu'),
    ]) {
      while ((m = re.exec(text)) !== null) {
        const unit = m[1].replace(/\s+/g, ' ').trim();
        if (/^(?:the|our|my|your|their|his|her)\s/i.test(unit)) continue;
        if (out.some(f => f.patternId === OB_TYPE.O && f.rawMatch && String(f.rawMatch).toLowerCase().includes(unit.toLowerCase()))) continue;
        add(OB_TYPE.O, unit, 'own_unit');
        // Round 6: the organization that the unit belongs to: "<unit> of / at <Org>" (CamelCase names and "Corp." included; a period ends the name)
        const tail = text.slice(m.index + m[0].length), om = /^\s+(?:of|at)\s+(?:the\s+)?/.exec(tail);
        if (om) {
          const toks = []; let rest = tail.slice(om[0].length), mm;
          while (toks.length < 5 && (mm = /^(\p{Lu}[\p{L}\p{M}\d&'’-]*)(\.?)(,?)/u.exec(rest))) {
            toks.push(mm[1]); rest = rest.slice(mm[0].length);
            const abbrev = /^(?:corp|inc|ltd|co|llc)$/i.test(mm[1]);
            if (mm[2] && !abbrev) break; if (mm[2] && abbrev) break;
            const sp = /^\s+(?=\p{Lu})/u.exec(rest); if (!sp) break; rest = rest.slice(sp[0].length);
          }
          const org = toks.join(' ');
          if (org && !JOB_NOT_NAME_START.test(toks[0]) && !NON_NAME_WORDS.has(org.toLowerCase()) && !R5_NOT_BRAND_RE.test(org) && !(toks.length === 1 && (g2TypeOf(org) && g2TypeOf(org) !== 'organization_word')) &&
              !out.some(f => f.patternId === OB_TYPE.O && f.rawMatch && String(f.rawMatch).toLowerCase().includes(org.toLowerCase()))) add(OB_TYPE.O, org, 'own_unit_org');
        }
      }
    }
  }

  // item 3: a job or organization that lies wholly inside a longer accepted job or organization is dropped ("Partners" in "Hidalgo & Partners
  // Law Office", "Courier" in "Metroline Courier Services", "seller" in "seller support associate"). Every occurrence must lie inside.
  function r5DropContained(out, text) {
    const jo = out.filter(f => (f.patternId === OB_TYPE.J || f.patternId === OB_TYPE.O) && f.rawMatch);
    if (jo.length < 2) return out;
    const occ = new Map(jo.map(f => [f, obOccurrences(text, String(f.rawMatch).trim())]));
    const drop = new Set();
    for (const f of jo) {
      const mine = occ.get(f); if (!mine.length) continue;
      const nw = String(f.rawMatch).trim().split(/\s+/).length;
      const inside = ([s, e]) => jo.some(g => g !== f && !drop.has(g) && String(g.rawMatch).trim().split(/\s+/).length > nw && occ.get(g).some(([gs, ge]) => gs <= s && e <= ge && (ge - gs) > (e - s)));
      if (mine.every(inside)) drop.add(f);
      // Round 6: a job that is a MODIFIER word of a longer JOB ("seller" in "seller support associate"; not a head word like "engineer" in "city engineer", which can name another person's job): the other mentions count only with a first-person cue of their own
      else if (f.patternId === OB_TYPE.J && mine.some(inside) && jo.some(g => g !== f && g.patternId === OB_TYPE.J && (() => { const gw = String(g.rawMatch).toLowerCase().trim().split(/\s+/), fw = String(f.rawMatch).trim().toLowerCase(); return gw.slice(0, -1).includes(fw); })() && !/\s/.test(String(f.rawMatch).trim())) &&
               mine.filter(o => !inside(o)).every(([s]) => !/\b(?:i['\u2019]m|i\s+am|i\s+work(?:ed)?\s+as|i\s+was|my\s+(?:job|role|position)\s+is|as)\s+(?:an?\s+|the\s+)?$/i.test(text.slice(Math.max(0, s - 30), s)))) drop.add(f);
    }
    if (!drop.size) return out;
    drop.forEach(f => g2Log('contained_in_longer_finding', f));
    return out.filter(f => !drop.has(f));
  }

  function scan(textNLP, opts) {
    R5_BREAKS =(opts && opts.breaks && opts.breaks.size ? opts.breaks : null) || obBreakPairs(textNLP);
    const res = scanBase(textNLP);
    try { return applyOwnerObservations(res, textNLP, opts); } catch (err) { console.error('[TrustPrompt/PATH_C] owner observations error:', err && err.message); return res; }
  }

  function scanBase(textNLP) {
    G_SUPPRESSED = [];
    const prep = t => repairHyphenatedNameSplit(maskSalutationFragments(t));
    G3_WHOLE = false;
    const folded = g3Fold(textNLP);
    const wholeCaps = G3_WHOLE;
    if (folded === textNLP) return scanCore(prep(textNLP));
    // The fold is for the name and organization passes only (a Title Case copy of a shouted sentence reads as a heading to the job-title
    // guards). Scan both texts: job titles come from the original text; persons and organizations from the folded text, plus any
    // person / organization that only the original text produced and that is not a fragment of a folded one.
    const orig = scanCore(prep(textNLP)), supOrig = G_SUPPRESSED; G_SUPPRESSED = [];
    const fold = g3MapBack(scanCore(prep(folded)), folded, textNLP);
    G_SUPPRESSED = supOrig.concat(G_SUPPRESSED);
    const isNO = f => f.patternId === 'nlp_person_name' || f.patternId === 'nlp_organization';
    const low = f => String(f.rawMatch || '').toLowerCase();
    // a prompt entirely in capitals folds to ordinary sentence case, not to a Title Case run, so its job titles are read from the folded text as well
    const out = fold.filter(isNO).concat(orig.filter(f => f.patternId === 'nlp_job_title'));
    if (wholeCaps) for (const f of fold) if (f.patternId === 'nlp_job_title' && !out.some(g => g.patternId === f.patternId && low(g) === low(f))) out.push(f);
    // a title found only next to a person that the case fold recovered ("jenny lim, teacher at ateneo") is kept too
    // (and a title the original scan already has, but could not qualify without that person, takes the flag)
    for (const f of fold) if (f.patternId === 'nlp_job_title' && f.lowQualifying) out.forEach(g => { if (g.patternId === f.patternId && !g.lowQualifying && low(g) === low(f)) g.lowQualifying = true; });
    for (const f of fold) if (f.patternId === 'nlp_job_title' && f.lowQualifying && !out.some(g => g.patternId === f.patternId && (low(g) === low(f) || low(g).includes(low(f))))) out.push(f);
    for (const f of orig) {
      if (!isNO(f)) continue;
      if (fold.some(g => g.patternId === f.patternId && low(g).includes(low(f)))) continue;
      out.push(f);
    }
    // any other pattern the folded scan produced (none today) is kept when the original did not have it
    for (const f of fold) if (!isNO(f) && f.patternId !== 'nlp_job_title' && !orig.some(g => g.patternId === f.patternId && low(g) === low(f))) out.push(f);
    return out;
  }

  function scanCore(textNLP) {
    // Validate input
    if (!textNLP || typeof textNLP !== 'string' || textNLP.trim().length === 0) {
      console.debug('[TrustPrompt/PATH_C] Empty input');
      return [];
    }

    console.log('[TrustPrompt/PATH_C] ★★★ SCAN FUNCTION CALLED ★★★');
    console.log('[TrustPrompt/PATH_C] Input text FULL:', textNLP);
    console.log('[TrustPrompt/PATH_C] Input text length:', textNLP.length);
    console.log('[TrustPrompt/PATH_C] First 100 chars:', textNLP.substring(0, 100));

    const findings = [];

    try {
      // ═══════════════════════════════════════════════════════════════════════
      // STAGE 1: PERSON NAME DETECTION (Original Methods - No CSV)
      // ═══════════════════════════════════════════════════════════════════════
      
      console.debug('[TrustPrompt/PATH_C] STAGE 1: Person Name Detection');
      let nameCount = 0;
      
      // METHOD 1: Names with honorifics - "Ms Padua", "Dr. Smith"
      const honorificNames = extractNamesWithHonorific(textNLP);
      for (const name of honorificNames) {
        if (!findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) {
          nameCount++;
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (Honorific)',
            risk: 'low',
            rawMatch: name,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            extractionMethod: 'honorific'
          });
          console.debug(`[PATH_C/NAMES] Found via honorific: "${name}"`);
        }
      }
      
      // METHOD 2: Names from trigger phrases - "my name is", "i am", "call me"
      const G_INTRO_PATTERN = new RegExp(String.raw`(?<![\p{L}\p{M}])(?:[Tt]his\s+is|[Ii]t['’]s|[Ii]t\s+is)\s+(${NAME_WORD})(?=\s+(?:from|of|at)\s+\p{Lu})${NAME_RB}`, 'gu');
      const nameTriggerPatterns = [
        // The trigger words accept an upper-case first letter so a sentence-initial
        // "My name is Carlo" / "Call me Maria" matches. The captured name stays
        // case-sensitive (Title Case only) so common nouns are not captured.
        // (The path normalizer capitalises the first character of the prompt,
        // so a prompt that begins with this phrase always arrives as "My name is".)
        new RegExp(String.raw`\b[Mm]y\s+[Nn]ame\s+[Ii]s\s+(${NAME_RUN1})${NAME_RB}`, 'gu'),
        // "I Am <Name>": ALL CAPS text arrives Title-Cased ("I Am Fatima Ali"), so "I" and "Am" may be capitalised; the name run itself stays Title Case
        new RegExp(String.raw`\b(?:[Ii]\s+)?(?:[Aa]m|'m)\s+(${NAME_RUN1})${NAME_RB}`, 'gu'),
        new RegExp(String.raw`\b[Cc]all\s+me\s+(${NAME_RUN1})${NAME_RB}`, 'gu'),
        new RegExp(String.raw`\bi['’]m\s+called\s+(${NAME_RUN1})${NAME_RB}`, 'gu'),
        // Small item 3: "this is X" / "it's X" / "it is X" introduces the speaker. A bare first name is accepted only when the self-introduction
        // goes on with "from / of / at <Capitalised>" ("Hi, this is X from <Org>") and the word is a dictionary given name or a Person word.
        G_INTRO_PATTERN,
      ];
      
      for (const pattern of nameTriggerPatterns) {
        let match;
        while ((match = pattern.exec(textNLP)) !== null) {
          // Group 4: the run can now be up to six words. Trailing words that cannot be part of a name (a job title, a
          // closed-class word or a known non-name word: "my name is Ana Cruz Manager at ...") are cut off, so the name keeps its own words.
          let name = match[1].trim();
          if (pattern === G_INTRO_PATTERN) {
            const itags = isolatedNameTags(name);
            if (!(isKnownGivenName(name) || nameHasPersonTag(itags)) || NON_NAME_WORDS.has(name.toLowerCase()) ||
                itags.some(t => ['Date', 'Month', 'WeekDay', 'Holiday', 'Place', 'Country', 'City', 'Region', 'Organization', 'Currency', 'Unit'].includes(t)) ||
                looksLikePlaceName(name) || G_INTRO_NOT_NAMES.has(name.toLowerCase())) continue;
          }
          for (let tw = name.split(/\s+/); tw.length > 1; tw = name.split(/\s+/)) {
            const lastW = tw[tw.length - 1], lw = lastW.toLowerCase(), lt = isolatedNameTags(lastW);
            if (!(NON_NAME_WORDS.has(lw) || EXTENSIVE_JOB_TITLES.has(lw) || (lt.some(t => NAME_CLOSED_TAGS.includes(t)) && !nameHasPersonTag(lt)))) break;
            name = tw.slice(0, -1).join(' ');
          }

          // ★ FIX: Single-word evidence gate — applied AFTER trailing trim, same principle as Cause B in METHOD 4
          // The trigger phrase "I am" is structural evidence for multi-word names but insufficient for
          // a single word that might be any kind of noun. Single words like "Ilocano" (ethnolinguistic),
          // "Away" (adverb), or plain Title-Case adjectives must be validated against the name dictionary
          // or Compromise Person tag before being reported as person names.
          if (!name.includes(' ')) {
            const singleTags = isolatedNameTags(name);
            if (!isKnownGivenName(name) && !nameHasPersonTag(singleTags)) {
              console.debug(`[PATH_C/NAMES] METHOD 2: Filtered - single word after trim, no name evidence: "${name}"`);
              continue;
            }
          }

          // ★ FIX: Filter out non-name words (adjectives, verbs, descriptors, etc.)
          // Check if ANY word in the phrase is a known non-name word
          const words = name.split(/\s+/);
          // Reject nationality / ethnolinguistic words used in self-identification
          // ("I am Ilocano", "I'm Filipino") — these are not person names. G_LANG_NAT
          // is already applied in extractLowercaseSelfIntros; this closes the same gap
          // here for Title-Case words produced when the normalizer capitalises the
          // first character of the prompt (e.g. "Ilocano" from "i am ilocano...").
          if (words.some(w => G_LANG_NAT.has(w.toLowerCase()))) {
            console.debug(`[PATH_C/NAMES] METHOD 2: Filtered - nationality/ethnolinguistic word: "${name}"`);
            continue;
          }
          const hasNonNameWord = words.some(word => NON_NAME_WORDS.has(word.toLowerCase()));
          if (hasNonNameWord) {
            console.debug(`[PATH_C/NAMES] METHOD 2: Filtered - contains non-name word: ${words.filter(w => NON_NAME_WORDS.has(w.toLowerCase())).join(', ')}`);
            continue;  // Skip phrases containing non-name words like "experiencing" or "heavy"
          }
          
          if (name.length >= 2 && !shouldFilterCommonName(name)) {
            if (!findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) {
              nameCount++;
              findings.push({
                patternId: 'nlp_person_name',
                label: 'Person Name (Trigger)',
                risk: 'low',
                rawMatch: name,
                safeVersion: '[NAME REDACTED]',
                source: 'C_linguistic',
                extractionMethod: 'trigger_phrase'
              });
              console.debug(`[PATH_C/NAMES] Found via trigger: "${name}"`);
            }
          }
        }
      }
      
      // METHOD 3: Extract names from subject position patterns
      // Simple: Look for capitalized words that appear before verbs/states
      console.log(`[PATH_C/NAMES] METHOD 3: Subject position names`);
      
      // Pattern: [Capitalized Words] + [Verb/State]
      // Captures: "Maricel Balais is experiencing", "John is working", "Maria said", etc.
      // MUST capture multi-word names as a unit, not individual words
      const subjectNamePattern = new RegExp(String.raw`${NAME_LB}(${NAME_RUN1})\s+(?:is|are|was|were|said|told|asked|explained|works|worked|goes|went|comes|came|living|lived|named|called)\b`, 'gu');
      
      let match;
      while ((match = subjectNamePattern.exec(textNLP)) !== null) {
        const candidateName = match[1].trim();
        console.log(`[PATH_C/NAMES] METHOD 3: Found: "${candidateName}"`);

        // A single capitalized word needs proper-noun evidence ("Mornings are" is not a name).
        if (!candidateName.includes(' ') && !hasProperNounEvidence(candidateName)) {
          console.log(`[PATH_C/NAMES] METHOD 3: Skip "${candidateName}" - common noun, not a proper noun`);
          continue;
        }
        
        // Basic filters
        const pronouns = new Set(['i', 'me', 'you', 'he', 'she', 'it', 'we', 'they', 'him', 'her', 'us', 'them']);
        if (pronouns.has(candidateName.toLowerCase())) {
          console.log(`[PATH_C/NAMES] METHOD 3: Skip "${candidateName}" - pronoun`);
          continue;
        }
        
        if (candidateName.length < 2) {
          console.log(`[PATH_C/NAMES] METHOD 3: Skip "${candidateName}" - too short`);
          continue;
        }
        
        // ★ FIX: Filter out non-name words (adjectives, verbs, descriptors, etc.)
        // Check if ANY word in the phrase is a known non-name word
        const words = candidateName.split(/\s+/);
        const hasNonNameWord = words.some(word => NON_NAME_WORDS.has(word.toLowerCase()));
        if (hasNonNameWord) {
          console.log(`[PATH_C/NAMES] METHOD 3: Skip "${candidateName}" - contains non-name word: ${words.filter(w => NON_NAME_WORDS.has(w.toLowerCase())).join(', ')}`);
          continue;  // Skip phrases containing non-name words
        }
        
        // Check for duplicates
        if (findings.some(f => f.rawMatch.toLowerCase() === candidateName.toLowerCase())) {
          console.log(`[PATH_C/NAMES] METHOD 3: Skip "${candidateName}" - duplicate`);
          continue;
        }
        
        nameCount++;
        findings.push({
          patternId: 'nlp_person_name',
          label: 'Person Name (Subject Position)',
          risk: 'low',
          rawMatch: candidateName,
          safeVersion: '[NAME REDACTED]',
          source: 'C_linguistic',
          extractionMethod: 'subject_position'
        });
        console.log(`[PATH_C/NAMES] METHOD 3: ✅ ADDED: "${candidateName}"`);
      }
      
      // METHOD 4: Standalone capitalized multi-word phrases (names without explicit triggers)
      // Examples: "Maricel Balais said...", "John Smith works at..."
      // Look for 2-3 consecutive capitalized words that might be names
      const standaloneNamePattern = nameRunMatcher(textNLP, NAME_RUN2);
      let standaloneMatch;
      const processedStandalone = new Set();
      
      console.debug(`[PATH_C/NAMES] METHOD 4: Testing standalone capitalized multi-word pattern on text`);
      while ((standaloneMatch = standaloneNamePattern.exec(textNLP)) !== null) {
        const candidateName = standaloneMatch[1].trim();
        
        console.debug(`[PATH_C/NAMES] METHOD 4: Regex matched - candidateName="${candidateName}"`);
        
        // Avoid duplicates in this method
        if (processedStandalone.has(candidateName.toLowerCase())) {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - duplicate within METHOD 4`);
          continue;
        }
        processedStandalone.add(candidateName.toLowerCase());
        
        // Skip if already found in findings
        if (findings.some(f => f.rawMatch.toLowerCase() === candidateName.toLowerCase())) {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - already found in earlier methods`);
          continue;
        }
        
        // Filter out pronouns and possessive pronouns
        const words = candidateName.split(/\s+/);
        const pronouns = new Set(['i', 'me', 'you', 'he', 'she', 'it', 'we', 'they', 'him', 'her', 'us', 'them']);
        const possessivePronouns = new Set(['my', 'your', 'his', 'her', 'its', 'our', 'their']);
        
        if (words.some(w => pronouns.has(w.toLowerCase()))) {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - contains pronoun`);
          continue;
        }
        
        // ★ FIX: Reject if first word is a possessive pronoun (e.g., "My birthday", "Your address")
        if (words.length > 0 && possessivePronouns.has(words[0].toLowerCase())) {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - starts with possessive pronoun: "${words[0]}"`);
          continue;
        }
        
        // Check if it contains non-name words (adjectives, verbs, discourse markers)
        {
          const nonNameHits = words.filter(w => NON_NAME_WORDS.has(w.toLowerCase()));
          // Group 3c: a person-directed verb that is ONLY the first word ("Contact Maria Santos") is not evidence against a
          // name, provided Compromise tags at least one of the remaining words as a Person. The Group 3 pass strips the verb.
          let leadVerbPass = false;
          if (nonNameHits.length === 1 && nonNameHits[0] === words[0] && words.length >= 2 && LEAD_PERSON_VERBS.has(words[0].toLowerCase())) {
            const leadTerms = contextNameTerms(textNLP, standaloneMatch.index, standaloneMatch.index + candidateName.length);
            leadVerbPass = words.slice(1).some(w => nameHasPersonTag(nameTagsFor(leadTerms, w)));
          }
          if (nonNameHits.length && !leadVerbPass) {
            console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - contains non-name word: ${nonNameHits.join(', ')}`);
            continue;
          }
        }

        // ★ FIX (DEF-003/DEF-005): Reject organization names and place/country
        // names that compromise and the capitalized-phrase heuristic mis-tag as
        // people — e.g. "Mapua Malayan Colleges", "Saudi Arabia". These are
        // captured by the dedicated org extractor / location pattern instead.
        if (classifyPersonRun(candidateName, textNLP.slice(standaloneMatch.index + candidateName.length, standaloneMatch.index + candidateName.length + 4)) === 'organization') {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - classified as organization: "${candidateName}"`);
          // The run is an organization. Report it as one here: the run is removed from the
          // person list, and no other pass produced it, so it was missed entirely
          // ("The Mabini Street Business Association" had no finding at all).
          // Only with an unmistakable institutional head word (association, department, university...).
          // A weaker head ("Foundation", "Bank") can also be a surname ("Hope Foundation Reyes").
          const hasStrongOrgHead = candidateName.split(/\s+/).some(w => STRONG_ORG_HEAD_WORDS.has(w.toLowerCase().replace(/[.,]$/, '')));
          if (hasStrongOrgHead && !findings.some(f => f.patternId === 'nlp_organization' && f.rawMatch &&
                                  f.rawMatch.toLowerCase() === candidateName.toLowerCase())) {
            findings.push({ patternId: 'nlp_organization', label: 'Organization (NLP)', risk: 'low',
              rawMatch: candidateName, safeVersion: '[ORGANIZATION REDACTED]',
              source: 'C_linguistic', extractionMethod: 'name_run_organization', validated: false });
          }
          continue;
        }
        if (looksLikePlaceName(candidateName)) {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - place/country name: "${candidateName}"`);
          continue;
        }

        // ★ NEW GUARD: Reject religion/identity terms (e.g., "Roman Catholic")
        // These should be detected by gazetteer as gazetteer_religion, not as person names
        if (typeof TrustIdentityTerms !== 'undefined' && TrustIdentityTerms.containsIdentityTerm(candidateName)) {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - identity term: "${candidateName}"`);
          continue;
        }

        // ★ FIX (DEF-002): If the capitalized phrase is immediately followed by a
        // corporate suffix (Inc, Corp, Ltd, LLC, Co, Company, Corporation), it is
        // an organization, not a person — e.g. "Pacific Rim Logistics Inc.".
        // classifyNameVsOrganization only sees the phrase itself and would score
        // a 3-word Title-Case phrase as a name, so we check the trailing context.
        const afterMatch = textNLP.slice(standaloneMatch.index + candidateName.length, standaloneMatch.index + candidateName.length + 16);
        // Group 4: the suffix must be a whole word ("Co", not the "co" of "co-authored")
        if (/^\s*,?\s*(?:inc|corp|corporation|incorporated|ltd|limited|llc|llp|co|company|enterprises?|holdings|ventures|group)(?![\p{L}\p{M}\d'’-])\.?/iu.test(afterMatch)) {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - followed by corporate suffix (organization): "${candidateName}"`);
          continue;
        }
        
        // Cause B: an unanchored Title Case phrase needs name evidence (dictionary / Compromise person tag / cue / initials)
        if (NAMES_DICT_AVAILABLE && !standaloneHasNameEvidence(textNLP, standaloneMatch.index + Math.max(0, standaloneMatch[0].indexOf(candidateName)), candidateName)) {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - no name evidence: "${candidateName}"`);
          continue;
        }
        // Must pass common name filter
        if (!shouldFilterCommonName(candidateName)) {
          nameCount++;
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (Standalone)',
            risk: 'low',
            rawMatch: candidateName,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            extractionMethod: 'standalone_capitalized'
          });
          console.debug(`[PATH_C/NAMES] Found standalone: "${candidateName}"`);
        } else {
          console.debug(`[PATH_C/NAMES] METHOD 4: Filtered - "${candidateName}" is common first name`);
        }
      }
      
      console.debug(`[TrustPrompt/PATH_C] Names found: ${nameCount}`);

      // ═══════════════════════════════════════════════════════════════════════
      // STAGE 1.5: APPOSITIVE ROLE CONSTRUCT
      // Handles all-lowercase appositive patterns from support-ticket / case-note
      // text: "[role-word] [firstname] [lastname], [job-title] at [org]"
      // e.g. "customer jenny lim, teacher at ateneo"
      // All five Stage 1 name methods require Title Case, so they miss names
      // introduced by a role word in mid-sentence lowercase text.
      // Names go to findings immediately. Job titles and orgs are queued in
      // temporary arrays and merged into the CSV arrays after Stage 2 builds them.
      // ═══════════════════════════════════════════════════════════════════════
      const _appositiveJobQueue = [];
      const _appositiveOrgQueue = [];
      {
        const appositives = extractAppositiveRoleConstruct(textNLP);
        for (const c of appositives) {
          if (c.name && !findings.some(f => f.rawMatch.toLowerCase() === c.name.toLowerCase())) {
            nameCount++;
            findings.push({
              patternId: 'nlp_person_name',
              label: 'Person Name (NLP)',
              risk: 'low',
              rawMatch: c.name,
              safeVersion: '[NAME REDACTED]',
              source: 'C_linguistic',
              extractionMethod: 'appositive_role'
            });
            console.debug(`[PATH_C/NAMES] STAGE 1.5: found name "${c.name}"`);
          }
          if (c.jobTitle) {
            _appositiveJobQueue.push({ name: c.jobTitle, rawMatch: c.jobTitle, confidence: 'medium', source: 'appositive_role', csvValidated: false });
            console.debug(`[PATH_C/JOBS] STAGE 1.5: queued job title "${c.jobTitle}"`);
          }
          if (c.org) {
            _appositiveOrgQueue.push({ name: c.org, rawMatch: c.org, confidence: 'medium', source: 'appositive_role', csvValidated: false });
            console.debug(`[PATH_C/ORGS] STAGE 1.5: queued org "${c.org}"`);
          }
        }
      }

      // ═══════════════════════════════════════════════════════════════════════
      // STAGE 2: CSV-FIRST DETECTION (Job Titles + Organizations)
      // ═══════════════════════════════════════════════════════════════════════
      
      console.debug('[TrustPrompt/PATH_C] STAGE 2: CSV-First Detection');
      
      let csvJobFindings = findJobTitlesCSVFirst(textNLP);
      console.debug(`[TrustPrompt/PATH_C] CSV Job Titles found: ${csvJobFindings.length}`);
      
      let csvOrgFindings = findOrganizationsCSVFirst(textNLP);
      console.debug(`[TrustPrompt/PATH_C] CSV Organizations found: ${csvOrgFindings.length}`);

      // Merge Stage 1.5 appositive queues now that the CSV arrays exist.
      for (const jt of _appositiveJobQueue) {
        if (!csvJobFindings.some(f => (f.rawMatch || f.name).toLowerCase() === jt.rawMatch.toLowerCase())) {
          // If the title is in the occupations CSV, promote to high-confidence so the
          // validate gate fast-tracks it (same path as csv_exact_match high).
          // Mark fromAppositive so the validator skips context-trigger checks that
          // require "is a / was a / my" — the comma-appositive pattern is itself
          // structural evidence of an occupation.
          const inCSV = EXTENSIVE_JOB_TITLES.size > 0 && EXTENSIVE_JOB_TITLES.has(jt.rawMatch.toLowerCase());
          csvJobFindings.push(Object.assign({}, jt, {
            source: inCSV ? 'csv_exact_match' : 'appositive_role',
            confidence: inCSV ? 'high' : 'medium',
            csvValidated: inCSV,
            fromAppositive: true
          }));
        }
      }
      for (const ov of _appositiveOrgQueue) {
        if (!csvOrgFindings.some(f => (f.rawMatch || f.name).toLowerCase() === ov.rawMatch.toLowerCase())) {
          csvOrgFindings.push(Object.assign({}, ov, { fromAppositive: true }));
        }
      }

      // D3: Structural org pass — runs after CSV to avoid re-detecting CSV hits.
      // Build a set of lower-cased rawMatches already found so structural can
      // skip them.  We pass the set by reference so structural can also mark its
      // own hits (prevents duplicate structural matches within the same call).
      const csvOrgFoundLower = new Set(
        csvOrgFindings.map(o => (o.rawMatch || o.name).toLowerCase())
      );
      const structuralOrgFindings = findOrganizationsStructural(textNLP, csvOrgFoundLower);
      console.debug(`[TrustPrompt/PATH_C] Structural Org Findings: ${structuralOrgFindings.length}`);
      
      // ═══════════════════════════════════════════════════════════════════════
      // STAGE 3: COMPROMISE.JS VALIDATION GATE
      // ═══════════════════════════════════════════════════════════════════════
      
      console.debug('[TrustPrompt/PATH_C] STAGE 3: Compromise.js Validation');
      
      let validatedJobTitles = csvJobFindings;
      let validatedOrganizations = csvOrgFindings;
      
      if (COMPROMISE_AVAILABLE) {
        validatedJobTitles = validateJobTitlesWithCompromise(csvJobFindings, textNLP);
        console.debug(`[TrustPrompt/PATH_C] Job Titles after validation: ${validatedJobTitles.length}`);
        
        validatedOrganizations = validateOrganizationsWithCompromise(csvOrgFindings, textNLP);
        console.debug(`[TrustPrompt/PATH_C] Organizations after validation: ${validatedOrganizations.length}`);
      } else {
        console.debug('[TrustPrompt/PATH_C] Compromise.js unavailable, skipping validation');
      }
      
      // ═══════════════════════════════════════════════════════════════════════
      // STAGE 4: Add job titles and organizations to findings
      // ═══════════════════════════════════════════════════════════════════════
      
      // Add job titles to findings.
      // SCORING GATE (Option A): a job title contributes a base score ONLY when
      // it appears in a first-person self-attribution context ("I am a / I work
      // as / my role is / as the [title] of"). CSV/dictionary detection finds
      // the title regardless of context, so we tag `attributed` per finding;
      // computeRiskScore scores nlp_job_title only when attributed === true.
      // Non-attributed titles are still detected and shown (explainability).
      for (const title of validatedJobTitles) {
        const rawMatch = title.rawMatch || title.name;
        findings.push({
          patternId: 'nlp_job_title',
          label: `Job Title (NLP)`,
          risk: 'low',
          rawMatch,
          safeVersion: '[JOB TITLE REDACTED]',
          source: 'C_linguistic',
          confidence: title.confidence,
          csvValidated: true,
          attributed: hasFirstPersonJobAttribution(textNLP, rawMatch)
        });
      }
      
      // Add organizations to findings
      for (const org of validatedOrganizations) {
        const orgRaw = org.rawMatch || org.name;
        // ★ FIX (DEF-002/DEF-005): apply the common-word filter to CSV org
        // matches too. Fuzzy/keyword passes otherwise surface false positives
        // such as "change" and "arabia" (fragment of "Saudi Arabia"/"Saudi
        // Aramco"). This guard was already applied to context/appositive orgs
        // but not to the CSV-first results.
        if (shouldFilterCommonOrganization(orgRaw)) {
          console.debug(`[TrustPrompt/PATH_C] Filtered CSV org (common word): "${orgRaw}"`);
          continue;
        }
        // D4 FIX: CSV exact-match findings are trusted over the place heuristic.
        // "Cebu Pacific" is a real registered org in the CSV; dropping it because
        // "cebu" is in PLACE_NAME_WORDS produces a false negative.  We only apply
        // the place filter to non-exact findings (fuzzy / keyword / structural).
        if (org.source !== 'csv_exact_match' && looksLikePlaceName(orgRaw)) {
          console.debug(`[TrustPrompt/PATH_C] Filtered non-exact CSV org (place name): "${orgRaw}"`);
          continue;
        }
        if (isAmbiguousSingleWordOrg(textNLP, orgRaw)) {
          console.debug(`[TrustPrompt/PATH_C] Filtered CSV org (general word, no affiliation cue): "${orgRaw}"`);
          continue;
        }
        findings.push({
          patternId: 'nlp_organization',
          label: `Organization (NLP)`,
          risk: 'low',
          rawMatch: orgRaw,
          safeVersion: '[ORGANIZATION REDACTED]',
          source: 'C_linguistic',
          confidence: org.confidence,
          csvValidated: true
        });
      }
      
      // First-person role statements ("As a freelancer, I'm sometimes a graphic designer...")
      // These are inherently first-person self-attribution, so they are scored
      // (attributed: true). If a non-attributed CSV finding already matched the
      // same raw text, promote it to attributed rather than duplicating.
      for (const role of extractFirstPersonRoles(textNLP)) {
        const existing = findings.find(f => f.patternId === 'nlp_job_title' && f.rawMatch.toLowerCase() === role.toLowerCase());
        if (existing) {
          existing.attributed = true;
        } else {
          findings.push({
            patternId: 'nlp_job_title',
            label: 'Job Title (First-Person Role)',
            risk: 'low',
            rawMatch: role,
            safeVersion: '[JOB TITLE REDACTED]',
            source: 'C_linguistic',
            validated: false,
            attributed: true
          });
        }
      }

      console.debug(`[TrustPrompt/PATH_C] Total findings: ${findings.length} (names: ${nameCount}, jobs: ${validatedJobTitles.length}, orgs: ${validatedOrganizations.length})`);

      // D3: Push structural org findings (not run through Compromise validation).
      // Apply the same shouldFilterCommonOrganization and looksLikePlaceName
      // guards that CSV findings pass above.
      for (const org of structuralOrgFindings) {
        const orgRaw = org.rawMatch || org.name;
        if (shouldFilterCommonOrganization(orgRaw)) {
          console.debug(`[TrustPrompt/PATH_C] Filtered structural org (common word): "${orgRaw}"`);
          continue;
        }
        if (!org.g7 && looksLikePlaceName(orgRaw)) {
          console.debug(`[TrustPrompt/PATH_C] Filtered structural org (place name): "${orgRaw}"`);
          continue;
        }
        // Skip if already present as any finding (name or org) with the same rawMatch
        const dupIdx = findings.findIndex(f => f.rawMatch.toLowerCase() === orgRaw.toLowerCase() && (!org.g7 || f.patternId === 'nlp_organization'));
        if (dupIdx >= 0) {
          // the same organization already found by the dictionary pass in a different letter case (its canonical lower-case form, which the later
          // lower-case rules may drop when no cue stands in front of it): the structural span is the text as written, so it replaces that finding
          if (org.g7 && findings[dupIdx].rawMatch !== orgRaw && findings[dupIdx].patternId === 'nlp_organization' && findings[dupIdx].rawMatch === findings[dupIdx].rawMatch.toLowerCase()) {
            findings.splice(dupIdx, 1);
          } else {
            console.debug(`[TrustPrompt/PATH_C] Skipped structural org (duplicate in findings): "${orgRaw}"`);
            continue;
          }
        }
        findings.push({
          patternId: 'nlp_organization',
          label: 'Organization (NLP)',
          risk: 'low',
          rawMatch: orgRaw,
          safeVersion: '[ORGANIZATION REDACTED]',
          source: 'C_linguistic',
          confidence: org.confidence,
          csvValidated: false
        });
        console.debug(`[TrustPrompt/PATH_C] Added structural org: "${orgRaw}"`);
      }
      console.debug(`[TrustPrompt/PATH_C] Structural orgs added: ${structuralOrgFindings.length}`);

      // Group 2c fix: containment dedup.  Drop an org finding whose every
      // occurrence in the text lies inside an occurrence of a longer org
      // finding ("Asian Institute" inside "Asian Institute of Management").
      // A short org that also appears on its own elsewhere is kept.
      {
        const occ = (needle) => {
          const out = [], hay = textNLP.toLowerCase(), n = needle.toLowerCase();
          if (!n) return out;
          for (let i = hay.indexOf(n); i !== -1; i = hay.indexOf(n, i + 1)) {
            const before = i === 0 ? ' ' : hay[i - 1], after = i + n.length >= hay.length ? ' ' : hay[i + n.length];
            if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) out.push([i, i + n.length]);
          }
          return out;
        };
        const orgIdx = findings.map((f, i) => (f.patternId === 'nlp_organization' ? i : -1)).filter(i => i >= 0);
        const drop = new Set();
        for (const i of orgIdx) {
          const short = findings[i].rawMatch;
          const shortOcc = occ(short);
          if (!shortOcc.length) continue;
          const longerOcc = [];
          for (const j of orgIdx) {
            const longer = findings[j].rawMatch;
            if (j !== i && longer.length > short.length && longer.toLowerCase().includes(short.toLowerCase())) {
              longerOcc.push(...occ(longer));
            }
          }
          if (longerOcc.length && shortOcc.every(([s, e]) => longerOcc.some(([ls, le]) => s >= ls && e <= le))) drop.add(i);
        }
        if (drop.size) {
          for (const i of [...drop].sort((a, b) => b - a)) {
            console.debug(`[PATH_C/ORG_DEDUP] Dropped contained org: "${findings[i].rawMatch}"`);
            findings.splice(i, 1);
          }
        }
      }
      
      // ═══════════════════════════════════════════════════════════════════════
      // STAGE 5: METHOD 4.5 - Names in directive contexts (object position)
      // ═══════════════════════════════════════════════════════════════════════
      // Catches single-word names following action verbs and prepositions
      // Examples: "generate an email for Kyleen", "send message to John"
      console.debug('[TrustPrompt/PATH_C] METHOD 4.5: Extracting names from directive contexts...');
      let method45Count = 0;
      
      // Filter: Non-name words that shouldn't be detected as person names
      const nonNameWordsDirective = new Set([
        'heavy', 'light', 'small', 'large', 'big', 'little', 'new', 'old', 'young', 'ancient',
        'fast', 'slow', 'quick', 'rapid', 'bright', 'dark', 'long', 'short', 'tall', 'wide',
        'hot', 'cold', 'warm', 'cool', 'thick', 'thin', 'strong', 'weak', 'tight', 'loose',
        'good', 'bad', 'better', 'worse', 'best', 'worst', 'nice', 'ugly', 'pretty', 'beautiful',
        'smart', 'dumb', 'clever', 'silly', 'funny', 'serious', 'happy', 'sad', 'angry', 'calm',
        'experiencing', 'reporting', 'stating', 'saying', 'telling', 'asking', 'calling'
      ]);
      
      const G_INTRO_BEFORE_FROM_RE = /(?:[Tt]his\s+is|[Ii]t['’]s|[Ii]t\s+is)\s+\p{Lu}[\p{L}\p{M}'’.-]*(?:\s+\p{Lu}[\p{L}\p{M}'’.-]*){0,2}\s*$/u;
      const directiveContextPatterns = [
        // Prepositions: "for [Name]", "to [Name]", "with [Name]"
        // Captures the capitalized name directly after these prepositions
        { pattern: new RegExp(String.raw`\b(?:for|to|with)\s+(${NAME_WORD})${NAME_RB}`, 'gu'), name: 'preposition' },
        // Action verbs with direct object names (direct capture only, no intermediate prepositions)
        // Matches: "contact Kyleen", "call John", "invite Sarah"
        // Does NOT match: "email for Kyleen" (has preposition in between)
        // Group 4d: the person-directed verbs (contact, call, invite, notify, thank, email, tell, ask, meet, remind) in any inflection; the
        // first letter may be upper case so a sentence-initial "Thank Grace" / "Contact Hope" matches.
        // The optional "." is the one normalizePath_C step 5 inserts between a lowercase verb and a Title-Case word it does not know
        // ("Please thank. Hilario"); the same tolerance already exists for job titles.
        { pattern: new RegExp(String.raw`\b(?:[Cc]ontact(?:s|ed|ing)?|[Cc]all(?:s|ed|ing)?|[Ii]nvite[sd]?|[Ii]nviting|[Nn]otif(?:y|ies|ied|ying)|[Tt]hank(?:s|ed|ing)?|[Ee]-?mail(?:s|ed|ing)?|[Tt]ell(?:s|ing)?|[Tt]old|[Aa]sk(?:s|ed|ing)?|[Mm]eet(?:s|ing)?|[Mm]et|[Rr]emind(?:s|ed|ing)?)\.?\s+(${NAME_WORD})${NAME_RB}`, 'gu'), name: 'action_verb' },
        // "from [Name]" context - captures name after "from"
        { pattern: new RegExp(String.raw`\bfrom\s+(${NAME_WORD})${NAME_RB}`, 'gu'), name: 'from_context' },
        // Round 5 (item 2): "my roommate Clarisse", "our landlord Teodoro", "the neighbor Gilbert", "my brother-in-law Casimiro"
        { pattern: new RegExp(String.raw`(?<![\p{L}\p{M}])(?:[Mm]y|[Oo]ur|[Hh]is|[Hh]er|[Tt]heir|[Yy]our|[Tt]he|[Aa]n?)\s+(?:\p{L}+\s+)?(?:\p{L}+-)?${R5_REL}\s+(${NAME_WORD})${NAME_RB}`, 'gu'), name: 'relationship' }
      ];
      
      for (const patternObj of directiveContextPatterns) {
        const pattern = patternObj.pattern;
        let match;
        while ((match = pattern.exec(textNLP)) !== null) {
          const name = match[1].trim();

          // Filter: Name must be 2+ characters
          if (name.length < 2) continue;
          // a bare language / nationality word is not a person (the directive pass takes a single word, so no other name word can be present)
          if (G_LANG_NAT.has(name.toLowerCase()) && patternObj.name !== 'action_verb') continue;
          // Small item 3: "this is <Name> from <Org>": the word after "from" is the organization, not a second person
          if (patternObj.name === 'from_context' && G_INTRO_BEFORE_FROM_RE.test(textNLP.slice(Math.max(0, match.index - 80), match.index))) continue;

          // Filter: Reject common non-names and placeholder words
          if (shouldFilterCommonName(name)) continue;

          // Filter: Reject if it's a known non-name word (adjectives, verbs, discourse markers)
          if (nonNameWordsDirective.has(name.toLowerCase())) continue;
          if (NON_NAME_WORDS.has(name.toLowerCase())) continue;

          // Filter: Reject known organizations and AI models
          const knownOrganizations = new Set(['azure', 'google', 'amazon', 'microsoft', 'apple', 'claude', 'gpt', 'gemini', 'bard']);
          if (knownOrganizations.has(name.toLowerCase())) continue;
          // Round 7: "a dropdown with Savannah, Phoenix and Paris ... the default city": the first item of a list inside a place / option context is not addressed
          if ((patternObj.name === 'preposition' || patternObj.name === 'from_context') && /^\s*(?:,\s*\p{Lu}|(?:and|or|&)\s+\p{Lu})/u.test(textNLP.slice(match.index + match[0].length, match.index + match[0].length + 12)) &&
              R7_PLACE_LIST_CUE_RE.test(textNLP.slice(Math.max(0, match.index - 100), match.index + match[0].length + 100)) && !G_AND_REL_RE.test(textNLP.slice(Math.max(0, match.index - 100), match.index)) && !G_AND_VERB_RE.test(textNLP.slice(Math.max(0, match.index - 40), match.index))) continue;
          // Round 5: after a relationship word the Title-Case word is a name unless it is evidently an ordinary word ("the tenant Agreement")
          if (patternObj.name === 'relationship' && (EXTENSIVE_JOB_TITLES.has(name.toLowerCase()) || isPlaceOrOrgWord(name) || !r5LooksLikeName(name))) continue;

          // Group 4d: after a person-directed verb the word is kept unless it is evidently an addressee that is not a person's name:
          // a voice assistant / AI, a kinship or deity word, a generic support/role word, a dictionary job title, or a closed-class
          // word (pronoun, determiner, adverb, date...: "Tell Me", "Thank You", "Ask Again"). Ordinary words that are also names
          // (Hope, Joy, Rose) are NOT rejected here: the verb is the cue.
          if (patternObj.name === 'action_verb' && isAddresseeNonName(name)) continue;
          // "called" also NAMES things: "The event is called X", "a group called X" are not people being addressed
          if (patternObj.name === 'action_verb' && /^[Cc]alled/.test(match[0]) &&
              /(?:\b(?:is|are|was|were|be|been|being|so|also)|\b(?:a|an|the|this|that|our|my|his|her|their)\s+\p{L}+)\s+$/u.test(textNLP.slice(Math.max(0, match.index - 40), match.index))) continue;
          
          // Filter: Avoid duplicates
          if (findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) continue;
          
          method45Count++;
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (Directive Context)',
            risk: 'low',
            rawMatch: name,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            extractionMethod: 'directive_context',
            validatedMethod: patternObj.name,
            validated: false
          });
          console.debug(`[TrustPrompt/PATH_C] METHOD 4.5 found via ${patternObj.name}: "${name}"`);
        }
      }
      console.debug('[TrustPrompt/PATH_C] METHOD 4.5 found:', method45Count);
      r5AddHeaderNames(textNLP, findings);   // Round 5 (item 11)

      // Group 3 (D6): titles, honorifics, leading verbs and ordinary words must not be reported as person names.
      if (PERSON_LIST_ENABLED) extractNameLists(textNLP, findings);
      extractNamePairsWithAnd(textNLP, findings);
      if (PERSON_LOWERCASE_INTRO_ENABLED) extractLowercaseSelfIntros(textNLP, findings);
      joinNamesAcrossY(findings, textNLP);
      extractLowercaseCuedNames(textNLP, findings);
      splitPersonFindingsAtY(findings);
      trimJobSpansOverNames(findings);
      { const refined = refinePersonCandidates(findings, textNLP); findings.length = 0; findings.push(...refined); }
      // Group 13: e-mail addresses and lowercase ordinary words are not organization mentions (runs before Group 1 so it sees the final organizations).
      { const ext = extendOrganizationsToCorporateSuffix(findings, textNLP); findings.length = 0; findings.push(...ext); }
      { const orgKept = refineOrganizationFindings(findings, textNLP); findings.length = 0; findings.push(...orgKept); }
      // Cause A: a "<name> <business noun>" run is not a person (the organization, if there is evidence, comes from the structural pass).
      { const kept = dropPersonsEndingInBusinessHead(findings, textNLP); findings.length = 0; findings.push(...kept); }
      { const kept = dropAgencyPersons(findings); findings.length = 0; findings.push(...kept); }
      { const kept = dropGenericDepartments(findings); findings.length = 0; findings.push(...kept); }
      addAppositiveOrganizations(findings, textNLP);
      addFramedSingleBrands(findings, textNLP);
      trimLeadingRoleNoun(findings);
      addSurnameFirstNames(findings, textNLP);
      addAndNeighborNames(findings, textNLP);
      addLowercaseOrganizations(findings, textNLP);
      addAppositiveJobs(findings, textNLP);
      addRecordOrganizations(findings, textNLP);
      addSaintOrganizations(findings, textNLP);
      { const kept = stripLeadingImperativeFromOrganizations(findings, textNLP); findings.length = 0; findings.push(...kept); }
      // Group 1 (D1/D2): organizations and places must not also be reported as person names.
      { const kept = suppressPersonsAsOrganizationsOrPlaces(findings, textNLP); findings.length = 0; findings.push(...kept); }
      { const kept = dropPersonsThatAreDictionaryOrganizations(findings, textNLP); findings.length = 0; findings.push(...kept); }
      // Phase 2: a person finding that is a place, street, dish, festival, disease, nationality, language or religion word is not a person.
      { const kept = vetoPersonEntityTypes(findings, textNLP); findings.length = 0; findings.push(...kept); }
      trimJobNationalityPrefix(findings);
      { const kept = smallVetoes(findings, textNLP); findings.length = 0; findings.push(...kept); }
      { const kept = contextLayer(findings, textNLP); findings.length = 0; findings.push(...kept); }
      applyJobLow(findings, textNLP);

    } catch (error) {
      console.error('[TrustPrompt/PATH_C] Scan error:', error);
    }

    // One person, one finding: a person name that is only a word or run of words from a longer
    // person name in the same text ("Maria", "Santos" inside "Maria Santos") is the same person.
    {
      const words = s => s.trim().toLowerCase().replace(/[.,;:!?'"’]+/g, ' ').split(/\s+/).filter(Boolean);
      const isWordRun = (shortW, longW) => {
        if (shortW.length === 0 || shortW.length >= longW.length) return false;
        for (let i = 0; i + shortW.length <= longW.length; i++) {
          if (shortW.every((w, k) => w === longW[i + k])) return true;
        }
        return false;
      };
      const personFindings = findings.filter(f => f.patternId === 'nlp_person_name' && f.rawMatch);
      const kept = findings.filter(f => {
        if (f.patternId !== 'nlp_person_name' || !f.rawMatch) return true;
        const own = words(f.rawMatch);
        return !personFindings.some(o => o !== f && o.rawMatch && isWordRun(own, words(o.rawMatch)));
      });
      findings.length = 0; findings.push(...kept);
    }

    // Place names (cities, provinces, regions) are not scored and not returned as findings, but they are
    // reported here so a lone city such as "Tarlac City" is visible in the console log.
    logPlaceNames(textNLP);

    console.log('[TrustPrompt/PATH_C] ★★★ SCAN FUNCTION RETURNING ★★★');
    console.log('[TrustPrompt/PATH_C] Total findings from scan():', findings.length);
    findings.forEach((f, i) => console.log(`  [${i}] ${f.patternId}: ${f.rawMatch}`));
    
    return findings;
  }

  // ════════════════════════════════════════════════════════════════════════════
  // LEGACY SCAN METHODS (kept for backward compatibility if needed)
  // ════════════════════════════════════════════════════════════════════════════
  
  function scanLegacy(textNLP) {
    // Validate input
    if (!textNLP || typeof textNLP !== 'string' || textNLP.trim().length === 0) {
      console.debug('[TrustPrompt/PATH_C] SIMPLIFIED scan() - Empty input');
      return [];
    }

    console.debug('[TrustPrompt/PATH_C] SIMPLIFIED scan() starting - using 3 core methods only');

    const findings = [];

    try {
      // ═══════════════════════════════════════════════════════════════════════
      // LEGACY: 3 CORE DETECTION METHODS ONLY
      // ═══════════════════════════════════════════════════════════════════════
      
      let method1Count = 0;  // Honorifics
      let method2Count = 0;  // Name triggers  
      let method3Count = 0;  // Job titles
      let method4Count = 0;  // Standalone names

      // ─────────────────────────────────────────────────────────────────────
      // METHOD 1: extractNamesWithHonorific() - "Ms Padua", "Dr. Smith", etc.
      // ─────────────────────────────────────────────────────────────────────
      console.debug('[TrustPrompt/PATH_C] METHOD 1: Extracting honorific patterns...');
      const honorificNames = extractNamesWithHonorific(textNLP);
      
      for (const name of honorificNames) {
        // ★ NEW GUARD: Reject religion/identity terms even with honorifics
        if (typeof TrustIdentityTerms !== 'undefined' && TrustIdentityTerms.containsIdentityTerm(name)) {
          continue;  // Skip religion/identity terms like "Roman Catholic"
        }
        if (!findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) {
          method1Count++;
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (NLP - Honorific)',
            risk: 'low',
            rawMatch: name,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            validated: false
          });
        }
      }
      console.debug('[TrustPrompt/PATH_C] METHOD 1 found:', method1Count);

      // ─────────────────────────────────────────────────────────────────────
      // METHOD 2: Name trigger patterns - "I am John", "call me Maria", "my name is Alice"
      // ─────────────────────────────────────────────────────────────────────
      console.debug('[TrustPrompt/PATH_C] METHOD 2: Extracting name trigger patterns...');
      
      const nameTriggerPatterns = [
        /\bmy\s+name\s+is\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/gi,
        /\b(?:i\s+)?(?:am|'m)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/gi,
        /\bcall\s+me\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/gi,
        /\bi['']m\s+called\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/gi,
      ];
      
      for (const pattern of nameTriggerPatterns) {
        let match;
        while ((match = pattern.exec(textNLP)) !== null) {
          const name = match[1].trim();
          if (name.length >= 2 && !shouldFilterCommonName(name)) {
            // ★ NEW GUARD: Reject religion/identity terms
            if (typeof TrustIdentityTerms !== 'undefined' && TrustIdentityTerms.containsIdentityTerm(name)) {
              continue;  // Skip religion/identity terms
            }
            if (!findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) {
              method2Count++;
              findings.push({
                patternId: 'nlp_person_name',
                label: 'Person Name (NLP - Trigger)',
                risk: 'low',
                rawMatch: name,
                safeVersion: '[NAME REDACTED]',
                source: 'C_linguistic',
                validated: false
              });
            }
          }
        }
      }
      console.debug('[TrustPrompt/PATH_C] METHOD 2 found:', method2Count);

      // ─────────────────────────────────────────────────────────────────────
      // METHOD 3: Job title patterns - "[Name] is a/an/the/my [job]"
      // ─────────────────────────────────────────────────────────────────────
      console.debug('[TrustPrompt/PATH_C] METHOD 3: Extracting job title patterns...');
      
      // Pattern allows: "X is a job", "X is my job", "X is the job", etc.
      // This handles: "Maria is a software engineer", "Kyleen is my engineer"
      const jobTitlePattern = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+is\s+(?:a|an|the|my|your|his|her|its|our|their)?\s*([a-z]+(?:\s+[a-z]+)*?)(?:\s+(?:at|in|and|on|for|of|or)|\.|,|;|$)/gi;
      
      let match;
      while ((match = jobTitlePattern.exec(textNLP)) !== null) {
        const subjectName = match[1].trim();
        const jobTitle = match[2].trim();
        
        // FILTER: Reject if subject is a pronoun or common word
        const pronouns = new Set(['i', 'me', 'you', 'he', 'she', 'it', 'we', 'they', 'him', 'her', 'us', 'them', 'this', 'that', 'these', 'those', 'what', 'which', 'who', 'whom', 'whose']);
        if (pronouns.has(subjectName.toLowerCase())) {
          continue;  // Skip pronouns - they're not names
        }
        
        // Clean up job title (remove trailing prepositions)
        let cleanJob = jobTitle.replace(/\s+(?:at|in|and|on|for|of|or)$/i, '').trim();
        
        // Extract the name if it passes filters
        if (subjectName.length >= 2 && !shouldFilterCommonName(subjectName)) {
          // ★ NEW GUARD: Reject religion/identity terms
          if (typeof TrustIdentityTerms !== 'undefined' && TrustIdentityTerms.containsIdentityTerm(subjectName)) {
            // Skip religion/identity terms
          } else {
            const nameLower = subjectName.toLowerCase();
            if (!findings.some(f => f.rawMatch.toLowerCase() === nameLower)) {
              // Split multi-word names into individual names
              const nameParts = subjectName.split(/\s+/);
              for (const part of nameParts) {
                if (part.length >= 2 && /^[A-Z]/.test(part) && !shouldFilterCommonName(part)) {
                  if (!findings.some(f => f.rawMatch.toLowerCase() === part.toLowerCase())) {
                    method3Count++;
                    findings.push({
                      patternId: 'nlp_person_name',
                      label: 'Person Name (NLP - Subject)',
                      risk: 'low',
                      rawMatch: part,
                      safeVersion: '[NAME REDACTED]',
                      source: 'C_linguistic',
                      validated: false
                    });
                  }
                }
              }
            }
          }
        }
        if (cleanJob.length >= 2 && !shouldFilterCommonJobTitle(cleanJob, { isFromPredicate: true })) {
          const jobLower = cleanJob.toLowerCase();
          if (!findings.some(f => f.rawMatch.toLowerCase() === jobLower)) {
            // Additional filters: reject adjectives, linguistic terms, and common non-job words
            const adjectives = new Set(['beautiful', 'happy', 'sad', 'good', 'bad', 'nice', 'ugly', 'smart', 'dumb', 'fast', 'slow', 'rich', 'poor', 'tall', 'short', 'fat', 'thin', 'strong', 'weak', 'old', 'young', 'new', 'big', 'small', 'red', 'blue', 'green', 'yellow', 'hot', 'cold', 'wet', 'dry', 'clean', 'dirty']);
            const linguisticTerms = new Set(['pronoun', 'noun', 'verb', 'adjective', 'adverb', 'preposition', 'conjunction', 'article', 'determiner', 'interjection', 'word', 'phrase', 'sentence', 'clause', 'subject', 'predicate', 'object', 'tense', 'mood', 'voice']);
            const nonJobWords = new Set(['number', 'letter', 'character', 'string', 'text', 'code', 'data', 'file', 'format', 'type', 'value', 'variable', 'function', 'method', 'class', 'property']);
            
            if (!adjectives.has(jobLower) && !linguisticTerms.has(jobLower) && !nonJobWords.has(jobLower)) {
              method3Count++;
              findings.push({
                patternId: 'nlp_job_title',
                label: 'Job Title (NLP - Predicate)',
                risk: 'low',
                rawMatch: cleanJob,
                safeVersion: '[JOB TITLE REDACTED]',
                source: 'C_linguistic',
                validated: false
              });
            }
          }
        }
      }
      console.debug('[TrustPrompt/PATH_C] METHOD 3 found:', method3Count);

      // ─────────────────────────────────────────────────────────────────────
      // METHOD 3.5: SURNAME-ONLY EXTRACTION - "Balais", last names after verbs
      // Patterns: "[Name] is", "[Name] said", "[Name] told", "[Name] asked"
      // These typically indicate surnames used alone in professional/formal context
      // ★ DISABLED: This is causing "Balais" to be detected instead of "Maricel Balais"
      // The parent METHOD 3 already handles this case
      // ─────────────────────────────────────────────────────────────────────
      console.debug('[TrustPrompt/PATH_C] METHOD 3.5: DISABLED - skipping surname-only patterns');
      
      /*
      const surnameContextPatterns = [
        /\b([A-Z][a-z]+)\s+(?:is\s+(?:a|an|the|my|your|his|her|our|their)|said|told|asked|explained|mentioned|noted|indicated|suggested|proposed|added|answered|remarked|observed|stated|declared|communicated|reported|revealed|announced|expressed|emphasized|revealed|outlined|described)(?:\s|$)/gi,
        // "the [Surname]" + work context (e.g., "the Balais mentioned librarian")
        /\bthe\s+([A-Z][a-z]+)\s+(?:mentioned|noted|said|explained|who|that|of|in|at)/gi,
      ];
      
      for (const pattern of surnameContextPatterns) {
        while ((match = pattern.exec(textNLP)) !== null) {
          const possibleSurname = match[1].trim();
          
          // Filters for surname-only detection
          const isNotCommon = !shouldFilterCommonName(possibleSurname);
          const isNotPronoun = !['i', 'me', 'you', 'he', 'she', 'it', 'we', 'they', 'him', 'her', 'us', 'them'].includes(possibleSurname.toLowerCase());
          const isProperLength = possibleSurname.length >= 2;
          const isCapitalized = /^[A-Z]/.test(possibleSurname);
          
          if (isNotCommon && isNotPronoun && isProperLength && isCapitalized) {
            const nameLower = possibleSurname.toLowerCase();
            if (!findings.some(f => f.rawMatch.toLowerCase() === nameLower)) {
              method3Count++;
              findings.push({
                patternId: 'nlp_person_name',
                label: 'Person Name (NLP - Surname Context)',
                risk: 'low',
                rawMatch: possibleSurname,
                safeVersion: '[NAME REDACTED]',
                source: 'C_linguistic',
                validated: false
              });
            }
          }
        }
      }
      console.debug('[TrustPrompt/PATH_C] METHOD 3.5 found:', method3Count);
      */

      // ─────────────────────────────────────────────────────────────────────
      // METHOD 4: Standalone person names - Single capitalized words like "Kyleen"
      // ─────────────────────────────────────────────────────────────────────
      console.debug('[TrustPrompt/PATH_C] METHOD 4: Extracting standalone names...');
      
      // Simple pattern: Any capitalized word
      const standaloneNamePattern = /\b([A-Z][a-z]+)\b/g;
      let standaloneName;
      
      while ((standaloneName = standaloneNamePattern.exec(textNLP)) !== null) {
        const name = standaloneName[1].trim();
        
        // Filter out measurement words, verbs, and skip very common words
        const measurementWords = new Set(['number', 'phone', 'digit', 'code', 'value', 'amount', 'count', 'total', 'sum', 'average', 'result']);
        
        // Technical/credential context keywords - often capitalized but not person names
        const technicalContextWords = new Set([
          // Payment/service providers
          'stripe', 'twilio', 'sendgrid', 'mailgun', 'braintree', 'paypal', 'square', 'adyen',
          // Authentication/security terms
          'bearer', 'authorization', 'authentication', 'private', 'public', 'secret', 'token', 'key',
          // Connection/configuration terms
          'connection', 'endpoint', 'hostname', 'database', 'server', 'client', 'request', 'response',
          // Data/format terms
          'json', 'xml', 'protocol', 'scheme', 'format', 'content', 'header', 'body', 'query',
          // Common credential field names
          'default', 'account', 'user', 'admin', 'master', 'default', 'test', 'live',
          // URL/domain related
          'http', 'https', 'ftp', 'ssh', 'port', 'host', 'domain', 'url', 'path',
          // Generic assignment context
          'generic', 'example', 'sample', 'test', 'fake', 'mock', 'dummy',
          // Encryption/encoding
          'base64', 'encode', 'decode', 'encrypt', 'decrypt', 'hash', 'signature',
        ]);
        const commonVerbs = new Set(['give', 'get', 'make', 'take', 'go', 'see', 'know', 'think', 'come', 'say', 'find', 'tell', 'ask', 'work', 'call', 'try', 'let', 'put', 'mean', 'keep', 'seem', 'help', 'talk', 'turn', 'start', 'show', 'hear', 'play', 'run', 'move', 'like', 'live', 'believe', 'hold', 'bring', 'begin', 'read', 'write', 'spend', 'stand', 'lose', 'pay', 'meet', 'include', 'continue', 'set', 'learn', 'change', 'lead', 'understand', 'watch', 'follow', 'stop', 'create', 'speak', 'open', 'walk', 'win', 'offer', 'remember', 'love', 'consider', 'appear', 'buy', 'wait', 'serve', 'die', 'send', 'expect', 'build', 'stay', 'fall', 'cut', 'reach', 'kill', 'cover', 'catch', 'draw', 'break', 'grow', 'lift', 'raise', 'search', 'sell', 'seek', 'settle', 'generate', 'provide', 'produce', 'display', 'render', 'compose', 'extract', 'parse', 'analyze', 'review', 'translate', 'compile', 'deploy', 'fetch', 'query', 'upload', 'download', 'install', 'uninstall', 'configure', 'validate', 'optimize', 'format', 'convert', 'import', 'export', 'transfer', 'sync', 'backup', 'restore', 'delete', 'remove', 'copy', 'paste', 'merge', 'split', 'append', 'prepend', 'replace', 'update', 'modify', 'process', 'execute', 'run', 'compile', 'link', 'debug', 'test', 'trace', 'profile', 'monitor', 'measure', 'verify', 'validate', 'confirm', 'check', 'scan', 'detect', 'identify', 'recognize', 'classify', 'categorize', 'sort', 'filter', 'map', 'reduce', 'aggregate', 'calculate', 'compute', 'evaluate', 'assess', 'analyze', 'examine', 'inspect', 'explore', 'investigate', 'research', 'document', 'comment', 'annotate', 'label', 'tag', 'mark', 'highlight', 'emphasize', 'focus', 'concentrate', 'prioritize', 'order', 'arrange', 'organize', 'structure', 'format', 'serialize', 'deserialize', 'use']);
        const pronouns = new Set(['i', 'me', 'you', 'he', 'she', 'it', 'we', 'they', 'him', 'her', 'us', 'them', 'this', 'that', 'these', 'those', 'what', 'which', 'who', 'whom', 'whose', 'my', 'your', 'his', 'its', 'our', 'their']);
        const commonWords = new Set(['i', 'me', 'you', 'he', 'she', 'it', 'we', 'they', 'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could', 'should', 'may', 'might', 'must', 'can', 'of', 'to', 'in', 'at', 'by', 'for', 'on', 'with', 'from', 'up', 'about', 'into', 'through', 'during', 'and', 'or', 'but', 'not', 'please', 'thanks', 'thank', 'sorry', 'excuse', 'hi', 'hello', 'hey', 'ok', 'okay', 'yes', 'no', 'maybe', 'sure', 'right', 'wrong', 'true', 'false', 'good', 'bad', 'well', 'just', 'only', 'even', 'such', 'back', 'also', 'too', 'more', 'most', 'very', 'so', 'as', 'if', 'then', 'else', 'because', 'since', 'after', 'before', 'while', 'when', 'where', 'why', 'how', 'what', 'which', 'who', 'whom', 'whose']);
        
        // ★ FIX: Personal attribute words - NOT person names (e.g., "My birthday", "Your address")
        const personalAttributeWords = new Set(['name', 'birthday', 'age', 'email', 'phone', 'address', 'job', 'title', 'company', 'department', 'ssn', 'password', 'pin', 'account', 'number', 'id', 'license', 'gender', 'sex', 'height', 'weight', 'color', 'eyes', 'hair', 'health', 'condition', 'salary', 'income', 'location', 'country', 'city', 'state', 'zip', 'religion', 'belief', 'nationality', 'status', 'relationship', 'spouse', 'parent', 'child', 'sibling', 'emergency', 'contact', 'reference', 'description', 'notes', 'comments', 'details', 'information']);
        
        const lowerName = name.toLowerCase();
        
        // ★ FIX: Check if name starts with possessive pronoun (e.g., "My birthday", "Your address")
        // These are personal attributes, NOT person names
        const possessivePronounWords = ['my', 'your', 'his', 'her', 'its', 'our', 'their'];
        const nameWords = lowerName.split(/\s+/);
        if (nameWords.length >= 1 && possessivePronounWords.includes(nameWords[0])) {
          continue;  // Skip phrases starting with possessive pronouns
        }
        
        // ★ FIX: Check if name contains personal attribute words (e.g., "My birthday", "Your email")
        if (nameWords.some(word => personalAttributeWords.has(word))) {
          continue;  // Skip if any word is a personal attribute descriptor
        }
        
        // Skip if it's a known organization or AI model name - don't detect as person name
        const knownOrganizations = new Set([
          // Major cloud & tech companies
          'azure', 'google', 'anthropic', 'amazon', 'microsoft', 'apple', 'facebook', 'twitter', 'meta', 'netflix', 'spotify', 'uber', 'airbnb', 'slack', 'zoom', 'dropbox', 'github', 'gitlab', 'docker', 'kubernetes', 'tensorflow', 'pytorch', 'openai', 'deepmind', 'ibm', 'oracle', 'salesforce', 'adobe', 'intel', 'nvidia', 'qualcomm', 'cisco', 'juniper', 'vmware', 'redhat', 'canonical', 'mozilla', 'apache', 'linux', 'unix', 'windows', 'macos', 'ios', 'android', 'chromeos', 'firefox', 'chrome', 'safari', 'edge', 
          // Databases & data platforms
          'postgresql', 'mongodb', 'mysql', 'redis', 'elasticsearch', 'kafka', 'spark', 'hadoop', 'hive', 'pig', 'impala', 'cassandra', 'dynamodb', 'firestore', 'pinecone', 'weaviate', 'milvus', 'qdrant', 'chroma',
          // AWS services
          'cognito', 'lambda', 'ec2', 's3', 'rds', 'ecs', 'eks', 'sns', 'sqs', 'cloudformation',
          // DevOps & infrastructure
          'terraform', 'ansible', 'puppet', 'chef', 'jenkins', 'bitbucket', 'jira', 'confluence', 'trello', 'asana', 'notion',
          // Communication platforms
          'teams', 'discord', 'telegram', 'whatsapp', 'signal',
          // AI/ML platforms & APIs
          'hugging', 'face', 'replicate', 'stability', 'together', 'modal', 'baseten', 'cohere', 'huggingface', 'labs', 'inference',
          // Additional ML platforms
          'gradient', 'paperspace', 'runwayml', 'levity', 'flyte', 'polyaxon', 'weights', 'biases',
          // Other platforms
          'heroku', 'vercel', 'netlify', 'railway', 'render'
        ]);
        
        // AI model names - these are products, not person names
        const aiModelNames = new Set(['claude', 'gpt', 'gemini', 'bard', 'llama', 'mistral', 'vicuna', 'falcon', 'alpaca', 'bert', 'roberta', 'distilbert', 'xlnet', 't5', 'bart', 'pegasus', 'marian', 'mgeneration', 'gpt2', 'gpt3', 'gpt4', 'davinci', 'curie', 'babbage', 'ada']);
        
        if (knownOrganizations.has(lowerName) || aiModelNames.has(lowerName)) {
          continue;  // Skip known organizations and AI models
        }

        // ★ NEW GUARD: Reject religion/identity terms (e.g., "Roman Catholic")
        // These should be detected by gazetteer as gazetteer_religion, not as person names
        if (typeof TrustIdentityTerms !== 'undefined' && TrustIdentityTerms.containsIdentityTerm(name)) {
          continue;  // Skip religion/identity terms like "Roman Catholic", "Filipino"
        }
        
        if (measurementWords.has(lowerName) || commonWords.has(lowerName) || commonVerbs.has(lowerName) || pronouns.has(lowerName) || technicalContextWords.has(lowerName)) {
          continue;  // Skip measurement/common words/verbs/pronouns/technical context
        }
        
        if (name.length >= 2 && !shouldFilterCommonName(name)) {
          if (!findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) {
            method4Count++;
            findings.push({
              patternId: 'nlp_person_name',
              label: 'Person Name (Standalone)',
              risk: 'low',
              rawMatch: name,
              safeVersion: '[NAME REDACTED]',
              source: 'C_linguistic',
              validated: false
            });
          }
        }
      }
      console.debug('[TrustPrompt/PATH_C] METHOD 4 found:', method4Count);
      
      // ─────────────────────────────────────────────────────────────────────
      // METHOD 4.5: Names in directive contexts (e.g., "for Jerralyn", "to John")
      // ─────────────────────────────────────────────────────────────────────
      // Catches single-word names following action verbs and prepositions
      // Examples: "generate an email for Jerralyn", "send message to John", "contact Sarah"
      console.debug('[TrustPrompt/PATH_C] METHOD 4.5: Extracting names from directive contexts...');
      let method45Count = 0;
      
      // Filter: Non-name words that shouldn't be detected as person names
      const nonNameWords = new Set([
        'heavy', 'light', 'small', 'large', 'big', 'little', 'new', 'old', 'young', 'ancient',
        'fast', 'slow', 'quick', 'rapid', 'bright', 'dark', 'long', 'short', 'tall', 'wide',
        'hot', 'cold', 'warm', 'cool', 'thick', 'thin', 'strong', 'weak', 'tight', 'loose',
        'good', 'bad', 'better', 'worse', 'best', 'worst', 'nice', 'ugly', 'pretty', 'beautiful',
        'smart', 'dumb', 'clever', 'silly', 'funny', 'serious', 'happy', 'sad', 'angry', 'calm',
        'experiencing', 'reporting', 'stating', 'saying', 'telling', 'asking', 'calling'
      ]);
      
      const directiveContextPatterns = [
        // Prepositions: "for [Name]", "to [Name]", "with [Name]"
        /\b(?:for|to|with)\s+([A-Z][a-z]+)\b/gi,
        // Action verbs with direct object: "contact [Name]", "email [Name]", "call [Name]", "invite [Name]"
        /\b(?:contact|email|call|message|invite|notify|reach\s+out\s+to|send\s+to)\s+([A-Z][a-z]+)\b/gi,
        // "from [Name]" context
        /\bfrom\s+([A-Z][a-z]+)\b/gi
      ];
      
      for (const pattern of directiveContextPatterns) {
        let match;
        while ((match = pattern.exec(textNLP)) !== null) {
          const name = match[1].trim();
          
          // Filter: Name must be 2+ characters
          if (name.length < 2) continue;
          
          // Filter: Reject common non-names and placeholder words
          if (shouldFilterCommonName(name)) continue;
          
          // Filter: Reject if it's a known non-name word (adjectives, verbs, discourse markers)
          if (nonNameWords.has(name.toLowerCase())) continue;
          
          // Filter: Reject known organizations and AI models
          const knownOrganizations = new Set(['azure', 'google', 'amazon', 'microsoft', 'apple', 'claude', 'gpt', 'gemini', 'bard']);
          if (knownOrganizations.has(name.toLowerCase())) continue;
          
          // Filter: Avoid duplicates
          if (findings.some(f => f.rawMatch.toLowerCase() === name.toLowerCase())) continue;
          
          method45Count++;
          findings.push({
            patternId: 'nlp_person_name',
            label: 'Person Name (Directive Context)',
            risk: 'low',
            rawMatch: name,
            safeVersion: '[NAME REDACTED]',
            source: 'C_linguistic',
            validated: false
          });
        }
      }
      console.debug('[TrustPrompt/PATH_C] METHOD 4.5 found:', method45Count);
      
      // ─────────────────────────────────────────────────────────────────────
      // METHOD 5: Organization extraction (CRITICAL - was missing!)
      // ─────────────────────────────────────────────────────────────────────
      console.debug('[TrustPrompt/PATH_C] METHOD 5: Extracting organizations...');
      let method5Count = 0;
      
      // Extract organizations from contextual patterns
      const contextOrgs = extractOrganizationContexts(textNLP);
      for (const org of contextOrgs) {
        const orgName = typeof org === 'string' ? org : org.name;
        if (orgName && orgName.length >= 2 && !shouldFilterCommonOrganization(orgName) && !isCodePattern(textNLP, orgName)) {
          if (!findings.some(f => f.rawMatch.toLowerCase() === orgName.toLowerCase())) {
            method5Count++;
            findings.push({
              patternId: 'nlp_organization',
              label: 'Organization (NLP)',
              risk: 'low',
              rawMatch: orgName,
              safeVersion: '[ORGANIZATION REDACTED]',
              source: 'C_linguistic',
              validated: false
            });
          }
        }
      }
      console.debug('[TrustPrompt/PATH_C] METHOD 5 found:', method5Count);
      
      console.debug('[TrustPrompt/PATH_C] SIMPLIFIED scan complete - found', 
        `honorifics:${method1Count}`, 
        `triggers:${method2Count}`, 
        `jobs:${method3Count}`,
        `standalone:${method4Count}`,
        `orgs:${method5Count}`,
        `total:${findings.length}`
      );
      
      // Deduplicate within PATH C
      const deduplicated = deduplicateWithinPath(findings);
      
      console.debug('[TrustPrompt/PATH_C] After dedup:', deduplicated.length, 'findings');
      return deduplicated;
      
    } catch (error) {
      console.error('[TrustPrompt/PATH_C] SIMPLIFIED scan error:', error.message);
      console.error(error.stack);
      return [];  // Fail gracefully
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  // Initialize extensive data sources from JS-based term data
  // Runs synchronously since terms-occupations.js and terms-organizations.js are already loaded
  console.log('[TrustLinguisticDetector] Starting JS initialization...');
  
  // Initialize the JS-based term data synchronously
  initializeExtensiveJobTitles();
  initializeExtensiveOrganizations();
  
  console.log('[TrustLinguisticDetector] ✅ JS initialization complete (synchronous)');
  console.log(`[TrustLinguisticDetector] Loaded ${EXTENSIVE_JOB_TITLES.size} job titles and ${EXTENSIVE_ORGANIZATIONS.size} organizations`);
  console.log(`[TrustLinguisticDetector] Contains 'gynecologist': ${EXTENSIVE_JOB_TITLES.has('gynecologist')}`);
  console.log(`[TrustLinguisticDetector] Contains 'accenture': ${EXTENSIVE_ORGANIZATIONS.has('accenture')}`);
  console.log(`[TrustLinguisticDetector] EXTENSIVE_ORGANIZATIONS_ARRAY first 10: ${EXTENSIVE_ORGANIZATIONS_ARRAY.slice(0, 10).join(', ')}`);

  // Expose a wait function that returns immediately (for backwards compatibility)
  const waitForCSVInit = () => Promise.resolve(true);

  // Build stamp: a short hash of the code that decides a scan (the source text of its main functions), so a console line shows which
  // detector a browser is really running (a stale extension build has a different hash).
  let _buildId = null;
  function buildId() {
    if (_buildId) return _buildId;
    let h = 0x811c9dc5;
    for (const fn of [scan, scanBase, scanCore, applyOwnerObservations, obNamingTopic, extractAppositiveRoleConstruct, refinePersonCandidates, findOrganizationsStructural]) {
      const src = String(fn);
      for (let i = 0; i < src.length; i++) { h ^= src.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    }
    return (_buildId = h.toString(16).padStart(8, '0'));
  }

  return { scan, waitForCSVInit, buildId, getSuppressed: () => G_SUPPRESSED.slice() };

})();

// ── IMMEDIATE EXPORT (before any async initialization) ──────────────────────────
// Export the detector immediately so it's available to scanner.js
// The CSV loading is asynchronous but the scan() function works without CSV data

if (typeof window !== 'undefined') {
  window.TrustLinguisticDetector = TrustLinguisticDetector;
  console.log('[STARTUP] TrustLinguisticDetector assigned to window immediately');
}

if (typeof globalThis !== 'undefined') {
  globalThis.TrustLinguisticDetector = TrustLinguisticDetector;
  console.log('[STARTUP] TrustLinguisticDetector assigned to globalThis immediately');
}
  
if (typeof window !== 'undefined') window.testLinguisticDetector = function() {
    const testText = 'i am kyleen. professor';
    console.log('[TEST] Running testLinguisticDetector...');
    console.log('[TEST] Input:', testText);
    
    if (!window.TrustLinguisticDetector || !window.TrustLinguisticDetector.scan) {
      console.error('[TEST] ERROR: TrustLinguisticDetector.scan is not available');
      return [];
    }
    
    const result = window.TrustLinguisticDetector.scan(testText);
    console.log('[TEST] Result:', result);
    console.log('[TEST] Findings count:', result.length);
    for (const f of result) {
      console.log(`  - ${f.patternId}: "${f.rawMatch}" → "${f.safeVersion}"`);
    }
    return result;
  };
  
  // Silent debug logging - only visible if DevTools shows debug level
  console.debug('[STARTUP] TrustLinguisticDetector initialized (test available as testLinguisticDetector())');

// Also export to globalThis for scanner.js compatibility
// Async CSV initialization - runs after detector is exported
// Graceful degradation: detector works without CSV data using pattern matching only
console.log('[STARTUP] linguistic-detector.js loaded and exported');
