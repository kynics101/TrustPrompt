// normalizer.js — TrustPrompt text normalisation pipeline v0.0.7
//
// ══ ARCHITECTURE ══════════════════════════════════════════════════════════════
//
//   rawText
//     │
//     ▼
//   sharedLayer()            — NFKC, invisible unicode, CRLF→LF, trim
//     │
//     ├─ normalizePath_A()   → textRegex (for Path A: regex + validators)
//     │    Minimal whitespace collapse, preserves digit-group separators
//     │    Code blocks isolated, smart quotes/dashes → ASCII
//     │
//     ├─ normalizePath_B()   → textGazetteer (for Path B: gazetteer + trigger phrases)
//     │    Conservative punctuation, preserves word boundaries
//     │    Context-aware, case mostly preserved
//     │
//     └─ normalizePath_C()   → textNLP (for Path C: Compromise.js NLP)
//          Well-formed English prose, sentence boundaries clear
//          Correct capitalization, punctuation normalized
//          Code blocks isolated so Compromise doesn't parse them
//
// ══ RETURN SHAPES ═════════════════════════════════════════════════════════════
//
//   normalize(rawText) → { masked, textRegex, textGazetteer, textNLP }
//     (backward compatible wrapper — calls path-specific functions)
//
//   normalizePath_A(rawText) → string  (for Path A: regex detection)
//   normalizePath_B(rawText) → string  (for Path B: gazetteer detection)
//   normalizePath_C(rawText) → string  (for Path C: Compromise NLP detection)
//
// ══ INDIVIDUAL LAYERS (exported for unit testing) ═════════════════════════════
//   sharedLayer(raw)           → string
//   normalizePath_A(raw)       → string
//   normalizePath_B(raw)       → string
//   normalizePath_C(raw)       → string
//
// =============================================================================

/* global TrustNormalizer */

const TrustNormalizer = (() => {

  // ── LAYER 1: SHARED ──────────────────────────────────────────────────────────
  // Language-agnostic structural cleanup. Runs once; all three copies branch here.

  /**
   * Invisible / zero-width characters that carry no semantic meaning.
   *
   * U+00AD  SOFT HYPHEN
   * U+200B  ZERO WIDTH SPACE
   * U+200C  ZERO WIDTH NON-JOINER
   * U+200D  ZERO WIDTH JOINER
   * U+200E  LEFT-TO-RIGHT MARK
   * U+200F  RIGHT-TO-LEFT MARK
   * U+2060  WORD JOINER
   * U+2061–U+2064  INVISIBLE mathematical operators
   * U+206A–U+206F  deprecated formatting characters
   * U+FEFF  BYTE ORDER MARK / ZERO WIDTH NO-BREAK SPACE
   */
  const INVISIBLE_RE = /[\u00AD\u200B-\u200F\u2060-\u2064\u206A-\u206F\uFEFF]/g;

  function sharedLayer(raw) {
    if (!raw || typeof raw !== "string") return "";
    return raw
      .normalize("NFKC")           // ﬁ→fi, ４→4, ²→2, fullwidth ASCII→ASCII
      .replace(INVISIBLE_RE, "")   // strip zero-width / invisible chars
      .replace(/\r\n/g, "\n")      // CRLF → LF
      .replace(/\r/g, "\n")        // lone CR → LF
      .trim();
  }

  // ── SHARED HELPERS ────────────────────────────────────────────────────────────

  /** Replace typographic quotes and dashes with ASCII equivalents. */
  function asciiPunctuation(str) {
    return str
      .replace(/[\u2018\u2019\u201A\u201B]/g, "'")          // single quotes → '
      .replace(/[\u201C\u201D\u201E\u201F]/g, '"')          // double quotes → "
      .replace(/[\u2010-\u2015\u2212]/g, "-")               // dashes + minus → -
      .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " "); // exotic spaces → space
  }

  /** Ratio of uppercase alpha chars to all alpha chars. */
  function uppercaseRatio(str) {
    const alpha = str.replace(/[^a-zA-Z]/g, "");
    if (!alpha.length) return 0;
    return str.replace(/[^A-Z]/g, "").length / alpha.length;
  }

  /**
   * Sentence case:
   *   - Lowercase everything
   *   - Capitalise after . ! ?
   *   - Restore standalone "I"
   */
  function toSentenceCase(str) {
    // Capitalize the first letter of every word (title case per word) rather
    // than only the sentence opener. When capsGuard fires on an all-caps prompt,
    // pure sentence-case lowercases every name mid-sentence ("FATIMA ALI" →
    // "fatima ali"), making them invisible to all regex paths that require an
    // initial uppercase letter. Word-level title casing ("Fatima Ali") preserves
    // the proper-noun signal Path C needs while still fixing the all-caps problem.
    return str
      .toLowerCase()
      .replace(/(?:^|(?<=[.!?\s]))([a-z])/gu, c => c.toUpperCase())
      .replace(/\bi\b/g, "I");
  }

  /**
   * ALL-CAPS guard: converts to sentence case when >70% of alpha chars are
   * uppercase AND text is longer than 10 chars.
   *
   * Special case: suppress if the text is a short label token like "TIN",
   * "SSS", "API" (≤4 uppercase letters optionally followed by non-alpha).
   * These are acronyms / ID labels that should stay uppercase.
   */
  function capsGuard(str) {
    // Suppress for short all-caps labels (e.g. "TIN: 123", "API key").
    // Guard: at most 4 uppercase letters, optionally followed by non-alpha chars,
    // AND the whole string is short (≤ 10 chars) so it cannot be a sentence.
    if (str.trim().length <= 10 && /^[A-Z]{1,4}[^a-z]*$/.test(str.trim())) {
      return { text: str, wasCapsConverted: false };
    }
    const fire = str.length > 10 && uppercaseRatio(str) > 0.70;
    return { text: fire ? toSentenceCase(str) : str, wasCapsConverted: fire };
  }

  // ── CONSTANTS FOR CODE BLOCK HANDLING ─────────────────────────────────────────
  const CODE_BLOCK_RE = /```[\s\S]*?```|`[^`\n]{10,}`/g;
  const CODE_PH = "[CODE_BLOCK]";  // Simple placeholder for code blocks

  // ── PATH A: REGEX ────────────────────────────────────────────────────────────
  // Prepares text for Path A (regex + validator).
  // Goal: Preserve digit-group separators, keep structure intact.

  function normalizePath_A(raw) {
    if (!raw || typeof raw !== "string") return "";
    
    let text = sharedLayer(raw);
    
    // Step 1: Extract code blocks (preserve structure, don't parse as regex targets)
    const codeBlocks = [];
    text = text.replace(CODE_BLOCK_RE, (match) => {
      codeBlocks.push(match);
      return `\n${CODE_PH}\n`;
    });
    
    // Step 2: Convert smart quotes/dashes to ASCII
    text = asciiPunctuation(text);
    
    // Step 3: PRESERVE digit-group separators
    // Don't collapse spaces/hyphens between digits
    // Keep: "4111 1111", "4111-1111", "+63 917 123 4567"
    
    // Step 4: Minimal whitespace collapse (keep newlines, collapse spaces/tabs)
    text = text.replace(/[ \t]+/g, " ");  // Only collapse spaces/tabs, not newlines
    text = text.replace(/\n+/g, "\n");    // Normalize multiple newlines to single
    
    // Step 5: ALL-CAPS guard
    const lines = text.split("\n");
    const processedLines = lines.map(line => {
      // Only apply capsGuard to non-code lines
      if (line === CODE_PH) return line;
      const { text: guardedLine } = capsGuard(line);
      return guardedLine;
    });
    text = processedLines.join("\n");
    
    // Step 6: Restore code blocks
    // Don't try to parse code blocks as regex targets
    text = text.trim();
    
    return text;
  }

  // ── PATH B: GAZETTEER ────────────────────────────────────────────────────────
  // Prepares text for Path B (gazetteer + trigger phrases).
  // Goal: Preserve word boundaries and context.

  function normalizePath_B(raw) {
    if (!raw || typeof raw !== "string") return "";
    
    let text = sharedLayer(raw);
    
    // Step 1: Extract code blocks
    const codeBlocks = [];
    text = text.replace(CODE_BLOCK_RE, (match) => {
      codeBlocks.push(match);
      return `\n${CODE_PH}\n`;
    });
    
    // Step 2: Convert smart quotes/dashes to ASCII
    text = asciiPunctuation(text);
    
    // Step 3: Conservative punctuation normalization
    // Remove multiple spaces/punctuation, but preserve word boundaries
    text = text.replace(/\s+/g, " ");  // Collapse whitespace to single space
    text = text.replace(/([,;:!?.])(?=[a-zA-Z0-9])/g, "$1 ");  // Add space after punct if before word
    text = text.replace(/\s+([,;:!?.])/g, "$1");  // Remove space before punct
    
    // Step 4: Normalize comma-space pattern
    text = text.replace(/,\s+/g, ", ");
    
    // Step 5: Restore code blocks as placeholders (gazetteer won't match inside them)
    // Literal replacement: CODE_PH contains brackets, which a RegExp would read as a character class.
    text = text.split(CODE_PH).join(" [CODE BLOCK] ");
    
    // Step 6: Preserve case (important for org/location matching)
    text = text.trim();
    
    return text;
  }

  // ── PATH C: LINGUISTIC (COMPROMISE.JS) ───────────────────────────────────────
  // Prepares text for Path C (Compromise.js NLP).
  // Goal: Well-formed English prose with sentence boundaries clear.

  // The pipeline itself. It also records which words step 6 capitalised (the first letter of the text and the first letter after . ! ?): a
  // word that the normalizer capitalised is a word the writer typed in lower case. Callers: normalizePath_C (keeps the record in .lastBreaks)
  // and pathCCasedWords (returns the record without touching any shared state).
  function runPathC(raw) {
    if (!raw || typeof raw !== "string") return { out: "", pairs: new Set(), cased: new Set() };

    let text = sharedLayer(raw);
    
    // Step 1: Extract code blocks (CRITICAL - Compromise shouldn't parse them)
    const codeBlocks = [];
    text = text.replace(CODE_BLOCK_RE, (match) => {
      codeBlocks.push(match);
      return `\n[CODE_${codeBlocks.length - 1}]\n`;
    });
    
    // Step 2: Convert smart quotes/dashes to ASCII
    text = asciiPunctuation(text);
    
    // Record the line breaks before they are collapsed: the detector must not let an organization span cross a line.
    // Each pair is (last word of a line, first word of the next line), lowercased and stripped of edge punctuation.
    const _brkPairs = new Set();
    const _brkTok = w => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    for (const bm of text.matchAll(/(\S+)[ \t]*\n\s*(?=(\S+))/g)) _brkPairs.add(_brkTok(bm[1]) + "\u0001" + _brkTok(bm[2]));

    // Step 3: Collapse ALL whitespace to single space (Compromise needs flat text)
    text = text.replace(/\s+/g, " ").trim();
    
    // Step 4: Smart punctuation normalization
    text = text.replace(/([.!?])\1+/g, "$1");  // Multiple punct → single
    
    // CRITICAL: Always ensure space after punctuation before letter/number
    text = text.replace(/([,;:!?.])([\p{L}\d])/gu, "$1 $2");

    // Remove space before punctuation
    text = text.replace(/\s+([,;:!?.])/g, "$1");
    
    // Step 5: No sentence-break inference. Sentence boundaries come only from the
    // user's own punctuation. The previous rule inserted a period after any
    // lowercase word followed by a Capitalized word, which split phrases such as
    // "As a Muslim" into "As a. Muslim", "born-again Christian" into "born-again.
    // Christian", and "I am a Filipino" into "I am a. Filipino". Each exception
    // (hyphens, connector words, name lists) fixed one case and left the rest.
    
    // Step 6: Ensure correct sentence case
    // Capitalize first letter
    const _cased = new Set();
    const noteCased = (str, at) => { const m = /^[\p{L}\p{M}'’-]+/u.exec(str.slice(at)); if (m) _cased.add(m[0].toLowerCase()); };
    text = text.replace(/^(\p{Ll})/u, (_, c, off, whole) => { noteCased(whole, off); return c.toUpperCase(); });
    // Capitalize after sentence punctuation
    text = text.replace(/([.!?]\s+)(\p{Ll})/gu, (_, p, l, off, whole) => { noteCased(whole, off + p.length); return p + l.toUpperCase(); });
    // Restore standalone "I"
    text = text.replace(/\bi\b/g, "I");

    // Step 7: Restore code blocks as neutral placeholders (not sentences)
    text = text.replace(/\[CODE_(\d+)\]/g, " [CODE BLOCK] ");
    
    // Step 8: ALL-CAPS guard
    const { text: guardedText } = capsGuard(text);
    text = guardedText;

    text = text.trim();

    return { out: text, pairs: _brkPairs, cased: _cased };
  }

  function normalizePath_C(raw) {
    const r = runPathC(raw);
    normalizePath_C.lastBreaks = { out: r.out, pairs: r.pairs, cased: r.cased };
    return r.out;
  }

  // The words (lower case) that the sentence-case step capitalised in a raw text. The scanner passes them to the detector with the text.
  function pathCCasedWords(raw) { return runPathC(raw).cased; }

  // ── BACKWARD COMPATIBLE PUBLIC API ────────────────────────────────────────────

  /**
   * Run the full normalisation pipeline (backward compatible).
   *
   * @param   {string} rawText
   * @returns {{
   *   masked:        string,
   *   textRegex:     string,
   *   textGazetteer: string,
   *   textNLP:       string
   * }}
   */
  function normalize(rawText) {
    if (!rawText || typeof rawText !== "string") {
      return { masked: "", textRegex: "", textGazetteer: "", textNLP: "" };
    }
    const masked = sharedLayer(rawText);
    const textRegex = normalizePath_A(rawText);
    const textGazetteer = normalizePath_B(rawText);
    const textNLP = normalizePath_C(rawText);
    return { masked, textRegex, textGazetteer, textNLP };
  }

  // The (last word of a line, first word of the next line) pairs of a raw text, computed the same way normalizePath_C sees them. The
  // scanner passes them to the detector with the text, so no state is shared between two scans.
  function pathCBreakPairs(raw) {
    const pairs = new Set();
    if (!raw || typeof raw !== "string") return pairs;
    let text = sharedLayer(raw);
    text = text.replace(CODE_BLOCK_RE, () => "\n[CODE]\n");
    text = asciiPunctuation(text);
    const tok = w => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    for (const bm of text.matchAll(/(\S+)[ \t]*\n\s*(?=(\S+))/g)) pairs.add(tok(bm[1]) + "\u0001" + tok(bm[2]));
    return pairs;
  }

  // Build stamp: a short hash of the normalizer functions, for the console line printed at scan start.
  function buildId() {
    let h = 0x811c9dc5;
    for (const fn of [sharedLayer, normalizePath_A, normalizePath_B, normalizePath_C, runPathC, pathCBreakPairs]) {
      const src = String(fn);
      for (let i = 0; i < src.length; i++) { h ^= src.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    }
    return h.toString(16).padStart(8, "0");
  }

  return {
    normalize,
    sharedLayer,
    normalizePath_A,
    normalizePath_B,
    normalizePath_C,
    pathCBreakPairs,
    pathCCasedWords,
    buildId
  };

})();

// ── Export TrustNormalizer to global scope and module exports ─────────────────
if (typeof globalThis !== 'undefined') {
  globalThis.TrustNormalizer = TrustNormalizer;
}
if (typeof window !== 'undefined') {
  window.TrustNormalizer = TrustNormalizer;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = TrustNormalizer;
}
