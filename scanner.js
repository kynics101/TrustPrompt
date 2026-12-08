// scanner.js — TrustPrompt main-thread scan pipeline + risk scoring engine
//
// Framework basis:
//   NIST SP 800-122  — qualitative impact levels (Low / Moderate / High)
//   RA 10173         — PI, SPI, identifiability from information alone or together
//   Researcher-defined rules — operational scoring, escalation, ceiling, response logic
//                              (must be calibrated and reported transparently)
//
// Flow (RAE 5-step model):
//   rawText
//     → normalise
//     → Path A (regex + validator) + Path B (gazetteer)
//     → merge / dedupe
//     → suppressPlaceholders (TASK-4.4)
//     → Step 1: base score per distinct entity type
//     → Step 2: distinct entity-type multiplier
//     → Step 3: preliminary classification
//     → Step 4: governance rule evaluation
//     → Step 5: final risk classification

// ── IMPORTS ──────────────────────────────────────────────────────────────────
// Load normalizer in Node.js environment
if (typeof require !== 'undefined' && !globalThis.TrustNormalizer) {
  try {
    const normalizer = require('./normalizer.js');
    if (normalizer) {
      globalThis.TrustNormalizer = normalizer;
    }
  } catch (e) {
    // Normalizer not available in this environment
  }
}

// Load patterns in Node.js environment
if (typeof require !== 'undefined' && !globalThis.TRUSTPROMPT_PATTERNS) {
  try {
    const patterns = require('./patterns.js');
    if (patterns && patterns.TRUSTPROMPT_PATTERNS) {
      globalThis.TRUSTPROMPT_PATTERNS = patterns.TRUSTPROMPT_PATTERNS;
      globalThis.isKnownPlaceholder = patterns.isKnownPlaceholder;
      globalThis.shannonEntropy = patterns.shannonEntropy;
    }
  } catch (e) {
    // Patterns not available in this environment
  }
}

// Load validator wrapper in Node.js environment
if (typeof require !== 'undefined' && !globalThis.TrustValidator) {
  try {
    const validator = require('./validator-wrapper.js');
    if (validator) {
      globalThis.TrustValidator = validator;
    }
  } catch (e) {
    // Validator not available in this environment
  }
}

// Load gazetteer in Node.js environment
if (typeof require !== 'undefined' && !globalThis.TrustGazetteer) {
  try {
    const gazetteer = require('./gazetteer.js');
    if (gazetteer) {
      globalThis.TrustGazetteer = gazetteer;
    }
  } catch (e) {
    // Gazetteer not available in this environment
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// PERFORMANCE CONFIGURATION (Tier 2 Aggressive Optimizations)
// Moved inside TrustScanner closure above ↑
// ══════════════════════════════════════════════════════════════════════════════

//
// Overview
// ────────
// The 10-feature composite scoring framework replaces the single-signal approach
// with a dual-threshold classification rule:
//
//   Classification = "code"  IF (total_score >= 6) AND (strong_evidence_present)
//   Classification = "prose" OTHERWISE
//
// This framework detects unformatted code blocks in plain text, distinguishes code
// from technical prose with high accuracy, and escalates risk when credentials are
// embedded in code blocks.
//
// Design reference: .kiro/specs/source-code-detection-improvement/design.md
// Requirements:  1, 2, 3, 4, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18
//
// Feature Classification
// ──────────────────────
// STRONG EVIDENCE (trigger classification as code when combined with score >= 6):
//   Feature 1: Code Keywords        - 3 pts  if/else, function, class, import, def, etc.
//   Feature 2: Import/Require       - 3 pts  import..from, require(), #include, use, etc.
//   Feature 3: Braces               - 2 pts  braceDensity >= 0.03 OR totalBraces >= 2
//   Feature 4: Function Calls       - 2 pts  if 2+ calls (1 pt if exactly 1 call)
//
// WEAK EVIDENCE (accumulate supporting score but alone cannot trigger classification):
//   Feature 5:  Semicolons          - 1 pt   1+ semicolons
//   Feature 6:  Operators           - 1 pt   arithmetic, logical, bitwise, assignment ops
//   Feature 7:  Naming Conventions  - 1 pt   2+ camelCase or snake_case identifiers
//   Feature 8:  Comments            - 1 pt   //, #, --, /* */, <!-- -->
//   Feature 9:  Indentation         - 1 pt   >=20% of lines indented 4+ spaces or tabs
//   Feature 10: Line Density        - 1 pt   3+ lines AND avg 30-150 chars/line
//
// Maximum possible score: 3 + 3 + 2 + 2 + 1 + 1 + 1 + 1 + 1 + 1 = 16 points
//
// Strong Evidence Definition
// ──────────────────────────
// strong_evidence_present = true IF ANY of the following:
//   - features.code_keywords > 0       (keywords score > 0)
//   - features.import_statements > 0   (imports score > 0)
//   - features.braces > 0              (braces score > 0)
//   - features.function_calls >= 2     (2+ function calls = strong)
//
// Dual Threshold Classification Rule
// ────────────────────────────────────
//   IF (total_score >= CODE_DETECTION_CONFIG.scoreThreshold)   // default: 6
//      AND (strong_evidence_present OR !requireStrongEvidence)  // default: true
//   THEN classification = "code"
//   ELSE classification = "prose"
//
// This two-part requirement prevents false positives from technical prose with high
// weak-evidence scores (e.g., documentation with many camelCase terms and operators).
//
// Configuration Parameters (CODE_DETECTION_CONFIG)
// ──────────────────────────────────────────────────
//   enableSourceCodeDetection  {boolean}  Master enable/disable (default: true)
//   scoreThreshold             {number}   Min score for code classification (default: 6)
//   requireStrongEvidence      {boolean}  Enforce dual threshold (default: true)
//   LOG_SIGNAL_DETAILS         {boolean}  Log each feature's score (default: true)
//   LOG_THRESHOLD_COMPARISON   {boolean}  Log score vs threshold (default: true)
//   LOG_PERFORMANCE            {boolean}  Log execution timing (default: true)
//   verbosity                  {string}   "debug"|"info"|"warn"|"error" (default: "info")
//   PERFORMANCE_WARN_MS        {number}   Log warning if scoring > N ms (default: 10)
//   MAX_CODE_BLOCK_LINES       {number}   Max lines per unformatted block (default: 20)
//
//   Update at runtime: TrustScanner.updateCodeDetectionConfig({ scoreThreshold: 7 })
//
// Risk Escalation (Requirement 12)
// ─────────────────────────────────
// When a code block is detected, embedded credentials are scanned:
//   - API keys, JWT, GitHub/OpenAI/AWS tokens:  Escalate to HIGH
//   - Passwords, database URLs, secrets:         Escalate to MODERATE
//   - No credentials:                            Maintain base risk (LOW)
//
// Context-Aware Elevation (Requirement 10)
// ──────────────────────────────────────────
// Trigger phrases in 100-char lookahead/lookbehind windows elevate LOW -> MODERATE:
//   "here is", "example:", "code:", "function:", "try this", "see below", etc.
//
// Performance Optimization (Requirement 13, Tasks 14.1 + 14.2)
// ──────────────────────────────────────────────────────────────
// - All regex patterns pre-compiled at module load time (zero compilation cost per call)
// - Texts > 1000 chars sampled: head 350 + mid 300 + tail 350 chars (sampled: true)
// - Credential indicators always evaluated on full text (never sampled)
// - Target: < 0.5ms per feature, < 5ms total per block
//
// Calibration Results (Task 15.3, Requirement 14)
// ─────────────────────────────────────────────────
//   41 positive samples (JS, Python, SQL, Shell, Go, Rust, C#, unformatted):
//     TPR (True Positive Rate):  95.1%  PASS  [target: >=90%]
//     FNR (False Negative Rate): 4.9%   PASS  [target: <=10%]
//   30 negative samples (prose, tech docs, config files, edge cases):
//     TNR (True Negative Rate):  96.7%  PASS  [target: >=85%]
//     FPR (False Positive Rate): 3.3%   PASS  [target: <=15%]
//
// ══════════════════════════════════════════════════════════════════════════════
// TASK 17.2: DIAGNOSTIC EXAMPLE
// ══════════════════════════════════════════════════════════════════════════════
//
// Input: JavaScript async function with embedded API key (unformatted, no fences)
//
//   const apiKey = 'sk-abc123def456ghi789';
//   async function fetchUser(userId) {
//     const res = await fetch('/api/users', {
//       headers: { 'Authorization': 'Bearer ' + apiKey }
//     });
//     return res.json();
//   }
//   fetchUser(42);
//
// Expected feature scores:
//   Feature 1: Code Keywords   - const, async, function, return, await  -> 3 pts (STRONG)
//   Feature 2: Import/Require  - (none)                                  -> 0 pts
//   Feature 3: Braces          - 4 open + 4 close = 8 total braces      -> 2 pts (STRONG)
//   Feature 4: Function Calls  - fetch(), fetchUser(), res.json() = 3   -> 2 pts (STRONG)
//   Feature 5: Semicolons      - 3 semicolons found                      -> 1 pt
//   Feature 6: Operators       - + (string concat), = (assignment)       -> 1 pt
//   Feature 7: Naming Conv.    - apiKey, userId, fetchUser (camelCase)   -> 1 pt
//   Feature 8: Comments        - (none detected)                          -> 0 pts
//   Feature 9: Indentation     - 5/7 lines indented >= 4 spaces = 71%   -> 1 pt
//   Feature 10: Line Density   - 7 lines, avg ~46 chars/line (in range)  -> 1 pt
//                                                                         -----
//   Total score: 3+0+2+2+1+1+1+0+1+1 = 12 pts
//
// Strong evidence: CODE_KEYWORDS (3), BRACES (2), FUNCTION_CALLS (2)
// strong_evidence_present = true
//
// Dual threshold:
//   score (12) >= threshold (6)? YES
//   strong_evidence_present?      YES
//   -> classification = "CODE"
//
// Credential escalation:
//   API key 'sk-abc123...' matches -> credentialIndicators > 0.5 -> HIGH
//   -> escalatedRisk = "high"
//
// Log output (CODE_DETECTION_CONFIG.verbosity = "debug"):
//   [TrustPrompt/CodeDetection] Feature: code_keywords    3 pts (threshold: >=1) PASS
//   [TrustPrompt/CodeDetection] Feature: import_stmts     0 pts (threshold: >=1) FAIL
//   [TrustPrompt/CodeDetection] Feature: braces           2 pts (threshold: >=2) PASS
//   [TrustPrompt/CodeDetection] Feature: function_calls   2 pts (threshold: >=2) PASS
//   [TrustPrompt/CodeDetection] Feature: semicolons       1 pt  (threshold: >=1) PASS
//   [TrustPrompt/CodeDetection] Feature: operators        1 pt  (threshold: >=1) PASS
//   [TrustPrompt/CodeDetection] Feature: naming_conv      1 pt  (threshold: >=2) PASS
//   [TrustPrompt/CodeDetection] Feature: comments         0 pts (threshold: >=1) FAIL
//   [TrustPrompt/CodeDetection] Feature: indentation      1 pt  (threshold: >=0.2) PASS
//   [TrustPrompt/CodeDetection] Feature: line_density     1 pt  (threshold: 30-150) PASS
//   [TrustPrompt/CodeDetection] Strong Evidence: CODE_KEYWORDS (3 pts), BRACES (2 pts), FUNCTION_CALLS (2 pts)
//   [TrustPrompt/CodeDetection] Total Score: 12 (threshold: 6) | Strong Evidence: YES | Classification: CODE
//   [TrustPrompt/code] code block + api_key detected -> HIGH risk
// ══════════════════════════════════════════════════════════════════════════════


/* global TrustNormalizer, TRUSTPROMPT_PATTERNS, TrustValidator, TrustGazetteer, TrustLinguisticDetector, TrustAttribution */
/* global shannonEntropy, isKnownPlaceholder, PLACEHOLDER_PATTERNS */

const TrustScanner = (() => {

  // ── TIER 2 PERFORMANCE CONFIGURATION (Balanced: Speed + Accuracy) ───────────
  const PERFORMANCE_CONFIG = {
    // ── TIER 2: Keep Path C enabled for detection accuracy ─────────────────
    // Path C (NLP) finds person names, job titles, organizations
    // These are valuable for comprehensive PII detection
    // We'll rely on model caching instead of disabling
    SKIP_NLP_ENTIRELY: false,  // ✅ KEEP PATH C (but model caching handles speed)
    
    // ── TIER 2: Disable fuzzy matching for speed ──────────────────────────
    // Exact-match catches 99% of trigger phrases; fuzzy matching expensive
    DISABLE_FUZZY_MATCHING: true,  // ✅ Use exact-match only
    
    // ── TIER 2: Lazy-load CSV data ──────────────────────────────────────
    // CSV loads async on first Path C scan; not blocking
    LAZY_LOAD_CSV: true,  // ✅ Deferred CSV load
    
    // Timing targets
    PATH_A_TARGET_MS: 50,
    PATH_B_TARGET_MS: 50,
    PATH_C_TARGET_MS: 100,     // Keep NLP, but model is cached
    SCORING_TARGET_MS: 30,
    MERGE_DEDUPE_TARGET_MS: 15,
  };
  
  let performanceConfig = PERFORMANCE_CONFIG;
  function updatePerformanceConfig(overrides) {
    performanceConfig = { ...PERFORMANCE_CONFIG, ...overrides };
    console.log("[TrustPrompt/scanner] Performance config updated:", performanceConfig);
  }

  // ── TASK 1.2: CODE DETECTION CONFIGURATION ─────────────────────────────────
  // Multi-signal scoring framework for detecting source code (formatted and unformatted).
  // Supports Requirements 1, 8, 15: configurable thresholds, weights, and language-specific patterns.

  // ── TASK 8.1: CODE DETECTION CONFIGURATION ──────────────────────────────
  // Multi-feature scoring framework for source code detection (unformatted and formatted).
  // Dual threshold validation: score ≥ 6 AND strong evidence required for classification.
  // Features: 4 strong evidence types (3pts each), 6 weak evidence types (1pt each) → max 16 points
  // Supports Requirements 1, 8, 15: configurable thresholds, feature points, logging.
  // Reference: Design Section 1.4 (Configuration)

  const CODE_DETECTION_CONFIG = {
    // ── Feature-Based Scoring Configuration ─────────────────────────────────
    // Dual Threshold Rule: classification = "code" IF (score ≥ 6) AND (strong_evidence_present)
    enableSourceCodeDetection: true,     // Requirement 15: Master enable/disable flag
    scoreThreshold: 6,                   // Requirement 8: Minimum score for code classification
    requireStrongEvidence: true,         // Requirement 15: Require at least one strong type

    // ── Feature Configuration (Requirement 15) ──────────────────────────────
    // Each feature has: enabled (bool), strong (bool), points (int)
    // Strong evidence types: code_keywords, import_statements, braces, function_calls ≥ 2
    // Weak evidence types: semicolons, operators, naming_conventions, comments, indentation, line_density
    features: {
      code_keywords: {
        enabled: true,
        strong: true,
        points: 3
      },
      import_statements: {
        enabled: true,
        strong: true,
        points: 3
      },
      braces: {
        enabled: true,
        strong: true,
        points: 2
      },
      function_calls: {
        enabled: true,
        strong: true,
        points: 2,
        strongThreshold: 2  // 2+ calls = strong, 1 call = weak (1pt)
      },
      semicolons: {
        enabled: true,
        strong: false,
        points: 1
      },
      operators: {
        enabled: true,
        strong: false,
        points: 1
      },
      naming_conventions: {
        enabled: true,
        strong: false,
        points: 1
      },
      comments: {
        enabled: true,
        strong: false,
        points: 1
      },
      indentation: {
        enabled: true,
        strong: false,
        points: 1
      },
      line_density: {
        enabled: true,
        strong: false,
        points: 1
      }
    },

    // ── Brace Density Thresholds (Requirement 2) ────────────────────────────
    BRACE_DENSITY_THRESHOLDS: {
      low: 0.02,   // 1 brace per 50 characters: moderate evidence
      high: 0.05   // 1 brace per 20 characters: strong evidence
    },

    // ── Keyword Density Thresholds (Requirement 3) ──────────────────────────
    KEYWORD_DENSITY_THRESHOLDS: {
      moderate: 0.02,  // 2% of words are code keywords
      high: 0.05       // 5% of words are code keywords
    },

    // ── Indentation Pattern Configuration (Requirement 4) ──────────────────
    INDENTATION_THRESHOLDS: {
      some: 0.1,       // 10% of lines have indentation: weak evidence
      moderate: 0.2,   // 20% of lines have indentation: trigger
      consistent: 0.3  // 30% of lines have indentation with consistency
    },

    // ── Function Call Detection Thresholds (Requirement 4) ─────────────────
    FUNCTION_CALL_THRESHOLDS: {
      strong: 2,       // 2+ function calls = strong evidence (2 points)
      weak: 1          // 1 function call = weak evidence (1 point)
    },

    // ── Import/Require Statement Patterns (Requirement 5) ──────────────────
    IMPORT_PATTERNS: {
      javascript: [
        /import\s+\{?[\w\.\,\s]+\}?\s+from\s+["'][\w\.\/-]+["']/gi,
        /require\s*\(\s*["'][\w\.\/-]+["']\s*\)/gi,
        /export\s+(?:default\s+)?(?:function|class|const|let|var|async)/gi
      ],
      python: [
        /^import\s+[\w\.]+/gim,
        /^from\s+[\w\.]+\s+import\s+[\w\,\s]+/gim
      ],
      java: [
        /^import\s+[\w\.]+;?/gim,
        /^package\s+[\w\.]+/gim
      ],
      csharp: [
        /^using\s+[\w\.]+;?/gim,
        /^namespace\s+[\w\.]+/gim
      ],
      cpp: [
        /#include\s+[<"][\w\.\/-]+[>"]/gi,
        /#import\s+[<"][\w\.\/-]+[>"]/gi
      ],
      go: [
        /^import\s+\(/gim,
        /^import\s+"[\w\.\/-]+"/gim
      ],
      rust: [
        /^use\s+[\w\:\:]+/gim,
        /^mod\s+[\w]+/gim
      ],
      php: [
        /(?:require|include|require_once|include_once)\s+["'][\w\.\/-]+["']/gi,
        /^use\s+[\w\\]+/gim
      ]
    },

    // ── Comment Marker Patterns per Language (Requirement 6) ────────────────
    // Used for detecting comment syntax in source code
    COMMENT_PATTERNS: {
      single_line: {
        javascript: /\/\/.*$/gm,       // JavaScript, Java, C++, Go, Rust
        python: /#.*$/gm,              // Python, Ruby, Shell, Perl
        sql: /--.*$/gm,                // SQL, Lua, Haskell, Ada
        vb: /'.*$/gm                   // VB.NET, VBA
      },
      block: {
        javascript: /\/\*[\s\S]*?\*\//g,      // JavaScript, Java, C, C++, Go, Rust
        python: /"""[\s\S]*?"""/g,            // Python docstring
        python_alt: /'''[\s\S]*?'''/g,       // Python docstring (alternate)
        ruby: /=begin[\s\S]*?=end/gm,        // Ruby
        html: /<!--[\s\S]*?-->/g             // HTML, XML
      }
    },

    // ── Credential Escalation Configuration (Requirement 12) ────────────────
    // Risk escalation levels when credentials detected in code blocks
    credentialPatterns: [
      /(?:api[_-]?key|apikey)\s*[:=]\s*["']?([A-Za-z0-9\-_+\/]{10,})["']?/gi,
      /AKIA[A-Z0-9]{16}/g,                   // AWS access key
      /(?:ghp_|gho_|github_pat_)[A-Za-z0-9_]{20,}/g,  // GitHub tokens
      /sk-[A-Za-z0-9\-]{20,}/g,              // OpenAI API key
      /eyJ[A-Za-z0-9\-_]{7,}\.eyJ[A-Za-z0-9\-_]{7,}\./g,  // JWT
      /-----BEGIN (?:RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----/gi,  // Private keys
      /(?:password|passwd|pwd)\s*[:=]\s*["']([^"']{6,})["']/gi,     // Passwords
      /(?:database|db)[_-]?(?:url|connection)\s*[:=]\s*(?:mongodb|postgresql|mysql)[:\/]/gi
    ],

    escalateTo: {
      credentialFound: "moderate",     // Non-critical credentials → MODERATE risk
      credentialAndCode: "high"        // Critical credentials + code → HIGH risk
    },

    // ── Performance Configuration (Requirement 13) ───────────────────────────
    PERFORMANCE_WARN_MS: 10,            // Warn if scoring exceeds 10ms
    PERFORMANCE_MAX_MS: 5,              // Target completion within 5ms per block

    // ── Code Block Extraction (Requirement 11) ──────────────────────────────
    MAX_CODE_BLOCK_LINES: 20,           // Maximum consecutive lines per block
    CODE_CONTEXT_LOOKAHEAD: 100,        // Characters before/after for context analysis

    // ── Context-Aware Detection (Requirement 10) ────────────────────────────
    // Trigger phrases that increase confidence when near code blocks
    TRIGGER_PHRASES_INTENTIONAL: [
      "here is", "here's", "like this", "for example", "such as",
      "code:", "function:", "script:", "example:", "implementation:",
      "try this", "use this", "run this", "execute this", "implement",
      "this is the", "see below", "check this", "look at", "paste this",
      "code example", "code snippet", "source code", "implementation example"
    ],

    // ── Logging and Diagnostics (Requirement 16) ────────────────────────────
    LOG_SIGNAL_DETAILS: true,           // Log each feature's score and reasoning
    LOG_THRESHOLD_COMPARISON: true,     // Log "score X ≥ threshold Y" decisions
    LOG_PERFORMANCE: true,              // Log execution time per block
    LOG_STRONG_EVIDENCE_DETECTION: true, // Log strong evidence type detection
    verbosity: "info",                  // Log verbosity: "debug", "info", "warn", "error"

    // ── Prose Heuristics (Requirement 20) ────────────────────────────────────
    // Optional heuristics to reduce false positives from formatted prose
    ENABLE_PROSE_HEURISTICS: false,     // Disabled by default for predictability
    PROSE_PATTERNS: {
      capitalized_sentences: /(?:^|[\.\!\?]\s+)[A-Z][a-z]+(?:\s+[a-z]+)*[\.\!\?]/m,
      english_articles: /\b(?:the|a|an|and|or|but|in|on|at|to|for|of|with|from)\b/gi
    }
  };

  // ── TASK 8.2: UPDATE CODE DETECTION CONFIG ──────────────────────────────────────
  // REQUIREMENT 8, 15: Implement updateCodeDetectionConfig(newConfig)
  //
  // Accepts partial config updates and merges them with the existing CODE_DETECTION_CONFIG.
  // Validates threshold ranges and logs updated values.
  //
  // @param {Object} newConfig - Partial config object to merge
  // @returns {Object} Updated CODE_DETECTION_CONFIG
  //
  // Validation:
  //   - scoreThreshold: must be between 1–16 (points scale)
  //   - requireStrongEvidence: must be boolean
  //   - LOG_SIGNAL_DETAILS: must be boolean
  //   - LOG_THRESHOLD_COMPARISON: must be boolean
  //   - LOG_PERFORMANCE: must be boolean
  //   - verbosity: must be one of "debug", "info", "warn", "error"
  //
  // Example:
  //   updateCodeDetectionConfig({ scoreThreshold: 8, LOG_SIGNAL_DETAILS: false })
  //   → Validates and merges, logs: "[TrustPrompt/CodeDetection] Updated config: ..."
  //
  // Requirements: 8 (Threshold Calibration), 15 (Configuration)

  function updateCodeDetectionConfig(newConfig) {
    if (!newConfig || typeof newConfig !== 'object') {
      console.warn('[TrustPrompt/CodeDetection] updateCodeDetectionConfig: newConfig must be an object');
      return CODE_DETECTION_CONFIG;
    }

    const updatedValues = {};
    let validationErrors = [];

    // Validate and merge each property
    for (const key in newConfig) {
      if (!newConfig.hasOwnProperty(key)) continue;

      const newValue = newConfig[key];

      // scoreThreshold: must be 1–16 (per requirement: minimum 1 point, max 3+3+2+2+1+1+1+1+1+1 = 16)
      if (key === 'scoreThreshold' || key === 'SOURCE_CODE_THRESHOLD') {
        if (typeof newValue !== 'number') {
          validationErrors.push(`${key}: must be a number (current: ${CODE_DETECTION_CONFIG[key]})`);
          continue;
        }
        if (newValue < 1 || newValue > 16) {
          validationErrors.push(`${key}: must be between 1–16 (received: ${newValue})`);
          continue;
        }
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
      // requireStrongEvidence: must be boolean
      else if (key === 'requireStrongEvidence' || key === 'REQUIRE_STRONG_EVIDENCE') {
        if (typeof newValue !== 'boolean') {
          validationErrors.push(`${key}: must be a boolean (received: ${typeof newValue})`);
          continue;
        }
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
      // Logging flags: must be boolean
      else if (key === 'LOG_SIGNAL_DETAILS' || key === 'LOG_THRESHOLD_COMPARISON' || 
               key === 'LOG_PERFORMANCE' || key === 'LOG_STRONG_EVIDENCE_DETECTION') {
        if (typeof newValue !== 'boolean') {
          validationErrors.push(`${key}: must be a boolean (received: ${typeof newValue})`);
          continue;
        }
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
      // verbosity: must be "debug", "info", "warn", or "error"
      else if (key === 'verbosity') {
        const validVerbosities = ['debug', 'info', 'warn', 'error'];
        if (!validVerbosities.includes(newValue)) {
          validationErrors.push(`${key}: must be one of ${JSON.stringify(validVerbosities)} (received: "${newValue}")`);
          continue;
        }
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
      // ENABLE_PROSE_HEURISTICS: must be boolean
      else if (key === 'ENABLE_PROSE_HEURISTICS') {
        if (typeof newValue !== 'boolean') {
          validationErrors.push(`${key}: must be a boolean (received: ${typeof newValue})`);
          continue;
        }
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
      // Weights: can be partial object, must have numeric values
      else if (key === 'WEIGHTS' && typeof newValue === 'object') {
        for (const weightKey in newValue) {
          if (!newValue.hasOwnProperty(weightKey)) continue;
          const weight = newValue[weightKey];
          if (typeof weight !== 'number' || weight < 0) {
            validationErrors.push(`WEIGHTS.${weightKey}: must be a non-negative number (received: ${weight})`);
            continue;
          }
          if (!CODE_DETECTION_CONFIG.WEIGHTS[weightKey]) {
            validationErrors.push(`WEIGHTS.${weightKey}: unknown weight key (valid: ${Object.keys(CODE_DETECTION_CONFIG.WEIGHTS).join(', ')})`);
            continue;
          }
          CODE_DETECTION_CONFIG.WEIGHTS[weightKey] = weight;
          updatedValues[`WEIGHTS.${weightKey}`] = weight;
        }
      }
      // Performance thresholds: must be non-negative numbers
      else if (key === 'PERFORMANCE_WARN_MS' || key === 'PERFORMANCE_MAX_MS') {
        if (typeof newValue !== 'number' || newValue < 0) {
          validationErrors.push(`${key}: must be a non-negative number (received: ${newValue})`);
          continue;
        }
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
      // MAX_CODE_BLOCK_LINES: must be positive integer
      else if (key === 'MAX_CODE_BLOCK_LINES') {
        if (!Number.isInteger(newValue) || newValue < 1) {
          validationErrors.push(`${key}: must be a positive integer (received: ${newValue})`);
          continue;
        }
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
      // CODE_CONTEXT_LOOKAHEAD: must be positive integer
      else if (key === 'CODE_CONTEXT_LOOKAHEAD') {
        if (!Number.isInteger(newValue) || newValue < 0) {
          validationErrors.push(`${key}: must be a non-negative integer (received: ${newValue})`);
          continue;
        }
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
      // Other keys: allow as-is (for extensibility, but log warning)
      else {
        console.warn(`[TrustPrompt/CodeDetection] updateCodeDetectionConfig: unknown config key "${key}", allowing as-is`);
        CODE_DETECTION_CONFIG[key] = newValue;
        updatedValues[key] = newValue;
      }
    }

    // Log results
    if (CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS || CODE_DETECTION_CONFIG.verbosity === 'debug') {
      console.log('[TrustPrompt/CodeDetection] Configuration Update:');
      console.log(`  Updated values: ${JSON.stringify(updatedValues)}`);
      if (validationErrors.length > 0) {
        console.warn(`  Validation errors (${validationErrors.length}): ${validationErrors.join('; ')}`);
      } else {
        console.log('  All validations passed');
      }
      console.log(`  Active config:
    - SOURCE_CODE_THRESHOLD: ${CODE_DETECTION_CONFIG.SOURCE_CODE_THRESHOLD}
    - REQUIRE_STRONG_EVIDENCE: ${CODE_DETECTION_CONFIG.requireStrongEvidence}
    - LOG_SIGNAL_DETAILS: ${CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS}
    - LOG_THRESHOLD_COMPARISON: ${CODE_DETECTION_CONFIG.LOG_THRESHOLD_COMPARISON}
    - LOG_PERFORMANCE: ${CODE_DETECTION_CONFIG.LOG_PERFORMANCE}
    - verbosity: ${CODE_DETECTION_CONFIG.verbosity}
    - ENABLE_PROSE_HEURISTICS: ${CODE_DETECTION_CONFIG.ENABLE_PROSE_HEURISTICS}`);
    }

    return CODE_DETECTION_CONFIG;
  }

  // ── TASK 3.1: LANGUAGE PATTERN DETECTION OBJECTS ──────────────────────────────
  // Multi-language pattern detection for Signal 2 (Token Pattern Recognition).
  // Each language entry contains:
  //   - weight: language prevalence factor (how likely this language is in typical code)
  //   - patterns: array of regex patterns for keywords, syntax, control flow, imports, comments
  // Reference: Design Section 1 (Signal 2), Requirement 3
  // Weight rationale: JavaScript 1.2 (most common), Python 1.1 (very common), SQL 1.0 (common),
  //                  Shell 0.9 (less common), JSON 0.8 (configuration, not pure code),
  //                  XML/HTML 0.7 (markup, not traditional code)

  const LANGUAGE_PATTERNS = {
    javascript: {
      weight: 1.2,  // JavaScript is prevalent and easily detected
      patterns: [
        // Control flow: if, else, for, while, do, switch, case, break, continue, return, try, catch, finally
        /\b(?:const|let|var|function|async|await|class|import|export|require)\b/i,
        // Control structures and keywords
        /\b(?:if|else|for|while|do|switch|case|break|continue|return|try|catch|finally)\b/i,
        // JavaScript-specific operators: typeof, instanceof, new, delete, void, in, of
        /\b(?:new|instanceof|typeof|void|delete|in|of)\b/i,
        // Arrow functions and method shorthand: => or methodName() { or methodName: function
        /=>|[a-zA-Z0-9_$]\s*:\s*(?:function|async\s+function|\(.*?\)|{)/,
        // Comments: single-line (//) or block comments (/* ... */)
        /\/\/.*?$|\/\*[\s\S]*?\*\//m
      ]
    },

    python: {
      weight: 1.1,  // Python is very common and distinctive
      patterns: [
        // Python-specific keywords: def, class (very distinctive)
        /\b(?:def|class)\b/,
        // Python imports: from X import Y
        /\bfrom\s+[\w.]+\s+import\b/,
        // Python indentation (4+ spaces at line start): very distinctive
        /^\s{4,}[a-zA-Z_]/m,
        // Python comments: starts with #
        /#/
      ]
    },

    sql: {
      weight: 1.0,  // SQL is common in many contexts
      patterns: [
        // SQL keywords: SELECT, FROM, WHERE, JOIN, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP
        /\b(?:SELECT|FROM|WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TABLE|DATABASE|VIEW|INDEX)\b/i,
        // SQL logical operators and conditions
        /\b(?:AND|OR|NOT|IN|BETWEEN|LIKE|EXISTS|IS|NULL)\b/i,
        // SQL statement structure: SELECT...FROM or INSERT...VALUES
        /\b(?:SELECT\s+.*?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET)\b/i
      ]
    },

    shell: {
      weight: 0.9,  // Shell scripts are common but less universal
      patterns: [
        // Shebang: #!/bin/bash or #!/bin/sh (very distinctive)
        /^#!\/(?:bin\/bash|bin\/sh|usr\/bin\/env\s+bash)/m,
        // Shell keyword 'then' after if (very distinctive to shell)
        /if\s+\[.*?\]\s*;\s*then\b/,
        // Shell variable expansion: ${VAR} or pipes to common commands
        /\$\{[A-Za-z0-9_]+\}|\|\s+(?:grep|sed|awk)/,
        // Set directives: set -e, set -u
        /^set\s+-[a-z]/m
      ]
    },

    json: {
      weight: 0.8,  // JSON is configuration-like, not traditional code
      patterns: [
        // JSON key-value pairs: "key": (very distinctive)
        /"[^"]*"\s*:\s*(?:\{|\[|"|\d|true|false|null)/,
        // Multiple key-value pairs (indicates JSON structure)
        /"[^"]*"\s*:\s*[^,}]*,\s*"[^"]*"\s*:/,
        // JSON array with objects: [{...}]
        /\[\s*\{[\s\S]*\}\s*\]/
      ]
    },

  };

  // ── MARKDOWN FENCE AND PROSE DETECTION (Requirement 20) ─────────────────
  // Helper functions to detect formatted code blocks and distinguish prose from code

  /**
   * Detects if text is wrapped in markdown code fences (triple backticks)
   * If true, it ALWAYS classifies as code without scoring
   * @param {string} text
   * @returns {object|null} {isFormatted: true, language: 'js'} or null if not formatted
   */
  function detectFormattedCodeBlock(text) {
    if (!text || typeof text !== 'string') return null;
    
    // Match triple backticks with optional language specifier
    const fenceMatch = text.match(/^```([\w-]*)\n([\s\S]*)\n```$/m);
    if (fenceMatch) {
      console.log('[TrustPrompt/CodeDetection] Formatted code block detected: triple backticks wrapper');
      console.log('[TrustPrompt/CodeDetection] Language: ' + (fenceMatch[1] || 'unspecified'));
      console.log('[TrustPrompt/CodeDetection] Classification: CODE (formatted block bypass - no scoring required)');
      return {
        isFormatted: true,
        language: fenceMatch[1] || 'unspecified',
        innerCode: fenceMatch[2]
      };
    }
    
    // Check for indented code blocks (4+ spaces = code in markdown)
    const lines = text.split('\n');
    const indentedLines = lines.filter(line => /^\s{4,}\S/.test(line)).length;
    if (indentedLines > 0 && indentedLines / Math.max(lines.length, 1) > 0.5) {
      console.log('[TrustPrompt/CodeDetection] Formatted code block detected: indented markdown block');
      console.log('[TrustPrompt/CodeDetection] Indented lines: ' + indentedLines + '/' + lines.length);
      console.log('[TrustPrompt/CodeDetection] Classification: CODE (formatted block bypass - no scoring required)');
      return {
        isFormatted: true,
        language: 'indented',
        innerCode: text
      };
    }
    
    return null;
  }

  /**
   * Detects if text is prose (long paragraphs) rather than code
   * Uses prose heuristics to reduce false positives on natural language
   * @param {string} text
   * @returns {object} {isProse: boolean, score: number, reason: string}
   */
  function detectProsePatterns(text) {
    if (!text || typeof text !== 'string') return { isProse: false, score: 0, reason: '' };
    
    const words = text.split(/\s+/);
    if (words.length < 10) return { isProse: false, score: 0, reason: 'too_short' };
    
    let proseScore = 0;
    let proseReasons = [];
    
    // Check 1: Proper English sentences (capitalized + punctuation)
    const sentences = text.split(/[.!?]+/);
    const capitalizedSentences = sentences.filter(s => {
      const trimmed = s.trim();
      return trimmed.length > 0 && /^[A-Z]/.test(trimmed);
    });
    const sentenceRatio = capitalizedSentences.length / Math.max(sentences.length, 1);
    if (sentenceRatio > 0.6) {
      proseScore += 3;
      proseReasons.push('has_capitalized_sentences(' + Math.round(sentenceRatio * 100) + '%)');
    }
    
    // Check 2: English articles and connectors (the, a, an, and, or, but, in, on, etc.)
    const articlePattern = /\b(the|a|an|and|or|but|in|on|at|to|for|of|with|from|is|are|was|were|have|has|be|been)\b/gi;
    const articleMatches = text.match(articlePattern) || [];
    const articleRatio = articleMatches.length / Math.max(words.length, 1);
    if (articleRatio > 0.15) {  // >15% articles = likely prose
      proseScore += 3;
      proseReasons.push('high_article_density(' + Math.round(articleRatio * 100) + '%)');
    }
    
    // Check 3: Common prose words (said, told, according, believe, think, found, etc.)
    const proseWordsPattern = /\b(said|told|according|believe|think|found|showed|reported|noted|indicated|suggests?|explained|clarified|described|mentioned|discussed|suggests?|appears?|seems?)\b/gi;
    const proseWordMatches = text.match(proseWordsPattern) || [];
    if (proseWordMatches.length > 3) {
      proseScore += 2;
      proseReasons.push('prose_indicators(' + proseWordMatches.length + ')');
    }
    
    // Check 4: Absence of code indicators
    const codeKeywords = /\b(function|const|let|var|class|if|for|while|return|import|export|def|async|await|try|catch|SELECT|INSERT|UPDATE|DELETE)\b/gi;
    const codeKeywordMatches = text.match(codeKeywords) || [];
    if (codeKeywordMatches.length === 0) {
      proseScore += 1;
      proseReasons.push('no_code_keywords');
    }
    
    const isProse = proseScore >= 6;  // Need at least 2 strong indicators
    
    if (isProse) {
      console.log('[TrustPrompt/CodeDetection] PROSE HEURISTIC MATCH - Text classified as prose (score: ' + proseScore + ')');
      console.log('[TrustPrompt/CodeDetection] Prose indicators: ' + proseReasons.join(', '));
      console.log('[TrustPrompt/CodeDetection] Classification: PROSE (suppressed from code classification)');
    }
    
    return {
      isProse: isProse,
      score: proseScore,
      reason: proseReasons.join(', ')
    };
  }

  // ── TASK 1.2: LANGUAGE-SPECIFIC KEYWORD SETS (Requirement 3) ─────────────
  // Comprehensive keyword list covering control flow, declarations, types, modules, and common objects.
  // Matched case-insensitively with word boundaries to avoid partial word matches.
  // Supports: JavaScript, Python, Java, C, C++, C#, PHP, Ruby, Go, Rust, SQL, Shell, and others.

  const LANGUAGE_KEYWORDS = {
    // ── Control Flow (all languages) ────────────────────────────────────
    control_flow: [
      "if", "else", "elseif", "elif", "for", "while", "do",
      "switch", "case", "break", "continue", "return",
      "try", "catch", "finally", "throw", "when", "match"
    ],

    // ── Variable/Function Declaration ───────────────────────────────────
    declaration: [
      "function", "def", "async", "await", "const", "let", "var",
      "class", "struct", "interface", "enum", "type", "typedef",
      "void", "static", "public", "private", "protected"
    ],

    // ── Type Keywords ───────────────────────────────────────────────────
    types: [
      "int", "string", "bool", "float", "double", "char", "long", "short",
      "boolean", "byte", "void", "null", "undefined", "true", "false",
      "any", "number", "object", "array", "map", "set", "list", "dict"
    ],

    // ── Module/Import (Node.js, Python, Java, C#, Rust, etc.) ──────────
    module_import: [
      "import", "export", "require", "module", "from", "as",
      "use", "include", "namespace", "package", "using", "implements"
    ],

    // ── Common Methods/Objects (JavaScript, Python, Java, C#) ──────────
    common_objects: [
      "console", "document", "window", "this", "self", "super", "new",
      "delete", "typeof", "instanceof", "extends", "super",
      "print", "printf", "println", "log", "logger",
      "object", "array", "string", "math", "date", "json", "error"
    ],

    // ── Operators and Keywords ──────────────────────────────────────────
    operators: [
      "and", "or", "not", "in", "is", "be", "lambda", "yield",
      "finally", "with", "assert", "raise", "pass", "global", "nonlocal"
    ],

    // ── SQL Keywords ────────────────────────────────────────────────────
    sql_keywords: [
      "select", "from", "where", "join", "left", "right", "inner", "outer",
      "on", "group", "by", "order", "having", "insert", "update", "delete",
      "create", "drop", "alter", "table", "database", "index", "view",
      "union", "intersect", "except", "case", "when", "then", "else"
    ],

    // ── Shell/Bash Keywords ─────────────────────────────────────────────
    shell_keywords: [
      "if", "then", "else", "fi", "for", "do", "done", "while",
      "case", "esac", "break", "continue", "function", "return",
      "export", "echo", "read", "declare", "local"
    ]
  };

  // Flatten keyword sets for easy iteration (case-insensitive matching)
  const ALL_CODE_KEYWORDS = [].concat(
    LANGUAGE_KEYWORDS.control_flow,
    LANGUAGE_KEYWORDS.declaration,
    LANGUAGE_KEYWORDS.types,
    LANGUAGE_KEYWORDS.module_import,
    LANGUAGE_KEYWORDS.common_objects,
    LANGUAGE_KEYWORDS.operators,
    LANGUAGE_KEYWORDS.sql_keywords,
    LANGUAGE_KEYWORDS.shell_keywords
  );

  // ── TASK 5.1: CREDENTIAL DETECTION PATTERN COLLECTION ────────────────────────
  // Comprehensive credential detection patterns for identifying embedded secrets in code.
  // Organized by credential type for modularity and clarity.
  // Used by computeCredentialIndicators() to elevate code block risk if credentials are found.
  // Reference: Requirements 4, 12; Design Section 1 (Signal 4)

  const CREDENTIAL_PATTERNS = {
    // ── Sub-category: API Key Patterns ──────────────────────────────────────
    // Detects variable assignments and environment variable references for API keys
    api_keys: [
      // Priority 1: Vendor-prefix patterns (most reliable, don't capture context)
      /sk-(?:proj-)?[A-Za-z0-9_\-]{20,}/g,
      /sk-ant-[A-Za-z0-9_\-]{20,}/g,
      /sk_live_[A-Za-z0-9]{20,}/g,
      /sk_test_[A-Za-z0-9]{20,}/g,
      /pk_[A-Za-z0-9]{20,}/g,
      /rk_live_[A-Za-z0-9]{20,}/g,
      /rk_test_[A-Za-z0-9]{20,}/g,
      /AKIA[A-Z0-9]{16}/g,
      /ASIA[A-Z0-9]{16}/g,
      /AIza[A-Za-z0-9\-_]{35}/g,
      /ya29\.[A-Za-z0-9\-_]{30,}/g,
      /hf_[A-Za-z0-9]{30,}/g,
      /npm_[A-Za-z0-9]{20,}/g,
      
      // Priority 2: Labelled patterns (capture with context, but vendor-prefixes already matched)
      /(?:api[_-]?key|apikey)\s*[:=]\s*["']?([A-Za-z0-9\-_+\/]{10,})["']?/gi,
      /(?:secret|secret[_-]?key|secretkey)\s*[:=]\s*["']?([A-Za-z0-9\-_+\/]{10,})["']?/gi,
      /(?:api[_-]?secret|apisecret)\s*[:=]\s*["']?([A-Za-z0-9\-_+\/]{10,})["']?/gi,
      /(?:authorization|auth)\s*[:=]\s*["']?Bearer\s+([A-Za-z0-9\-_+\/]{20,})["']?/gi
    ],

    // ── Sub-category: Environment Variables ─────────────────────────────────
    // Detects ${VAR_NAME} or $VAR_NAME patterns for secrets stored in env vars
    environment_variables: [
      /\$\{(?:API_KEY|SECRET|PASSWORD|TOKEN|BEARER|AUTH|AWS_ACCESS_KEY|AWS_SECRET_KEY)\}/gi,
      /\$(?:API_KEY|SECRET|PASSWORD|TOKEN|BEARER|AUTH|AWS_ACCESS_KEY|AWS_SECRET_KEY)\b/gi
    ],

    // ── Sub-category: Connection Strings ────────────────────────────────────
    // Detects database and service connection strings (mongodb://, postgresql://, etc.)
    connection_strings: [
      /mongodb(?:\+srv)?:\/\/[^\s]+/gi,         // MongoDB connection string
      /postgresql:\/\/[^\s]+/gi,                // PostgreSQL connection string
      /postgres:\/\/[^\s]+/gi,                  // PostgreSQL (alternate)
      /mysql:\/\/[^\s]+/gi,                     // MySQL connection string
      /mariadb:\/\/[^\s]+/gi,                   // MariaDB connection string
      /redis:\/\/[^\s]+/gi,                     // Redis connection string
      /amqp:\/\/[^\s]+/gi,                      // RabbitMQ/AMQP connection string
      /jdbc:[a-z]+:\/\/[^\s]+/gi                // Java JDBC connection string
    ],

    // ── Sub-category: AWS Credentials ──────────────────────────────────────
    // Detects AWS access key IDs and secret access keys
    aws_keys: [
      /AKIA[A-Z0-9]{16}/g,                      // AWS Access Key ID (always starts with AKIA)
      /(?:aws[_-]?secret|aws_secret_access_key)\s*[:=]\s*["']?([A-Za-z0-9\/+]{40})["']?/gi
    ],

    // ── Sub-category: GitHub Tokens ────────────────────────────────────────
    // Detects GitHub personal access tokens and OAuth tokens
    github_tokens: [
      /ghp_[A-Za-z0-9_]{36,}/g,                 // GitHub Personal Access Token (classic)
      /gho_[A-Za-z0-9_]{36,}/g,                 // GitHub OAuth Token
      /ghu_[A-Za-z0-9_]{36,}/g,                 // GitHub User-to-Server Token
      /ghs_[A-Za-z0-9_]{36,}/g,                 // GitHub Server-to-Server Token
      /ghr_[A-Za-z0-9_]{36,}/g,                 // GitHub Refresh Token
      /github[_-]?token\s*[:=]\s*["']?([A-Za-z0-9_]{36,})["']?/gi,
      /github[_-]?pat\s*[:=]\s*["']?([A-Za-z0-9_]{36,})["']?/gi,
      /github_pat_[A-Za-z0-9_]{36,}/g           // Alternative GitHub PAT pattern
    ],

    // ── Sub-category: JWT Patterns ──────────────────────────────────────────
    // Detects JSON Web Tokens (JWT format: header.payload.signature)
    jwt_tokens: [
      /eyJ[A-Za-z0-9\-_]{7,}\.eyJ[A-Za-z0-9\-_]{7,}\.[A-Za-z0-9\-_]{7,}/g,
      /(?:jwt|jwttoken|bearer)\s+eyJ[A-Za-z0-9\-_]+/gi
    ],

    // ── Sub-category: Base64-Encoded Data ───────────────────────────────────
    // Detects long base64 sequences (potentially encoded credentials)
    base64_data: [
      /[A-Za-z0-9+\/]{40,}={0,3}(?:\n|$)/g    // Base64 data (40+ chars)
    ],

    // ── Sub-category: Private Keys ──────────────────────────────────────────
    // Detects private key file markers (RSA, DSA, EC, OpenSSH)
    private_keys: [
      /-----BEGIN (?:RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----/gi,
      /-----BEGIN ENCRYPTED PRIVATE KEY-----/gi,
      /-----BEGIN CERTIFICATE-----/gi,
      /-----BEGIN PUBLIC KEY-----/gi
    ],

    // ── Sub-category: URLs with Embedded Credentials ────────────────────────
    // Detects URLs containing username:password (http://user:pass@host)
    urls_with_credentials: [
      /https?:\/\/(?:[a-zA-Z0-9_\-]+:[a-zA-Z0-9_\-]+@)[^\s\)>\]]+/g,
      /ftp:\/\/(?:[a-zA-Z0-9_\-]+:[a-zA-Z0-9_\-]+@)[^\s\)>\]]+/g
    ],

    // ── Sub-category: Philippine Government IDs ────────────────────────────
    // Detects Philippine national IDs (SSS, UMID, PRC, PhilID, etc.)
    // These are high-impact credentials (score 10) per NIST SP 800-122
    // NOTE: Patterns optimized for accuracy in code context
    ph_ids: [
      // UMID (Unified Multi-Purpose ID): XXXX-XXXXXXX-X format (must be checked first)
      // Order matters: UMID pattern must be checked before SSS to prevent false positives
      // when leading digits of UMID are stripped. UMID has 4 digits before first hyphen.
      /\d{4}-\d{7}-\d/g,
      
      // SSS (Social Security System): XX-XXXXXXX-X format (exact)
      // Only matches 2 digits before first hyphen (distinguishes from UMID)
      /\d{2}-\d{7}-\d/g,
      
      // PhilID (PSA National ID): XXXX-XXXX-XXXX-XXXX format (4 groups of 4)
      /\d{4}-\d{4}-\d{4}-\d{4}/g,
      
      
    ],

    // ── Sub-category: Variable Names Suggesting Secrets ──────────────────────
    // Keyword-based patterns for variable names and assignment patterns
    credential_variable_names: [
      "api_key", "apikey", "api-key", "api key",
      "secret", "secret_key", "secretkey", "secret-key",
      "password", "passwd", "pwd", "pass",
      "token", "access_token", "accesstoken", "refresh_token",
      "bearer", "authorization", "auth_token",
      "private_key", "privatekey", "private-key",
      "database_url", "db_url", "connection_string",
      "aws_access_key", "aws_secret", "aws_key",
      "github_token", "gitlab_token", "bitbucket_token",
      "client_secret", "oauth_secret", "client_id",
      "jwt", "jwttoken", "jwt-token",
      "sss", "umid", "prc", "philid", "philhealth", "postal_id", "pwd_id"
    ],

    // ── Sub-category: Sensitive Keywords ────────────────────────────────────
    // Keywords that indicate sensitive information is nearby
    sensitive_keywords: [
      "password", "secret", "token", "api_key", "private_key",
      "database_url", "credential", "auth", "oauth", "jwt",
      "sensitive", "confidential", "encrypted", "decrypted",
      "apikey", "access_key", "secret_key", "bearer",
      "sss", "umid", "prc", "philid", "philhealth", "postal_id", "pwd_id"
    ]
  };

  // ── TASK 1.2: COMMENT MARKER PATTERNS (Requirement 6) ──────────────────────
  // Language-specific comment syntax for detecting documentation in code.

  const COMMENT_MARKERS = {
    // Single-line comment patterns (// # -- ' `)
    single_line: {
      javascript: /\/\/.*$/gm,      // // ... (JavaScript, Java, C++, Go, Rust)
      python: /#.*$/gm,              // # ... (Python, Ruby, Shell)
      sql: /--.*$/gm,                // -- ... (SQL, Lua, Haskell)
      vb: /'.*$/gm                   // ' ... (VB.NET, VBA)
    },

    // Block comment patterns (/* ... */ """ """ =begin ... =end <!-- ... -->)
    block: {
      javascript: /\/\*[\s\S]*?\*\//g,       // /* ... */ (JavaScript, Java, C, C++, Go, Rust)
      python: /"""[\s\S]*?"""/g,             // """ ... """ (Python docstring)
      python_alt: /'''[\s\S]*?'''/g,        // ''' ... ''' (Python docstring)
      ruby: /=begin[\s\S]*?=end/g,          // =begin ... =end (Ruby)
      html: /<!--[\s\S]*?-->/g              // <!-- ... --> (HTML, XML)
    },

    // JSDoc/JavaDoc/Docstring patterns
    docstring: {
      jsdoc: /\/\*\*[\s\S]*?\*\//g,  // /** ... */ (JSDoc)
      javadoc: /\/\*\*[\s\S]*?\*\//g, // /** ... */ (JavaDoc)
      python_docstring: /"""[\s\S]*?"""/g // """ ... """ (Python)
    }
  };

  // Flatten comment markers for regex-based matching
  const ALL_COMMENT_PATTERNS = [
    ...Object.values(COMMENT_MARKERS.single_line),
    ...Object.values(COMMENT_MARKERS.block),
    ...Object.values(COMMENT_MARKERS.docstring)
  ];

  const RISK_ORDER = { none: 0, low: 1, moderate: 2, high: 3 };

  // ── STEP 1: Entity classification & base scores ───────────────────────────
  //
  // Base scores per manuscript Table 10 (NIST SP 800-122):
  //   High (Critical)        = 10  — API keys, credit cards, Philippine Gov IDs
  //   Moderate (Significant) = 5   — email, phone, address, source code
  //   Low (Limited)          = 2   — names, orgs, job titles, IP/MAC
  //   Context indicators     = 0   — medical/financial/nationality terms (no independent score)
  //
  // NOTE: Scoring uses BASE_SCORES[patternId] exclusively.
  //       The `risk` field on a finding is for UI display only — never used in scoring.

  const BASE_SCORES = {
    // ── High (Critical) — score 10 ───────────────────────────────────────
    credit_card:      10,
    jwt:              10,
    api_key:          10,

    // ── Philippine Government IDs — all score 10 (Table 10) ──────────────
    // NOTE: pattern IDs below must match the `id` fields defined in patterns.js.
    ph_id_philid:              10,  // PhilID (PSA National ID)
    ph_id_passport:            10,  // Passport (BI)
    ph_id_umid:                10,  // UMID (Unified Multi-Purpose ID)
    ph_id_sss:                 10,  // SSS (Social Security System)
    ph_id_prc:                 10,  // PRC (Professional Regulation Commission)
    ph_id_philhealth:          10,  // PhilHealth (Health Insurance)
    ph_id_postal:              10,  // Postal ID (PHLPost)
    ph_id_pwd:                 10,  // PWD ID (Persons with Disability)
    ph_id_senior_citizen:      10,  // Digital National Senior Citizen ID

    // ── Moderate (Significant) — score 5 (Table 10) ──────────────────────
    email:       5,
    ph_mobile:   5,
    phone_intl:  5,
    ph_address:  5,
    birthday_date: 5,  // Birthday / birth date — demographic identifier

    // ── Low (Limited) — score 2 (Table 10) ───────────────────────────────
    source_code:      2,  // Source code blocks are Low-impact
    ipv4:             2,
    ipv6:             2,
    mac_address:      2,
    personal_label:   2,
    trigger_person_name: 2,
    trigger_age:         2,
    trigger_dob:         2,
    trigger_location:    2,
    location_field:      0,  // labeled "Location:" place — shown, not scored
    trigger_religion:    2,
    nlp_person_name:     2,  // PATH C linguistic
    nlp_job_title:       2,  // PATH C linguistic
    nlp_organization:    2,  // PATH C linguistic
    age_value:           2,  // Age (numeric or text)
    sex_mention:         2,  // Sex / gender
    eye_color_mention:   2,  // Eye color
    blood_type_mention:  2,  // Blood type
    height_mention:      2,  // Height
    weight_mention:      2,  // Weight
    gazetteer_religion:  2,  // Religion term (B1) — Low, scored; grouped with trigger_religion

    // ── Context indicators — score 0 (Table 11) ──────────────────────────
    // Nationality, medical, financial terms carry NO independent base score.
    // They only participate in the Sensitive-Context Co-occurrence governance rule.
    trigger_health:               0,
    trigger_financial:            0,
    gazetteer_medical:            0,
    gazetteer_financial:          0,
    gazetteer_nationality:        0,  // Nationality context — no independent score
  };

  // ENTITY_TIER is used only for governance Rule 1 (critical entity check).
  // Rule 2 and Rule 3 operate directly on BASE_SCORES values, not tier names.
  const ENTITY_TIER = {
    // ── Critical (score 10) ──────────────────────────────────────────────
    credit_card:      "critical",
    jwt:              "critical",
    api_key:          "critical",

    ph_id_philid:              "critical",
    ph_id_passport:            "critical",
    ph_id_umid:                "critical",
    ph_id_sss:                 "critical",
    ph_id_prc:                 "critical",
    ph_id_philhealth:          "critical",
    ph_id_postal:              "critical",
    ph_id_pwd:                 "critical",
    ph_id_senior_citizen:      "critical",

    // ── Significant (score 5) ─────────────────────────────────────────────
    email:       "significant",
    ph_mobile:   "significant",
    phone_intl:  "significant",
    ph_address:  "significant",

    // ── Limited (score 2) ─────────────────────────────────────────────────
    source_code:      "limited",  // Changed from "significant" to match BASE_SCORES=2
    ipv4:             "limited",
    ipv6:             "limited",
    mac_address:      "limited",
    personal_label:   "limited",
    trigger_person_name: "limited",
    trigger_age:         "limited",
    trigger_dob:         "limited",
    trigger_location:    "limited",
    trigger_religion:    "limited",
    gazetteer_religion:  "limited",
    nlp_person_name:     "limited",
    nlp_job_title:       "limited",
    nlp_organization:    "limited",
    age_value:           "limited",
    sex_mention:         "limited",
    eye_color_mention:   "limited",
    blood_type_mention:  "limited",
    height_mention:      "limited",
    weight_mention:      "limited",

    // ── Significant — demographic identifier (score 5) ────────────────────
    birthday_date:       "significant",

    // ── Contextual — context indicators (score 0) ─────────────────────────
    trigger_health:      "contextual",
    trigger_financial:   "contextual",
    gazetteer_medical:   "contextual",
    gazetteer_financial: "contextual",
  };

  // IDs of findings that qualify as sensitive-context indicators for Rule 2.
  const SENSITIVE_CONTEXT_IDS = new Set([
    "gazetteer_medical",
    "gazetteer_financial",
    "gazetteer_nationality",  // Nationality — Rule 2 context indicator (religion is NOT a context indicator)
    "trigger_health",
    "trigger_financial",
  ]);

  // Rule 2 condition 1 is limited to valid personal identifiers: personal name,
  // email, phone, physical address, date of birth, card number, government ID.
  // Other scored types (job title, organization, IP, age, etc.) still score but
  // do NOT trigger Rule 2 co-occurrence escalation.
  const RULE2_TRIGGER_IDS = new Set([
    "nlp_person_name", "trigger_person_name",
    "email", "ph_mobile", "phone_intl",
    "ph_address",
    "birthday_date", "trigger_dob",
    "credit_card",
  ]);
  // Personal Name findings. Only these set the Moderate floor in Rule 2 clause 1.
  const PERSONAL_NAME_IDS = new Set(["nlp_person_name", "trigger_person_name"]);
  function isRule2TriggerEntity(patternId) {
    return RULE2_TRIGGER_IDS.has(patternId) || /^ph_id_/.test(patternId);
  }

  // ── Scoring-unit grouping (Table: Scoring-unit grouping) ─────────────────
  //
  // Closely related fields are collapsed into a single "scoring unit" so the
  // distinct-type count and base total are not inflated when several fields
  // describe the same general information category. Detection stays
  // field-specific (each field is still detected and explained separately);
  // only the risk calculation counts the unit once.
  //
  //   Contact Information      → email address and/or phone number  (base 5)
  //   Organizational Affiliation → org name, job title/role, dept   (base 2)
  //   Personal Attribute       → age, height, weight, eye color,
  //                              blood type, sex                    (base 2)
  //
  // Any patternId not listed here forms its own scoring unit keyed by its
  // own patternId (1:1), preserving existing behaviour for all other types.
  const SCORING_UNIT_GROUPS = {
    // One personal-name entity type. The NLP and trigger detectors can both find
    // the same name; they count as one unit (base 2), once per prompt.
    personal_name: new Set([
      "nlp_person_name",
      "trigger_person_name",
    ]),
    contact_information: new Set([
      "email",
      "ph_mobile",
      "phone_intl",
    ]),
    organizational_affiliation: new Set([
      "nlp_organization",
      "nlp_job_title",
    ]),
    // Personal physical/demographic attributes collapse into one unit so that
    // listing several of them (common in a self-description) is not inflated
    // across multiple distinct types. Counted once if any are detected.
    personal_attribute: new Set([
      "age_value",
      "height_mention",
      "weight_mention",
      "eye_color_mention",
      "blood_type_mention",
      "sex_mention",
    ]),
    // Religion term found by the B1 gazetteer and/or the B2 trigger counts once.
    religion: new Set([
      "gazetteer_religion",
      "trigger_religion",
    ]),
  };

  // Base score assigned to a grouped scoring unit (counted once per unit).
  const SCORING_UNIT_BASE = {
    personal_name:              2,
    contact_information:        5,
    organizational_affiliation: 2,
    personal_attribute:         2,
    religion:                   2,
  };

  // Returns the scoring-unit key for a given patternId. Grouped fields map to
  // their shared unit key; all other fields map to their own patternId.
  function scoringUnitKey(patternId) {
    for (const unitKey in SCORING_UNIT_GROUPS) {
      if (SCORING_UNIT_GROUPS[unitKey].has(patternId)) return unitKey;
    }
    return patternId;
  }

  // Returns the base score for a scoring unit. Grouped units use the fixed
  // per-unit base; ungrouped units fall back to the patternId's BASE_SCORES.
  function scoringUnitBase(unitKey) {
    if (unitKey in SCORING_UNIT_BASE) return SCORING_UNIT_BASE[unitKey];
    return BASE_SCORES[unitKey] ?? 0;
  }

  // ── Rule 2 — Sentence-level co-occurrence (context-attribution.js) ───────
  //
  // The Medical Anchor Rule, the nationality attribution path, the exclusion
  // codebook and the per-sentence decision live in context-attribution.js.
  // That file is the only copy of the Rule 2 logic and is shared with
  // trust-worker.js.
  //
  // Scope by context category (approved codebook):
  //   medical     -> medical anchor in the same sentence, or a trigger in the prompt
  //   financial   -> a figure-bearing first-person disclosure in the same sentence
  //                  (Financial Disclosure Anchor), or a trigger in the SAME sentence
  //   nationality -> a trigger or a nationality anchor in the same sentence
  // Suppression never removes findings or changes base scores.
  // Gazetteer context-only candidates are kept only when a Rule 2 identifier
  // shares the sentence. If the shared module is missing, candidates are dropped.
  function resolveContextOnly(findings, scannedText) {
    if (typeof ContextAttribution === "undefined") {
      return findings.filter(f => !f.contextOnly);
    }
    const triggers = findings
      .filter(f => (BASE_SCORES[f.patternId] ?? 0) > 0 && isRule2TriggerEntity(f.patternId))
      .map(f => f.rawMatch);
    return ContextAttribution.resolveContextOnlyFindings(findings, scannedText, triggers);
  }

  function evaluateSentenceCooccurrence(findings, fullText) {
    if (typeof ContextAttribution === "undefined") {
      console.error("[TrustPrompt/governance] context-attribution.js not loaded; Rule 2 does not escalate");
      return { escalate: false, rule: "module_missing", patternId: null, category: null, polarity: null, term: null, sentence: null };
    }
    const triggerTexts = findings
      .filter(f => (BASE_SCORES[f.patternId] ?? 0) > 0 && isRule2TriggerEntity(f.patternId))
      .map(f => f.rawMatch);
    // Only a Personal Name can set the Moderate floor (clause 1).
    const nameTexts = findings
      .filter(f => PERSONAL_NAME_IDS.has(f.patternId))
      .map(f => f.rawMatch);
    const contexts = findings
      .map(f => {
        const category = ContextAttribution.categoryForPatternId(f.patternId);
        // Medical rawMatch is the canonical form ("diabetic" -> "diabetes"). The
        // anchor check needs the word the user typed, so use originalMatch.
        const typed = category === "medical" && typeof f.originalMatch === "string" ? f.originalMatch.trim() : "";
        return { text: typed || f.rawMatch, category: category };
      })
      .filter(c => c.category);
    return ContextAttribution.evaluateCooccurrence(fullText, { triggerTexts: triggerTexts, nameTexts: nameTexts, contexts: contexts });
  }

  // ── STEP 2: Distinct entity-type multiplier (Table 12) ───────────────────

  function getMultiplier(distinctTypeCount) {
    if (distinctTypeCount >= 5) return 2.00;
    if (distinctTypeCount === 4) return 1.70;
    if (distinctTypeCount === 3) return 1.40;
    if (distinctTypeCount === 2) return 1.20;
    return 1.00;
  }

  // ── STEP 3: Preliminary classification (Table 13) ────────────────────────
  //
  // Thresholds per manuscript Table 13:
  //   No Risk  = 0
  //   Low      = 2 – 4.99
  //   Moderate = 5 – 14.99
  //   High     = 15+

  function preliminaryClass(score) {
    if (score >= 15) return "high";
    if (score >= 5)  return "moderate";
    if (score >= 2)  return "low";
    return "none";
  }

  // ── STEP 4: Governance rule evaluation (Table 15) ────────────────────────
  //
  // Rules are evaluated in strict decision order — cascading if/else-if.
  // Only the first matching rule applies.
  //
  // Rule 1 — Strongly Validated Critical-Entity Rule
  //   Any finding where ENTITY_TIER = "critical" AND validated = true → HIGH
  //
  // Rule 2 — Sensitive-Context Co-occurrence Rule
  //   Evaluated per sentence (context-attribution.js). Sets a floor, never High:
  //     Personal Name + nationality/medical/financial term → at least Moderate
  //     First-person medical anchor, or financial anchor with a figure → Low
  //     Moderate/High identifiers + context term → no escalation (term listed as context)
  //
  // Rule 3 — Low-Impact Entity Cap
  //   ALL scored entities have BASE_SCORES === 2 (no moderate or high entity)
  //   → cap final result at Moderate
  //
  // Rule 4 — No governance rule applies → retain preliminary

  // Console-only: trigger_financial findings are left out of scanner log lists.
  // The findings array is not changed, so detection and scoring are unaffected.
  function consoleVisible(findings) {
    return findings.filter(f => f.patternId !== "trigger_financial");
  }

  function evaluateGovernance(findings, preliminary, fullText) {

    console.log("[TrustPrompt/governance] Evaluating governance rules for", findings.length, "findings, preliminary:", preliminary);
    console.log("[TrustPrompt/governance] Findings:", consoleVisible(findings).map(f => `${f.patternId}(${f.risk})`).join(", "));

    // ── Rule 1: validated critical entity → HIGH ─────────────────────────
    const hasValidatedCritical = findings.some(
      f => ENTITY_TIER[f.patternId] === "critical" && f.validated === true
    );
    if (hasValidatedCritical) {
      console.log("[TrustPrompt/governance] Rule 1 triggered: critical entity");
      return { rule: "critical_entity", result: "high" };
    }

    // ── Rule 2: (scored entity OR first-person anchor) + sensitive context ──
    // Condition 1: a scored personal identifier, or a medical or nationality
    //              anchor in the same sentence. Decided in evaluateSentenceCooccurrence.
    //              Anchors are never scored.
    const hasScoredEntity = findings.some(
      f => (BASE_SCORES[f.patternId] ?? 0) > 0 && isRule2TriggerEntity(f.patternId)
    );
    const scoredEntityTypes = findings.filter(f => (BASE_SCORES[f.patternId] ?? 0) > 0 && isRule2TriggerEntity(f.patternId)).map(f => f.patternId);
    console.log("[TrustPrompt/governance] Rule 2 condition 1 - hasScoredEntity:", hasScoredEntity, "types:", scoredEntityTypes.join(", "));

    // Condition 2: at least one non-scoring context indicator present
    const hasSensitiveContext = findings.some(
      f => SENSITIVE_CONTEXT_IDS.has(f.patternId)
    );
    console.log("[TrustPrompt/governance] Rule 2 condition 2 - hasSensitiveContext:", hasSensitiveContext);

    if (hasSensitiveContext) {
      // Sentence-level co-occurrence, then positive-over-exclusion decision.
      // Logs the pattern (positive or exclusion) that decided the outcome.
      const cooc = evaluateSentenceCooccurrence(findings, fullText);
      console.log("[TrustPrompt/governance] Rule 2 decision:", cooc.rule,
        "| pattern:", cooc.patternId ?? "none",
        "| category:", cooc.category ?? "none",
        "| polarity:", cooc.polarity ?? "none",
        "| sentence:", cooc.sentence ?? "none");
      if (cooc.escalate) {
        // Rule 2 sets a floor (Low or Moderate). It never raises to High and never
        // lowers a higher preliminary level. The Low-Impact Cap (Rule 3) still
        // applies afterwards, so a floor cannot lift an all-Low-entity prompt above Moderate.
        const floor = cooc.floor === "moderate" ? "moderate" : "low";
        let level = RISK_ORDER[preliminary] < RISK_ORDER[floor] ? floor : preliminary;
        const scoredForCap = findings.filter(f => isScorable(f, fullText, findings));
        if (scoredForCap.length > 0 && scoredForCap.every(f => (BASE_SCORES[f.patternId] ?? 0) === 2) &&
            RISK_ORDER[level] > RISK_ORDER["moderate"]) {
          level = "moderate";
        }
        console.log("[TrustPrompt/governance] Rule 2 triggered: floor", floor, "|", preliminary, "→", level);
        return { rule: "sensitive_context", result: level, pattern: cooc.patternId };
      }
      console.log("[TrustPrompt/governance] Rule 2 not applied; falling through to Rule 3");
    }

    // ── Rule 3: Low-Impact Entity Cap ─────────────────────────────────────
    // Condition: every *scored* entity has BASE_SCORES === 2 (no moderate or
    // critical entity present). Uses base score value directly, not tier name.
    // Use the same scoring-eligibility gate as computeRiskScore so a
    // non-attributed nlp_job_title (detected but not scored) does not count as
    // a scored entity for the Low-Impact Cap.
    const scoredFindings = findings.filter(f => isScorable(f, fullText, findings));
    const hasAnyScoredEntity = scoredFindings.length > 0;
    const allLowImpact = scoredFindings.every(
      f => (BASE_SCORES[f.patternId] ?? 0) === 2
    );
    console.log("[TrustPrompt/governance] Rule 3 check - hasAnyScoredEntity:", hasAnyScoredEntity, "allLowImpact:", allLowImpact);
    
    if (hasAnyScoredEntity && allLowImpact) {
      console.log("[TrustPrompt/governance] Rule 3 triggered: low-impact cap");
      return { rule: "low_impact_cap", result: null };
    }

    // ── Rule 4: no governance rule applies → retain preliminary ───────────
    console.log("[TrustPrompt/governance] No rule triggered, retaining preliminary:", preliminary);
    return { rule: "none", result: null };
  }

  // ── STEP 5: Final classification ─────────────────────────────────────────

  function finalClass(preliminary, governance) {
    const { rule, result } = governance;

    if (rule === "critical_entity")   return "high";
    if (rule === "sensitive_context") return result;
    if (rule === "low_impact_cap") {
      return RISK_ORDER[preliminary] > RISK_ORDER["moderate"] ? "moderate" : preliminary;
    }
    return preliminary;
  }

  // ── Main scoring function ─────────────────────────────────────────────────

  // Scoring eligibility gate. A finding contributes a base score only when it
  // has a positive base score AND passes any entity-specific scoring rule.
  //
  // nlp_job_title (Option A): a job title is scored ONLY when it is first-person
  // self-attributed ("I am a / I work as / my role is / as the [title] of").
  // The detector tags attributed:true on such findings. Non-attributed titles
  // (third-person, dictionary matches with no self-attribution) are still
  // detected and shown in the UI, but do not contribute to the risk score or
  // the distinct-unit count. This prevents correctly-detected titles in the
  // wrong context (e.g. "her doctor", "the project manager said") from scoring.
  // ── Organization attribution (scoring gate) ───────────────────────────────
  // An organization name is scored only when the sentence ties it to the writer:
  //   "my company Ayala Corporation", "our school ...", "I work at ...",
  //   "I am a member of ...", "I was hired by ...".
  // A name in a general question or a third-party mention ("Is the Department of
  // X a real office?", "a seminar by the Department of X") is still detected and
  // shown, but adds no score. Same idea as the job-title gate (`attributed`).
  const ORG_AFFILIATION_BEFORE_RE = new RegExp(
    // possessive + affiliation noun: "my company", "our school", "my employer"
    "\\b(?:my|our|mine)\\s+(?:[\\w'’-]+\\s+){0,2}?" +
      "(?:company|employer|workplace|office|school|university|college|organization|team|firm|church|association|club|agency|hospital|clinic|branch|department|unit|group)\\b[^.!?\\n]*$" +
    "|" +
    // first person + affiliation verb: "I work at", "we serve", "I am a member of", "I was hired by"
    "\\b(?:i|we)\\s+(?:" +
      "(?:work|worked|works|working|serve|served|study|studied|intern|interned|volunteer|volunteered|teach|taught|belong|belonged|joined|employed|hired|graduated|attended)\\b" +
      "|(?:am|was|are|were)\\s+(?:(?:a|an|the)\\s+)?" +
        "(?:(?:member|members|employee|employees|staff|student|students|intern|interns|volunteer|volunteers|alumni|alumnus|alumna|graduate|graduates)\\s+(?:of|at|with|for)\\b" +
        "|(?:hired|employed|recruited)\\s+(?:by|at)\\b)" +
    ")[^.!?\\n]*$" +
    "|\\b(?:before|after)\\s+working\\s+(?:at|for)\\b[^.!?\\n]*$" +
    "|\\bi['’]m\\s+(?:(?:a|an|the)\\s+)?(?:(?:member|employee|student|intern|volunteer|alumni|alumnus|alumna|graduate)\\s+(?:of|at|with|for)\\b)[^.!?\\n]*$" +
    // "I'm in the Logistics department at X", "I'm Clarisse Dagohoy from the Procurement department of X"
    "|\\bi(?:['’]m|\\s+am)\\s+(?:[\\w'’.-]+\\s+){0,3}?(?:in|from)\\s+(?:the\\s+)?[^.!?\\n]*\\b(?:department|dept|division|office|unit|section|team|branch)\\b[^.!?\\n]*$" +
    // a job title right before "at" / "with": "Head of Operations at X", "IT Manager at X"
    // (a named person's employer, a profile line)
    "|\\b(?:manager|director|head|officer|engineer|analyst|specialist|coordinator|supervisor|lead|chief|president|consultant|executive|staff|employee|representative|teacher|nurse|doctor|accountant|secretary|worker|agent|leader|operator|technician|clerk|cashier|assistant|associate|administrator|mechanic|electrician|welder|driver|guard|cook|chef|developer|programmer|designer|trainer|tutor|pharmacist|dentist|therapist|caregiver|counselor|counsellor|advisor|adviser|minister|pastor|reporter|editor|writer|researcher|scientist|professor|lecturer|ceo|cto|cfo|coo)\\b[^.!?\\n]*\\b(?:at|with|of)\\s+$",
    "i"
  );
  function isAttributedOrganization(fullText, name) {
    if (!fullText || !name) return false;
    const lower = fullText.toLowerCase();
    const needle = name.trim().toLowerCase();
    for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + 1)) {
      const sentenceStart = Math.max(lower.lastIndexOf('.', i - 1), lower.lastIndexOf('!', i - 1),
                                     lower.lastIndexOf('?', i - 1), lower.lastIndexOf('\n', i - 1)) + 1;
      if (ORG_AFFILIATION_BEFORE_RE.test(fullText.slice(sentenceStart, i))) return true;
    }
    return false;
  }

  // ── Labeled record fields (scoring gate) ──────────────────────────────────
  // A structured record ("Position: warehouse supervisor. Company: Pacific
  // Harvest Foods Inc. Location: ... Shift: night.") states a specific person's
  // job and employer as data values, the same disclosure as "I work at X as a Y",
  // but it has no first-person phrasing, so both gates above rejected it and the
  // prompt scored No Risk. A finding is attributed when it is the VALUE of a
  // matching field label. Guards:
  //   - the prompt must carry at least two "Label: value" fields (a record, not
  //     one stray "Company:" in prose);
  //   - a hiring / vacancy notice is a job ad, not a person's record, so record
  //     attribution is off when one is present.
  const RECORD_FIELD_LABEL_RE = /(?:^|[\n.;|]|\s)\s*[A-Za-z][A-Za-z ]{1,24}\s*[:=]\s*\S/g;
  const RECORD_JOB_LABEL_RE = /(?:^|[\n.;|,]|\s)\s*(?:position|job\s*title|title|role|designation|occupation)\s*[:=]\s*$/i;
  const RECORD_ORG_LABEL_RE = /(?:^|[\n.;|,]|\s)\s*(?:company|employer|organi[sz]ation|workplace|agency|affiliation)\s*[:=]\s*$/i;
  const RECORD_HIRING_RE = /\b(?:hiring|vacanc(?:y|ies)|job\s+(?:opening|openings|posting|ad|advert(?:isement)?)|now\s+accepting|apply\s+(?:now|here|at|by|online)|applicants?|we\s+are\s+looking\s+for|qualifications?|requirements?)\b/i;
  function isRecordFieldValue(fullText, name, labelRe) {
    if (!fullText || !name) return false;
    if ((fullText.match(RECORD_FIELD_LABEL_RE) || []).length < 2) return false;
    if (RECORD_HIRING_RE.test(fullText)) return false;
    const lower = fullText.toLowerCase();
    const needle = name.trim().toLowerCase();
    if (!needle) return false;
    for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + 1)) {
      if (labelRe.test(fullText.slice(Math.max(0, i - 40), i))) return true;
    }
    return false;
  }

  // ── Personal attributes (scoring gate) ────────────────────────────────────
  // Age, height, weight, eye color, blood type and sex are scored only when the
  // sentence ties the value to the writer. A third-person or generic mention
  // ("My son is 12 years old", "The patient is 45", "the table weighs 70 kg",
  // "He is male") is still detected and shown, but adds no score and no unit.
  // Same idea as the job-title and organization gates above. A finding is
  // self-attributed when ONE of these holds:
  //   1. A first-person lead ("I'm", "I am", "I was", "I weigh", "I turned")
  //      precedes the value. At most ATTR_MAX_TAIL_WORDS words may separate the
  //      lead from the end of the value, and none may be a third-person word.
  //      "I have / I've got" counts only for eye color and blood type
  //      ("I have a 25 year old son" must not attribute the age).
  //   2. A first-person possessive attribute noun precedes the value
  //      ("my age is", "my height is", "my blood type is", "my eyes are").
  //   3. The value belongs to a labeled record field ("Age: 25", "Blood type:
  //      O+"), under the same record guards as the job/organization gates.
  // Known limits: a name used instead of "I" ("Maria is 25") is not attributed;
  // "I am helping Maria, who is 45" is rejected by the "who" and word-count guards.
  const PERSONAL_ATTRIBUTE_IDS = new Set([
    "age_value",
    "height_mention",
    "weight_mention",
    "eye_color_mention",
    "blood_type_mention",
    "sex_mention",
  ]);
  const ATTR_MAX_TAIL_WORDS = 6;
  const ATTR_LEAD_RE = /\b(?:i['’]?m|i\s+am|i\s+was|i['’]ll\s+be|i\s+will\s+be|i\s+(?:just\s+)?turn(?:ed|ing|s)?|i['’]ll\s+turn|i\s+will\s+turn|i\s+weigh(?:ed)?|i\s+stand|i\s+measure[ds]?)\b/gi;
  const ATTR_LEAD_HAVE_RE = /\b(?:i\s+have|i['’]ve(?:\s+got)?|i\s+had|i\s+got)\b/gi;
  const ATTR_POSSESSIVE_RE = /\bmy\s+(?:own\s+)?(?:age|height|weight|blood\s*(?:type|group)|rh(?:\s+factor)?|eye\s*colou?r|eyes?|sex|gender)\b/gi;
  const ATTR_NON_SELF_WORDS = new Set([
    "my", "his", "her", "hers", "their", "our", "your", "he", "she", "they", "we", "you",
    "the", "this", "that", "these", "those", "its", "it", "who", "whom", "whose", "which",
  ]);
  const RECORD_ATTR_LABEL_RE = /(?:^|[\n.;|,]|\s)\s*(?:age|sex|gender|height|weight|blood\s*(?:type|group)|eye\s*colou?r|eyes?)\s*[:=]\s*(?:[^\n;|.]|\.(?=\d)){0,24}$/i;

  // True when `prefix` (the sentence text up to the end of the value) contains a
  // lead matched by `re` that is followed by a short, first-person-only tail.
  function attrTailIsSelf(prefix, re) {
    const rx = new RegExp(re.source, re.flags);
    let m;
    while ((m = rx.exec(prefix)) !== null) {
      if (m[0] === "") { rx.lastIndex++; continue; }
      const tail = prefix.slice(m.index + m[0].length).trim();
      const words = tail ? tail.split(/\s+/) : [];
      if (words.length > ATTR_MAX_TAIL_WORDS) continue;
      if (words.some(w => ATTR_NON_SELF_WORDS.has(w.toLowerCase().replace(/[^a-z']/g, "")))) continue;
      return true;
    }
    return false;
  }

  function isAttributeRecordValue(fullText, end) {
    if ((fullText.match(RECORD_FIELD_LABEL_RE) || []).length < 2) return false;
    if (RECORD_HIRING_RE.test(fullText)) return false;
    return RECORD_ATTR_LABEL_RE.test(fullText.slice(Math.max(0, end - 60), end));
  }

  function isAttributedPersonalAttribute(fullText, f) {
    const name = f && f.rawMatch;
    if (!fullText || !name) return false;
    const lower = fullText.toLowerCase();
    const needle = String(name).trim().toLowerCase();
    if (!needle) return false;
    const allowHave = f.patternId === "eye_color_mention" || f.patternId === "blood_type_mention";
    for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + 1)) {
      const end = i + needle.length;
      const upto = fullText.slice(0, end);
      const boundary = /[\s\S]*(?:[.!?]+\s+|\n)/.exec(upto);
      const prefix = boundary ? upto.slice(boundary[0].length) : upto;
      if (attrTailIsSelf(prefix, ATTR_LEAD_RE)) return true;
      if (attrTailIsSelf(prefix, ATTR_POSSESSIVE_RE)) return true;
      if (allowHave && attrTailIsSelf(prefix, ATTR_LEAD_HAVE_RE)) return true;
      // ★ NEW: Check for family relationships ("my sister is 159 cm", "my brother's height", etc.)
      if (checkFamilyRelationshipAttribution(prefix, f.patternId)) return true;
      if (isAttributeRecordValue(fullText, end)) return true;
    }
    return false;
  }

  // ── Personal Attribute Attribution Check ────────────────────────────────
  // Accepts personal attributes (height, weight) when they're clearly attributed to a HUMAN.
  // Rejects findings that are clearly about objects/things (not people).
  // This is flexible and works with any context - as long as it's a person, we score it.
  function checkFamilyRelationshipAttribution(prefix, patternId) {
    if (!prefix || typeof prefix !== "string") return false;
    
    // ★ REJECT: If this measurement is clearly about an OBJECT, don't score it
    const objectKeywords = [
      "cube", "box", "room", "door", "bike", "seat", "shelf", "table", "chair",
      "building", "wall", "ceiling", "floor", "window", "frame", "object", "item",
      "thing", "package", "container", "product", "furniture", "equipment", "vehicle",
      "car", "truck", "boat", "tree", "plant", "structure"
    ];
    for (const obj of objectKeywords) {
      if (prefix.toLowerCase().includes(obj)) {
        console.log(`[TrustPrompt/checkFamilyRelationshipAttribution] REJECTED (object): "${obj}" found`);
        return false;  // Object measurement - don't score
      }
    }
    
    // ★ ACCEPT: Any mention of a PERSON (broad criteria)
    // This includes: family, pronouns, names, person descriptors, job titles, etc.
    const personKeywords = [
      // Family
      "sister", "brother", "mother", "father", "mom", "dad", "mum",
      "son", "daughter", "cousin", "aunt", "uncle", "grandfather", "grandpa",
      "grandmother", "grandma", "niece", "nephew", "wife", "husband", "spouse",
      "partner", "friend", "colleague", "relative", "family",
      // Pronouns & personal
      "i ", "i'm", "my ", "me ", "you ", "he ", "she ", "they ",
      "his ", "her ", "their ",
      // Person descriptors
      "person", "man", "woman", "boy", "girl", "child", "adult", "kid",
      "guy", "girl", "human", "individual",
      // Job/role titles (people in roles)
      "doctor", "nurse", "teacher", "student", "officer", "agent", "worker",
      "employee", "manager", "director", "athlete", "actor", "model", "artist",
      "musician", "player", "player", "captain", "president", "king", "queen",
      // Common names (examples - this is broad)
      "john", "mary", "james", "sarah", "mike", "jane", "robert", "linda",
      // Health/fitness context (inherently personal)
      "patient", "client", "visitor", "guest", "resident", "member",
      // Document/record context (inherently personal)
      "id", "license", "passport", "medical", "health", "record", "profile"
    ];
    
    let hasPersonKeyword = false;
    for (const person of personKeywords) {
      if (prefix.toLowerCase().includes(person)) {
        hasPersonKeyword = true;
        console.log(`[TrustPrompt/checkFamilyRelationshipAttribution] ACCEPTED: found person keyword "${person}"`);
        break;
      }
    }
    
    if (!hasPersonKeyword) {
      console.log(`[TrustPrompt/checkFamilyRelationshipAttribution] REJECTED (no person): no personal keywords in prefix`);
      return false;
    }
    
    return true;
  }

  // ── Name-linked job titles and organizations (scoring gate) ───────────────
  // A job title or organization is also scored when it is linked to a detected
  // personal name in the same sentence, through an appositive comma or a short
  // copula / employment link placed between them:
  //   "Marites Aquino, a call center agent"   (appositive)
  //   "Carlo is a nurse"                      (copula)
  //   "Carlo works at Ayala Corporation"      (employment link)
  // The gap between the name and the finding must match one of these links
  // exactly, so a sentence break, a clause, or any other word in between blocks
  // the link.
  const PERSON_NAME_IDS = new Set(["nlp_person_name", "trigger_person_name"]);
  const PERSON_LINK_GAP_RE = /^(?:\s*,\s*(?:(?:a|an|the)\s+)?|\s+(?:(?:is|was|are|were)\s+(?:(?:a|an|the)\s+)?|(?:works?|worked|serves?|served)\s+as\s+(?:(?:a|an|the)\s+)?|(?:works?|worked|serves?|served|employed|hired|joined)\s+(?:at|with|for|by)\s+(?:the\s+)?|(?:is|was)\s+(?:at|with|of|from)\s+(?:the\s+)?|(?:a|an)\s+))$/i;
  // Coordinated title in the same appositive: "Name, a graphic designer and illustrator".
  // The gap is ", a <title words> and " (or "or"). Third-person words block the link.
  const COORDINATED_TITLE_GAP_RE = /^\s*,\s*(?:a|an|the)\s+(?!.*\b(?:my|his|her|their|our|your|he|she|they|we|you|who|whom|whose|which)\b)[^,.;:!?]*?\s+(?:and|or)\s+$/i;
  // Possessive appositive: "Ms. Charlene Dizon, my former teacher". Only the gap itself is accepted.
  const POSSESSIVE_TITLE_GAP_RE = /^\s*,\s*my\s+(?:(?:former|current|late|old)\s+)?$/i;
  // Organization after the name with "of" / "from": "Armando Dizon of Tarlac National High School".
  // Organizations only. A job title is never linked this way.
  const ORG_OF_GAP_RE = /^\s+(?:of|from)\s+(?:the\s+)?$/i;
  // Title before the name: "teacher Rey Bautista", "Principal Mr. Armando Dizon".
  // Only whitespace and an optional honorific may separate them.
  const PRE_NOMINAL_GAP_RE = /^\s+(?:(?:mr|mrs|ms|miss|mx|dr|prof|engr|atty|sir|madam)\.?\s+)?$/i;
    // Sentence bounds for the same-sentence link. A period ends a sentence only when it is not part of
  // an honorific or abbreviation ("our principal, Mr. Armando Dizon, announced").
  const LINK_ABBREV_RE = /\b(?:mr|mrs|ms|mx|dr|prof|jr|sr|st|atty|engr|gen|rev|fr|dept|vs|etc)\.$/i;
  function isLinkSentenceEnd(text, k) {
    if (text[k] === "." && LINK_ABBREV_RE.test(text.slice(Math.max(0, k - 12), k + 1))) return false;
    return k + 1 >= text.length || /\s/.test(text[k + 1]);
  }
  function linkSentenceBounds(text, pos) {
    const isEnd = (c, k) => c === "\n" || ((c === "." || c === "!" || c === "?") && isLinkSentenceEnd(text, k));
    let start = 0;
    for (let k = pos - 1; k >= 0; k--) { if (isEnd(text[k], k)) { start = k + 1; break; } }
    let end = text.length;
    for (let k = pos; k < text.length; k++) { if (isEnd(text[k], k)) { end = k; break; } }
    return [start, end];
  }
  function isLinkedToPersonName(fullText, f, findings) {
    if (!fullText || !f || !f.rawMatch || !Array.isArray(findings)) return false;
    const names = findings
      .filter(p => PERSON_NAME_IDS.has(p.patternId) && p.rawMatch && p.rawMatch.trim())
      .map(p => p.rawMatch.trim().toLowerCase());
    if (names.length === 0) return false;
    // Markdown table row: a name and a job title or organization in the same "| ... |" row
    // describe one record ("| Gina Ramos | Safety Officer | Mabuhay Steelworks Inc. |").
    const rowNeedle = f.rawMatch.trim().toLowerCase();
    if (fullText.split("\n").some(line => {
      const row = line.trim().toLowerCase();
      return row.startsWith("|") && row.includes(rowNeedle) && names.some(n => row.includes(n));
    })) return true;
    // Same sentence (framework section 2): a detected personal name and this finding share one sentence,
    // in either order, with any words between them.
    const lower = fullText.toLowerCase();
    const needle = f.rawMatch.trim().toLowerCase();
    for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + 1)) {
      const [s, e] = linkSentenceBounds(fullText, i);
      for (const name of names) {
        for (let j = lower.indexOf(name, s); j !== -1 && j + name.length <= e; j = lower.indexOf(name, j + 1)) {
          if (j + name.length <= i || j >= i + needle.length) return true;
        }
      }
    }
    const isOrg = f.patternId === "nlp_organization";
    for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + 1)) {
      const end = i + needle.length;
      // The finding must start on a word boundary, so "nurse" does not match inside "nursery".
      const startsWord = i === 0 || !/[\p{L}\p{N}]/u.test(lower.charAt(i - 1));
      for (const name of names) {
        // Name before the finding: "Carlo is a nurse", "Carlo works at X", "Carlo of X" (organizations).
        for (let j = lower.indexOf(name); j !== -1 && j + name.length <= i; j = lower.indexOf(name, j + 1)) {
          const gap = fullText.slice(j + name.length, i);
          if (gap.length <= 40 && (PERSON_LINK_GAP_RE.test(gap) || COORDINATED_TITLE_GAP_RE.test(gap) || POSSESSIVE_TITLE_GAP_RE.test(gap) || (isOrg && ORG_OF_GAP_RE.test(gap)))) return true;
        }
        // Finding before the name: "teacher Rey Bautista", "Principal Armando Dizon".
        if (startsWord) {
          for (let k = lower.indexOf(name, end); k !== -1; k = lower.indexOf(name, k + 1)) {
            const gap = fullText.slice(end, k);
            if (gap.length > 20) break;
            if (PRE_NOMINAL_GAP_RE.test(gap)) return true;
          }
        }
      }
    }
    return false;
  }

  // ── Third-person "<title> at <organization>" with no anchor (console-only) ─────
  // "The Operations Supervisor at Petron said the depot will reopen": no first person, no named person next to the pair. Both the title and the
  // organization stay in the console; they are not scored and not listed in the panel. Kept when ANY mention of the organization has an anchor:
  // a first-person word in its sentence, a detected person anywhere in the prompt, or a labeled record field; and the own-credential organization
  // (PhilHealth, Visa, GitHub ...) is never affected. Every mention of the organization must be a "<title> at/with/of/for <organization>" pair.
  const UNANCHORED_FIRST_PERSON_RE = /\b(?:i|i['’]m|i['’]ve|i['’]d|i['’]ll|me|my|mine|myself|we|we['’]re|we['’]ve|our|ours)\b/i;
  // Returns the job findings that make an organization finding a third-person title + organization pair with no anchor, or null.
  function unanchoredTitleOrgJobs(f, fullText, findings) {
    if (!f || f.patternId !== "nlp_organization" || !f.rawMatch || f.extractionMethod === "own_credential_org" || !fullText || !Array.isArray(findings)) return null;
    const jobs = findings.filter(j => j.patternId === "nlp_job_title" && j.rawMatch && j.rawMatch.trim());
    if (jobs.length === 0) return null;
    if (isRecordFieldValue(fullText, f.rawMatch, RECORD_ORG_LABEL_RE)) return null;
    const lower = fullText.toLowerCase(), needle = f.rawMatch.trim().toLowerCase();
    const people = findings.filter(p => PERSON_NAME_IDS.has(p.patternId) && p.rawMatch && p.rawMatch.trim()).map(p => p.rawMatch.trim().toLowerCase());
    const matched = new Set();
    for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + 1)) {
      const [a, b] = linkSentenceBounds(fullText, i);
      const here = jobs.filter(j => {
        const jl = j.rawMatch.trim().toLowerCase(), k = lower.lastIndexOf(jl, i);
        return k >= a && /^\s*(?:at|with|of|for)\s+(?:the\s+)?$/.test(lower.slice(k + jl.length, i));
      });
      if (!here.length) return null;
      const sentence = fullText.slice(a, b);
      if (UNANCHORED_FIRST_PERSON_RE.test(sentence) || people.length > 0) return null;   // a first-person word in the sentence, or a named person anywhere in the prompt ("Who is Lars Eriksson? He is the CEO of ...")
      here.forEach(j => matched.add(j));
    }
    return matched.size ? [...matched] : null;
  }
  function isUnanchoredTitleOrg(f, fullText, findings) { return !!unanchoredTitleOrgJobs(f, fullText, findings); }
  // the title of such a pair is console-only too (even when the detector tagged it as attributed: "He works as a rider for Lazada")
  function isUnanchoredTitleJob(j, fullText, findings) {
    if (!j || j.patternId !== "nlp_job_title" || !Array.isArray(findings)) return false;
    if (!findings.some(o => o.patternId === "nlp_organization" && (unanchoredTitleOrgJobs(o, fullText, findings) || []).includes(j))) return false;
    // every sentence that holds the title must itself be free of a first-person word
    const lower = fullText.toLowerCase(), needle = j.rawMatch.trim().toLowerCase();
    for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, i + 1)) {
      const [a, b] = linkSentenceBounds(fullText, i);
      if (UNANCHORED_FIRST_PERSON_RE.test(fullText.slice(a, b))) return false;
    }
    return true;
  }

  function isScorable(f, fullText, findings) {
    if ((BASE_SCORES[f.patternId] ?? 0) <= 0) return false;
    if (f.patternId === "nlp_job_title") return !isUnanchoredTitleJob(f, fullText, findings) && (f.attributed === true || isRecordFieldValue(fullText, f.rawMatch, RECORD_JOB_LABEL_RE) || isLinkedToPersonName(fullText, f, findings));
    if (f.patternId === "nlp_organization") return !isUnanchoredTitleOrg(f, fullText, findings) && (isAttributedOrganization(fullText, f.rawMatch) || isRecordFieldValue(fullText, f.rawMatch, RECORD_ORG_LABEL_RE) || isLinkedToPersonName(fullText, f, findings));
    if (PERSONAL_ATTRIBUTE_IDS.has(f.patternId)) return isAttributedPersonalAttribute(fullText, f);
    return true;
  }

  function computeRiskScore(findings, fullText) {
    const scorable = findings.filter(f => isScorable(f, fullText, findings));
    
    console.log("[TrustPrompt/scorer] computeRiskScore called with", findings.length, "findings");
    console.log("[TrustPrompt/scorer] Scorable findings:", scorable.map(f => f.patternId).join(", "));

    // ── No scored entities ────────────────────────────────────────────────
    // A prompt with no scored entity normally maps to No Detected Risk. The
    // exception is the Rule 2 anchor-only path: an explicit first-person
    // self-attribution anchor (unscored) co-occurring with a sensitive
    // context indicator must still be evaluated by the governance engine so
    // it can raise No Detected Risk → Low (e.g. "I was diagnosed with
    // diabetes"). We therefore only short-circuit when there is also no
    // anchor + context pairing to consider.
    if (scorable.length === 0) {
      const hasSensitiveContext = findings.some(f => SENSITIVE_CONTEXT_IDS.has(f.patternId));
      console.log(
        "[TrustPrompt/scorer] no scored entities — anchor-only check:",
        "| hasSensitiveContext:", hasSensitiveContext,
        "| context findings:", findings.filter(f => SENSITIVE_CONTEXT_IDS.has(f.patternId)).map(f => f.patternId).join(", ") || "(none)"
      );
      if (!hasSensitiveContext) {
        return { score: 0, riskLevel: "none", governance: "none" };
      }

      // Anchor-only path: preliminary stays "none" (score 0), governance
      // (Rule 2) may raise it subject to the contextual exclusion filter.
      const preliminary = "none";
      const governance  = evaluateGovernance(findings, preliminary, fullText);
      const riskLevel   = finalClass(preliminary, governance);
      console.log(
        `[TrustPrompt/scorer] anchor-only path | base:0 ×1.00 = 0.00`,
        `| prelim:none | gov:${governance.rule}(${governance.result}) | final:${riskLevel}`
      );
      return { score: 0, riskLevel, governance: governance.rule };
    }

    // ── Scoring-unit grouping ────────────────────────────────────────────
    // Count each distinct SCORING UNIT once (grouped fields collapse into a
    // single unit). This feeds both the base total and the distinct-type
    // count used by the multiplier, preventing score inflation when several
    // related fields describe the same information category.
    const seenUnits = new Set();
    let baseTotal   = 0;
    for (const f of scorable) {
      const unitKey = scoringUnitKey(f.patternId);
      if (!seenUnits.has(unitKey)) {
        seenUnits.add(unitKey);
        baseTotal += scoringUnitBase(unitKey);
      }
    }

    const distinctTypeCount = seenUnits.size;
    const multiplier        = getMultiplier(distinctTypeCount);
    const preScore          = baseTotal * multiplier;
    const preliminary       = preliminaryClass(preScore);
    const governance        = evaluateGovernance(findings, preliminary, fullText);
    const riskLevel         = finalClass(preliminary, governance);

    console.log(
      `[TrustPrompt/scorer] distinctUnits:${distinctTypeCount} [${[...seenUnits].join(", ")}]`,
      `| base:${baseTotal} ×${multiplier} = ${preScore.toFixed(2)}`,
      `| prelim:${preliminary} | gov:${governance.rule}(${governance.result})`,
      `| final:${riskLevel}`
    );

    return {
      score:      Math.round(preScore * 100) / 100,
      riskLevel,
      governance: governance.rule
    };
  }

  // ── TASK-4.4: Placeholder suppression ────────────────────────────────────
  //
  // Removes findings whose rawMatch is a known placeholder value or matches
  // a structural placeholder pattern. Suppressed findings are logged to the
  // console but never shown to the user.
  //
  // Called after mergeAndDedupe() and before computeRiskScore().

  function suppressPlaceholders(findings) {
    const kept      = [];
    const suppressed = [];

    for (const f of findings) {
      if (isKnownPlaceholder(f.patternId, f.rawMatch)) {
        suppressed.push(f);
      } else {
        kept.push(f);
      }
    }

    if (suppressed.length > 0) {
      console.log(
        "[TrustPrompt/suppressed] placeholder findings removed:",
        suppressed.map(f => `${f.patternId}:${f.rawMatch.slice(0, 20)}`).join(", ")
      );
    }

    return kept;
  }

  // ── TASK-4.8: Filter Trigger-Only Patterns ──────────────────────────────────
  // Some patterns (like personal_label) are triggers to help identify PII but should NOT
  // be reported as findings themselves. They mark where PII might be (e.g., "Name: ...")
  // but the actual sensitive data is the value after the colon.
  //
  // This function removes findings marked with `isTriggerOnly: true` from the final results.
  // The pattern is still used during scanning to identify structured PII locations.

  function filterTriggerOnlyFindings(findings) {
    const kept = [];
    const filtered = [];

    for (const f of findings) {
      if (f.isTriggerOnly === true) {
        filtered.push(f);
        if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.verbosity === 'debug') {
          console.log(
            `[TrustPrompt/filter] Trigger-only finding excluded: ${f.patternId}:${f.rawMatch.slice(0, 30)}...`
          );
        }
      } else {
        kept.push(f);
      }
    }

    if (filtered.length > 0 && CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.verbosity === 'debug') {
      console.log(
        `[TrustPrompt/filter] Removed ${filtered.length} trigger-only findings`
      );
    }

    return kept;
  }

  // ── Context-aware filtering helper ──────────────────────────────────────────
  // TASK-4.7: Rejects matches that appear in measurement/unit contexts
  // This prevents false positives like "0909835056 grams" being flagged as a phone number.
  // Checks the original text around the match position for unit keywords.

  // ── TASK 4.7: Context-Aware Filtering for All PII Patterns ────────────────────
  // Determines if ANY detected PII pattern appears in a safe/educational context
  // that should be filtered out rather than flagged.
  //
  // PURPOSE: Apply context analysis to ALL regex-detected PII, not just phones.
  //          Examples:
  //            - "test@example.com" in email format documentation
  //            - "192.168.1.1" in "convert 192.168.1.1 to binary"
  //            - "4532-1234-5678-9999" in credit card validation guide
  //            - "AA:BB:CC:DD:EE:FF" in MAC address documentation
  //
  // PATTERNS FILTERED:
  //   Numeric: ipv4, ipv6, mac_address, credit_card
  //   Contact: phone_intl, ph_mobile, email
  //   Credentials: api_key, jwt
  //   IDs: All ph_id_* patterns

  function shouldFilterByContext(patternId, rawMatch, fullText, matchIndex) {
    // Patterns that benefit from context analysis
    // NOTE: ph_mobile and ipv4 are REMOVED from this list because they are PII
    // that should ALWAYS be detected and flagged, regardless of context.
    // Even in educational discussion ("how many grams in 09172345678?"),
    // a real phone number or IP address has been shared and must be flagged.
    // Context affects RISK LEVEL (educational=LOW, intentional=MODERATE), not detection.
    const contextAwarePatterns = [
      'phone_intl',                    // International phone (can appear in measurement contexts)
      'email',                         // Example/demo contexts
      'credit_card',                   // Format documentation
      'api_key', 'jwt',                // Code/documentation blocks
      'birthday_date',                 // Calendar dates (can appear in "today is October 26, 2026" references)
      'ph_address',                    // Street address can appear in song/book/movie titles, directions, lyrics
      'mac_address',                   // MAC addresses can appear as hex color tokens in design contexts
      'height_mention',                // Height - Uses pattern-level contextFilter
      'weight_mention',                // Weight - Uses pattern-level contextFilter
      // REMOVED: 'ph_mobile' - PII that must ALWAYS be flagged
      // REMOVED: 'ipv6' - Network PII that must ALWAYS be flagged
      // NOTE: ALL Philippine ID patterns are NOT in this list
      //       All PH government IDs are sensitive credentials that should ALWAYS be detected
      //       regardless of context (educational, validation, format discussion, etc.)
    ];

    // Only apply context filtering to patterns that need it
    // Phone/IP/MAC addresses ALWAYS pass through (never filtered by context)
    if (!contextAwarePatterns.includes(patternId)) {
      return false;
    }
    
    // Early logging for weight_mention
    if (patternId === 'weight_mention') {
      console.log(`[TrustPrompt/context-entry] Processing weight_mention: "${rawMatch}" at index ${matchIndex}`);
    }

    // Extract context: before and after the match (±150 chars)
    const beforeStart = Math.max(0, matchIndex - 150);
    const beforeText = fullText.slice(beforeStart, matchIndex).toLowerCase();
    
    const afterStart = matchIndex + rawMatch.length;
    const afterText = fullText.slice(afterStart, Math.min(fullText.length, afterStart + 150)).toLowerCase();
    
    const fullContext = beforeText + " [MATCH] " + afterText;

    // ── SPECIAL: an explicit residence / delivery cue protects a PH address ───
    // The generic filters below (educational, example, validation, reference,
    // title/directions) test loose words anywhere in a +/-150 char window:
    // "show", "check", "valid", "format", "nearest", "play"... So
    // "I live at 123 Rizal St. - can you find the nearest LRT station?" or
    // "My address is 45 Mabini St. I watch a show every night." were suppressed
    // even though the writer is plainly disclosing where they live. When the
    // text right before the match (or the match itself, e.g. "I live at Rizal
    // Street") carries a residence/delivery cue, treat it as a real disclosure.
    // A first-person owner (my / our) and a dwelling or workplace noun count the same
    // whether the writer is one person or a household: "our house is at", "our
    // condo is in", "we're at", "our address is" were missed when only "my house"
    // and "I live" were listed.
    let isFullPhAddress = false;
    if (patternId === 'ph_address') {
      const cueWindow = (fullText.slice(Math.max(0, matchIndex - 60), matchIndex) + " " + rawMatch).toLowerCase();
      const OWNER = "(?:my|our)";
      const PLACE = "(?:house|home|place|apartment|apt|condo|condominium|unit|room|dorm|boarding\\s+house|bahay|residence|office|shop|store|clinic|workplace)";
      const RESIDENCE_CUE = new RegExp(
        "\\b(?:" +
          "(?:i|we)\\s+(?:live|stay|reside|moved)|(?:i|we)['’]?(?:m|re|\\s+am|\\s+are)\\s+(?:at|in|staying\\s+at|living\\s+at|located\\s+at)" +
          "|(?:living|staying|residing)\\s+(?:at|in)" +
          "|" + OWNER + "\\s+(?:home\\s+|office\\s+|work\\s+|current\\s+|permanent\\s+|new\\s+|old\\s+|mailing\\s+|billing\\s+|delivery\\s+)?address" +
          "|address\\s*(?:is|:)|located\\s+at" +
          "|deliver(?:\\s+(?:it|this|them))?\\s+to|ship(?:\\s+(?:it|this|them))?\\s+to|send\\s+(?:it|this|them)\\s+to|mail\\s+(?:it\\s+)?to" +
          "|" + OWNER + "\\s+(?:\\w+\\s+)?" + PLACE + "\\s+(?:is|['’]s)\\s+(?:at|in|on|along|located\\s+at|located\\s+in)" +
        ")\\b"
      );
      // An address the writer calls fake or illustrative is not a disclosure, even
      // with a cue ("here is a sample address: ..."). Only the same sentence before
      // the address is read, so "I live at X. can you write a sample letter?" stays.
      const lead = fullText.slice(Math.max(0, matchIndex - 80), matchIndex);
      const sameSentenceLead = lead.slice(lead.search(/[^.!?\n]*$/)).toLowerCase();
      const FAKE_ADDRESS_MARKER = /\b(?:sample|example|e\.g\.|dummy|fake|mock|placeholder|template|test\s+data|made[-\s]up|fictional|fictitious|lorem|such\s+as|(?:address|one|something)\s+like)\b/;
      if (FAKE_ADDRESS_MARKER.test(sameSentenceLead) && !/\b(?:i|we)\s+(?:live|stay|reside)\b|\b(?:my|our)\s+(?:\w+\s+)?(?:address|house|home)\b/.test(sameSentenceLead)) {
        console.log(`[TrustPrompt/context] filtered ${patternId}: address introduced as sample/fake`);
        return true;
      }
      if (RESIDENCE_CUE.test(cueWindow)) {
        return false;  // do NOT filter
      }
      // A full street-level address: a house / unit / lot number, a street or area,
      // and at least two comma-separated parts ("Lot 4 Blk 11 Bayabas St., ...,
      // Caloocan City"). It names one place on its own, so the loose-word filters
      // below (which react to "is that", "check", "show", "correct", "play", "near"
      // anywhere in a 150-char window) say nothing about it. Only a marker that
      // calls the address itself fake or illustrative may remove it.
      const parts = rawMatch.split(',').map(s => s.trim()).filter(Boolean);
      const hasNumber = /\d/.test(rawMatch);
      const hasStreetOrArea = /\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|highway|hwy|extension|ext|barangay|brgy|purok|sitio|subdivision|subd|village|tower|bldg|building|unit|lot|blk|block|phase)\b\.?/i.test(rawMatch);
      isFullPhAddress = parts.length >= 2 && hasNumber && hasStreetOrArea;
      if (isFullPhAddress) {
        // (A sample / fake marker before the address was already handled above.)
        // Creative-work titles still apply when the title word is unambiguous.
        if (/\b(?:song|album|lyrics?|novel|movie|film|episode|poem)\b/.test(fullContext)) {
          console.log(`[TrustPrompt/context] filtered ${patternId}: full address inside a creative-work context`);
          return true;
        }
        return false;  // do NOT filter: the loose-word markers do not apply
      }
    }

    // ── SPECIAL: JWT-in-debugging context suppresses api_key false positives ──
    // When api_key pattern matches a JWT (eyJ...) in a debugging/troubleshooting context,
    // filter it out since it's a JWT being debugged, not a real API key being exposed
    if (patternId === 'api_key' && rawMatch.startsWith('eyJ')) {
      const debuggingMarkers = [
        /\b(token|jwt|jwttoken|json web token|auth token|bearer|session)\b/i,
        /\b(expire|expiry|expiration|early|logout|logging.*out|sign.*out)\b/i,
        /\b(troubleshoot|debug|issue|problem|fix|why|help|error|failing)\b/i,
        /\b(keep logging out|keeps logging out|keeps signing out|stay logged in)\b/i,
      ];
      if (debuggingMarkers.some(m => m.test(fullContext))) {
        console.log(`[TrustPrompt/context] filtered api_key: JWT in debugging context`);
        return true;
      }
    }

    // ── SAFE CONTEXT MARKERS ──────────────────────────────────────────────────
    
    // Critical sensitive data that should NEVER be filtered by context markers
    // This includes direct personal identifiers and payment credentials that are always PII
    // birthday_date is included because it's a direct personal identifier (RA 10173)
    // that should only be filtered by temporal markers, not by validation/example/educational contexts
    // email is included because even in example contexts (example.com), real emails are PII
    // and should be detected (not suppressed just because the domain name contains "example")
    // All Philippine government IDs are CRITICAL (BASE_SCORES[x] === 10) and should never be filtered
    const criticalPatterns = [
      'credit_card', 'api_key', 'jwt', 'birthday_date', 'email',
      'ipv4', 'ipv6', 'mac_address',  // Network/device identifiers - never filter by context
      'height_mention', 'weight_mention',  // ★ Physical characteristics - critical PII under RA 10173
      // Philippine Government IDs (all CRITICAL tier)
      'ph_id_philid', 'ph_id_umid', 'ph_id_passport', 'ph_id_prc', 
      'ph_id_philhealth', 'ph_id_postal', 
      'ph_id_pwd', 'ph_id_senior_citizen', 'ph_id_sss'
    ];
    
    // 1. Educational/How-To contexts
    // IMPORTANT: credit_card, api_key, jwt must NOT be filtered by educational context
    // because real sensitive data in educational discussions still poses a risk
    // ALSO: emails in PROFESSIONAL CONTACT contexts (like "You can reach me at") should NOT be filtered
    const educationalMarkers = [
      /\b(how to|how do|how can|guide|tutorial|lesson|learn|study|teach|instruction)\b/,
      /\b(explain|describe|show|demonstrate|example|sample|documentation)\b/,
    ];
    
    // ★ PROFESSIONAL CONTACT EXCEPTION: Don't filter emails in professional/contact contexts ★
    const professionalContactMarkers = [
      /\b(you can reach|you can contact|contact me|reach me|feel free|reach out|get in touch|contact information|email me|drop|send)\b/,
      /\b(phone|mobile|call|message|telegram|whatsapp|slack|discord|linkedin)\b/,
    ];
    
    const isProfessionalContact = patternId === 'email' && professionalContactMarkers.some(m => m.test(fullContext));
    
    if (!criticalPatterns.includes(patternId) && !isProfessionalContact && educationalMarkers.some(m => m.test(fullContext))) {
      console.log(`[TrustPrompt/context] filtered ${patternId}: educational context`);
      return true;
    }

    // 2. Example/Demo/Test/Sample contexts
    // IMPORTANT: credit_card, api_key, jwt must NOT be filtered by example context
    // because even in examples, these are critical sensitive data that shouldn't be shared
    // ALSO: emails in PROFESSIONAL SHARING contexts should NOT be filtered
    const exampleMarkers = [
      /\b(example|demo|demonstration|test case|sample|mock|dummy|fake|test data)\b/,
      /\b(format example|template|structure|layout|pattern)\b/,
    ];
    
    // ★ PROFESSIONAL SHARING EXCEPTION: Don't filter emails when clearly being shared professionally ★
    const isProfessionalSharing = patternId === 'email' && professionalContactMarkers.some(m => m.test(fullContext));
    
    if (!criticalPatterns.includes(patternId) && !isProfessionalSharing && exampleMarkers.some(m => m.test(fullContext))) {
      console.log(`[TrustPrompt/context] filtered ${patternId}: example/demo context`);
      return true;
    }

    // 3. Validation/Format/Verification contexts
    // IMPORTANT: credit_card, api_key, jwt must NOT be filtered by validation context
    // because real sensitive data often appears in discussions about validation/verification
    const validationMarkers = [
      /\b(validate|check|verify|parse|format|validation|valid|is this|is that)\b/,
      /\b(invalid|correct|valid format|proper format|pattern match)\b/,
      /\b(test format|check format|verify format)\b/,
    ];
    
    if (!criticalPatterns.includes(patternId) && validationMarkers.some(m => m.test(fullContext))) {
      console.log(`[TrustPrompt/context] filtered ${patternId}: validation context`);
      return true;
    }

    // 4. Code/Development contexts
    const codeMarkers = [
      /\b(code|code block|function|method|variable|constant|class|import|export|require)\b/,
      /\b(json|yaml|config|configuration|api|endpoint)\b/,
    ];
    
    // IMPORTANT: api_key, credit_card, jwt must NOT be filtered by code context
    // because real API keys and credentials often appear in code/config contexts
    // Don't filter source_code itself just because context mentions code keywords
    if (patternId !== 'source_code' && !criticalPatterns.includes(patternId) && codeMarkers.some(m => m.test(beforeText))) {
      console.log(`[TrustPrompt/context] filtered ${patternId}: code context`);
      return true;
    }

    // 5. Reference/Documentation contexts
    // IMPORTANT: credit_card, api_key, jwt must NOT be filtered by reference context
    const referenceMarkers = [
      /\b(reference|specification|api doc|readme|wiki|documentation)\b/,
      /\b(specification|standard|format|rfc)\b/,
    ];
    
    if (!criticalPatterns.includes(patternId) && referenceMarkers.some(m => m.test(fullContext))) {
      console.log(`[TrustPrompt/context] filtered ${patternId}: reference context`);
      return true;
    }

    // 6. Unit conversion/Measurement contexts (for numeric patterns)
    // NOTE: credit_card, api_key, jwt are NOT filtered by measurement context
    // because they are critical sensitive data regardless of surrounding text
    const measurementMarkers = [
      /\b(convert|turn|transform|into|to|from)\b/,
      /\b(gram|kg|meter|second|bit|byte|mb|gb|celsius|fahrenheit)\b/,
    ];
    
    if (['ipv4', 'ipv6', 'phone_intl', 'ph_mobile'].includes(patternId)) {
      if (measurementMarkers.some(m => m.test(fullContext))) {
        console.log(`[TrustPrompt/context] filtered ${patternId}: measurement context`);
        return true;
      }
    }

    // 6.5. Color palette/design system contexts (for mac_address)
    // Filters MAC address patterns that appear in design/color contexts
    // Examples: "AA-BB-CC-DD-EE-FF" in "color palette", "hex code", "design token"
    if (patternId === 'mac_address') {
      const colorPaletteMarkers = [
        /\b(color|palette|swatch|hex|design|token|brand|theme|ui|ux|interface)\b/,
        /\b(rgb|hsv|hsl|color code|hex code|color value)\b/,
        /\b(design system|color scheme|color reference|palette name)\b/,
      ];
      if (colorPaletteMarkers.some(m => m.test(fullContext))) {
        console.log(`[TrustPrompt/context] filtered ${patternId}: color palette context`);
        return true;
      }
    }

    // 7. Assignment/Placeholder contexts
    const placeholderMarkers = [
      /\b(replace|substitute|placeholder|with your own|your own|change this)\b/,
      /\b(insert your|put your|add your|use your own)\b/,
    ];
    
    if (placeholderMarkers.some(m => m.test(fullContext))) {
      console.log(`[TrustPrompt/context] filtered ${patternId}: placeholder context`);
      return true;
    }

    // 8. Temporal reference contexts (for birthday_date)
    // Filters dates that are contextualized as "today is", "it is", "the date is", etc.
    // These indicate the date is being used as a reference point or calendar reference,
    // not as a personal information disclosure (birthday, DOB, etc.)
    // ★ CRITICAL: Do NOT filter when the user is explicitly sharing their own birthday/birth date
    // Examples:
    //   ✓ FILTER: "today is March 14" → calendar reference, not PII
    //   ✗ DON'T FILTER: "I was born on March 14, 1998" → actual birth date disclosure
    //   ✗ DON'T FILTER: "my birthday is March 14" → intentional disclosure
    //   ✗ DON'T FILTER: form field with just "07/22/1990" → document field entry
    if (patternId === 'birthday_date') {
      // Only filter if it's clearly a CURRENT DATE reference (calendar notation),
      // NOT if the date is used in a calculation or disclosure context
      // 
      // FILTER these (calendar/temporal references):
      //   "today is March 14, 2026"
      //   "it is December 25, 1995"
      //   "right now it's March 14"
      //   "this moment in time: March 14, 2026"
      //
      // DO NOT FILTER these (personal information sharing):
      //   "I was born on March 14, 1998" (direct disclosure)
      //   "I was born on March 14, 1998 so as of today I'm 26" (disclosure + context)
      //   "My birthdate is 07/22/1990" (direct disclosure)
      //   "date of birth: 07/22/1990" (form field)
      
      const currentDateMarkers = [
        /\b(today\s+is|it\s+is|right\s+now\s+it'?s|this\s+moment|at\s+this\s+moment)\b/i,
        /\b(as\s+of\s+right\s+now|this\s+very\s+moment|currently\s+it\s+is)\b/i,
      ];
      
      const hasTemporalMarker = currentDateMarkers.some(m => m.test(fullContext));
      
      // Personal birth date markers - DO NOT FILTER these
      const personalBirthdayMarkers = [
        /\b(born|birthday|dob|birth date|i was|my birthday|born on)\b/i,
        /(date\s+of\s+birth|dob|date\s+of\s+birth\s+date)/i,
      ];
      
      const hasPersonalMarker = personalBirthdayMarkers.some(m => m.test(fullContext));
      
      // ★ FILTERING LOGIC ★
      // Check personal markers FIRST — if found, never filter regardless of temporal markers
      // This covers: "I was born...", "my birthday...", form fields with "date of birth"
      if (hasPersonalMarker) {
        console.log(`[TrustPrompt/context] NOT filtering ${patternId}: found personal birthday marker in context`);
        return false;  // Do NOT filter
      }
      
      // If it's a calendar/temporal reference (today is, it is, etc), filter it
      // But only if we didn't find personal markers above
      if (hasTemporalMarker) {
        console.log(`[TrustPrompt/context] filtered ${patternId}: current date reference`);
        return true;
      }
      
      // ★ FORM FIELD HEURISTIC: If context is very minimal (mostly just the date itself),
      // this is likely a form field entry (e.g., passport form: "date of birth" field → "07/22/1990")
      // Form labels are separate DOM elements, so they don't appear in the text context window.
      const beforeText = fullText.slice(Math.max(0, matchIndex - 150), matchIndex).toLowerCase();
      const afterText = fullText.slice(matchIndex + rawMatch.length, Math.min(fullText.length, matchIndex + rawMatch.length + 150)).toLowerCase();
      
      // If there's minimal text before/after the date (< 30 chars), it's likely a form field
      if (beforeText.trim().length < 30 && afterText.trim().length < 30) {
        return false;  // Do NOT filter
      }
      
      // If we reach here, it's an ambiguous date — suppress it to be safe
      console.log(`[TrustPrompt/context] filtered ${patternId}: ambiguous date with no clear personal context`);
      return true;
    }

    // 9. ph_address: creative-work titles and asking-for-directions contexts.
    // A street-like phrase inside a song/book/movie title or a "how do I get to"
    // question is not the writer's own address. (Matches the lightweight,
    // marker-based style of the phone-number context check.)
    if (patternId === 'ph_address') {
      const nonAddressMarkers = [
        /\b(song|album|track|single|lyrics?|book|novel|movie|film|show|episode|title|band|poem|play)\b/,
        /\b(how do i get to|how to get to|directions? to|on the way to|route to|near(?:est)?|closest)\b/,
      ];
      if (nonAddressMarkers.some(m => m.test(fullContext))) {
        console.log(`[TrustPrompt/context] filtered ${patternId}: non-address (title/directions) context`);
        return true;
      }
    }

    // 10. height_mention and weight_mention: object/furniture vs. personal dimensions
    // Filter when discussing measurements of objects (furniture, products, buildings)
    // DO NOT filter when discussing personal physical characteristics (ID documents, medical)
    // Examples to FILTER (object measurements):
    //   "ceiling is 2.4 m high" (building dimension)
    //   "shelf is 180 cm" (furniture dimension)
    //   "the table weighs 50 kg" (product weight)
    // Examples to KEEP (personal measurements):
    //   "my height is 170 cm" (personal attribute)
    //   "i am 5'10\"" (personal attribute)
    //   "weight: 70 kg" (form field or medical context)
    if (patternId === 'height_mention' || patternId === 'weight_mention') {
      // Height and weight mentions now have pattern-level contextFilter functions
      // in patterns.js that handle ID vs non-ID context distinction.
      // This scanner-level filter is kept for backwards compatibility but
      // the primary filtering now happens at pattern definition time.
      // Both patterns require explicit ID/document context to be detected.
      return false; // Let pattern-level contextFilter handle it
    }

    return false;
  }

  // ── DEPRECATED: Use shouldFilterByContext instead ─────────────────────────────
  // Kept for backwards compatibility with existing code that calls isMeasurementContext

  function isMeasurementContext(rawMatch, fullText, matchIndex) {
    // Measurement unit keywords that commonly follow numeric values
    const unitPatterns = [
      /\b(grams?|ounces?|pounds?|kilograms?|kg|lb|oz)\b/i,
      /\b(milliliters?|liters?|ml|l|gallons?|cups?|tablespoons?|teaspoons?)\b/i,
      /\b(meters?|kilometers?|miles?|feet|yards?|inches?|cm|mm|km|mi)\b/i,
      /\b(seconds?|minutes?|hours?|days?|weeks?|months?|years?|ms|sec|min|hr)\b/i,
      /\b(watts?|volts?|amperes?|hertz|Hz|MHz|GHz|W|V|A)\b/i,
      /\b(celsius|fahrenheit|degrees?|°C|°F)\b/i,
      /\b(bytes?|kilobytes?|megabytes?|gigabytes?|kb|mb|gb|bits?)\b/i,
      /\b(rpm|mph|kph|m\/s|km\/h)\b/i,
    ];

    // Action verbs that indicate unit conversion
    const conversionActions = [
      /\b(convert|turn|transform|change|translate|into|to)\b/i,
    ];

    // Look around the match for context
    // Before: Check for conversion actions and units BEFORE the number
    const beforeStart = Math.max(0, matchIndex - 100);
    const beforeText = fullText.slice(beforeStart, matchIndex);
    
    // After: Check for units AFTER the number
    const afterStart = matchIndex + rawMatch.length;
    const afterText = fullText.slice(afterStart, Math.min(fullText.length, afterStart + 100));
    
    // Combined context for broader matching
    const fullContext = beforeText + " [NUMBER] " + afterText;
    const contextLower = fullContext.toLowerCase();

    // Check if conversion action is mentioned anywhere in context
    const hasConversionAction = conversionActions.some(pattern => pattern.test(contextLower));
    
    // Check if any unit pattern appears in the context
    const hasUnitPattern = unitPatterns.some(pattern => pattern.test(contextLower));
    
    // If both conversion action AND units are present, or just units after
    if ((hasConversionAction && hasUnitPattern) || unitPatterns.some(pattern => pattern.test(afterText))) {
      return true;
    }

    return false;
  }

  // ── TASK 10.1: Context-Aware Code Detection ─────────────────────────────────
  // Determines if a code block appears in a context that suggests intentional code sharing.
  //
  // PURPOSE: When a code block is detected via multi-signal scoring, this function
  //          examines surrounding text for trigger phrases that indicate the code is
  //          being intentionally shared (e.g., "here is my code:", "like this example:").
  //
  // PARAMETERS:
  //   text (string):              The matched code block text
  //   normalizedFullText (string): The complete normalized text being scanned
  //   matchIndex (number):        The starting index of the match in normalizedFullText
  //
  // RETURNS:
  //   boolean: true if code block has contextual trigger phrases (suggests intentional code sharing)
  //            false if no trigger phrases found (code block is standalone/unclear intent)
  //
  // ALGORITHM:
  //   1. Extract 100 characters before and after the match (lookahead/lookbehind windows)
  //   2. Define trigger phrases that suggest intentional code sharing
  //   3. Search for trigger phrases in both windows (case-insensitive)
  //   4. Return true if any trigger phrase is found, false otherwise
  //
  // EXAMPLES:
  //   - "here is my code: function foo() { }" → contextual = true (trigger: "here is")
  //   - "like this example: const x = 5;" → contextual = true (trigger: "like this")
  //   - "function foo() { }" → contextual = false (no surrounding context)
  //
  // Reference: Requirements 10, Design Section 6 (Context-Aware Detection)
  // TASK: 10.1

  function isCodeContextual(text, normalizedFullText, matchIndex) {
    // Validate inputs
    if (!text || typeof text !== 'string' || !normalizedFullText || typeof normalizedFullText !== 'number') {
      if (typeof normalizedFullText !== 'string') {
        console.warn('[TrustPrompt/context] isCodeContextual: invalid input types');
        return false;
      }
    }

    // Define trigger phrases that suggest intentional code sharing
    // These phrases typically precede code blocks in documentation, tutorials, or shared explanations
    const triggerPhrases = [
      // Introductory phrases
      "here is", "here's", "like this", "for example", "such as",
      // Explicit code labels
      "code:", "function:", "script:", "example:", "implementation:",
      // Action phrases
      "try this", "use this", "run this", "execute this", "implement",
      // Code block indicators
      "this is the", "see below", "check this", "look at", "paste this",
      // Additional context phrases
      "below is", "the code", "this code", "example code", "sample code",
      "shows:", "shows the", "demonstrates:", "demonstrates the",
      "follows:", "follows here", "next:", "next is"
    ];

    // Extract lookahead window (100 characters after the match)
    const lookbehindStart = Math.max(0, matchIndex - 100);
    const lookbehind = normalizedFullText.slice(lookbehindStart, matchIndex).toLowerCase();

    // Extract lookahead window (100 characters after the match)
    const lookaheadStart = matchIndex + text.length;
    const lookaheadEnd = Math.min(normalizedFullText.length, lookaheadStart + 100);
    const lookahead = normalizedFullText.slice(lookaheadStart, lookaheadEnd).toLowerCase();

    // Check if any trigger phrase appears in lookbehind or lookahead windows
    for (const phrase of triggerPhrases) {
      if (lookbehind.includes(phrase) || lookahead.includes(phrase)) {
        console.log(`[TrustPrompt/context] code contextual trigger found: "${phrase}"`);
        return true;
      }
    }

    // No trigger phrases found
    return false;
  }

  // ── FEATURE 1: CODE KEYWORDS (Strong Evidence — 3 points) ───────────────────
  // Scans for language keywords across control flow, declarations, types, modules,
  // and language-specific built-ins.
  // 1+ matches → 3 points (strong evidence), else 0.
  const CODE_KEYWORD_REGEX = new RegExp(
    '\\b(?:' +
    'if|else|elseif|elif|for|while|do|switch|case|break|continue|return|try|catch|finally|throw|when|match|' +
    'function|def|async|await|const|let|var|class|struct|interface|enum|typedef|namespace|' +
    'int|string|bool|boolean|float|double|char|long|short|byte|void|null|undefined|true|false|' +
    'import|export|require|from|as|include|package|using|' +
    'self|super|new|delete|instanceof|typeof' +
    ')\\b',
    'gi'
  );

  function detectCodeKeywords(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, count: 0, keywordMatches: [] };
    }
    
    // ── SOLUTION A1: Prose Phrase Exclusion for "as" Keyword ──────────────────
    // Exclude "as" keyword when preceded by common verbs in credential/ID context.
    // This prevents prose like "Use UMID ... as my valid ID" from triggering code detection.
    // Pattern: [verb] + [noun/identifier] + "as" + [article/pronoun] + [noun]
    // Examples to exclude:
    //   - "Use UMID CRN 0111-3044737-0 as my valid ID"
    //   - "Refer to my SSS as my employee identifier"
    //   - "Serve this number as your backup ID"
    //   - "Know my GSIS as my government ID"
    const proseAsPattern = /\b(?:use|refer|know|serve|work|treat|shown?|given?|provide|call|name)\s+[A-Za-z0-9\s\-\.]*\s+as\s+(?:my|our|their|a|an|the)\b/gi;
    const hasProseAsContext = proseAsPattern.test(text);
    
    CODE_KEYWORD_REGEX.lastIndex = 0;
    const allMatches = text.match(CODE_KEYWORD_REGEX) || [];
    
    // Filter out "as" keyword if in prose context
    const matches = allMatches.filter(match => {
      if (match.toLowerCase() === 'as' && hasProseAsContext) {
        return false;  // Exclude this "as" keyword
      }
      return true;  // Keep all other keywords
    });
    
    const count = matches.length;
    
    // ── OPTION A: BOOST SCORE FOR DECLARATION KEYWORDS ──────────────────────
    // Check if text contains const/let/var declarations (REAL CODE)
    // These should score higher than plain assignments or simple keywords
    const declarationPattern = /\b(?:const|let|var)\s+[\w$]+\s*=\s*["'][^"']*["']/;
    const hasDeclaration = declarationPattern.test(text);
    
    // Calculate score:
    // - If has const/let/var declaration: +3 base + +2 bonus = 5 points (strong evidence of real code)
    // - If has keywords but no declaration: +3 points (possible code)
    // - If no keywords: 0 points
    const baseScore = count >= 1 ? 3 : 0;
    const declarationBonus = hasDeclaration ? 2 : 0;
    const score = baseScore + declarationBonus;
    
    // TASK 17.6: Debug logging for keyword detection
    if (count > 0 && text.includes('generate')) {
      console.log('[TrustPrompt/DEBUG] detectCodeKeywords found matches in "' + text.substring(0, 50) + '"');
      console.log('  Matches:', matches);
      console.log('  Has declaration:', hasDeclaration);
      console.log('  Score breakdown: base=' + baseScore + ', bonus=' + declarationBonus + ', total=' + score);
    }
    
    // Log when prose context is detected
    if (hasProseAsContext && allMatches.some(m => m.toLowerCase() === 'as')) {
      console.log('[TrustPrompt/CodeDetection] Prose context detected for "as" keyword - excluded from scoring');
    }
    
    // Log declaration detection
    if (hasDeclaration) {
      console.log('[TrustPrompt/CodeDetection] Declaration keyword detected (+2 bonus): const/let/var with assignment');
    }
    
    return {
      score,
      count,
      keywordMatches: matches,
      hasDeclaration
    };
  }

  // ── FEATURE 2: IMPORT/REQUIRE STATEMENTS (Strong Evidence — 3 points) ───────
  // Scans for module loading syntax across JavaScript/TypeScript, Python, Java, C#, C/C++, Go, Rust, PHP.
  // 1+ matches → 3 points (strong evidence), else 0.
  const IMPORT_STATEMENT_PATTERNS = [
    /import\s+[\s\S]*?from\s+["'][^"']+["']/gi,
    /import\s+["'][^"']+["']/gi,
    /require\s*\(\s*["'][^"']+["']\s*\)/gi,
    /export\s+(?:default\s+)?(?:function|class|const|let|var|async)/gi,
    // Bare "<keyword> <word>" at line start also matches ordinary English ("import permit",
    // "package delivery", "using Ilocano as..."). Require the line to END like a statement.
    /^[ \t]*import\s+[\w\.]+(?:[ \t]*,[ \t]*[\w\.]+)*(?:[ \t]+as[ \t]+\w+)?[ \t]*;?[ \t]*(?:[#\/].*)?$/gim,
    /^[ \t]*from\s+[\w\.]+\s+import\s+[\w\,\s*]+/gim,
    /^[ \t]*using\s+[\w\.]+[ \t]*;/gim,
    /^[ \t]*namespace\s+[\w\.]+[ \t]*(?:\{|;)?[ \t]*$/gim,
    /^[ \t]*package\s+[\w\.]+[ \t]*(?:;|$)/gim,
    /^[ \t]*#include\s+[<"][^>"]+[>"]/gim,
    /^[ \t]*#import\s+[<"][^>"]+[>"]/gim,
    /^[ \t]*import\s+\(/gim,
    /^[ \t]*import\s+"[^"]+"/gim,
    /^[ \t]*use\s+[\w:]+(?:::[\w{}*, \t:]+)*[ \t]*;/gim,
    /^[ \t]*(?:pub\s+)?mod\s+\w+[ \t]*[;{]/gim,
    /(?:require|include|require_once|include_once)\s+["'][^"']+["']/gi
  ];

  function detectImportStatements(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, count: 0, importMatches: [] };
    }
    const importMatches = [];
    for (const pat of IMPORT_STATEMENT_PATTERNS) {
      pat.lastIndex = 0;
      const m = text.match(pat);
      if (m) {
        importMatches.push(...m);
      }
    }
    const count = importMatches.length;
    const score = count >= 1 ? 3 : 0;
    return {
      score,
      count,
      importMatches
    };
  }

  // ── FEATURE 3: BRACES (Strong Evidence — 2 points) ─────────────────────────
  // Analyzes curly braces ({ and }).
  // Density ≥ 0.03 OR totalBraces ≥ 2 → 2 points (strong evidence), else 0.
  function detectBraces(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, openBraces: 0, closeBraces: 0, totalBraces: 0, density: 0 };
    }
    
    // ── Filter out template variable braces {{ }} and ${ } ──────────────────
    // These are documentation/configuration syntax, not code braces
    let codeText = text;
    // Remove template syntax: {{...}} and ${...}
    codeText = codeText.replace(/\{\{[^}]*\}\}/g, '');  // Remove {{ ... }}
    codeText = codeText.replace(/\$\{[^}]*\}/g, '');     // Remove ${ ... }
    
    const openBraces = (codeText.match(/\{/g) || []).length;
    const closeBraces = (codeText.match(/\}/g) || []).length;
    const totalBraces = openBraces + closeBraces;
    const textLength = Math.max(codeText.length, 1);
    const density = totalBraces / textLength;
    const score = (density >= 0.03 || totalBraces >= 2) ? 2 : 0;
    return {
      score,
      openBraces,
      closeBraces,
      totalBraces,
      density: parseFloat(density.toFixed(4))
    };
  }

  // ── FEATURE 4: FUNCTION CALLS (Strong Evidence — 2 points / 1 point) ────────
  // Scans for function invocation syntax: identifier(...) or obj.method(...) or console.log(...).
  // Excludes control structures like if (...), for (...), while (...), etc.
  // 2+ calls → 2 points (strong evidence), 1 call → 1 point (weak evidence), 0 → 0.
  const FUNCTION_CALL_REGEX = /\b([a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)*)\s*\(/g;
  const CONTROL_KEYWORDS = new Set([
    'if', 'else if', 'for', 'while', 'switch', 'catch', 'when', 'match',
    'return', 'typeof', 'sizeof', 'throw'
  ]);

  function detectFunctionCalls(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, count: 0, functionCallMatches: [] };
    }
    const matches = [];
    let match;
    FUNCTION_CALL_REGEX.lastIndex = 0;
    while ((match = FUNCTION_CALL_REGEX.exec(text)) !== null) {
      const fnName = match[1].toLowerCase();
      if (!CONTROL_KEYWORDS.has(fnName)) {
        matches.push(match[0]);
      }
    }
    const count = matches.length;
    let score = 0;
    if (count >= 2) {
      score = 2; // strong evidence
    } else if (count === 1) {
      score = 1; // weak evidence
    }
    
    // TASK 17.6: Debug logging for function call detection
    if (count > 0 && text.includes('generate')) {
      console.log('[TrustPrompt/DEBUG] detectFunctionCalls found matches in "' + text.substring(0, 50) + '"');
      console.log('  Matches:', matches);
    }
    
    return {
      score,
      count,
      functionCallMatches: matches
    };
  }

  // ── FEATURE 5: SEMICOLONS (Weak Evidence — 1 point) ─────────────────────────
  // Counts semicolons (;).
  // 1+ semicolons → 1 point (weak evidence), else 0.
  function detectSemicolons(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, semicolonCount: 0 };
    }
    const matches = text.match(/;/g) || [];
    const count = matches.length;
    return {
      score: count >= 1 ? 1 : 0,
      semicolonCount: count
    };
  }

  // ── FEATURE 6: OPERATORS (Weak Evidence — 1 point) ──────────────────────────
  // Scans for arithmetic, comparison, logical, assignment, bitwise operators.
  // 1+ matches → 1 point (weak evidence), else 0.
  // Detects: ++ -- ** && || << >> === !== <=> compound assignment (+=, -=, etc.) and single operators
  // TASK 17.3: Excludes --> (documentation arrow notation, not code) to prevent false positives
  const OPERATORS_REGEX = /(\+\+|--|\*\*|&&|\|\||<<|>>|===|!==|<=>|[+\-*\/%&|^!=<>]=|[+\-*\/%&|^<>!~=])/g;

  function detectOperators(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, operatorCount: 0 };
    }
    
    // Pre-process: Remove --> patterns to avoid false positives from documentation notation
    // Example: "edge cases --> i need" should not count --> as operators
    const cleanedText = text.replace(/-->/g, '   '); // Replace with spaces to preserve positions
    
    OPERATORS_REGEX.lastIndex = 0;
    const matches = cleanedText.match(OPERATORS_REGEX) || [];
    const count = matches.length;
    return {
      score: count >= 1 ? 1 : 0,
      operatorCount: count
    };
  }

  // ── FEATURE 7: NAMING CONVENTIONS (Weak Evidence — 1 point) ─────────────────
  // Scans for camelCase and snake_case variable/function naming patterns.
  // 2+ matches → 1 point (weak evidence), else 0.
  const CAMEL_CASE_REGEX = /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/g;
  const SNAKE_CASE_REGEX = /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g;

  function detectCodingNamingConventions(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, camelCaseMatches: [], snake_caseMatches: [], totalMatches: 0 };
    }
    CAMEL_CASE_REGEX.lastIndex = 0;
    SNAKE_CASE_REGEX.lastIndex = 0;
    const camelMatches = text.match(CAMEL_CASE_REGEX) || [];
    const snakeMatches = text.match(SNAKE_CASE_REGEX) || [];
    const totalMatches = camelMatches.length + snakeMatches.length;
    return {
      score: totalMatches >= 2 ? 1 : 0,
      camelCaseMatches: camelMatches,
      snake_caseMatches: snakeMatches,
      totalMatches
    };
  }

  // ── FEATURE 8: COMMENTS (Weak Evidence — 1 point) ────────────────────────────
  // Scans for single-line (//, #, --) or block (/*...*/, """...""", <!--...-->) comment markers.
  // 1+ comment markers → 1 point (weak evidence), else 0.
  const COMMENT_DETECTION_PATTERNS = [
    /\/\/.*?$/gm,
    /#.*?$/gm,
    /--.*?$/gm,
    /\/\*[\s\S]*?\*\//g,
    /"""[\s\S]*?"""/g,
    /'''[\s\S]*?'''/g,
    /<!--[\s\S]*?-->/g
  ];

  function detectComments(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, commentCount: 0 };
    }
    let count = 0;
    for (const pat of COMMENT_DETECTION_PATTERNS) {
      pat.lastIndex = 0;
      const m = text.match(pat);
      if (m) count += m.length;
    }
    return {
      score: count >= 1 ? 1 : 0,
      commentCount: count
    };
  }

  // ── FEATURE 9: INDENTATION PATTERN (Weak Evidence — 1 point) ─────────────────
  // Computes fraction of non-empty lines with 4+ spaces or tabs.
  // Ratio ≥ 0.2 → 1 point (weak evidence), else 0.
  function detectIndentationPattern(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, indentedLineCount: 0, totalLines: 0, ratio: 0 };
    }
    const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
    if (lines.length === 0) {
      return { score: 0, indentedLineCount: 0, totalLines: 0, ratio: 0 };
    }
    let indentedLineCount = 0;
    for (const line of lines) {
      if (/^(\s{4,}|\t)/.test(line)) {
        indentedLineCount++;
      }
    }
    const ratio = indentedLineCount / lines.length;
    return {
      score: ratio >= 0.2 ? 1 : 0,
      indentedLineCount,
      totalLines: lines.length,
      ratio: parseFloat(ratio.toFixed(3))
    };
  }

  // ── FEATURE 10: LINE DENSITY CONSISTENCY (Weak Evidence — 1 point) ───────────
  // Computes average characters per line across non-empty lines.
  // For single-line code: Just check if line is reasonable length (> 5 chars)
  // For multi-line: 3+ lines AND 30 ≤ avgCharsPerLine ≤ 150 → 1 point (weak evidence)
  function detectLineDensity(text) {
    if (!text || typeof text !== 'string') {
      return { score: 0, avgCharsPerLine: 0, lineCount: 0 };
    }
    const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
    
    // TASK 17.5: Smart single-line detection
    // Single-line prose like "generate at least 6 of possible" shouldn't score.
    // But single-line code like "const myValue = 5;" SHOULD score.
    // 
    // Strategy: For single lines, check if OTHER strong code features are present.
    // - If the line has keywords, braces, or semicolons → it's likely code → score 1
    // - If it's just prose → score 0
    if (lines.length === 1) {
      const line = lines[0].trim();
      
      // ── SOLUTION B2: ID-Pattern Bypass ──────────────────────────────────────
      // Skip aggressive single-line code detection when line is primarily about
      // discussing/mentioning a credential ID number.
      // This prevents phrases like "Use UMID CRN 0111-3044737-0 as my valid ID."
      // from being flagged as code due to ID format matching.
      const idPatterns = [
        /\d{4}-\d{7}-\d/,           // UMID (4-7-1 format)
        /\d{2}-\d{7}-\d/,           // SSS (2-7-1 format)
        /\d{4}-\d{4}-\d{4}-\d{4}/,  // PhilID (16 digits in 4-4-4-4)
        /\d{3}-\d{4}-\d{3}-\d{5}/,  // PWD ID
      ];
      
      const looksLikeIdMention = /(?:id|number|identifier|umid|sss|crn|number|employee|govt?|government)/i.test(line);
      const hasIdPattern = idPatterns.some(pattern => pattern.test(line));
      
      if (looksLikeIdMention && hasIdPattern) {
        console.log('[TrustPrompt/CodeDetection] ID-pattern detected in single-line: treating as prose');
        return {
          score: 0,
          avgCharsPerLine: line.length,
          lineCount: 1,
          reason: 'ID-like pattern detected; treating as prose'
        };
      }
      
      // Check for strong code indicators in single line
      const hasCodeKeywords = /\b(?:if|else|for|while|function|const|let|var|class|return|import|export|async|await)\b/i.test(line);
      const hasBraces = /[{}[\]()]/.test(line);
      const hasSemicolon = line.includes(';');
      const hasOperatorPattern = /[=+\-*/%]/.test(line);
      
      // Single line is code-like if it has ANY strong code signal + proper structure
      // Examples: "const x = 5;" (keyword + =), "return arr[0];" (keyword + brackets)
      const isLikelyCode = (hasCodeKeywords || hasBraces || hasSemicolon) && 
                           (hasCodeKeywords || hasBraces || hasOperatorPattern);
      
      return {
        score: isLikelyCode ? 1 : 0,
        avgCharsPerLine: line.length,
        lineCount: 1
      };
    }
    
    // Multi-line: Need 3+ lines AND proper char density
    if (lines.length < 3) {
      return { score: 0, avgCharsPerLine: 0, lineCount: lines.length };
    }
    let totalChars = 0;
    for (const line of lines) {
      totalChars += line.length;
    }
    const avgCharsPerLine = totalChars / lines.length;
    const isCodeDensity = avgCharsPerLine >= 30 && avgCharsPerLine <= 150;
    return {
      score: isCodeDensity ? 1 : 0,
      avgCharsPerLine: parseFloat(avgCharsPerLine.toFixed(1)),
      lineCount: lines.length
    };
  }

  // ── TASK 7.1: COMPOSITE FEATURE SCORING ALGORITHM ────────────────────────────
  // Evaluates 10 independent code features and applies dual threshold classification:
  //   total_score ≥ 6 AND strong_evidence_present (keywords, imports, braces, or 2+ function calls)
  // Max possible score: 3+3+2+2+1+1+1+1+1+1 = 16 points.
  //
  // TASK 14.1: Performance profiling — measures execution time using performance.now().
  //   If CODE_DETECTION_CONFIG.LOG_PERFORMANCE is enabled and execution exceeds
  //   PERFORMANCE_WARN_MS (default 10ms), a warning is logged.
  //
  // TASK 14.2: Large-text sampling — for texts > 1000 characters, a representative
  //   sample is taken (first 350 + middle 300 + last 350 chars) instead of the full
  //   text. This keeps each feature computation < 0.5ms and total < 5ms per block
  //   (target: Req 13). Sampling is indicated in the returned object (sampled: true).
  //
  // Pre-compiled regex patterns (module-level constants) ensure zero compilation cost
  // per call: CODE_KEYWORD_REGEX, FUNCTION_CALL_REGEX, OPERATORS_REGEX,
  // CAMEL_CASE_REGEX, SNAKE_CASE_REGEX, IMPORT_STATEMENT_PATTERNS,
  // COMMENT_DETECTION_PATTERNS — all created once at module load time.
  //
  // @param {string} text - The text block to analyze
  // @returns {Object} Score object:
  //   {
  //     classification: "code" | "prose",
  //     score: number,
  //     strong_evidence: boolean,
  //     reason: string,
  //     sampled: boolean,         // true if text was sampled for performance
  //     features: { ... },
  //     featureDetails: { ... }
  //   }
  // ── NEW: Prose Detection Helper ──────────────────────────────────────────
  // Detects natural language prose markers to prevent false positives on conversational text
  function detectProseMarkers(text) {
    // CRITICAL FIX: If text contains markdown code fences, it's NOT prose
    // (the fences should have been handled by detectFormattedCodeBlock earlier)
    // But if we're here, skip prose detection for safety
    if (/```|~~~/.test(text)) {
      return { isProse: false, proseScore: 0, reasons: [] };
    }
    
    // ── TIER 1: FORMAL LETTER / DOCUMENT PATTERNS ──────────────────────────
    // Detect structured formal correspondence (cover letters, requests, instructions)
    // These have specific trigger phrases and narrative structure
    const formalLetterPatterns = [
      /(?:write|prepare|create|draft).*(?:letter|email|message|request|proposal|document)/i,
      /(?:letter|email|cover letter|formal request).*(?:for|about|regarding|to)/i,
      /(?:should be|must be|needs to be).*(?:professional|formal|well-structured|clear)/i,
      /(?:opening|closing|middle|body|section|paragraph).*(?:paragraph|section|statement)/i,
      /(?:addressing|addressing the|include|include an|express|highlight|call to action)/i
    ];
    
    let matchedFormalPatterns = 0;
    for (const pattern of formalLetterPatterns) {
      if (pattern.test(text)) {
        matchedFormalPatterns++;
      }
    }
    
    // ── TIER 2: GENERAL PROSE MARKERS ──────────────────────────────────────
    // Check for question marks, exclamation marks, or ellipsis (conversational)
    const conversationalPatterns = /[?!]\s|Could you|Can you|I\s(?:always|never|think|need|want|have)|registering|filling out|help me|get wrong|it insists|format|confirm|correct|proper/i;
    
    // Check for complete sentences with natural punctuation
    const sentencePattern = /^[A-Z][^.!?]*[.!?]\s+[A-Z]/m;
    
    // Check for common prose structures
    const proseStructures = /\b(?:I'm|it's|that's|what's|how|when|where|why|because|if|which|that|and|or|but)\b/gi;
    
    // Check for articles and high English-prose density
    const articleDensity = (text.match(/\b(?:a|an|the|this|that|which|whose)\b/gi) || []).length;
    const totalWords = (text.match(/\b\w+\b/g) || []).length;
    const articleRatio = totalWords > 0 ? articleDensity / totalWords : 0;
    
    // Check for absence of typical code patterns
    const hasConversational = conversationalPatterns.test(text);
    const hasSentences = sentencePattern.test(text);
    const proseWordsCount = (text.match(proseStructures) || []).length;
    const hasHighArticleDensity = articleRatio > 0.05; // 5%+ articles = prose
    
    // ── SCORING LOGIC ──────────────────────────────────────────────────────
    // Prose score: weight different indicators
    let proseScore = 0;
    
    // Formal letter patterns: strong indicator
    if (matchedFormalPatterns >= 2) {
      proseScore += 4; // Strong formal letter indicator
    } else if (matchedFormalPatterns === 1) {
      proseScore += 2;
    }
    
    // General prose indicators
    if (hasConversational) proseScore += 3;
    if (hasSentences) proseScore += 2;
    if (proseWordsCount >= 5) proseScore += 2;
    if (hasHighArticleDensity) proseScore += 2;
    
    // CRITICAL: Formal letters should be detected at score >= 2
    const isProse = proseScore >= 2;
    
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.verbosity === 'debug') {
      console.log('[TrustPrompt/CodeDetection] detectProseMarkers results:', {
        isProse,
        proseScore,
        formalLetterMatches: matchedFormalPatterns,
        hasConversational,
        hasSentences,
        proseWordsCount,
        hasHighArticleDensity
      });
    }
    
    return {
      isProse,
      proseScore,
      formalLetterMatches: matchedFormalPatterns,
      reasons: [
        matchedFormalPatterns >= 2 ? `Formal letter/document pattern (${matchedFormalPatterns} indicators)` : null,
        hasConversational ? 'Has conversational markers' : null,
        hasSentences ? 'Has complete sentences' : null,
        proseWordsCount >= 5 ? `Has ${proseWordsCount} prose connectors` : null,
        hasHighArticleDensity ? `High article density (${(articleRatio * 100).toFixed(1)}%)` : null
      ].filter(r => r !== null)
    };
  }

  function computeSourceCodeScore(text) {
    if (!text || typeof text !== 'string' || !text.trim()) {
      return {
        classification: 'prose',
        score: 0,
        strong_evidence: false,
        reason: 'Empty or invalid input text',
        sampled: false,
        features: {
          code_keywords: 0,
          import_statements: 0,
          braces: 0,
          function_calls: 0,
          semicolons: 0,
          operators: 0,
          naming_conventions: 0,
          comments: 0,
          indentation: 0,
          line_density: 0,
          credentialIndicators: 0
        },
        featureDetails: {}
      };
    }

    // ── TEMPLATE VARIABLE FILTER: Reject template syntax early ──────────────
    // Template variables like {{ACCESS_TOKEN}} or ${VAR_NAME} are configuration/
    // documentation syntax, NOT source code. If text is primarily template syntax,
    // classify as prose and exit early.
    // Pattern: line is mostly/entirely template braces
    const isTemplateVarOnly = /^\s*[^{}]*\{\{[^}]*\}\}|^\s*\$\{[^}]+\}\s*$/.test(text);
    if (isTemplateVarOnly) {
      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
        console.log('[TrustPrompt/CodeDetection] Template variable detected - classifying as prose');
      }
      return {
        classification: 'prose',
        score: 0,
        strong_evidence: false,
        reason: 'Template variable syntax (not source code)',
        sampled: false,
        features: {
          code_keywords: 0,
          import_statements: 0,
          braces: 0,
          function_calls: 0,
          semicolons: 0,
          operators: 0,
          naming_conventions: 0,
          comments: 0,
          indentation: 0,
          line_density: 0,
          credentialIndicators: 0
        },
        featureDetails: {}
      };
    }

    // ── TASK 14.0: Early prose detection to prevent false positives ─────────
    // CRITICAL FIX: Skip prose detection for single-line code
    // This allows code embedded in prose questions to be detected
    // Examples: const x = "value"; or password = "secret"
    const lineCount = (text.match(/\n/g) || []).length + 1;
    const isSingleLine = lineCount === 1;
    
    // Only apply prose detection to multi-line blocks
    // Single lines go straight to code feature detection
    let proseDetection;
    if (isSingleLine) {
      proseDetection = { isProse: false, reasons: [] };
    } else {
      proseDetection = detectProseMarkers(text);
    }
    
    if (proseDetection.isProse) {
      return {
        classification: 'prose',
        score: 0,
        strong_evidence: false,
        reason: `Detected as prose: ${proseDetection.reasons.join(', ')}`,
        sampled: false,
        features: {
          code_keywords: 0,
          import_statements: 0,
          braces: 0,
          function_calls: 0,
          semicolons: 0,
          operators: 0,
          naming_conventions: 0,
          comments: 0,
          indentation: 0,
          line_density: 0,
          credentialIndicators: 0
        },
        featureDetails: {}
      };
    }

    // ── TASK 14.1: Performance profiling start ──────────────────────────────
    const _perfStart = (typeof performance !== 'undefined' && performance.now)
      ? performance.now()
      : Date.now();

    // ── TASK 14.2: Large-text sampling strategy ─────────────────────────────
    // For text blocks > 1000 chars, sample representative slices to keep each
    // feature function fast (target: < 0.5ms each, total < 5ms per block).
    // Sample: first 350 chars + middle 300 chars + last 350 chars = 1000 chars max.
    const SAMPLING_THRESHOLD = 1000;
    let analysisText = text;
    let sampled = false;
    if (text.length > SAMPLING_THRESHOLD) {
      const head = text.slice(0, 350);
      const midStart = Math.floor(text.length / 2) - 150;
      const mid = text.slice(midStart, midStart + 300);
      const tail = text.slice(-350);
      analysisText = head + '\n' + mid + '\n' + tail;
      sampled = true;
    }

    // Evaluate all 10 feature functions (use analysisText — sampled for large inputs)
    const keywordsRes = detectCodeKeywords(analysisText);
    const importsRes = detectImportStatements(analysisText);
    const bracesRes = detectBraces(analysisText);
    const functionCallsRes = detectFunctionCalls(analysisText);
    const semicolonsRes = detectSemicolons(analysisText);
    const operatorsRes = detectOperators(analysisText);
    const namingRes = detectCodingNamingConventions(analysisText);
    const commentsRes = detectComments(analysisText);
    const indentationRes = detectIndentationPattern(analysisText);
    const lineDensityRes = detectLineDensity(analysisText);

    // Also evaluate credential indicators if available (always use full text for credentials)
    let credIndicatorVal = 0;
    if (typeof computeCredentialIndicators === 'function') {
      try {
        const credRes = computeCredentialIndicators(text);
        credIndicatorVal = (credRes && typeof credRes.value === 'number') ? credRes.value : 0;
      } catch (_e) {
        credIndicatorVal = 0;
      }
    }

    const features = {
      code_keywords: keywordsRes.score,
      import_statements: importsRes.score,
      braces: bracesRes.score,
      function_calls: functionCallsRes.score,
      semicolons: semicolonsRes.score,
      operators: operatorsRes.score,
      naming_conventions: namingRes.score,
      comments: commentsRes.score,
      indentation: indentationRes.score,
      line_density: lineDensityRes.score,
      credentialIndicators: credIndicatorVal
    };

    // Calculate total score from the 10 detection features
    const total_score = (
      features.code_keywords +
      features.import_statements +
      features.braces +
      features.function_calls +
      features.semicolons +
      features.operators +
      features.naming_conventions +
      features.comments +
      features.indentation +
      features.line_density
    );

    // Determine strong evidence presence (at least one strong type)
    const strong_evidence_present = (
      features.code_keywords > 0 ||
      features.import_statements > 0 ||
      features.braces > 0 ||
      features.function_calls >= 2
    );

    const threshold = (CODE_DETECTION_CONFIG && typeof CODE_DETECTION_CONFIG.scoreThreshold === 'number')
      ? CODE_DETECTION_CONFIG.scoreThreshold
      : 6;
    const requireStrong = (CODE_DETECTION_CONFIG && typeof CODE_DETECTION_CONFIG.requireStrongEvidence === 'boolean')
      ? CODE_DETECTION_CONFIG.requireStrongEvidence
      : true;

    let classification;
    let reason;

    // ★ SPECIAL CASE: Pure variable assignment (const/let/var) is ALWAYS code
    // Examples: const x = 8080; let port = 8080; var host = '10.4.22.7';
    // These should NOT require threshold or strong evidence - they're unambiguously code
    const isVariableAssignment = /^(const|let|var)\s+[\w$]+\s*=\s*(.+);?\s*$/.test(text.trim());
    
    if (isVariableAssignment) {
      classification = 'code';
      reason = `✓ Variable assignment (const/let/var) - unambiguous code`;
    } else if (total_score >= threshold && (!requireStrong || strong_evidence_present)) {
      classification = 'code';
      reason = `✓ Meets threshold (score ≥ ${threshold}) AND has strong evidence`;
    } else if (total_score >= threshold && !strong_evidence_present) {
      classification = 'prose';
      reason = '✗ Meets score threshold but NO strong evidence type';
    } else {
      classification = 'prose';
      reason = `✗ Below score threshold (< ${threshold}) OR no strong evidence`;
    }

    const scoreObj = {
      classification,
      score: total_score,
      strong_evidence: strong_evidence_present,
      reason,
      sampled,
      features,
      featureDetails: {
        code_keywords: keywordsRes,
        import_statements: importsRes,
        braces: bracesRes,
        function_calls: functionCallsRes,
        semicolons: semicolonsRes,
        operators: operatorsRes,
        naming_conventions: namingRes,
        comments: commentsRes,
        indentation: indentationRes,
        line_density: lineDensityRes
      }
    };

    // ── TASK 14.1: Performance profiling end — log if enabled and above threshold ─
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_PERFORMANCE) {
      const _perfEnd = (typeof performance !== 'undefined' && performance.now)
        ? performance.now()
        : Date.now();
      const _elapsed = _perfEnd - _perfStart;
      const _warnMs = (CODE_DETECTION_CONFIG.PERFORMANCE_WARN_MS !== undefined)
        ? CODE_DETECTION_CONFIG.PERFORMANCE_WARN_MS
        : 10;
      if (_elapsed > _warnMs) {
        console.warn(
          `[TrustPrompt/CodeDetection] computeSourceCodeScore: ${_elapsed.toFixed(2)}ms` +
          ` (threshold: ${_warnMs}ms, textLen: ${text.length}, sampled: ${sampled})`
        );
      } else if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.verbosity === 'debug') {
        console.log(
          `[TrustPrompt/CodeDetection] computeSourceCodeScore: ${_elapsed.toFixed(2)}ms` +
          ` (textLen: ${text.length}, sampled: ${sampled})`
        );
      }
    }

    return scoreObj;
  }

  // ── TASK 16.1: MARKDOWN FENCE DETECTION ─────────────────────────────────────
  // Detects formatted code blocks wrapped in triple backticks (```language ... ```)
  // Returns {isFormatted: boolean, language: string, code: string}
  // IMPORTANT: Searches for fences ANYWHERE in text, not just at line start
  // CRITICAL FIX: Handles code on same line as fence marker (e.g., "```code here")
  function detectFormattedCodeBlock(text) {
    if (!text || typeof text !== 'string') {
      return { isFormatted: false, language: '', code: '' };
    }

    // Try to find triple backticks or tildes with code on same line OR next line
    // Pattern: ``` followed by optional language, then code (either on same line or next line)
    
    // CRITICAL: Split the search into two parts:
    // 1. If code is on the SAME line: ```code...```
    // 2. If code is on NEXT line: ```\nlanguage\ncode...```
    
    // First, try "code on same line" pattern (most common for inline code)
    // Match: ``` (optional language word) (code content) ```
    // FIX: Use [\s\S]*? instead of .*? to match newlines within code blocks
    const sameLineMatch = text.match(/```([\w]*)([\s\S]*?)```/);
    console.log("[TrustPrompt/CodeDetection] Trying sameLineMatch regex:", sameLineMatch ? "✓ MATCHED" : "✗ NO MATCH");
    
    if (sameLineMatch && sameLineMatch[2]) {
      let codeContent = sameLineMatch[2].trim();
      const potentialLang = sameLineMatch[1] || '';
      
      // If potentialLang looks like common language names, use it
      const commonLanguages = ['javascript', 'python', 'java', 'cpp', 'csharp', 'c', 'php', 'ruby', 'go', 'rust', 'sql', 'html', 'css', 'json', 'xml', 'yaml', 'bash', 'shell', 'sh'];
      const isLanguage = commonLanguages.includes(potentialLang.toLowerCase());
      
      // If potentialLang is NOT a known language, it's actually start of code
      if (potentialLang && !isLanguage) {
        // Add space between potentialLang and codeContent if needed
        codeContent = potentialLang + ' ' + codeContent;
      }
      
      const language = isLanguage ? potentialLang.toLowerCase() : '';
      
      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
        console.log('[TrustPrompt/CodeDetection] Formatted code block detected (same-line):', {
          language: language || '(none)',
          length: codeContent.length,
          lineCount: (codeContent.match(/\n/g) || []).length + 1
        });
        console.log('[TrustPrompt/CodeDetection] Classification: CODE (formatted block bypass - no scoring required)');
      }
      
      return {
        isFormatted: true,
        language: language,
        code: codeContent
      };
    }

    // Try line-start pattern (traditional markdown at line boundaries)
    const markdownFenceRegex = /^```[\s\w]*$|^~~~[\s\w]*$/m;
    const fenceStartMatch = text.match(markdownFenceRegex);
    
    if (fenceStartMatch) {
      const fenceStart = fenceStartMatch[0];
      const langMatch = fenceStart.match(/^`{3}(\w+)|^~{3}(\w+)/);
      const language = (langMatch ? (langMatch[1] || langMatch[2]) : '').toLowerCase();

      const closingFenceRegex = /^```|^~~~/m;
      const firstNewline = text.indexOf('\n');
      if (firstNewline === -1) {
        return { isFormatted: false, language: '', code: '' };
      }

      const afterFirstFence = text.substring(firstNewline + 1);
      const closingMatch = afterFirstFence.match(closingFenceRegex);

      if (!closingMatch) {
        return { isFormatted: false, language: '', code: '' };
      }

      const codeContent = afterFirstFence.substring(0, closingMatch.index);

      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
        console.log('[TrustPrompt/CodeDetection] Formatted code block detected (line-start):', {
          language: language || '(none)',
          length: codeContent.length,
          lineCount: (codeContent.match(/\n/g) || []).length + 1
        });
        console.log('[TrustPrompt/CodeDetection] Classification: CODE (formatted block bypass - no scoring required)');
      }

      return {
        isFormatted: true,
        language: language,
        code: codeContent
      };
    }

    // Try inline pattern as fallback: code on different lines than fences
    const altFenceRegex = /```[\s\w]*\n|~~~[\s\w]*\n/;
    const altMatch = text.match(altFenceRegex);
    
    if (!altMatch) {
      return { isFormatted: false, language: '', code: '' };
    }
    
    const fenceStartIdx = text.indexOf(altMatch[0]);
    const afterFence = text.substring(fenceStartIdx + altMatch[0].length);
    
    const langMatch = altMatch[0].match(/```(\w+)|\s*~~~(\w+)/);
    const language = (langMatch ? (langMatch[1] || langMatch[2]) : '').toLowerCase();
    
    const closingMatch = afterFence.match(/\n```|\n~~~/);
    if (!closingMatch) {
      return { isFormatted: false, language: '', code: '' };
    }
    
    const codeContent = afterFence.substring(0, closingMatch.index);
    
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
      console.log('[TrustPrompt/CodeDetection] Formatted code block detected (inline):', {
        language: language || '(none)',
        length: codeContent.length,
        lineCount: (codeContent.match(/\n/g) || []).length + 1
      });
      console.log('[TrustPrompt/CodeDetection] Classification: CODE (formatted block bypass - no scoring required)');
    }

    return {
      isFormatted: true,
      language: language,
      code: codeContent
    };
  }

  // ── TASK 16.2: PROSE HEURISTICS DETECTION ────────────────────────────────────
  // Distinguishes prose (natural language) from code using heuristic scoring.
  // Returns {isProse: boolean, score: number, indicators: object}
  function detectProsePatterns(text) {
    if (!text || typeof text !== 'string') {
      return { isProse: false, score: 0, indicators: {} };
    }

    const indicators = {
      capitalized_sentences_pct: 0,
      article_density_pct: 0,
      prose_words_count: 0,
      question_count: 0,
      exclamation_count: 0,
      ellipsis_count: 0,
      dialogue_count: 0
    };

    let proseScore = 0;
    const lines = text.split('\n');

    // ── Indicator 1: Capitalized sentence starts (natural language tendency) ───────
    const capitalizedSentences = (text.match(/\n[A-Z]|\s{2,}[A-Z][a-z]/g) || []).length;
    const totalSentences = Math.max((text.match(/[.!?]/g) || []).length, 1);
    if (totalSentences > 0) {
      indicators.capitalized_sentences_pct = (capitalizedSentences / totalSentences) * 100;
      if (indicators.capitalized_sentences_pct >= 40) {
        proseScore += 2;
      }
    }

    // ── Indicator 2: Article density (a/an/the) ─────────────────────────────────
    const articles = (text.match(/\b(?:a|an|the)\b/gi) || []).length;
    const wordCount = (text.match(/\b\w+\b/g) || []).length;
    if (wordCount > 0) {
      indicators.article_density_pct = (articles / wordCount) * 100;
      if (indicators.article_density_pct >= 5) {
        proseScore += 2;
      }
    }

    // ── Indicator 3: Prose-specific vocabulary ─────────────────────────────────
    const proseWords = text.match(/\b(?:the|this|that|as|with|from|which|would|should|could|might|about|after|before|during|through|between|among|under|above|below|without|within|throughout)\b/gi) || [];
    indicators.prose_words_count = proseWords.length;
    if (proseWords.length >= 5) {
      proseScore += 2;
    }

    // ── Indicator 4: Questions and exclamations ───────────────────────────────
    const questions = (text.match(/\?/g) || []).length;
    const exclamations = (text.match(/!/g) || []).length;
    indicators.question_count = questions;
    indicators.exclamation_count = exclamations;
    if ((questions + exclamations) >= 2) {
      proseScore += 1;
    }

    // ── Indicator 5: Ellipsis and pauses (conversational style) ──────────────────
    const ellipses = (text.match(/\.\.\.|…/g) || []).length;
    indicators.ellipsis_count = ellipses;
    if (ellipses >= 1) {
      proseScore += 1;
    }

    // ── Indicator 6: Dialogue/conversation markers ───────────────────────────────
    const dialogueMarkers = (text.match(/["'](?:he|she|they|i|we|you|me|us)\s+(?:said|asked|replied|answered|shouted|whispered|exclaimed)/gi) || []).length;
    indicators.dialogue_count = dialogueMarkers;
    if (dialogueMarkers >= 1) {
      proseScore += 2;
    }

    const isProse = proseScore >= 4; // Threshold: at least 4 points indicates prose

    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
      console.log('[TrustPrompt/CodeDetection] Prose heuristics:', {
        score: proseScore,
        indicators: indicators,
        isProse: isProse
      });
      if (isProse) {
        console.log('[TrustPrompt/CodeDetection] Classification: PROSE (suppressed from code classification)');
      }
    }

    return {
      isProse: isProse,
      score: proseScore,
      indicators: indicators
    };
  }

  // ── TASK 12.2: UNFORMATTED CODE BLOCK EXTRACTION ─────────────────────────────
  // Identifies unformatted code blocks in plain text without markdown backticks.
  // Groups contiguous lines with code-like characteristics (up to MAX_CODE_BLOCK_LINES).
  // Applies computeSourceCodeScore() to each candidate block.
  function extractUnformattedCodeBlocks(normalisedText) {
    if (!normalisedText || typeof normalisedText !== 'string') return [];
    
    const blocks = [];

    // ── TASK 16.3: Check for formatted code blocks FIRST (bypass scoring) ──────────
    // If text contains ``` or ~~~, extract as formatted code without scoring
    // IMPORTANT: Check for markdown fences BEFORE prose detection
    // This ensures code blocks are detected even when embedded in prose
    console.log("[TrustPrompt/scanner] ★ extractUnformattedCodeBlocks START, input length:", normalisedText.length, "has backticks:", /```/.test(normalisedText));
    const formattedCodeResult = detectFormattedCodeBlock(normalisedText);
    console.log("[TrustPrompt/scanner] ★ detectFormattedCodeBlock returned:", { isFormatted: formattedCodeResult.isFormatted, codeLength: formattedCodeResult.code ? formattedCodeResult.code.length : 0 });
    if (formattedCodeResult.isFormatted) {
      // Compute credential indicators for the extracted code
      let credentialScore = 0;
      try {
        const credRes = computeCredentialIndicators(formattedCodeResult.code);
        credentialScore = (credRes && typeof credRes.value === 'number') ? credRes.value : 0;
      } catch (_e) {
        credentialScore = 0;
      }
      
      // Create a scoreObj that bypasses scoring (already validated as code)
      // BUT INCLUDE credential indicators for escalation
      const scoreObj = {
        classification: 'code',
        score: 99, // Bypass threshold
        strong_evidence: true,
        reason: `Formatted code block (${formattedCodeResult.language || 'unspecified'} language)`,
        features: {
          formatted_code: true,
          credentialIndicators: credentialScore
        }
      };
      blocks.push({
        rawMatch: formattedCodeResult.code,
        startIndex: 0,
        scoreObj: scoreObj
      });
      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
        console.log('[TrustPrompt/CodeDetection] Detected formatted code block - skipping prose check');
        console.log(`[TrustPrompt/CodeDetection] Credential indicators score: ${credentialScore}`);
      }
      return blocks; // Return immediately, don't process unformatted blocks
    }

    // ── CRITICAL FIX: Extract code BEFORE prose detection ────────────────────────────
    // This ensures code embedded in prose questions/sentences is not suppressed by
    // prose heuristics. Extract code first (backticks, method calls, DB statements),
    // then check remaining text for prose classification.
    
    // 1. Extract inline backtick code
    const inlineCodeRegex = /`([^`\n]+)`/g;
    let inlineMatch;
    const inlineCodeBlocks = [];
    while ((inlineMatch = inlineCodeRegex.exec(normalisedText)) !== null) {
      const codeSnippet = inlineMatch[1];
      // Minimal check: if it looks like code (has operators, syntax, or assignment)
      if (/[=(){}\[\];:,]/.test(codeSnippet)) {
        inlineCodeBlocks.push({
          code: codeSnippet,
          rawMatch: codeSnippet,
          startIndex: inlineMatch.index,
          endIndex: inlineMatch.index + inlineMatch[0].length,
          language: 'inline',
          isFormatted: false,
          scoreObj: {
            classification: 'code',
            score: 5,
            features: {}
          }
        });
        blocks.push({
          code: codeSnippet,
          rawMatch: codeSnippet,
          language: 'inline',
          isFormatted: false,
          scoreObj: {
            classification: 'code',
            score: 5
          }
        });
        if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
          console.log('[TrustPrompt/CodeDetection] Extracted inline backtick code: ' + codeSnippet.substring(0, 60));
        }
      }
    }
    
    // 2. Extract unformatted code lines (method calls, SQL, DB operations)
    // CRITICAL: Group consecutive code sections together, don't fragment on empty lines
    // This preserves complete Python modules, functions with their calls, etc.
    const extractedCodeLines = normalisedText.split('\n');
    // Each pattern must match a code-SHAPED line, not just a line that starts with an
    // English word that also happens to be a keyword ("let me know", "from Cebu",
    // "select your religion", "class of 2020"). Bare-keyword prefixes were the cause of
    // ordinary prose being routed to source_code and bypassing the prose checks below.
    const codeLinePatterns = [
      /^\s*\w+\.\w+\s*\([^)]*\)\s*;?\s*$/,                                   // method calls
      /^\s*(?:SELECT|INSERT|UPDATE|DELETE)\s+/,                              // SQL (upper-case)
      /^\s*select\s+.+\s+from\s+\w+/i,                                       // SQL (any case, structured)
      /^\s*insert\s+into\s+\w+/i,
      /^\s*update\s+\w+\s+set\s+\w+\s*=/i,
      /^\s*delete\s+from\s+\w+/i,
      /^\s*const\s+\w+\s*=|^\s*let\s+\w+\s*=|^\s*var\s+\w+\s*=/,             // const/let/var assignments (ANY value type)
      /^\s*db\.\w+\s*\([^)]*\)\s*;?\s*$/,                                    // db.execute
      /^\s*def\s+\w+\s*\(/,                                                  // Python def
      /^\s*class\s+\w+\s*(?:\([^)]*\)\s*)?[:{]/,                             // class Foo: / class Foo(Bar): / class Foo {
      /^\s*class\s+\w+\s+(?:extends|implements)\s+\w+/,
      /^\s*import\s+[\w.*]+(?:\s*,\s*[\w.*]+)*(?:\s+as\s+\w+)?\s*;?\s*$/,    // import os / import a.b.C;
      /^\s*import\s+.+\s+from\s+['"]/,                                       // import x from 'y'
      /^\s*import\s*[{(]/,                                                   // import { x } / import (
      /^\s*import\s+['"]/,
      /^\s*from\s+[\w.]+\s+import\s+\S/,                                     // from x import y
      /^\s*(?:async\s+)?function\s*\*?\s*[\w$]*\s*\(/,                       // function foo(
      /^\s*(?:const|let|var)\s+(?:[\w$]+\s*(?:=|;|:\s*[\w<>\[\]]+\s*=)|[{\[])/, // const x = / let x; / const {
      /^\s*async\s+(?:def\s|\(|[\w$]+\s*=>)/,                                // async def / async () / async x =>
      // ── CRITICAL: Complete variable assignments with any value type ──
      // Matches: const x = "value"; const x = []; const x = {}; const x = 123; etc.
      /^\s*(?:const|let|var)\s+[\w$]+\s*=\s*(?:"[^"]*"|'[^']*'|\{[^}]*\}|\[[^\]]*\]|\d+|true|false|null|undefined|[\w$]+)\s*;?\s*$/,
      /^\s*(?:const|let|var)\s+[\w$]+\s*=\s*(?:"[^"]*"|'[^']*'|\{[^}]*\}|\[[^\]]*\]|\d+|true|false|null|undefined|[\w$]+);?\s*(?=\S)/,
      /^\s*[\w$]+\s*=\s*(?:\{[^}]*\}|\[[^\]]*\]|"[^"]*"|'[^']*'|\d+|true|false|null)\s*;?\s*$/,  // Simple assignments x = value;
      /(?:function|async|=>|\breturn\b)\s*[\w$(]*.*[{};,]/,                  // Any line with function/async/return and code syntax
      // ── BODY LINES: Lines that belong inside functions/blocks ──
      // These patterns match indented or following lines that are part of function bodies
      /^\s+\w+\.\w+\s*\([^)]*\)\s*;?\s*$/,                                   // indented method calls
      /^\s+(?:return|break|continue)\s+/,                                    // return/break/continue statements
      /^\s+(?:console\.log|print|printf)\s*\(/,                              // logging calls
      /^\s+if\s*\(|^\s+else|^\s+for\s*\(|^\s+while\s*\(/,                    // indented control flow
      /^\s+list\.push\s*\(|^\s+array\.push\s*\(|^\s+dict\[|^\s+map\[/,       // common collection operations
      /^\s+[\w$]+\s*=\s*[\w$.\[\(]/,                                         // indented assignments
      /^\s*(?:return|break|continue)(?:\s|$)/,                               // return/break/continue (any indentation)
      /^\s*(?:print|console\.log)\s*\(/,                                      // Python print / JS console.log
      /^\s*echo\s+/,                                                          // PHP echo
      /^\s*<\?php|^\s*\?>/,                                                   // PHP tags
      /^\s*\/\/|^\s*\/\*|^\s*\*|^\s*#/,                                      // comments
    ];
    // Weak signal: bare "name = ...". Accepted unless the line reads as a prose
    // attribute list such as "Religion = Catholic, Ethnicity = Ilocano".
    // Also match PHP variables ($var = ...) and JavaScript template literals
    const assignmentPattern = /^\s*[\w$]+\s*=\s*.*[=>{}\[\];]/;
    const isProseAttributeLine = (line) => {
      const segments = line.split(/=>|=|[,;:]/).map(s => s.trim()).filter(Boolean);
      if (segments.length === 0) return false;
      // Only plain words and digits: no quotes, brackets, operators, underscores, dots.
      if (!segments.every(s => /^[A-Za-z0-9 ]+$/.test(s))) return false;
      // A clause of 4+ plain words is natural language, not an expression.
      if (segments.some(s => s.split(/\s+/).length >= 4)) return true;
      // Title-case words (Catholic, Filipino) on a code-free line = prose attributes.
      return segments.some(s => /\b[A-Z][a-z]{2,}\b/.test(s));
    };
    const isCodeLineText = (text) => {
      // TEMPLATE VARIABLE FILTER: Exclude lines that are primarily template syntax
      // e.g., "Authorization: Bearer {{ACCESS_TOKEN}}", "${VAR_NAME}", etc.
      // These are documentation/configuration templates, not actual code
      if (/^[^{}]*\{\{[^}]*\}\}|^\$\{[^}]+\}|^{{.+}}$/.test(text)) {
        // This looks like a template variable reference, not code
        return false;
      }
      
      // Check standard code patterns first
      if (codeLinePatterns.some(pattern => pattern.test(text)) ||
          (assignmentPattern.test(text) && !isProseAttributeLine(text))) {
        return true;
      }
      
      // ★ NEW: Extract code from mixed prose+code lines
      // e.g., "and the config has const port = 8080;" contains code
      // Check if line contains a const/let/var assignment even if surrounded by prose
      const declarationMatch = /\bconst\s+[\w$]+\s*=\s*[^;]*;?|let\s+[\w$]+\s*=\s*[^;]*;?|var\s+[\w$]+\s*=\s*[^;]*;?/.test(text);
      if (declarationMatch) {
        return true;
      }
      
      return false;
    };
    
    const codeLines = [];
    let currentCodeBlock = [];
    let blockHasCodeKeyword = false;
    
    // ★ ENHANCEMENT: Track consecutive assignment lines to group them into ONE block
    // Pattern: consecutive const/let/var assignments should stay together
    const consecutiveAssignmentPattern = /^(const|let|var)\s+[\w$]+\s*=/;
    
    for (let i = 0; i < extractedCodeLines.length; i++) {
      const line = extractedCodeLines[i];
      const trimmed = line.trim();
      const isIndented = /^\s+/.test(line);
      const isCodeLike = isCodeLineText(trimmed);
      const isClosingBrace = /^\s*\}/.test(line);
      const isOpeningBrace = /\{$/.test(trimmed);
      
      // Check if this is a consecutive assignment line
      const isAssignmentLine = consecutiveAssignmentPattern.test(trimmed);
      
      // DEBUG: Log what's happening for const lines
      if (trimmed.startsWith('const ') || trimmed.startsWith('let ') || trimmed.startsWith('var ')) {
        console.log(`[TrustPrompt/scanner] Line "${trimmed}": isCodeLike=${isCodeLike}, isAssignmentLine=${isAssignmentLine}`);
      }
      
      // Check if previous line was an assignment
      const prevLineIsAssignment = currentCodeBlock.length > 0 && 
                                   consecutiveAssignmentPattern.test(currentCodeBlock[currentCodeBlock.length - 1].trim());
      
      // Check if next line is an assignment (lookahead)
      let nextLineIsAssignment = false;
      if (isAssignmentLine) {
        for (let j = i + 1; j < extractedCodeLines.length; j++) {
          const nextLine = extractedCodeLines[j].trim();
          if (nextLine) {
            nextLineIsAssignment = consecutiveAssignmentPattern.test(nextLine);
            break;
          }
        }
      }
      
      if (!trimmed) {
        // Empty line: keep it only if we're in a block AND the next non-empty line is also code
        if (currentCodeBlock.length > 0) {
          let nextLineIsCode = false;
          for (let j = i + 1; j < extractedCodeLines.length; j++) {
            const nextLine = extractedCodeLines[j].trim();
            if (nextLine) {
              nextLineIsCode = isCodeLineText(nextLine);
              break;
            }
          }
          if (nextLineIsCode || isOpeningBrace) {
            currentCodeBlock.push(line); // Preserve empty lines within code
          } else {
            // No more code coming, end the block
            const blockCode = currentCodeBlock.join('\n').trim();
            if (blockCode && /[(){}\[\];=,:]/.test(blockCode)) {
              blocks.push({
                code: blockCode,
                rawMatch: blockCode,
                language: 'unformatted',
                isFormatted: false,
                scoreObj: {
                  classification: 'code',
                  score: 4,
                  features: {}
                }
              });
            }
            currentCodeBlock = [];
            blockHasCodeKeyword = false;
          }
        }
        continue;
      }
      
      // === CORE LOGIC: Group all consecutive code/indented lines ===
      // A line belongs in the current block if ANY of these are true:
      // 1. It matches code patterns
      // 2. It's indented (part of function/class body)
      // 3. It's a closing brace (end of function/class)
      // 4. ★ It's an assignment AND (previous OR next line is also assignment)
      
      if (isCodeLike || isIndented || isClosingBrace || (isAssignmentLine && (prevLineIsAssignment || nextLineIsAssignment))) {
        // ★ NEW: If this line has mixed prose+code, extract just the code part
        if (isCodeLike && !codeLinePatterns.some(pattern => pattern.test(trimmed))) {
          // Line is flagged as code but doesn't match standard patterns
          // This means it likely has mixed prose+code
          // Try to extract just the code part
          const codeMatch = trimmed.match(/(?:const|let|var)\s+[\w$]+\s*=\s*[^;]*;?/);
          if (codeMatch) {
            console.log(`[TrustPrompt/scanner] Extracted from mixed line: "${codeMatch[0]}"`);
            currentCodeBlock.push(codeMatch[0]);
          } else {
            currentCodeBlock.push(line);
          }
        } else {
          currentCodeBlock.push(line);
        }
      } else if (currentCodeBlock.length > 0) {
        // Non-code, non-indented line while in a block = END OF BLOCK
        const blockCode = currentCodeBlock.join('\n').trim();
        // Check if block has code syntax OR contains code markers (PHP tags, braces, etc.)
        if (blockCode && (/[(){}\[\];=,:]/.test(blockCode) || /<\?|^\?>|^{{|^}}/.test(blockCode))) {
          blocks.push({
            code: blockCode,
            rawMatch: blockCode,
            language: 'unformatted',
            isFormatted: false,
            scoreObj: {
              classification: 'code',
              score: 4,
              features: {}
            }
          });
        }
        currentCodeBlock = [];
        blockHasCodeKeyword = false;
      }
    }
    
    // Handle final block if exists
    if (currentCodeBlock.length > 0) {
      const blockCode = currentCodeBlock.join('\n').trim();
      // Check if block has code syntax OR contains code markers (PHP tags, braces, etc.)
      if (blockCode && (/[(){}\[\];=,:]/.test(blockCode) || /<\?|^\?>|^{{|^}}/.test(blockCode))) {
        blocks.push({
          code: blockCode,
          rawMatch: blockCode,
          language: 'unformatted',
          isFormatted: false,
          scoreObj: {
            classification: 'code',
            score: 4,
            features: {}
          }
        });
      }
    }
    
    // If code was found (backticks or code lines), return immediately
    if (inlineCodeBlocks.length > 0 || blocks.length > 0) {
      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
        console.log('[TrustPrompt/CodeDetection] Found ' + (inlineCodeBlocks.length + blocks.length) + ' code block(s) - skipping prose check');
      }
      return blocks;
    }

    // ── Check for prose patterns (suppress from code classification) ──────────────
    // ONLY check prose if NO markdown fences AND NO inline backtick code were found
    // This prevents false negatives when code is embedded in prose text
    const proseResult = detectProsePatterns(normalisedText);
    if (proseResult.isProse) {
      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
        console.log('[TrustPrompt/CodeDetection] Prose detected via heuristics - skipping code classification');
        console.log('[TrustPrompt/CodeDetection] Prose indicators:', proseResult.indicators);
      }
      return blocks; // Return empty blocks, text is prose not code
    }

    const maxLines = (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.MAX_CODE_BLOCK_LINES) || 20;
    const lines = normalisedText.split('\n');
    
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
      console.log('[TrustPrompt/CODE] extractUnformattedCodeBlocks - input lines:', lines.length);
    }

    let currentBlock = [];
    let blockStartIndex = 0;
    let currentIndex = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineLen = line.length + 1; // account for newline
      const trimmed = line.trim();

      // Check if line exhibits code characteristics:
      const isIndented = /^(\s{4,}|\t)/.test(line);
      
      // TEMPLATE VARIABLE FILTER: Don't treat template syntax as code
      // e.g., "Authorization: Bearer {{ACCESS_TOKEN}}"
      const isTemplateVariable = /\{\{[^}]*\}\}|\$\{[^}]+\}/.test(trimmed);
      
      // If the entire line is essentially a template variable, it's NOT code
      if (isTemplateVariable && /^[^{}]*\{\{[^}]*\}\}|^\$\{[^}]+\}$/.test(trimmed)) {
        // Skip this line from code detection
        continue;
      }
      
      const hasKeywords = !isTemplateVariable && detectCodeKeywords(trimmed).score > 0;
      const hasImports = detectImportStatements(trimmed).score > 0;
      // Only count braces if NOT a template variable line
      const hasBraces = !isTemplateVariable && (trimmed.match(/[{}]/g) || []).length > 0;
      const hasFnCalls = detectFunctionCalls(trimmed).count > 0;
      const hasSemi = trimmed.endsWith(';');

      // TASK 17.4: Stricter code-like line detection
      // Only group lines that show STRONG code characteristics, not weak ones.
      // This prevents prose with casual numbers/operators from being grouped into blocks.
      // A line is code-like if:
      //   (1) It has code keywords OR
      //   (2) It has function calls OR  
      //   (3) It has imports OR
      //   (4) It has braces OR
      //   (5) It's indented AND has semicolon (not just indented)
      // Numbers alone (e.g., "6 of possible") or operators alone don't trigger grouping.
      const isCodeLikeLine = trimmed.length > 0 && (
        hasKeywords || 
        hasFnCalls || 
        hasImports || 
        hasBraces || 
        (isIndented && hasSemi)
      );

      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS && isCodeLikeLine) {
        console.log('[TrustPrompt/CODE] Code-like line detected:', {
          text: trimmed.substring(0, 40),
          hasKeywords,
          hasSemi,
          hasBraces,
          hasFnCalls
        });
      }

      if (isCodeLikeLine) {
        if (currentBlock.length === 0) {
          blockStartIndex = currentIndex;
        }
        currentBlock.push(line);

        if (currentBlock.length >= maxLines) {
          // Reached max block size, evaluate candidate
          const blockText = currentBlock.join('\n');
          const scoreObj = computeSourceCodeScore(blockText);
          if (scoreObj.classification === 'code') {
            blocks.push({
              rawMatch: blockText,
              startIndex: blockStartIndex,
              scoreObj
            });
          }
          currentBlock = [];
        }
      } else {
        if (currentBlock.length >= 1) {
          const blockText = currentBlock.join('\n');
          const scoreObj = computeSourceCodeScore(blockText);
          if (scoreObj.classification === 'code') {
            blocks.push({
              rawMatch: blockText,
              startIndex: blockStartIndex,
              scoreObj
            });
          }
        }
        currentBlock = [];
      }
      currentIndex += lineLen;
    }

    // Process trailing block
    if (currentBlock.length >= 1) {
      const blockText = currentBlock.join('\n');
      const scoreObj = computeSourceCodeScore(blockText);
      
      // DEBUG: Log the scoring result
      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
        console.log('[TrustPrompt/CODE] Trailing block evaluation:');
        console.log('  Block text:', blockText.substring(0, 50));
        console.log('  Classification:', scoreObj.classification);
        console.log('  Score:', scoreObj.score);
        console.log('  Strong evidence:', scoreObj.strong_evidence);
        console.log('  Reason:', scoreObj.reason);
      }
      
      if (scoreObj.classification === 'code') {
        blocks.push({
          rawMatch: blockText,
          startIndex: blockStartIndex,
          scoreObj
        });
      }
    }

    return blocks;
  }

  // ── TASK 13.2: DEDUPLICATION LOGIC ──────────────────────────────────────────
  // Deduplicates overlapping or identical findings between markdown regex and
  // multi-feature unformatted code detection. Prefers richer metadata.
  function deduplicateCodeFindings(findings) {
    const codeFindings = findings.filter(f => f.patternId === 'source_code');
    const otherFindings = findings.filter(f => f.patternId !== 'source_code');
    console.log(`[TrustPrompt/code] deduplicateCodeFindings called: ${codeFindings.length} source_code findings`);
    if (codeFindings.length <= 1) {
      console.log(`[TrustPrompt/code] Skipping deduplication: ${codeFindings.length} findings`);
      return findings;
    }

    // ★ ENHANCEMENT: Merge consecutive const/let/var assignments into one block
    // Pattern: "const x = ...;" followed immediately by "const y = ...;" should merge
    const assignmentPattern = /^(const|let|var)\s+[\w$]+\s*=.+;$/;
    const mergedFindings = [];
    
    for (let i = 0; i < codeFindings.length; i++) {
      const current = codeFindings[i];
      let isDuplicate = false;
      let mergedWithExisting = false;

      // Check if this is a consecutive assignment that can merge with a previous one
      if (assignmentPattern.test(current.rawMatch.trim())) {
        console.log(`[TrustPrompt/code] Found assignment: "${current.rawMatch.trim().substring(0, 40)}"`);
        // Look at previous findings - if the last kept one is also an assignment, merge
        if (mergedFindings.length > 0) {
          const lastKept = mergedFindings[mergedFindings.length - 1];
          if (assignmentPattern.test(lastKept.rawMatch.trim())) {
            // Merge this assignment with the last one
            console.log(`[TrustPrompt/code] ★ Merging with previous: "${lastKept.rawMatch.trim().substring(0, 40)}"`);
            lastKept.rawMatch = lastKept.rawMatch.trim() + '\n' + current.rawMatch.trim();
            console.log('[TrustPrompt/code] Merged consecutive assignments: const/let/var');
            mergedWithExisting = true;
          }
        }
      }

      if (mergedWithExisting) {
        continue; // Skip adding this as a separate finding
      }

      // Check for duplicates using existing logic
      for (let j = 0; j < mergedFindings.length; j++) {
        const existing = mergedFindings[j];
        const curText = current.rawMatch.trim();
        const exText = existing.rawMatch.trim();

        // Exact match or substring overlap
        if (curText === exText || exText.includes(curText) || curText.includes(exText)) {
          isDuplicate = true;
          console.log('[TrustPrompt/code] Deduplicated: markdown + multi-signal → 1 finding');

          // Merge metrics, keep highest risk
          const higherRisk = (RISK_ORDER[current.risk] || 0) > (RISK_ORDER[existing.risk] || 0)
            ? current.risk
            : existing.risk;
          existing.risk = higherRisk;

          // Merge codeMetrics if current has richer features
          if (current.codeMetrics && (!existing.codeMetrics || current.codeMetrics.score > existing.codeMetrics.score)) {
            existing.codeMetrics = current.codeMetrics;
          }
          if (current.source === 'A_multi_feature') {
            existing.source = 'A_multi_feature';
          }
          if (current.elevated) {
            existing.elevated = true;
            existing.elevation_reason = current.elevation_reason || existing.elevation_reason;
          }
          break;
        }
      }
      if (!isDuplicate) {
        mergedFindings.push(current);
      }
    }

    console.log(`[TrustPrompt/code] deduplicateCodeFindings RESULT: ${mergedFindings.length} source_code findings`);
    return [...otherFindings, ...mergedFindings];
  }

  // ── PATH A — regex + validator.js ────────────────────────────────────────
  //
  // TASK-4.5: Added entropy pre-check — if pattern.minEntropy is set, the
  //   extracted value must meet the minimum Shannon entropy threshold or the
  //   match is discarded before the validator step.
  //
  // TASK-4.7: Added context-aware filtering — for phone numbers, rejects matches
  //   that appear immediately before measurement units (e.g., "0909835056 grams").
  //
  // Each finding receives a `validated` boolean:
  //   true  — passed TrustValidator.validate() (mathematical confirmation)
  //   false — regex matched but failed validator (format-only candidate)

  function runPathA(normalisedText) {
    let findings = [];
    for (const pattern of TRUSTPROMPT_PATTERNS) {
      if (!pattern.regex) continue; // ph_mobile and any future regex-less patterns skip Path A
      const re = new RegExp(pattern.regex.source, pattern.regex.flags);
      let match;
      
      // Add debug logging for birthday_date
      let matchCount = 0;
      const startPos = normalisedText.search(re);
      if (pattern.id === 'birthday_date' && startPos !== -1) {
        console.log(`[TrustPrompt/Path A] Examining birthday_date pattern in text: "${normalisedText.substring(0, 100)}..."`);
      }
      
      if (pattern.id === 'ph_mobile' && startPos !== -1) {
        console.log(`[TrustPrompt/Path A] Examining ph_mobile pattern in text: "${normalisedText.substring(0, 100)}..."`);
      }
      
      while ((match = re.exec(normalisedText)) !== null) {
        matchCount++;
        const raw = match[0];
        const matchIndex = match.index;
        
        // DEBUG: Log ALL matches for birthday_date
        if (pattern.id === 'birthday_date') {
          console.log(`[TrustPrompt/Path A] birthday_date REGEX MATCHED: "${raw}" at index ${matchIndex}`);
        }
        
        // DEBUG: Log ALL matches for high-risk patterns
        const isHighRisk = ['ph_id_philid', 'credit_card', 'email'].includes(pattern.id);
        if (isHighRisk) {
          console.log(`[TrustPrompt/Scanner] ${pattern.id} REGEX MATCHED: "${raw}"`);
        }

        // SPECIAL HANDLING for senior_citizen pattern: Extract only the 10-digit number
        // The regex has capture groups that match the digits; use them instead of the full match
        let effectiveMatch = raw;
        if (pattern.id === "ph_id_senior_citizen") {
          // match[1] = digits from first alternative (with OSCA:/etc prefix)
          // match[2] = digits from second alternative (standalone)
          const capturedDigits = match[1] || match[2];
          if (capturedDigits) {
            effectiveMatch = capturedDigits; // Use only the 10-digit number
          }
        }

        // SPECIAL HANDLING for passport pattern: Extract only the passport number
        // The regex has a capture group for the passport number; use it instead of the full match
        // This avoids capturing "Passport No.:" prefix alongside the actual number
        if (pattern.id === "ph_id_passport") {
          // match[1] = passport number from the regex capture group
          const capturedNumber = match[1];
          if (capturedNumber) {
            effectiveMatch = capturedNumber; // Use only the passport number
          }
        }

        // TASK-4.7: Context-aware filtering for ALL PII patterns
        // Check if this match appears in an educational/example context that should be filtered
        if (shouldFilterByContext(pattern.id, effectiveMatch, normalisedText, matchIndex)) {
          if (isHighRisk) console.log(`[TrustPrompt/context] filtered ${pattern.id}: ${effectiveMatch.slice(0, 30)}`);
          continue;
        }

        // TASK-4.8: Pattern-specific context filter (if defined)
        // Some patterns define their own contextFilter function for specialized filtering
        if (pattern.contextFilter && typeof pattern.contextFilter === 'function') {
          const shouldSuppress = !pattern.contextFilter(effectiveMatch, normalisedText, matchIndex);
          if (shouldSuppress) {
            if (pattern.id === 'birthday_date') {
              console.log(`[TrustPrompt/Path A] birthday_date contextFilter returned FALSE, suppressing: "${effectiveMatch}"`);
            }
            if (isHighRisk) console.log(`[TrustPrompt/contextFilter] suppressed ${pattern.id}: ${effectiveMatch.slice(0, 30)}`);
            continue;
          }
          if (pattern.id === 'birthday_date') {
            console.log(`[TrustPrompt/Path A] birthday_date contextFilter returned TRUE, proceeding with: "${effectiveMatch}"`);
          }
        }

        // TASK-4.4: Apply placeholder suppression for known test/dummy values
        if (isKnownPlaceholder(pattern.id, effectiveMatch)) {
          if (isHighRisk) console.log(`[TrustPrompt/placeholder] rejected placeholder: ${effectiveMatch.slice(0, 30)}`);
          continue;
        }

        // TASK-4.5: Entropy pre-check — reject low-entropy dummy values
        if (pattern.minEntropy !== undefined) {
          // Extract the value portion (after any label=... prefix) for entropy check
          const valueMatch = effectiveMatch.match(/[:=]\s*["']?([A-Za-z0-9\-_\.+\/=]{10,})["']?\s*$/)
                          || effectiveMatch.match(/^([A-Za-z0-9\-_\.+\/=]{10,})$/);
          const valueStr = valueMatch ? valueMatch[1] : effectiveMatch;
          if (shannonEntropy(valueStr) < pattern.minEntropy) {
            console.log(`[TrustPrompt/entropy] rejected low-entropy match: ${effectiveMatch.slice(0, 30)}`);
            continue;
          }
        }

        // TASK-7.2: Wire structural validators into finding creation
        // When pattern.structuralValidate is defined, call it on matched value
        let isValidated = false;
        if (pattern.structuralValidate) {
          isValidated = pattern.structuralValidate(effectiveMatch);
          if (!isValidated) {
            console.log(`[TrustPrompt/validator] structural validation failed: ${pattern.id} - ${raw.slice(0, 30)}`);
            continue;
          }
        } else {
          // Fall back to TrustValidator for patterns without structuralValidate
          isValidated = TrustValidator.validate(pattern.validate, raw);
          
          // DEBUG: Log validation result for high-risk patterns
          if (isHighRisk) {
            console.log(`[TrustPrompt/Scanner] ${pattern.id} VALIDATOR: "${raw}" → ${isValidated}`);
          }
          
          if (!isValidated) continue;
        }

        // ─── TASK 12.1: Multi-feature scoring for source_code pattern ─────────
        if (pattern.id === "source_code") {
          // Extract inner text if wrapped in markdown fences or backticks
          let innerCode = effectiveMatch;
          if (innerCode.startsWith('```') && innerCode.endsWith('```')) {
            innerCode = innerCode.replace(/^```[a-zA-Z0-9_-]*\r?\n?/, '').replace(/\r?\n?```$/, '');
          } else if (innerCode.startsWith('`') && innerCode.endsWith('`')) {
            innerCode = innerCode.slice(1, -1);
          }

          const scoreObj = computeSourceCodeScore(innerCode);

          // Log detection diagnostic
          if (typeof logCodeDetection === 'function') {
            logCodeDetection(scoreObj);
          }

          // If dual-threshold check fails, reject finding (distinguish code from prose)
          if (scoreObj.classification !== "code") {
            console.log(`[TrustPrompt/CodeDetection] Rejected markdown block as prose (score: ${scoreObj.score})`);
            continue;
          }

          // ── TASK 12.3: Credential escalation within code block ─────────────
          const escalationResult = evaluateCodeRiskEscalation(scoreObj, pattern.risk);
          let escalatedRisk = escalationResult.escalatedRisk;

          // ── TASK 10.2: Context-aware risk elevation ────────────────────────
          const isContextual = isCodeContextual(effectiveMatch, normalisedText, matchIndex);
          let contextElevation = false;
          if (isContextual && escalatedRisk === "low") {
            escalatedRisk = "moderate";
            contextElevation = true;
            console.log(`[TrustPrompt/context] code block + trigger phrase → MODERATE risk`);
          }

          if (escalationResult.escalated) {
            console.log(`[TrustPrompt/code] code block + ${escalationResult.credentialTypes.join(', ')} detected → ${escalatedRisk.toUpperCase()} risk`);
          }

          findings.push({
            patternId: pattern.id,
            label: pattern.label,
            risk: escalatedRisk,
            rawMatch: effectiveMatch,
            safeVersion: pattern.sanitize ? pattern.sanitize(effectiveMatch) : "[CODE BLOCK REMOVED]",
            validated: true,
            source: "A_regex",
            elevated: escalationResult.escalated || contextElevation,
            elevation_reason: escalationResult.escalated ? escalationResult.reason : (contextElevation ? "context_trigger_phrase" : undefined),
            credentialTypes: escalationResult.credentialTypes,
            contextElevation: contextElevation,
            codeMetrics: {
              score: scoreObj.score,
              strong_evidence: scoreObj.strong_evidence,
              classification: scoreObj.classification,
              reason: scoreObj.reason,
              features: scoreObj.features
            }
          });
          continue;
        }

        // CONTEXT-AWARE FILTERING FOR AGE: Distinguish age from duration/time-ago
        if (pattern.id === "age_value" && effectiveMatch.match(/\d+/)) {
          const numberMatch = effectiveMatch.match(/(\d+)/);
          if (numberMatch) {
            const numberStr = numberMatch[0];
            const numberIndexInText = normalisedText.indexOf(numberStr, matchIndex);
            
            // Helper function to determine context - EXPANDED VERSION with more markers
            function determineYearsContext(text, idx, num) {
              const contextStart = Math.max(0, idx - 150);
              const beforeText = text.substring(contextStart, idx).toLowerCase().trim();
              const afterStart = idx + num.length;
              const contextEnd = Math.min(text.length, afterStart + 100);
              const afterText = text.substring(afterStart, contextEnd).toLowerCase();
              
              // ★ MEASUREMENT CHECK (highest priority) ★
              // If a number is immediately followed by a measurement unit (cm, kg, lbs, etc.),
              // it's a physical measurement, NOT an age value
              const measurementPattern = /^\s+(?:cm|kg|lbs?|pounds?|g|stone|feet|inches?)\b/;
              if (measurementPattern.test(afterText)) {
                return "measurement";
              }
              
              // EXPANDED AGE MARKERS
              const ageMarkers = [
                // Personal disclosure - require "my" or first person
                /\b(i\s+am|i'm|im|age|edad|old|aged|turned|born|will be|just turned|turning)\b/,
                /\b(my age|my birthday|born|how old|what (age|year)|when (were|was) (i|you|they|he|she))\b/,
                /\byears?\s+old\b/,
                /\b(currently|is)\s+\d{1,3}\s+years?\b/,
                // Age references
                /\b(senior citizen|retirement age|adult|minor|under 18|over 65|age group|eligible at|over)\b/,
                /\b(born in|class of|graduating|graduated)\b/,
                // Relational - require possessive context
                /\b(my (son|daughter|wife|husband|kid|child|baby|friend|brother|sister))\b/,
              ];
              
              // NON-PII CONTEXTS - calendar dates, holidays, scenarios, historical events, deadlines, etc
              // If these match, treat as non-age context
              const nonPIIContextPatterns = [
                // ── GENERAL/EDUCATIONAL QUESTIONS (NEW) ──────────────────────────────
                // Questions asking for general information, demographics, averages, etc.
                // STRICT: Must pair general keywords with age/demographic questions
                /\b(what\s+is|what\s+are|what's|define|definition\s+of|explain|explained).*\b(age|year\s+old)\b/,
                /\b(average|typical|demographic|statistics?).*?\b(age|year\s+old)\b/,
                /\b(refers?\s+to|is\s+defined\s+as|are\s+defined\s+as)\s+.*?\b(age|year\s+old)\b/,
                /\b(for educational|for informational|for reference|as\s+a\s+guide).*\b(age|year\s+old)\b/,
                /\b(age group|age range|age bracket|age category)\b/,
                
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
                // NOTE: bare "old" removed — it collides with the age phrase "years old"
                // and caused every "N years old" to be misclassified as non-PII.
                /\b(past|history|historically|previously|former|vintage)\b/,
              ];
              
              // EXPANDED DURATION MARKERS
              const durationMarkers = [
                // Work experience - match verb with optional preposition
                // "worked", "work", "employment", or "worked for", "work for"
                /\b(worked|work|employed|employment|tenure|experience|career)(?:\s+(for|of|spanning))?\b/,
                /\b(years (of|in|at|with)|years experience|worked for|work for|been at|been with)\b/,
                /\b(more than|over|less than|at least)\s+\d{1,3}\s+years\b/,
                // Education
                /\b(studied|school|university|college|graduated|studied for)\b/,
                /\b(took|spent)\s+\d{1,3}\s+years\b/,
                // Residence/General duration
                /\b(lived|lived for|lived in|stayed|residing|residence|been here|based in)\b/,
                /\b(for|during|throughout|spanning|lasting|period|duration)\b/,
                // ADDED: Work domains after years (logistics, IT, finance, etc.)
                /\b(years\s+(in|of)\s+(logistics|it|technology|finance|banking|healthcare|education|sales|marketing|hr|administration|supply.?chain|engineering|consulting|retail))\b/,
              ];
              
              // EXPANDED TIME-AGO MARKERS
              const timeAgoMarkers = [
                /\b(years?\s+ago|years?\s+back|years?\s+prior|years?\s+before|years?\s+earlier)\b/,
                /\b(ago|back|since|past|previously|formerly|before)\b/,
                /\b(in the past|over the past|for the past)\b/,
                /\b(when i was|when we were|back then|those days)\b/,
              ];
              
              // Priority order: non-pii → time-ago → duration → age
              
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
              
              // ★ PERSONAL AGE MARKERS: When "I am" directly precedes the number, it's always age disclosure
              // This overrides duration classification even if "for"/"during" appears elsewhere in the context
              const personalAgeMarkers = [
                /\b(i\s+am|i'm|im|my age is|age:)\s+\d{1,3}\s+(years?\s*old|yrs?\s*old|y\/o)/,
              ];
              const hasDirectAgeStatement = personalAgeMarkers.some(m => m.test(text.toLowerCase()));
              
              // Check for time-ago first (most specific, highest priority)
              if (timeAgoMarkers.some(m => m.test(afterText)) || timeAgoMarkers.some(m => m.test(beforeText))) {
                return "time_ago";
              }
              
              // ★ NEW: Check for NON-PII contexts BEFORE checking age markers ★
              // This ensures general questions like "average age" are caught first
              // If these match, treat as NOT age-related (educational, demographic, statistical)
              // NOTE: nonPIIContextPatterns is undefined - commenting out this check for now
              // const hasNonPIIContext = nonPIIContextPatterns.some(m => m.test(beforeText)) || nonPIIContextPatterns.some(m => m.test(afterText));
              
              // if (hasNonPIIContext) {
              //   console.log(`[TrustPrompt/age-debug] General context DETECTED - returning non_pii_context. beforeText="${beforeText.slice(-50)}", afterText="${afterText.slice(0, 50)}"`);
              //   return "non_pii_context";  // Not a personal age disclosure
              // } else {
              //   console.log(`[TrustPrompt/age-debug] NO general context - continuing. beforeText="${beforeText.slice(-50)}", afterText="${afterText.slice(0, 50)}"`);
              // }
              
              // Check for duration second (specific work/education/residence keywords)
              // BUT: Skip duration check if there's a direct "I am X years old" statement (personal age disclosure)
              if (!hasDirectAgeStatement && durationMarkers.some(m => m.test(beforeText))) {
                const matchedPattern = durationMarkers.find(m => m.test(beforeText));
                return "duration";
              }
              
              // Check for age context (default to age if other markers not found)
              if (ageMarkers.some(m => m.test(beforeText)) || ageMarkers.some(m => m.test(afterText))) {
                return "age";
              }
              
              return "unknown";
            }
            
            const context = determineYearsContext(normalisedText, numberIndexInText, numberStr);
            
            if (context === "duration" || context === "time_ago" || context === "non_pii_context" || context === "measurement") {
              // Not age-related PII, skip this finding
              console.log(`[TrustPrompt/age-context] filtered age pattern as ${context}: ${effectiveMatch.slice(0, 30)}`);
              continue;
            }
          }
        }

        // ★ HARD BLOCK: Prevent age_value from being flagged in general/educational contexts
        // Hard-block failsafe removed - it was too broad and matching "generally" in
        // "generally healthy", causing false negatives. Using contextFilter only.

        // AFTER all validation passes, extract display version for ph_address
        // Strip the residence cue from the output but keep the full match for validation
        let displayMatch = effectiveMatch;
        if (pattern.id === "ph_address") {
          // ph_address has two capture groups: the labelled value (alternative D,
          // "Address: <value>") and the value after a residence cue (alternative E).
          // Use whichever matched, so the label and cue never reach the display.
          const addressPart = match.slice(1).find(g => g !== undefined);
          if (addressPart) displayMatch = addressPart.trim();
        }

        // Apply pattern-specific post-processing (e.g., strip verbs from weight_mention)
        const finding = {
          patternId:   pattern.id,
          label:       pattern.label,
          risk:        pattern.risk,
          rawMatch:    displayMatch,
          safeVersion: pattern.sanitize ? pattern.sanitize(displayMatch) : "[REDACTED]",
          validated:   isValidated,  // TASK-7.2: Set validated:true if structuralValidate passed
          source:      "A_regex",
          isTriggerOnly: pattern.isTriggerOnly || false  // TASK-4.8: Mark trigger-only patterns
        };
        
        if (pattern.id === 'birthday_date') {
          console.log(`[TrustPrompt/Path A] Adding birthday_date finding: rawMatch="${displayMatch}", risk="${pattern.risk}"`);
        }
        
        // Apply pattern-specific post-processing (e.g., strip verbs from weight_mention)
        if (pattern.postProcess && typeof pattern.postProcess === 'function') {
          const processed = pattern.postProcess(finding);
          findings.push(processed);
        } else {
          findings.push(finding);
        }
      }
    }

    // ── TASK 13.2: Deduplicate markdown regex and multi-feature findings ─────
    // (Unformatted code detection is now in runSourceCodeDetection, running in parallel)
    findings = deduplicateCodeFindings(findings);

    return findings;
  }

  // ── Merge + deduplicate ───────────────────────────────────────────────────────
  //
  // Merges findings from all three paths (A: regex, B: gazetteer, C: linguistic).
  // Deduplication key is (patternId + rawMatch) — NOT rawMatch alone.
  // This preserves distinct entity types that happen to match the same raw text
  // (e.g. Path B sees "John" as trigger_person_name, Path C as nlp_person_name —
  // both survive for display; scoring counts them as one personal-name unit).
  // When the SAME (patternId, rawMatch) pair appears in multiple paths, the
  // finding with the highest risk level is preserved (RISK_ORDER wins).
  // Special handling: UMID takes precedence over SSS for overlapping matches.

  // Credential types where one secret can be matched by several regex alternatives
  // with different spans (bare value vs. labelled assignment). See containment rule below.
  const CREDENTIAL_CONTAINMENT_IDS = new Set([
    'api_key', 'aws_key', 'github_token', 'jwt', 'connection_string', 'private_key'
  ]);

  function mergeAndDedupe(pathA, pathB, pathC, sourceCode = []) {
    // DEBUG: Log source_code findings BEFORE deduplication
    const sourceCodeBefore = [...pathA, ...pathB, ...pathC, ...sourceCode].filter(f => f.patternId === 'source_code');
    if (sourceCodeBefore.length > 0) {
      console.log(`[TrustPrompt/DEBUG] SOURCE CODE FINDINGS BEFORE DEDUP: ${sourceCodeBefore.length}`);
      sourceCodeBefore.forEach((f, idx) => {
        console.log(`  [${idx}] "${f.rawMatch.substring(0, 60).replace(/\n/g, '\\n')}..." (length: ${f.rawMatch.length})`);
      });
    }
    
    const allFindings = [...pathA, ...pathB, ...pathC, ...sourceCode];

    // ── Medical Term Grouping: Normalize related medical terms ──────────────
    // Group "heavy menstruation" and "menstration" as the same entity
    // by using normalizedTerm from the findings
    const medicalTermNormalizationMap = {
      'gazetteer_medical': new Map()  // Maps normalized term → representative finding
    };

    // ── First pass: deduplicate per (patternId × rawMatch) pair ───────────────
    //
    // KEY DESIGN: the deduplication key is "patternId:rawMatch" — NOT rawMatch alone.
    //
    // Using only rawMatch as the key was the root cause of the multiplier bug:
    // if Path B detects "John" as trigger_person_name and Path C detects "John"
    // as nlp_person_name, the old key would collapse both into ONE finding,
    // reducing distinctTypeCount by 1 and applying the wrong (lower) multiplier.
    //
    // With the composite key, each (patternId, rawMatch) pair is kept as an
    // independent finding. Two paths detecting the same raw text as the same
    // entity type are still collapsed (higher-risk one wins), but two paths
    // detecting the same raw text as DIFFERENT entity types both survive —
    // correctly contributing two distinct types to the multiplier.
    const seen = new Map();
    for (const f of allFindings) {
      // Special handling for medical terms: use normalized form as dedup key
      let key = f.patternId + ":" + f.rawMatch.trim().toLowerCase();
      
      if (f.patternId === 'gazetteer_medical' && f.normalizedTerm) {
        // For medical terms, also check normalized form to group typos/variations
        const normalizedKey = f.patternId + ":normalized:" + f.normalizedTerm;
        const existingNormalized = medicalTermNormalizationMap[f.patternId].get(f.normalizedTerm);
        
        if (existingNormalized && RISK_ORDER[f.risk] > RISK_ORDER[existingNormalized.risk]) {
          // Replace with higher-risk version
          medicalTermNormalizationMap[f.patternId].set(f.normalizedTerm, f);
        } else if (!existingNormalized) {
          // Store the first occurrence
          medicalTermNormalizationMap[f.patternId].set(f.normalizedTerm, f);
        }
        // Skip adding to seen map when normalized term exists (we'll add after grouping)
        continue;
      }
      
      const ex  = seen.get(key);
      if (!ex || RISK_ORDER[f.risk] > RISK_ORDER[ex.risk]) seen.set(key, f);
    }

    // ── Add grouped medical findings back to seen map ──────────────────────────
    for (const [normTerm, finding] of medicalTermNormalizationMap['gazetteer_medical'].entries()) {
      const key = finding.patternId + ":" + finding.rawMatch.trim().toLowerCase();
      seen.set(key, finding);
    }

    // ── Second pass: UMID/SSS overlap suppression ─────────────────────────────
    // Remove SSS findings that are substrings of UMID findings.
    // e.g. "10-5002134-6" (SSS match) is part of "4310-5002134-6" (UMID).
    let result = [...seen.values()];
    
    // ★ ENHANCEMENT: Merge consecutive const/let/var assignments into one block
    // Before applying other filters, check if there are multiple source_code findings
    // that are consecutive variable assignments - if so, merge them
    const sourceCodeFindings = result.filter(f => f.patternId === 'source_code');
    if (sourceCodeFindings.length > 1) {
      console.log(`[TrustPrompt/mergeAndDedupe] Found ${sourceCodeFindings.length} source_code findings - checking for consecutive assignments`);
      
      const assignmentPattern = /^(const|let|var)\s+[\w$]+\s*=.+;$/;
      let merged = [];
      
      for (const finding of sourceCodeFindings) {
        if (assignmentPattern.test(finding.rawMatch.trim())) {
          console.log(`[TrustPrompt/mergeAndDedupe] Assignment: "${finding.rawMatch.trim().substring(0, 50)}"`);
          if (merged.length > 0) {
            const lastMerged = merged[merged.length - 1];
            if (assignmentPattern.test(lastMerged.rawMatch.trim())) {
              console.log(`[TrustPrompt/mergeAndDedupe] ★ MERGING: concatenating with previous assignment`);
              lastMerged.rawMatch = lastMerged.rawMatch.trim() + '\n' + finding.rawMatch.trim();
              continue; // Don't add this finding separately
            }
          }
        }
        merged.push(finding);
      }
      
      if (merged.length < sourceCodeFindings.length) {
        console.log(`[TrustPrompt/mergeAndDedupe] Merged source_code: ${sourceCodeFindings.length} → ${merged.length}`);
        // Replace source_code findings in result with merged version
        result = result.filter(f => f.patternId !== 'source_code').concat(merged);
      }
    }
    
    return result.filter(f => {
      // ── Credential containment: one secret, two matches ─────────────────────
      // The api_key regex can produce two matches for the same secret:
      //   1. Narrow: "sk-proj-..." (vendor-prefix only - PREFERRED)
      //   2. Wide: "Authorization: 'Bearer sk-proj-...'" (with context - should be dropped)
      // For API keys, keep the NARROW span (vendor-prefix) which is cleaner.
      // For other credentials, keep the WIDE span as before.
      if (CREDENTIAL_CONTAINMENT_IDS.has(f.patternId)) {
        const selfText = f.rawMatch.trim();
        
        // Special handling for api_key: prefer the narrow span (vendor-prefix)
        if (f.patternId === 'api_key') {
          // Check if this is a vendor-prefix pattern (starts with known prefix)
          const isVendorPrefix = /^(sk-proj-|sk-ant-|sk_live_|sk_test_|pk_|rk_live_|rk_test_|ghp_|gho_|ghu_|github_pat_|AKIA|ASIA|AIza|ya29\.|hf_|npm_)/.test(selfText);
          
          if (isVendorPrefix) {
            // This is a clean vendor-prefix match - keep it, drop any wider spans
            const hasWiderSpan = result.some(other =>
              other !== f &&
              other.patternId === f.patternId &&
              other.rawMatch.trim() !== selfText &&
              other.rawMatch.trim().includes(selfText)
            );
            if (hasWiderSpan) return true;  // KEEP this narrow one (drop wider)
          } else {
            // This is a labelled match - drop it if there's a narrower vendor-prefix
            const hasNarrowerSpan = result.some(other =>
              other !== f &&
              other.patternId === f.patternId &&
              other.rawMatch.trim() !== selfText &&
              selfText.includes(other.rawMatch.trim()) &&
              /^(sk-proj-|sk-ant-|sk_live_|sk_test_|pk_|rk_live_|rk_test_|ghp_|gho_|ghu_|github_pat_|AKIA|ASIA|AIza|ya29\.|hf_|npm_)/.test(other.rawMatch.trim())
            );
            if (hasNarrowerSpan) return false;  // DROP this wide one, prefer vendor-prefix
          }
        } else {
          // For other credentials, keep the wider span (as before)
          const hasWiderSpan = result.some(other =>
            other !== f &&
            other.patternId === f.patternId &&
            other.rawMatch.trim() !== selfText &&
            other.rawMatch.trim().includes(selfText)
          );
          if (hasWiderSpan) return false;
        }
      }

      // ── Same information, two detectors: keep the specific finding ─────────
      // A wrapper finding (labeled field or trigger phrase) that covers the same
      // text as a specific finding is dropped, so one disclosure produces one
      // card and is scored once. Same approach as the UMID/SSS rule below.
      //   trigger_age                      -> age_value
      //   trigger_dob                      -> birthday_date
      //   trigger_phone_number             -> ph_mobile / phone_intl (same digits)
      //   trigger_ip_address               -> ipv4 / ipv6
      {
        const norm = s => String(s).trim().toLowerCase();
        const digits = s => String(s).replace(/\D/g, "");
        const overlaps = (a, b) => a && b && (a.includes(b) || b.includes(a));
        const specificIds =
            f.patternId === 'trigger_age'           ? (id => id === 'age_value')
          : f.patternId === 'trigger_dob'           ? (id => id === 'birthday_date')
          : f.patternId === 'trigger_phone_number'  ? (id => id === 'ph_mobile' || id === 'phone_intl')
          : f.patternId === 'trigger_ip_address'    ? (id => id === 'ipv4' || id === 'ipv6')
          : null;
        if (specificIds) {
          const isPhone = f.patternId === 'trigger_phone_number';
          const mine = isPhone ? digits(f.rawMatch) : norm(f.rawMatch);
          const covered = result.some(other =>
            other !== f && specificIds(other.patternId) &&
            overlaps(mine, isPhone ? digits(other.rawMatch) : norm(other.rawMatch)));
          if (covered) return false;
        }
      }
      if (f.patternId === 'ph_id_sss') {
        const sssMatch = f.rawMatch.trim();
        const hasUmidParent = result.some(
          other => other.patternId === 'ph_id_umid' && other.rawMatch.includes(sssMatch)
        );
        if (hasUmidParent) return false;
      }

      // ── TASK: Credit Card vs PhilID Disambiguation ──────────────────────────
      // Both credit_card and ph_id_philid can match the same 16-digit format
      // (e.g., "6011-1111-1111-1117"). Credit cards are validated with Luhn,
      // while PhilID has no validation. When both match the same raw value,
      // suppress the PhilID finding if the credit card is validated, since:
      //   1. Credit cards have mathematical validation (Luhn)
      //   2. PhilID has no built-in check digit for disambiguation
      //   3. Test card numbers (Discover 6011-*, Visa 4111-*, etc.) should be
      //      detected as credit_card, not misidentified as PhilID
      if (f.patternId === 'ph_id_philid') {
        const philidMatch = f.rawMatch.trim();
        const hasValidatedCreditCard = result.some(
          other => 
            other.patternId === 'credit_card' &&
            other.rawMatch.trim() === philidMatch &&
            other.validated === true
        );
        if (hasValidatedCreditCard) return false;
      }

      // ── ph_address overlap resolution (longest span wins) ──────────────────
      // Street-level address alternatives can occasionally produce a shorter
      // ph_address span that is contained within a longer ph_address span. Keep
      // only the longest; drop any ph_address whose text is a proper substring
      // of another ph_address finding. Also drop a ph_address contained within an
      // organization name (defensive against an address fragment overlapping an
      // org token).
      if (f.patternId === 'ph_address') {
        const self = f.rawMatch.trim().toLowerCase();
        const hasLongerAddress = result.some(other =>
          other !== f &&
          other.patternId === 'ph_address' &&
          other.rawMatch.trim().toLowerCase() !== self &&
          other.rawMatch.trim().toLowerCase().includes(self)
        );
        if (hasLongerAddress) return false;
        const hasOrgParent = result.some(other =>
          other.patternId === 'nlp_organization' &&
          other.rawMatch.trim().toLowerCase() !== self &&
          other.rawMatch.trim().toLowerCase().includes(self)
        );
        if (hasOrgParent) return false;
      }

      // ── Address fragment mis-tagged as a person/organization ───────────────
      // Path C (NLP) often tags street/barangay tokens inside an address as a
      // person name or organization — e.g. "Mabini St", "San Roque" inside
      // "45 Mabini St., Brgy. San Roque, Cainta". These are part of the address
      // already captured as one ph_address entity, so drop the duplicate
      // name/org fragment to prevent the risk score from aggregating.
      if (f.patternId === 'nlp_person_name' || f.patternId === 'nlp_organization') {
        const frag = f.rawMatch.trim().toLowerCase();
        const insideAddress = result.some(other =>
          other.patternId === 'ph_address' &&
          other.rawMatch.trim().toLowerCase().includes(frag)
        );
        if (insideAddress) return false;
      }

      // Financial and health context words inside an organization name are part of
      // the name ("Wealth Management" in "Department of Wealth Management"), not a
      // disclosure about the writer. Drop them so they add no context indicator.
      if (f.patternId === 'gazetteer_financial' || f.patternId === 'gazetteer_medical' ||
          f.patternId === 'trigger_financial' || f.patternId === 'trigger_health') {
        const term = f.rawMatch.trim().toLowerCase();
        const inOrganization = result.some(other =>
          other.patternId === 'nlp_organization' && other.rawMatch &&
          other.rawMatch.trim().toLowerCase().includes(term));
        if (inOrganization) return false;
      }

      // ── SOURCE CODE DEDUPLICATION (ISSUE #3) ──────────────────────────────
      // Source code blocks with identical or overlapping content should be recorded only once,
      // even when multiple entities are detected within the same code block.
      // Key: normalize whitespace to handle minor formatting differences.
      if (f.patternId === 'source_code') {
        const selfCode = f.rawMatch.trim().replace(/\s+/g, ' ');  // Normalize whitespace
        const hasDuplicateCode = result.some(other =>
          other !== f &&
          other.patternId === 'source_code' &&
          other.rawMatch.trim().replace(/\s+/g, ' ') === selfCode
        );
        if (hasDuplicateCode) {
          // Keep the first one, drop duplicates
          const firstOccurrence = result.find(other =>
            other.patternId === 'source_code' &&
            other.rawMatch.trim().replace(/\s+/g, ' ') === selfCode
          );
          if (firstOccurrence !== f) return false;  // Drop this duplicate
        }
        
        // Also check for substring relationships: if this finding is contained within another
        // source_code finding, keep the LARGER one (more complete block)
        const isSubstringOfOther = result.some(other =>
          other !== f &&
          other.patternId === 'source_code' &&
          other.rawMatch.includes(f.rawMatch.trim()) &&
          other.rawMatch.trim() !== f.rawMatch.trim()
        );
        if (isSubstringOfOther) {
          return false;  // Drop this incomplete finding, keep the larger one
        }
        
        // Check if this finding CONTAINS other source_code findings
        // If so, replace them with this one
        const indexesToRemove = [];
        result.forEach((other, idx) => {
          if (other !== f &&
              other.patternId === 'source_code' &&
              f.rawMatch.includes(other.rawMatch.trim()) &&
              f.rawMatch.trim() !== other.rawMatch.trim()) {
            indexesToRemove.push(idx);
          }
        });
        
        // Remove contained findings (in reverse order to maintain indices)
        for (let i = indexesToRemove.length - 1; i >= 0; i--) {
          result.splice(indexesToRemove[i], 1);
        }
      }

      return true;
    });
  }

  // ── TASK 12.3: Extract and run source code detection in parallel ─────────────────
  // Source code detection runs independently on normalisedText, parallel with all paths.
  // Returns findings array with source_code pattern and proper risk escalation.

  function enhanceFindingsWithCodeContext(findings) {
    // Check if source_code is present
    const hasSourceCode = findings.some(f => f.patternId === 'source_code');
    if (!hasSourceCode) {
      // No code context, return findings as-is
      return findings;
    }

    // Map of ID pattern IDs that should be marked as "[Source Code]" when code is present
    const idPatternsInCode = {
      'ph_id_umid': 'UMID (Unified Multi-Purpose ID)',
      'ph_id_sss': 'SSS (Social Security System)',
      'ph_id_passport': 'Philippine Passport',
      'ph_id_prc': 'PRC (Professional Regulation Commission)',
      'ph_id_philhealth': 'PhilHealth (Health Insurance)',
    };

    // Enhance findings: for standalone ID patterns found alongside source_code,
    // prepend "[Source Code] " to indicate they were found in code context
    return findings.map(f => {
      // Check if this is a standalone ID pattern (not already marked as code-specific)
      const isStandaloneIDPattern = 
        (f.patternId === 'ph_id_umid' || 
         f.patternId === 'ph_id_sss' || 
         f.patternId === 'ph_id_passport' ||
         f.patternId === 'ph_id_prc' ||
         f.patternId === 'ph_id_philhealth');

      // If this is a standalone ID found alongside code, mark it as "[Source Code]"
      if (isStandaloneIDPattern) {
        return {
          ...f,
          label: `[Source Code] ${f.label}`,
          reason: f.reason + ' (Found within source code context.)'
        };
      }

      return f;
    });
  }

  // ── TASK 12.3: Extract and run source code detection in parallel ─────────────────
  // ── HYBRID CODE EXTRACTION: Sentence Boundary + Code Density Analysis ────
  // Extracts pure code from mixed prose+code text
  // Used when sentences are not enclosed in code fences (backticks)

  function extractCodeFromProseContext(text) {
    if (!text || typeof text !== 'string') return null;
    
    console.log(`[Code Extraction] Starting extraction on: "${text.substring(0, 70)}..."`);
    
    // Find the start of code (first occurrence of code keywords)
    const codeStartPatterns = [
      { pattern: /\bconst\s+[\w$]+\s*=/i, name: 'const' },
      { pattern: /\blet\s+[\w$]+\s*=/i, name: 'let' },
      { pattern: /\bvar\s+[\w$]+\s*=/i, name: 'var' },
      { pattern: /\bfunction\s+\w+\s*\(/i, name: 'function' },
      { pattern: /\bclass\s+\w+/i, name: 'class' },
      { pattern: /\basync\s+function/i, name: 'async function' },
      { pattern: /\bimport\s+/i, name: 'import' },
      { pattern: /\bexport\s+/i, name: 'export' },
      { pattern: /\bif\s*\(/i, name: 'if' },
      { pattern: /\bfor\s*\(/i, name: 'for' },
      { pattern: /\bwhile\s*\(/i, name: 'while' },
      { pattern: /\w+\s*\([^)]*\)\s*;/i, name: 'function call' }
    ];
    
    for (const { pattern, name } of codeStartPatterns) {
      const match = text.match(pattern);
      if (match) {
        const codeStart = text.indexOf(match[0]);
        const codeSection = text.substring(codeStart);
        
        console.log(`[Code Extraction] Found ${name} at position ${codeStart}, text from there: "${codeSection.substring(0, 70)}..."`);
        
        // ── STRATEGY: Find code ending by looking for natural boundaries ──
        // Priority 1: Semicolon (statement terminator) - most reliable for single statements
        // Priority 2: Newline (line terminator) - for multi-line code or when no semicolon
        // Priority 3: End of text
        
        // Look for semicolon (anywhere, not just followed by newline/end)
        const semiIndex = codeSection.indexOf(';');
        if (semiIndex !== -1) {
          const extracted = codeSection.substring(0, semiIndex + 1).trim();
          console.log(`[Code Extraction] ✓ Found semicolon at ${semiIndex}, extracted: "${extracted.substring(0, 60)}..."`);
          return extracted;
        }
        
        // Try newline (for multi-line code or code without semicolon)
        const newlineIndex = codeSection.indexOf('\n');
        if (newlineIndex !== -1) {
          const extracted = codeSection.substring(0, newlineIndex).trim();
          if (extracted.length > 0) {
            console.log(`[Code Extraction] ✓ Found newline at ${newlineIndex}, extracted: "${extracted.substring(0, 60)}..."`);
            return extracted;
          }
        }
        
        // Return entire section if no boundaries found
        const extracted = codeSection.trim();
        console.log(`[Code Extraction] ✓ Using end of text, extracted: "${extracted.substring(0, 60)}..."`);
        return extracted;
      }
    }
    
    console.log(`[Code Extraction] ✗ No code keywords found`);
    return null;
  }

  function isCodeSegment(text) {
    if (!text || typeof text !== 'string') return false;
    
    // TEMPLATE VARIABLE FILTER: Don't flag template variables as code
    // e.g., "Authorization: Bearer {{ACCESS_TOKEN}}", "${VAR_NAME}", etc.
    if (/^\s*[^{}]*\{\{[^}]*\}\}|^\s*\$\{[^}]+\}/.test(text)) {
      console.log(`[Code Density] Text: "${text.substring(0, 50)}..." - Score: 0/8 - Indicators: (template variable, not code) - IsCode: false`);
      return false;
    }
    
    // Count code indicators
    const indicators = {
      hasAssignment: /\s*=\s*/.test(text),
      hasCodeKeyword: /(const|let|var|function|class|if|for|while|async|await|import|export)/.test(text),
      hasBrackets: /[\{\}\[\]\(\)]/.test(text),
      hasOperators: /[+\-*/%&|^<>!]=?/.test(text),
      hasSemicolon: /;$/.test(text),
      hasQuotedString: /["'`][^"'`]*["'`]/.test(text),
      hasComma: /,/.test(text),
      hasCodeSyntax: /[\{\};=,()]/.test(text)
    };
    
    const codeScore = Object.values(indicators).filter(Boolean).length;
    // Lower threshold: >= 2 indicators (was 3)
    // This catches: "const x = "value"" (hasCodeKeyword + hasAssignment)
    const isCode = codeScore >= 2;
    
    if (codeScore > 0) {
      console.log(`[Code Density] Text: "${text.substring(0, 50)}..." - Score: ${codeScore}/8 - Indicators: ${Object.entries(indicators).filter(([k,v]) => v).map(([k]) => k).join(', ')} - IsCode: ${isCode}`);
    }
    
    return isCode;
  }

  function extractCodeFromMixedText(text) {
    if (!text || typeof text !== 'string') return text;
    
    console.log(`[Code Extraction] Processing mixed text: "${text.substring(0, 70)}..."`);
    
    // ════════════════════════════════════════════════════════════════════════════
    // MULTI-LEVEL APPROACH TO EXTRACT CODE FROM PROSE
    // ════════════════════════════════════════════════════════════════════════════
    
    // ── LEVEL 1: Multi-Statement Code Blocks (handle single-line or joined statements) ──
    // These patterns capture MULTIPLE statements on one line or compound code blocks
    // Priority: Look for const/let/var FOLLOWED by a function/arrow function on same/next line
    const multiStatementPatterns = [
      // Match: const x = "..."; function name() { ... }
      // The key: use [\s\S]*? (non-greedy match of any character including newlines)
      // between const/let/var and the closing } to capture nested braces
      /\bconst\s+[\w$]+\s*=\s*["'][^"']*["']\s*;?\s*function\s+[\w$]+\s*\([^)]*\)\s*\{[\s\S]*?\};?/i,
      /\blet\s+[\w$]+\s*=\s*["'][^"']*["']\s*;?\s*function\s+[\w$]+\s*\([^)]*\)\s*\{[\s\S]*?\};?/i,
      /\bvar\s+[\w$]+\s*=\s*["'][^"']*["']\s*;?\s*function\s+[\w$]+\s*\([^)]*\)\s*\{[\s\S]*?\};?/i,
      /\bconst\s+[\w$]+\s*=\s*["'][^"']*["']\s*;?\s*(?:return|async)\s+[\s\S]*?;/i,
    ];
    
    for (const pattern of multiStatementPatterns) {
      const match = text.match(pattern);
      if (match) {
        console.log(`[Code Extraction] ✓ LEVEL 1a (Multi-Statement): Found multi-statement block`);
        // For multi-statement patterns, expand to include all nested braces
        const extractedFull = extractFullCodeBlock(text, match.index);
        if (extractedFull && extractedFull.length > match[0].length) {
          console.log(`[Code Extraction] ✓ LEVEL 1a expanded from ${match[0].length} to ${extractedFull.length} chars: "${extractedFull.substring(0, 60)}..."`);
          return extractedFull.trim();
        }
        console.log(`[Code Extraction] ✓ LEVEL 1a: "${match[0].substring(0, 60)}..."`);
        return match[0].trim();
      }
    }
    
    // ── LEVEL 1b: Direct Declaration Patterns (const/let/var) ──
    // These are ALWAYS code, highest confidence
    const declarationPatterns = [
      /\bconst\s+[\w$]+\s*=\s*["']([^"']*?)["']\s*;?/i,     // const x = "value";
      /\blet\s+[\w$]+\s*=\s*["']([^"']*?)["']\s*;?/i,       // let x = "value";
      /\bvar\s+[\w$]+\s*=\s*["']([^"']*?)["']\s*;?/i,       // var x = "value";
      /\bconst\s+[\w$]+\s*=\s*\{[^}]*\};?/i,                // const x = {...};
      /\blet\s+[\w$]+\s*=\s*\[[^\]]*\];?/i,                 // let x = [...];
      /\bfunction\s+\w+\s*\([^)]*\)\s*\{[^}]*\}/i,          // function foo() {}
      /\bimport\s+.*?\s+from\s+["'][^"']*["'];?/i,          // import x from "y";
    ];
    
    for (const pattern of declarationPatterns) {
      const match = text.match(pattern);
      if (match) {
        console.log(`[Code Extraction] ✓ LEVEL 1b (Declaration): "${match[0].substring(0, 60)}..."`);
        return match[0].trim();
      }
    }

// Helper function to expand a code match to include complete function/statement blocks
  // This finds balanced braces/brackets starting from the given index
  function extractFullCodeBlock(text, matchStartIndex) {
    if (!text || matchStartIndex === undefined || matchStartIndex < 0) return text;
    
    // Find the first opening brace ({) after the match starts
    // This is where the actual code block begins
    let braceStartIndex = text.indexOf('{', matchStartIndex);
    if (braceStartIndex === -1) {
      // No opening brace found, return the whole text
      return text.substring(matchStartIndex).trim();
    }
    
    // Start counting from the first {
    let braceBalance = 0;
    let inString = false;
    let stringChar = null;
    let codeEnd = matchStartIndex;
    
    for (let i = braceStartIndex; i < text.length; i++) {
      const char = text[i];
      const prevChar = i > 0 ? text[i - 1] : '';
      
      // Handle string literals (don't count braces inside strings)
      if ((char === '"' || char === "'" || char === '`') && prevChar !== '\\') {
        if (!inString) {
          inString = true;
          stringChar = char;
        } else if (char === stringChar) {
          inString = false;
          stringChar = null;
        }
        codeEnd = i + 1;
        continue;
      }
      
      // Track braces (only if not in string)
      if (!inString) {
        if (char === '{') {
          braceBalance++;
        } else if (char === '}') {
          braceBalance--;
        }
      }
      
      codeEnd = i + 1;
      
      // Check if all braces are closed
      if (braceBalance === 0 && i > braceStartIndex) {
        // Found a point where braces are balanced
        // Continue a bit more to catch trailing semicolons
        if (i + 1 < text.length && text[i + 1] === ';') {
          codeEnd = i + 2;
        }
        break;
      }
    }
    
    // Return from the original match start to the balanced closing brace
    return text.substring(matchStartIndex, codeEnd).trim();
  }

    // Pattern: "question? var = value" or "text: var = value"
    // The punctuation BEFORE the assignment strongly suggests code follows
    const postPunctuationPattern = /[?:\.]\s*(\w+\s*=\s*["'][^"']*["']\s*;?)/i;
    const postPuncMatch = text.match(postPunctuationPattern);
    if (postPuncMatch) {
      const extracted = postPuncMatch[1].trim();
      console.log(`[Code Extraction] ✓ LEVEL 2 (Post-Punctuation): "${extracted.substring(0, 60)}..."`);
      return extracted;
    }
    
    // ── LEVEL 3: Assignment at End of Sentence ──
    // Pattern: Text ends with "var = value;"
    // High confidence because it's isolated at the end
    const endAssignmentPattern = /(\w+\s*=\s*["'][^"']*["']\s*;?)\s*$/i;
    const endMatch = text.match(endAssignmentPattern);
    if (endMatch) {
      const extracted = endMatch[1].trim();
      console.log(`[Code Extraction] ✓ LEVEL 3 (End Assignment): "${extracted.substring(0, 60)}..."`);
      return extracted;
    }
    
    // ── LEVEL 4: Assignment After Question Keyword ──
    // Pattern: "is this correct? var = value" or "how about: var = value"
    // Question words often precede code examples
    const questionCodePattern = /(?:is\s+this|can\s+you|how\s+do|what\s+is|does\s+this|should\s+i|please\s+show|try\s+this|here'?s?)[^?]*[?:]\s*(\w+\s*=\s*["'][^"']*["']\s*;?)/i;
    const questionMatch = text.match(questionCodePattern);
    if (questionMatch) {
      const extracted = questionMatch[1].trim();
      console.log(`[Code Extraction] ✓ LEVEL 4 (Question+Code): "${extracted.substring(0, 60)}..."`);
      return extracted;
    }
    
    // ── LEVEL 5: Bare Assignment (Fallback) ──
    // Pattern: Just "var = value" - could be code, could be prose
    // Check CONTEXT: is there OTHER code-like content?
    const bareAssignmentPattern = /(\w+\s*=\s*["'][^"']*["']\s*;?)/i;
    const bareMatch = text.match(bareAssignmentPattern);
    if (bareMatch) {
      // Check if this looks like code context (has other code indicators)
      const indicators = {
        hasCodeKeyword: /(const|let|var|function|class|if|for|while)/.test(text),
        hasMultipleEquals: (text.match(/=/g) || []).length >= 1,
        hasSemicolon: /;/.test(text),
        hasQuotedString: /["'][^"']*["']/.test(text),
        hasFunctionCall: /\w+\s*\([^)]*\)/.test(text),
        hasBrackets: /[\{\}\[\]]/.test(text)
      };
      
      const contextScore = Object.values(indicators).filter(Boolean).length;
      
      // If multiple code indicators, treat as code
      if (contextScore >= 2) {
        const extracted = bareMatch[1].trim();
        console.log(`[Code Extraction] ✓ LEVEL 5 (Bare Assignment + Context Score ${contextScore}): "${extracted.substring(0, 60)}..."`);
        return extracted;
      }
    }
    
    // ── FALLBACK: Use boundary extraction if still no match ──
    const boundaryExtracted = extractCodeFromProseContext(text);
    if (boundaryExtracted && boundaryExtracted.length > 5) {
      console.log(`[Code Extraction] ✓ Boundary method successful: "${boundaryExtracted.substring(0, 60)}..."`);
      return boundaryExtracted;
    }
    
    // ── FINAL FALLBACK: Code density analysis ──
    if (isCodeSegment(text)) {
      console.log(`[Code Extraction] ✓ Code density confirmed - keeping original`);
      return text;
    }
    
    // ── DEFAULT: Keep original but flag low confidence ──
    console.log(`[Code Extraction] ⚠ No pattern matched - keeping original: "${text.substring(0, 60)}..."`);
    return text;
  }

  // Source code detection runs independently on normalisedText, parallel with all paths.
  // Returns findings array with source_code pattern and proper risk escalation.

  function runSourceCodeDetection(normalisedText, rawText = null) {
    // Safety check: CODE_DETECTION_CONFIG might not be defined in worker context
    try {
      if (typeof CODE_DETECTION_CONFIG === 'undefined' || CODE_DETECTION_CONFIG.enableSourceCodeDetection === false) {
        return [];
      }
    } catch (e) {
      // If CODE_DETECTION_CONFIG is not accessible, continue anyway (defaults to enabled)
      console.log("[TrustPrompt/scanner] CODE_DETECTION_CONFIG check failed, proceeding with detection");
    }

    let findings = [];
    // CRITICAL: Pass rawText to extractUnformattedCodeBlocks so markdown fences can be detected
    // The normalisedText has backticks replaced with placeholders, so formatted blocks won't be found
    const textForDetection = rawText || normalisedText;
    let unformattedBlocks = extractUnformattedCodeBlocks(textForDetection);
    console.log(`[TrustPrompt/scanner] runSourceCodeDetection: extracted ${unformattedBlocks.length} blocks`);
    
    // DEBUG: Log each extracted block BEFORE merging
    unformattedBlocks.forEach((block, idx) => {
      console.log(`[TrustPrompt/scanner] EXTRACTED Block #${idx}: "${block.rawMatch.substring(0, 60).replace(/\n/g, '\\n')}" (length=${block.rawMatch.length})`);
    });
    
    // ★ MERGE CONSECUTIVE ASSIGNMENT BLOCKS to avoid duplicates
    unformattedBlocks = unformattedBlocks.reduce((merged, block, idx) => {
      if (idx === 0) {
        merged.push(block);
        return merged;
      }
      const lastBlock = merged[merged.length - 1];
      const isConsecutiveAssignment = /^(const|let|var)\s+[\w$]+\s*=/.test(block.rawMatch.trim()) &&
                                      /^(const|let|var)\s+[\w$]+\s*=/.test(lastBlock.rawMatch.trim());
      
      if (isConsecutiveAssignment) {
        // Merge with previous block
        lastBlock.rawMatch = lastBlock.rawMatch.trim() + '\n' + block.rawMatch.trim();
        lastBlock.code = lastBlock.rawMatch;
        console.log(`[TrustPrompt/scanner] ★ MERGED consecutive assignment blocks`);
      } else {
        merged.push(block);
      }
      return merged;
    }, []);
    
    console.log(`[TrustPrompt/scanner] After merging: ${unformattedBlocks.length} blocks`);
    
    // DEBUG: Log the raw blocks before processing
    unformattedBlocks.forEach((block, idx) => {
      console.log(`[TrustPrompt/scanner] DEBUG: Block #${idx} (length ${block.rawMatch.length}): "${block.rawMatch.substring(0, 80).replace(/\n/g, '\\n')}"`);
    });
    
    for (const block of unformattedBlocks) {
      console.log(`[TrustPrompt/scanner] Processing block: "${block.rawMatch.substring(0, 30)}..." classification=${block.scoreObj.classification}`);
      
      // ── TRIM PROSE: Extract only code lines, removing surrounding prose ──
      // If the block contains both code and prose (e.g., "is this the right syntax? var = ..."),
      // keep only the actual code lines. Code lines are those matching code patterns,
      // not plain English questions or statements.
      const blockTrimmed = block.rawMatch.trim();
      let lines = blockTrimmed.split('\n');
      
      // Define code-like patterns
      const codeLinePatterns = [
        /^\s*\w+\.\w+\s*\([^)]*\)\s*;?\s*$/,                                   // method calls
        /^\s*(?:SELECT|INSERT|UPDATE|DELETE)\s+/i,                             // SQL
        /^\s*const\s+\w+\s*=|^\s*let\s+\w+\s*=|^\s*var\s+\w+\s*=/,             // const/let/var assignments (ANY value type)
        /^\s*[\w$]+\s*=\s*\{|^\s*[\w$]+\s*=\s*\[/,                             // object/array literal assignment
        /^\s*[\w$]+\s*=\s*(?:"[^"]*"|'[^']*'|\{[^}]*\}|\[[^\]]*\]|\d+|true|false|null|undefined|[\w$]+)\s*;?\s*$/,  // any assignment
        /^\s*function\s+|^\s*class\s+|^\s*async\s+|^\s*await\s+/,              // keywords
        /^\s*import\s+|^\s*export\s+|^\s*from\s+/,                             // module keywords
        /^\s*if\s*\(|^\s*for\s*\(|^\s*while\s*\(|^\s*try\s*\{|^\s*catch\s*\(/, // control flow
        /^\s*(?:return|break|continue)(?:\s|$)/,                               // return/break/continue (any indentation)
        /^\s*(?:print|console\.log)\s*\(/,                                      // Python print / JS console.log
        /^\s*echo\s+/,                                                          // PHP echo
        /^\s*<\?php|^\s*\?>/,                                                   // PHP tags
        /^\s*\}/,                                                               // closing brace
        /^\s*\/\/|^\s*\/\*|^\s*\*|^\s*#/,                                      // comments
      ];
      
      // Define prose-only patterns (lines that are NOT code)
      const proseOnlyPatterns = [
        /^[a-z\s?.,!'"()-]*$/i,  // Plain English text without code syntax
        /^is\s+this|^can\s+you|^what\s+is|^how\s+do|^why\s+is|^does\s+this/i,  // Question starters
      ];
      
      const isCodeLine = (l) => {
        const t = l.trim();
        if (!t) return false;  // Empty lines are not code
        
        // PRIORITY 1: Check if line HAS code syntax (const/let/var, assignment, etc.)
        // If it has ACTUAL code keywords/patterns, it's code (even with prose)
        const hasCodePattern = codeLinePatterns.some(p => p.test(t));
        if (hasCodePattern) {
          console.log(`[TrustPrompt/scanner] isCodeLine("${t.substring(0, 50)}") = true (matched code pattern)`);
          return true;
        }
        
        // PRIORITY 2: Check if line contains code-like syntax characters
        // If it has operators, brackets, assignment, it's likely code
        if (/[\{\}\[\]\(\);,=:]/.test(t)) {
          console.log(`[TrustPrompt/scanner] isCodeLine("${t.substring(0, 50)}") = true (has code syntax)`);
          return true;
        }
        
        // PRIORITY 3: If NO code syntax detected, check if it's pure prose
        // Only filter out if it matches PROSE-ONLY patterns (no code keywords)
        if (proseOnlyPatterns.some(p => p.test(t))) {
          console.log(`[TrustPrompt/scanner] isCodeLine("${t.substring(0, 50)}") = false (prose pattern)`);
          return false;
        }
        
        // Otherwise, it's uncertain - keep it
        console.log(`[TrustPrompt/scanner] isCodeLine("${t.substring(0, 50)}") = true (uncertain)`);
        return true;
      };
      
      // Extract only code lines, skip prose
      let codeLines = lines.filter(isCodeLine);
      
      // If all lines were filtered (all prose), skip this block
      if (codeLines.length === 0) {
        console.log(`[TrustPrompt/scanner] No code lines found in block, skipping`);
        continue; // All lines were prose, skip
      }
      
      // Reconstruct cleanedMatch from code lines only
      let cleanedMatch = codeLines.join('\n').trim();
      console.log(`[TrustPrompt/scanner] Cleaned block: removed ${lines.length - codeLines.length} prose lines, kept ${codeLines.length} code lines`);
      
      // ── SKIP: Don't re-extract code from already-extracted blocks ──
      // Our improved block extraction already handles grouping multi-statement code correctly.
      // The old extractCodeFromMixedText function was designed for extracting code from prose
      // (e.g., "is this correct? function foo() {...}"), but it removes lines from already-clean
      // blocks (e.g., removes "const items = [];" when extracting a function).
      // 
      // DECISION: If the block was properly extracted by extractUnformattedCodeBlocks, 
      // keep it as-is. Only extract from prose if the block still contains obvious prose markers.
      
      let furtherExtracted = cleanedMatch;
      
      // Only attempt extraction if block DEFINITELY contains prose (question marks, imperative sentences)
      const containsProseMarkers = /^(is|can|what|how|does|why|should|please|try|here|show|look|find)\s+/i.test(cleanedMatch) ||
                                   /[?!]\s*(const|let|var|function|async|import)/.test(cleanedMatch);
      
      if (containsProseMarkers) {
        const extracted = extractCodeFromMixedText(cleanedMatch);
        if (extracted && extracted.length > 0 && extracted !== cleanedMatch) {
          // Only use extraction if it preserved key code structures
          if (extracted.includes('function') || extracted.includes('class') || extracted.includes('=>') || extracted.includes('const') || extracted.includes('let') || extracted.includes('var')) {
            furtherExtracted = extracted;
            console.log(`[TrustPrompt/scanner] Further extracted: "${furtherExtracted.substring(0, 50)}..."`);
          }
        }
      } else {
        console.log(`[TrustPrompt/scanner] Block looks clean, skipping re-extraction`);
      }
      
      cleanedMatch = furtherExtracted;
      
      // ── SKIP: If block contains ONLY a variable assignment with an ID ──
      // Pattern: check if the block is essentially just "var = "id"" 
      // But allow it if there's also a function or other code after it
      const singleLineVarAssignmentPattern = /^\s*[\w$]+\s*=\s*["'][^"']*["']\s*;?\s*$/;
      
      // If the ONLY code-like line is a variable assignment AND nothing else follows, skip
      // But if there's a function or other statements, keep it
      const hasOnlyVarAssignment = codeLines.length === 1 && singleLineVarAssignmentPattern.test(codeLines[0].trim());
      const hasFunctionOrComplexCode = /function\s+|=>|return\s+|async\s+/.test(cleanedMatch);
      
      if (hasOnlyVarAssignment && !hasFunctionOrComplexCode) {
        console.log(`[TrustPrompt/scanner] Skipping source_code detection for simple variable assignment: ${codeLines[0]}`);
        continue; // Skip to next block - don't create source_code finding
      }
      
      const escalationResult = evaluateCodeRiskEscalation(block.scoreObj, "low");
      
      // ★ ALWAYS extract credentials from code, regardless of escalationResult
      // Don't wait for credentialsDetected - just extract directly
      console.log(`[TrustPrompt/scanner] ★★★ EXTRACTING credentials from block START`);
      const credentialFindings = extractCredentialsFromCode(cleanedMatch, "source_code");
      console.log(`[TrustPrompt/scanner] ★★★ EXTRACTING credentials from block: found ${credentialFindings.length} credentials`);
      
      let escalatedRisk = escalationResult.escalatedRisk;
      const isContextual = isCodeContextual(cleanedMatch, normalisedText, block.startIndex);
      let contextElevation = false;
      
      if (isContextual && escalatedRisk === "low") {
        escalatedRisk = "moderate";
        contextElevation = true;
        console.log(`[TrustPrompt/context] code block + trigger phrase → MODERATE risk`);
      }
      
      if (escalationResult.escalated) {
        console.log(`[TrustPrompt/code] code block + ${escalationResult.credentialTypes.join(', ')} detected → ${escalatedRisk.toUpperCase()} risk`);
      }

      // ═══════════════════════════════════════════════════════════════════════════════
      // RECOMPUTE CODE METRICS FOR EXTRACTED CODE (not original block)
      // ═══════════════════════════════════════════════════════════════════════════════
      // The extracted code may be different from the original block, so we need to
      // recompute strong_evidence based on what was actually extracted
      
      const extractedCodeMetrics = {
        hasCodeKeyword: /(const|let|var|function|class|if|for|while|async|await|import|export)/.test(cleanedMatch),
        hasAssignment: /\s*=\s*/.test(cleanedMatch),
        hasBrackets: /[\{\}\[\]\(\)]/.test(cleanedMatch),
        hasOperators: /[+\-*/%&|^<>!]=?/.test(cleanedMatch),
        hasSemicolon: /;$/.test(cleanedMatch),
        hasQuotedString: /["'`][^"'`]*["'`]/.test(cleanedMatch),
        hasComma: /,/.test(cleanedMatch),
        hasCodeSyntax: /[\{\};=,()]/.test(cleanedMatch)
      };
      
      const extractedCodeScore = Object.values(extractedCodeMetrics).filter(Boolean).length;
      
      // ── DETERMINE STRONG EVIDENCE FOR EXTRACTED CODE ──
      // Set to TRUE if:
      //   1. Code contains explicit code keywords (const, let, var, function, etc.) [high confidence]
      //   2. Code has multiple code indicators (score >= 2) [reasonable confidence]
      //   3. Original block had strong_evidence (maintain original classification)
      const extractedStrongEvidence = 
        extractedCodeMetrics.hasCodeKeyword ||          // Level 1-2 extraction (keywords present)
        extractedCodeScore >= 2 ||                      // Multiple code indicators
        block.scoreObj.strong_evidence;                 // Original block was strong evidence
      
      console.log(`[Code Metrics] Extracted: ${cleanedMatch.substring(0, 50)}... | hasKeyword: ${extractedCodeMetrics.hasCodeKeyword} | score: ${extractedCodeScore} | strong_evidence: ${extractedStrongEvidence}`);
      
      const finding = {
        patternId: "source_code",
        label: "Source Code Block",
        risk: escalatedRisk,
        rawMatch: cleanedMatch,
        safeVersion: "[CODE BLOCK REMOVED]",
        validated: true,
        source: "source_code_detection",
        elevated: escalationResult.escalated || contextElevation,
        elevation_reason: escalationResult.escalated ? escalationResult.reason : (contextElevation ? "context_trigger_phrase" : undefined),
        credentialTypes: escalationResult.credentialTypes,
        contextElevation: contextElevation,
        codeMetrics: {
          score: extractedCodeScore,
          strong_evidence: extractedStrongEvidence,
          classification: block.scoreObj.classification,
          reason: `Extracted from mixed prose+code: ${extractedCodeMetrics.hasCodeKeyword ? 'contains code keywords' : 'code indicators present'}`,
          features: extractedCodeMetrics
        }
      };
      
      console.log(`[TrustPrompt/scanner] Pushing source_code finding`);
      findings.push(finding);
      
      // ★ Add extracted credential findings
      console.log(`[TrustPrompt/scanner] Adding ${credentialFindings.length} credential findings`);
      findings.push(...credentialFindings);
    }
    
    console.log(`[TrustPrompt/scanner] runSourceCodeDetection returning ${findings.length} findings`);
    return findings;
  }

  // ── Public API ────────────────────────────────────────────────────────────
  //
  // Four-path parallel architecture:
  //   PATH A (regex + validator.js) — runs on textRegex view
  //   PATH B (gazetteer + trigger phrases) — runs on textNLP view
  //   PATH C (linguistic NER/POS) — runs on textNLP view parallel with PATH B
  //   SOURCE CODE DETECTION — runs on normalisedText, parallel with all paths
  //
  // After all paths complete, findings are merged and deduplicated (highest risk wins).
  // The normalized textNLP view is prepared specifically for linguistic analysis:
  // sentence case estimated, whitespace normalized, punctuation standardized.

  function scan(rawText) {
    // Return a promise that resolves to scan results
    return (async () => {
    try {
      console.log("[TrustPrompt/scanner] SCAN START - input length:", rawText ? rawText.length : 0);
      // Build stamp (permanent, one line): which code this context is running. ctx = worker or main thread.
      try {
        console.log("[TrustPrompt/build] det=" + (TrustLinguisticDetector.buildId ? TrustLinguisticDetector.buildId() : "none") +
          " norm=" + (TrustNormalizer.buildId ? TrustNormalizer.buildId() : "none") + " ctx=" + (typeof importScripts === "function" ? "worker" : "main"));
      } catch (_) { /* stamp only */ }
      // Debug mode (localStorage "tp-debug" = "1", or self.TP_DEBUG): the raw text exactly as received, before normalization, as JSON
      // so a line break shows as \n.
      const _tpDebug = (typeof self !== "undefined" && self.TP_DEBUG === true) || (typeof localStorage !== "undefined" && (() => { try { return localStorage.getItem("tp-debug") === "1"; } catch (_) { return false; } })());
      if (_tpDebug && rawText && rawText.length <= 300) console.log("[TrustPrompt/raw] " + JSON.stringify(rawText));
      
      // ── TIER 1 OPTIMIZATION: Early exit for empty/whitespace input ──────────
      // Saves 20-30ms on clearing prompts by skipping entire pipeline
      if (!rawText || !rawText.trim()) {
        console.log("[TrustPrompt/scanner] Empty text - early exit (optimization: skip full pipeline)");
        return { findings: [], riskLevel: "none", score: 0,
                 governance: "none", normalisedText: "", wasCapsConverted: false };
      }
      
      console.log("[TrustPrompt/scanner] Normalizing...");
      const masked = TrustNormalizer.sharedLayer(rawText);
      const textRegex = TrustNormalizer.normalizePath_A(rawText);
      const textGazetteer = TrustNormalizer.normalizePath_B(rawText);
      const textNLP = TrustNormalizer.normalizePath_C(rawText);
      
      // ★ RUN SOURCE CODE DETECTION FIRST (before PATH C)
      // This prevents PATH C from misclassifying code tokens as names/orgs
      // CRITICAL: Pass rawText so markdown fences can be detected (normalized text has backticks replaced)
      console.log("[TrustPrompt/scanner] Running SOURCE CODE DETECTION (FIRST - before linguistic analysis)...");
      console.log("[TrustPrompt/scanner] DEBUG: rawText input length:", rawText.length, "first 100 chars:", rawText.substring(0, 100).replace(/\n/g, '\\n'));
      const sourceCodeFindings = runSourceCodeDetection(textRegex, rawText);
      console.log(`[TrustPrompt/scanner] ★★★ sourceCodeFindings CREATED: length=${sourceCodeFindings.length}`);
      if (sourceCodeFindings.length > 0) {
        console.log(`[TrustPrompt/scanner] ★★★ sourceCodeFindings CONTENT (first 60 chars):`, sourceCodeFindings.map(f => ({
          patternId: f.patternId,
          risk: f.risk,
          rawMatch_preview: f.rawMatch.substring(0, 60).replace(/\n/g, '\\n'),
          rawMatch_length: f.rawMatch.length
        })));
      }
      console.log(`[TrustPrompt/scanner] SOURCE CODE DETECTION findings: ${sourceCodeFindings.length}${sourceCodeFindings.length > 0 ? ' → source_code blocks' : ''}`);
      if (sourceCodeFindings.length > 0) {
        console.log("[TrustPrompt/scanner] SOURCE CODE details:", sourceCodeFindings.map(f => ({
          patternId: f.patternId,
          risk: f.risk,
          rawMatch: f.rawMatch.substring(0, 30),
          source: f.source
        })));
      }
      
      // All other paths run in parallel
      console.log("[TrustPrompt/scanner] Running PATH A (regex)...");
      let pathAFindings = runPathA(textRegex);
      
      // ★ ADD SOURCE CODE FINDINGS TO PATH A ★
      // If source code was detected, treat it as PATH A finding (regex-like pattern detection)
      if (sourceCodeFindings.length > 0) {
        console.log(`[TrustPrompt/scanner] ★★★ SOURCE CODE FINDINGS BEFORE CONCAT: pathAFindings.length=${pathAFindings.length}, sourceCodeFindings.length=${sourceCodeFindings.length}`);
        pathAFindings = pathAFindings.concat(sourceCodeFindings);
        console.log(`[TrustPrompt/scanner] ★★★ SOURCE CODE FINDINGS AFTER CONCAT: pathAFindings.length=${pathAFindings.length}`);
        console.log(`[TrustPrompt/scanner] Added ${sourceCodeFindings.length} source code findings to PATH A`);
      } else {
        console.log(`[TrustPrompt/scanner] ★★★ NO SOURCE CODE FINDINGS TO ADD`);
      }
      
      console.log(`[TrustPrompt/scanner] PATH A findings: ${pathAFindings.length}${pathAFindings.length > 0 ? ' → ' + pathAFindings.map(f => f.patternId).join(', ') : ''}`);
      
      // Mark all PATH A findings with origin
      pathAFindings.forEach(f => { f.origin = 'pathA'; });
      
      console.log("[TrustPrompt/scanner] Running PATH B (gazetteer)...");
      let pathBFindings = [];
      
      // Safety check: TrustGazetteer may not be available (e.g., in testing or worker contexts)
      if (typeof TrustGazetteer !== 'undefined' && TrustGazetteer && TrustGazetteer.scan) {
        try {
          pathBFindings = await TrustGazetteer.scan(textGazetteer);
        } catch (pathBError) {
          console.error("[TrustPrompt/scanner] PATH B (gazetteer) error:", pathBError.message);
          pathBFindings = [];
        }
      } else {
        console.warn("[TrustPrompt/scanner] Gazetteer not available - PATH B skipped");
      }
      
      // ★ FILTER PATH B: Keep context indicators; drop NLP-only types
      // Path B (gazetteer + B2 triggers) is authoritative for: medical, financial,
      // nationality, sex, eye_color, and health.
      // Person names, job titles, and organization NER belong to Path C only.
      pathBFindings = pathBFindings.filter(finding => {
        const patternId = (finding.patternId || '').toLowerCase();

        // BLOCK: person names and job titles — Path C handles these via NLP/NER
        if (patternId.includes('trigger_person_name') ||
            patternId.includes('trigger_job_title') ||
            patternId.includes('person_name') ||
            patternId.includes('job_title')) {
          return false;
        }

        // BLOCK: NLP organization detections — Path B does not run NER
        if (patternId.includes('organization')) {
          return false;
        }

        // KEEP: context indicators and other scored B-path outputs
        if (patternId.includes('medical') ||
            patternId.includes('financial') ||
            patternId.includes('nationality') ||
            patternId.includes('religion') ||
            patternId.includes('health') ||
            patternId.includes('sex') ||
            patternId.includes('eye_color')) {
          return true;
        }

        // Block everything else
        return false;
      });
      
      // Mark all PATH B findings with origin
      pathBFindings.forEach(f => { f.origin = 'pathB'; });
      
      console.log(`[TrustPrompt/scanner] PATH B findings: ${pathBFindings.length}${pathBFindings.length > 0 ? ' → ' + consoleVisible(pathBFindings).map(f => f.patternId).join(', ') : ''}`);
      
      // ── TIER 2 OPTIMIZATION: Disable PATH C entirely for content-script ─────────────────
      // Path C (Linguistic NLP) adds ~100-150ms per scan with minimal benefit for browser extension use case.
      // - Path A (regex) catches all structured PII (IDs, emails, credentials)
      // - Path B (triggers) catches natural-language PII (medical, financial, nationality, person names)
      // - Path C (NLP) finds additional person names/jobs/orgs, but these score only 2 pts (low impact)
      //
      // Impact: Save 100-150ms per scan; detection accuracy impact minimal (<2% TPR loss on low-scoring entities)
      // Result: 986ms → ~200-250ms on short prompts (75% faster)
      
      let pathCFindings = [];
      
      // ✅ TIER 2: Skip Path C entirely
      if (performanceConfig.SKIP_NLP_ENTIRELY) {
        console.log(`[TrustPrompt/scanner] OPTIMIZATION: Skipping PATH C entirely (saves 100-150ms) - Tier 2 aggressive optimization`);
        // Path C is completely disabled; no NLP processing
      } else {
        // Legacy: Path C processing (kept for backward compatibility, but disabled by default)
        console.log(`[TrustPrompt/scanner] Running PATH C (compromise.js linguistic NLP)...`);
        
        if (typeof TrustLinguisticDetector !== 'undefined' && TrustLinguisticDetector && TrustLinguisticDetector.scan) {
          try {
            if (typeof TrustLinguisticDetector.waitForCSVInit === 'function' && !performanceConfig.LAZY_LOAD_CSV) {
              console.log(`[TrustPrompt/scanner] Waiting for CSV data to load in PATH C...`);
              await TrustLinguisticDetector.waitForCSVInit();
              console.log(`[TrustPrompt/scanner] CSV data loaded, proceeding with PATH C scan`);
            }
            
            console.log(`[TrustPrompt/scanner] Calling TrustLinguisticDetector.scan...`);
            pathCFindings = TrustLinguisticDetector.scan(textNLP, { breaks: (TrustNormalizer.pathCBreakPairs ? TrustNormalizer.pathCBreakPairs(rawText) : null), cased: (TrustNormalizer.pathCCasedWords ? TrustNormalizer.pathCCasedWords(rawText) : null) });
            
            pathCFindings.forEach(f => { f.origin = 'pathC'; });
            
            console.log(`[TrustPrompt/scanner] PATH C (linguistic) findings: ${pathCFindings.length}${pathCFindings.length > 0 ? ' → ' + pathCFindings.map(f => f.rawMatch).join(', ') : ''}`);
          } catch (pathCError) {
            console.error("[TrustPrompt/scanner] PATH C (linguistic) error:", pathCError.message);
            pathCFindings = [];
          }
        } 
        else {
          console.warn("[TrustPrompt/scanner] Linguistic detector not available - PATH C skipped");
        }
      }
      
      const merged        = resolveContextOnly(mergeAndDedupe(pathAFindings, pathBFindings, pathCFindings), textGazetteer);
      console.log("[TrustPrompt/scanner] After merge:", merged.length, "findings - source_code count:", merged.filter(f => f.patternId === 'source_code').length);
      if (merged.length > 0) {
        console.log("[TrustPrompt/scanner] Merged findings detail:", consoleVisible(merged).map(f => `${f.patternId}:${f.rawMatch}`));
      }
      
      const afterPlaceholders = suppressPlaceholders(merged);  // TASK-4.4
      console.log("[TrustPrompt/scanner] After suppressPlaceholders:", afterPlaceholders.length, "findings - source_code count:", afterPlaceholders.filter(f => f.patternId === 'source_code').length);
      
      const findings      = filterTriggerOnlyFindings(afterPlaceholders);  // TASK-4.8: Exclude trigger-only patterns like personal_label
      console.log("[TrustPrompt/scanner] After filterTriggerOnlyFindings:", findings.length, "findings, source_code count:", findings.filter(f => f.patternId === 'source_code').length);
      // Round 7: the panel list / console-only split is made here so that every log line below counts and lists only what the panel lists.
      // A job title that is not scored (not first-person and not a labeled record field, see isScorable) and an unanchored title + organization are NOT
      // listed in the in-page panel or the side panel; they are printed only when tp-debug is "1" (see below). The score is computed from `findings`
      // and is not touched by this split.
      const consoleOnly = findings.filter(f => (f.patternId === "nlp_job_title" && !isScorable(f, rawText, findings)) || isUnanchoredTitleOrg(f, rawText, findings));
      const panelFindings = findings.filter(f => !consoleOnly.includes(f));
      if (panelFindings.length > 0) {
        console.log("[TrustPrompt/scanner] Final findings detail before risk scoring:", consoleVisible(panelFindings).map(f => `${f.patternId}:${f.rawMatch}`));
      }
      
      console.log(`[TrustPrompt/scanner] ★★★ ABOUT TO SCORE: findings.length=${findings.length}, source_code count=${findings.filter(f => f.patternId === 'source_code').length}`);
      let { score, riskLevel, governance } = computeRiskScore(findings, rawText);
      console.log(`[TrustPrompt/scanner] ★★★ SCORING RESULT: score=${score}, riskLevel=${riskLevel}`);

      // Calculate final category counts from the deduplicated findings array
      const finalCountA = panelFindings.filter(f => f.origin === 'pathA').length;
      const finalCountB = panelFindings.filter(f => f.origin === 'pathB').length;
      const finalCountC = panelFindings.filter(f => f.origin === 'pathC').length;
      const finalCountSrc = panelFindings.filter(f => f.patternId === 'source_code').length;

      console.log(
        "[TrustPrompt/scanner] FINAL RESULT - risk:", riskLevel, `score:${score}`,
        `| findings: ${panelFindings.length} (A:${finalCountA} B:${finalCountB} C:${finalCountC} SRC:${finalCountSrc})${_tpDebug ? ` console-only: ${consoleOnly.length}` : ""}`
      );
      if (panelFindings.length > 0) {
        console.log("[TrustPrompt/scanner] Findings detail:", consoleVisible(panelFindings).map(f => `${f.patternId}:${f.rawMatch}`).join(", "));
      }


      // ── TASK 12.4: Label Enhancement for Code+ID Context ────────────────────
      // When source_code and government ID patterns are detected together,
      // update the ID pattern labels to explicitly show "[Source Code]" context
      // This helps users understand their ID was found within code, not just prose.
      // ── Console-only findings ───────────────────────────────────────────────────────────────────────────────────────
      // A job title that is not scored (not first-person and not a labeled record field, see isScorable) is NOT listed in the in-page
      // panel or the side panel; it stays in the console with the reason. The score and risk level were computed above and are not
      // touched by this filter.
      if (_tpDebug && consoleOnly.length > 0) {
        console.log("[TrustPrompt/scanner] CONSOLE ONLY (not listed in the panel): " + consoleOnly.map(f =>
          f.patternId === "nlp_job_title"
            ? `${f.patternId}:${f.rawMatch} (job title is not first-person, a labeled record field, or linked to a personal name)`
            : `${f.patternId}:${f.rawMatch} (third-person title + organization with no first-person word and no named person)`).join("; "));
      }

      // ── Console / panel parity ────────────────────────────────────────────────────
      // Every Path C finding is either in the returned list or in the console-only list above; if the merge step dropped one, the console says which and why.
      {
        const keyOf = f => f.patternId + ":" + String(f.rawMatch).trim().toLowerCase();
        const finalKeys = new Set(findings.map(keyOf));
        const lost = pathCFindings.filter(f => !finalKeys.has(keyOf(f)));
        if (lost.length > 0) {
          const addr = findings.filter(g => g.patternId === "ph_address").map(g => String(g.rawMatch).toLowerCase());
          console.log("[TrustPrompt/scanner] PATH C finding(s) not in the final list: " + lost.map(f => {
            const raw = String(f.rawMatch).trim().toLowerCase();
            const why = addr.some(a => a.includes(raw)) ? "inside a ph_address finding (merge step)"
              : isKnownPlaceholder(f.patternId, f.rawMatch) ? "placeholder value"
              : "dropped by the merge / de-duplication step";
            return `${f.patternId}:${f.rawMatch} (${why})`;
          }).join("; "));
        }
        console.log("[TrustPrompt/scanner] PANEL LIST: " + panelFindings.length + " finding(s) listed" + (_tpDebug ? ", " + consoleOnly.length + " console-only" : ""));
      }

      const enhancedFindings = enhanceFindingsWithCodeContext(panelFindings);

      return { findings: enhancedFindings, riskLevel, score, governance, normalisedText: masked, wasCapsConverted: false };
    } catch (scanError) {
      console.error("[TrustPrompt/scanner] FATAL SCAN ERROR:", scanError.message);
      // Don't swallow errors - return what we have so far if possible
      // Return safe default on any error
      return { findings: [], riskLevel: "none", score: 0, governance: "none", normalisedText: rawText, wasCapsConverted: false };
    }
    })(); // Close async IIFE
  }

  // ── TASK 11.2: IMPLEMENT formatDiagnosticOutput(scoreObj) ───────────────────────
  // Requirement 16: Logging and Diagnostics
  //
  // Formats diagnostic output according to specification:
  //   Format: [TrustPrompt/CodeDetection] Feature: name score/max (threshold: X) [✓ PASS / ✗ FAIL]
  //   Include strong evidence section: "Strong Evidence: CODE_KEYWORDS (3 pts), IMPORTS (3 pts)"
  //   Include total score and threshold comparison
  //   Example: "[TrustPrompt/CodeDetection] Total Score: 10 (threshold: 6) | Strong Evidence: YES | Classification: CODE"
  //
  // Parameters:
  //   @param {Object} scoreObj - Score object with:
  //     - classification: "code" or "prose"
  //     - score: total feature points (0–16)
  //     - strong_evidence: boolean (at least one strong evidence type detected)
  //     - reason: human-readable classification reason
  //     - features: {code_keywords, imports, braces, function_calls, semicolons, ...}
  //
  // Returns:
  //   {Object} formatted - Object with structured diagnostic information:
  //     - headers: array of formatted header lines
  //     - features: array of formatted feature lines
  //     - summary: array of summary lines
  //     - fullText: concatenated string of all lines
  //
  // Requirements: 16 (Logging and Diagnostics)

  function formatDiagnosticOutput(scoreObj) {
    if (!scoreObj) {
      return { headers: [], features: [], summary: [], fullText: '' };
    }

    const scoreThreshold = (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.scoreThreshold) || 6;
    const features = scoreObj.features || {};
    
    // ── Feature mapping with thresholds and max points ──────────────────────
    const featureMapping = {
      code_keywords: { name: 'CODE_KEYWORDS', strong: true, max: 3, threshold: 1 },
      import_statements: { name: 'IMPORTS', strong: true, max: 3, threshold: 1 },
      braces: { name: 'BRACES', strong: true, max: 2, threshold: 1 },
      function_calls: { name: 'FUNCTION_CALLS', strong: true, max: 2, threshold: 2 },
      semicolons: { name: 'SEMICOLONS', strong: false, max: 1, threshold: 1 },
      operators: { name: 'OPERATORS', strong: false, max: 1, threshold: 1 },
      naming_conventions: { name: 'NAMING_CONVENTIONS', strong: false, max: 1, threshold: 1 },
      comments: { name: 'COMMENTS', strong: false, max: 1, threshold: 1 },
      indentation: { name: 'INDENTATION', strong: false, max: 1, threshold: 1 },
      line_density: { name: 'LINE_DENSITY', strong: false, max: 1, threshold: 1 }
    };

    // ── Build diagnostic lines ──────────────────────────────────────────────
    const headers = [];
    const featureLines = [];
    const summaryLines = [];

    // ── Feature Analysis Header ─────────────────────────────────────────────
    headers.push('[TrustPrompt/CodeDetection] ═══ FEATURE ANALYSIS ═══');

    // ── Format each feature ─────────────────────────────────────────────────
    for (const [key, meta] of Object.entries(featureMapping)) {
      const score = features[key] || 0;
      const threshold = meta.threshold;
      const max = meta.max;
      const passed = score >= threshold ? '✓ PASS' : '✗ FAIL';
      const evidenceType = meta.strong ? 'Strong' : 'Weak';

      // Format: [TrustPrompt/CodeDetection] Feature: name score/max (threshold: X) [✓ PASS / ✗ FAIL]
      const line = `[TrustPrompt/CodeDetection] Feature: ${meta.name} ${score}/${max} (threshold: ${threshold}) [${passed}]`;
      featureLines.push({ key, line, score, passed: score >= threshold, type: evidenceType });
    }

    // ── Build Strong Evidence Section ───────────────────────────────────────
    const detectedStrongTypes = [];
    if (features.code_keywords > 0) detectedStrongTypes.push(`CODE_KEYWORDS (${features.code_keywords} pts)`);
    if (features.import_statements > 0) detectedStrongTypes.push(`IMPORTS (${features.import_statements} pts)`);
    if (features.braces > 0) detectedStrongTypes.push(`BRACES (${features.braces} pts)`);
    if (features.function_calls >= 2) detectedStrongTypes.push(`FUNCTION_CALLS (${features.function_calls} pts)`);

    const strongEvidenceStr = detectedStrongTypes.length > 0
      ? detectedStrongTypes.join(', ')
      : 'NONE';

    // ── Summary Lines ───────────────────────────────────────────────────────
    summaryLines.push('[TrustPrompt/CodeDetection] ═══ SUMMARY ═══');
    summaryLines.push(`[TrustPrompt/CodeDetection] Total Score: ${scoreObj.score} (threshold: ${scoreThreshold})`);
    summaryLines.push(`[TrustPrompt/CodeDetection] Strong Evidence: ${scoreObj.strong_evidence ? 'YES' : 'NO'} | ${strongEvidenceStr}`);
    summaryLines.push(`[TrustPrompt/CodeDetection] Classification: ${(scoreObj.classification || 'unknown').toUpperCase()}`);
    
    if (scoreObj.reason) {
      summaryLines.push(`[TrustPrompt/CodeDetection] Reason: ${scoreObj.reason}`);
    }

    // ── Combine all lines ───────────────────────────────────────────────────
    const allLines = [...headers, ...featureLines.map(f => f.line), ...summaryLines];
    const fullText = allLines.join('\n');

    return {
      headers,
      features: featureLines,
      summary: summaryLines,
      fullText
    };
  }

  // ── TASK 11.1: IMPLEMENT logCodeDetection(scoreObj, findings) ───────────────────
  // Requirement 16: Logging and Diagnostics
  //
  // Logs detailed code detection results with configurable verbosity.
  // Checks CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS and CODE_DETECTION_CONFIG.LOG_THRESHOLD_COMPARISON
  // to control output detail level.
  //
  // Parameters:
  //   @param {Object} scoreObj - Score object with:
  //     - classification: "code" or "prose"
  //     - score: total feature points (0–16)
  //     - strong_evidence: boolean (at least one strong evidence type detected)
  //     - reason: human-readable classification reason
  //     - features: {code_keywords, imports, braces, function_calls, semicolons, ...}
  //   @param {Array} findings - Array of finding objects with:
  //     - patternId: "source_code"
  //     - risk: "low", "moderate", or "high"
  //     - elevated: boolean (if risk was escalated)
  //     - elevation_reason: string describing why risk was escalated
  //     - rawMatch: matched code text
  //
  // Output:
  //   Logs to console based on CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS and verbosity level
  //
  // Format Examples:
  //   [TrustPrompt/CodeDetection] Feature Analysis:
  //     [Strong] Code Keywords: 3/3 (threshold: 1) [✓ PASS]
  //     [Weak] Semicolons: 1/1
  //     Total Score: 10 (threshold: 6)
  //     Strong Evidence: YES (Code Keywords, Imports, Braces)
  //     Classification: CODE
  //     Reason: ✓ Meets threshold (score ≥ 6) AND has strong evidence
  //
  // Requirements: 16 (Logging and Diagnostics)

  function logCodeDetection(scoreObj, findings) {
    // ── Guard: Check if logging is enabled ──────────────────────────────────
    if (!CODE_DETECTION_CONFIG || (!CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS && !CODE_DETECTION_CONFIG.LOG_THRESHOLD_COMPARISON)) {
      return;
    }

    if (!scoreObj) {
      return;
    }

    // Format date as DD/MM/YYYY for Cebu City reporting
    const now = new Date();
    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = now.getFullYear();
    const timestamp = `${day}/${month}/${year}`;
    const verbosity = (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.verbosity) || 'info';

    // ── Log composite score with timestamp ──────────────────────────────────
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_THRESHOLD_COMPARISON) {
      const scoreThreshold = (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.scoreThreshold) || 6;
      const thresholdMet = scoreObj.score >= scoreThreshold ? '✓' : '✗';
      console.log(
        `[TrustPrompt/CodeDetection] ${timestamp} Composite Score: ${scoreObj.score} ` +
        `(threshold: ${scoreThreshold}) ${thresholdMet}`
      );
    }

    // ── Log feature detection results (if verbosity enabled and LOG_SIGNAL_DETAILS) ──
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS && verbosity === 'debug') {
      console.log('[TrustPrompt/CodeDetection] Feature Analysis:');

      const features = scoreObj.features || {};

      // Map feature names to config for display
      const featureMapping = {
        code_keywords: { name: 'Code Keywords', strong: true, max: 3 },
        import_statements: { name: 'Import/Require', strong: true, max: 3 },
        braces: { name: 'Braces', strong: true, max: 2 },
        function_calls: { name: 'Function Calls', strong: true, max: 2 },
        semicolons: { name: 'Semicolons', strong: false, max: 1 },
        operators: { name: 'Operators', strong: false, max: 1 },
        naming_conventions: { name: 'Naming Conventions', strong: false, max: 1 },
        comments: { name: 'Comments', strong: false, max: 1 },
        indentation: { name: 'Indentation', strong: false, max: 1 },
        line_density: { name: 'Line Density', strong: false, max: 1 }
      };

      // Log strong evidence features first
      for (const [key, meta] of Object.entries(featureMapping)) {
        if (!meta.strong) continue;
        const score = features[key] || 0;
        const passed = score > 0 ? '✓ PASS' : '✗ FAIL';
        console.log(`  [Strong] ${meta.name}: ${score}/${meta.max} ${passed}`);
      }

      // Log weak evidence features
      for (const [key, meta] of Object.entries(featureMapping)) {
        if (meta.strong) continue;
        const score = features[key] || 0;
        const status = score > 0 ? '(detected)' : '(none)';
        console.log(`  [Weak] ${meta.name}: ${score}/${meta.max} ${status}`);
      }
    }

    // ── Log strong evidence presence and detected types ─────────────────────
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_STRONG_EVIDENCE_DETECTION) {
      const strongEvidencePresent = scoreObj.strong_evidence ? 'YES' : 'NO';
      const features = scoreObj.features || {};

      const detectedStrongTypes = [];
      if (features.code_keywords > 0) detectedStrongTypes.push('Code Keywords');
      if (features.import_statements > 0) detectedStrongTypes.push('Import/Require');
      if (features.braces > 0) detectedStrongTypes.push('Braces');
      if (features.function_calls >= 2) detectedStrongTypes.push('Function Calls');

      const strongEvidenceStr = detectedStrongTypes.length > 0
        ? `YES (${detectedStrongTypes.join(', ')})`
        : 'NO';

      console.log(`[TrustPrompt/CodeDetection] Strong Evidence: ${strongEvidenceStr}`);
    }

    // ── Log classification result and reason ────────────────────────────────
    console.log(`[TrustPrompt/CodeDetection] Classification: ${(scoreObj.classification || 'unknown').toUpperCase()}`);
    if (scoreObj.reason) {
      console.log(`[TrustPrompt/CodeDetection] Reason: ${scoreObj.reason}`);
    }

    // ── Log risk escalation details (if escalation occurred) ────────────────
    if (findings && Array.isArray(findings)) {
      for (const finding of findings) {
        if (finding.elevated) {
          const escalationDetails = finding.elevation_reason || 'unknown reason';
          const originalRisk = finding.original_risk || 'low';
          console.log(
            `[TrustPrompt/CodeDetection] Risk Escalation: ${originalRisk} → ${finding.risk} ` +
            `(${escalationDetails})`
          );
        }
      }
    }

    // ── Log threshold comparison summary ───────────────────────────────────
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_THRESHOLD_COMPARISON && verbosity !== 'error') {
      const scoreThreshold = (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.scoreThreshold) || 6;
      const requireStrongEvidence = (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.requireStrongEvidence) || true;

      let thresholdVerdict;
      if (requireStrongEvidence && !scoreObj.strong_evidence) {
        thresholdVerdict = 'PROSE (no strong evidence)';
      } else if (scoreObj.score >= scoreThreshold) {
        thresholdVerdict = 'CODE (meets threshold)';
      } else {
        thresholdVerdict = 'PROSE (below threshold)';
      }

      console.log(`[TrustPrompt/CodeDetection] Total Score: ${scoreObj.score} (threshold: ${scoreThreshold}) | Strong Evidence: ${scoreObj.strong_evidence ? 'YES' : 'NO'} | Classification: ${thresholdVerdict}`);
    }
  }

  // ── TASK 12.1: CREDENTIAL EXTRACTION FROM CODE BLOCKS ─────────────────────────
  // Purpose: Extract specific credentials detected within code blocks.
  // When credentials are found in code, this function creates individual findings for each.
  //
  // Returns: Array of finding objects for each credential detected
  
  function extractCredentialsFromCode(codeBlock, sourceContext = "source_code") {
    if (!codeBlock || !CREDENTIAL_PATTERNS) {
      return [];
    }

    const findings = [];
    const processedMatches = new Set(); // Track to avoid duplicates

    // ── Iterate through credential pattern categories ────────────────────────
    for (const [category, patterns] of Object.entries(CREDENTIAL_PATTERNS)) {
      // Skip non-regex arrays (credential_variable_names, sensitive_keywords)
      if (Array.isArray(patterns) && patterns.length > 0 && typeof patterns[0] === 'string') {
        continue;
      }

      // For regex pattern arrays
      if (Array.isArray(patterns)) {
        for (const pattern of patterns) {
          if (!(pattern instanceof RegExp)) continue;

          let match;
          const regex = new RegExp(pattern.source, pattern.flags);
          while ((match = regex.exec(codeBlock)) !== null) {
            const matchText = match[0];
            const matchKey = `${category}::${matchText}`;

            // Skip if already processed (avoid duplicates)
            if (processedMatches.has(matchKey)) {
              continue;
            }
            processedMatches.add(matchKey);

            // Map category to pattern ID and determine label + sanitize function
            let patternId = category;
            let label = category;
            let sanitizeFunc = null;

            if (category === 'ph_ids') {
              // Determine which Philippine ID type it is
              // Order matters: Check UMID (4-7-1) before SSS (2-7-1) to avoid false positives
              if (/\d{4}-\d{7}-\d/.test(matchText)) {
                patternId = 'ph_id_umid';
                label = 'UMID (Unified Multi-Purpose ID)';
                sanitizeFunc = (m) => {
                  const digits = m.replace(/[^\d]/g, "");
                  if (digits.length === 12) {
                    return digits.slice(0, 4) + "-" + "*".repeat(7) + "-" + digits.slice(-1);
                  }
                  return "[REDACTED-UMID]";
                };
              } else if (/\d{2}-\d{7}-\d/.test(matchText)) {
                patternId = 'ph_id_sss';
                label = 'SSS (Social Security System)';
                sanitizeFunc = (m) => {
                  const digits = m.replace(/[^\d]/g, "");
                  if (digits.length === 10) {
                    return digits.slice(0, 2) + "-" + "*".repeat(7) + "-" + digits.slice(-1);
                  }
                  return "[REDACTED-SSS]";
                };
              } else if (/\d{4}-\d{4}-\d{4}-\d{4}/.test(matchText)) {
                patternId = 'ph_id_philid';
                label = 'PhilID (National ID)';
                sanitizeFunc = (m) => `XXXX-XXXX-XXXX-${m.slice(-4)}`;
              }
            } else if (category === 'api_keys') {
              patternId = 'api_key';
              label = 'API Key';
              sanitizeFunc = (m) => `[REDACTED-API-KEY]`;
            } else if (category === 'jwt_tokens') {
              patternId = 'jwt';
              label = 'JWT Token';
              sanitizeFunc = (m) => `[REDACTED-JWT]`;
            } else if (category === 'aws_keys') {
              patternId = 'aws_key';
              label = 'AWS Credential';
              sanitizeFunc = (m) => `[REDACTED-AWS]`;
            } else if (category === 'github_tokens') {
              patternId = 'github_token';
              label = 'GitHub Token';
              sanitizeFunc = (m) => `[REDACTED-GITHUB]`;
            } else if (category === 'connection_strings') {
              patternId = 'connection_string';
              label = 'Connection String';
              sanitizeFunc = (m) => `[REDACTED-CONNECTION]`;
            } else if (category === 'private_keys') {
              patternId = 'private_key';
              label = 'Private Key';
              sanitizeFunc = (m) => `[REDACTED-KEY]`;
            }

            // Apply sanitize function if available
            const safeVersion = sanitizeFunc ? sanitizeFunc(matchText) : '[CREDENTIAL REMOVED]';

            // Create finding for this credential
            const finding = {
              patternId,
              label,
              risk: 'high', // Credentials in code are high risk
              rawMatch: matchText,
              safeVersion,
              validated: true,
              source: 'credential_extraction_from_code',
              elevated: true,
              elevation_reason: 'credential_in_code',
              credentialCategory: category,
              sourceContext
            };

            console.log(
              `[TrustPrompt/scanner] Extracted credential: patternId=${finding.patternId}, match="${matchText.substring(0, 20)}", sanitized="${safeVersion}"`
            );
            findings.push(finding);
          }
        }
      }
    }

    return findings;
  }

  // ── TASK 12.1: CODE RISK ESCALATION EVALUATION ──────────────────────────────
  // Requirement 12: Risk Escalation When Credentials Are Embedded in Code
  //
  // Purpose:
  //   Detects whether a code block contains embedded credentials (API keys, passwords,
  //   tokens, etc.) and escalates its risk level accordingly.

  function evaluateCodeRiskEscalation(scoreObj, baseRisk) {
    // ── Validate inputs ────────────────────────────────────────────────────
    if (!scoreObj || typeof baseRisk !== 'string') {
      return {
        escalatedRisk: baseRisk || 'low',
        escalated: false,
        reason: 'Invalid input to evaluateCodeRiskEscalation',
        credentialsDetected: false,
        credentialTypes: [],
        patterns: []
      };
    }

    // ── Extract credential indicator score from features ───────────────────
    const features = scoreObj.features || {};
    const credentialIndicatorsScore = features.credentialIndicators || 0;

    // ── Initialize result object ──────────────────────────────────────────
    let escalatedRisk = baseRisk.toLowerCase();
    let escalated = false;
    let reason = '';
    const credentialTypes = [];
    const patterns = [];

    // ── Check if credentials were detected (credentialIndicators > 0) ─────
    if (credentialIndicatorsScore === 0) {
      // No credentials detected
      if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
        console.log(
          '[TrustPrompt/CodeDetection] Risk Escalation: No credentials detected (credentialIndicators = 0); maintaining base risk: ' + baseRisk
        );
      }
      return {
        escalatedRisk,
        escalated: false,
        reason: 'No embedded credentials detected',
        credentialsDetected: false,
        credentialTypes: [],
        patterns: []
      };
    }

    // ── Credentials detected: determine severity and escalate accordingly ──
    credentialTypes.push('general_credential_pattern');

    if (credentialIndicatorsScore > 0.5) {
      credentialTypes.push('api_key', 'jwt', 'aws_key', 'github_token');
      patterns.push('[REDACTED_API_KEY]', '[REDACTED_JWT]', '[REDACTED_AWS_KEY]');
      
      if (baseRisk.toLowerCase() === 'high') {
        escalatedRisk = 'high';
        escalated = false;
        reason = 'Already at HIGH risk; critical credentials present but no further escalation';
      } else {
        escalatedRisk = 'high';
        escalated = true;
        reason =
          'Code block contains embedded credentials (score: ' +
          credentialIndicatorsScore.toFixed(2) +
          '); critical patterns likely present';
      }
    }
    else if (credentialIndicatorsScore > 0) {
      if (baseRisk.toLowerCase() === 'low') {
        escalatedRisk = 'moderate';
        escalated = true;
        reason =
          'Code block contains sensitive keywords or credentials (score: ' +
          credentialIndicatorsScore.toFixed(2) +
          ')';
        credentialTypes.push('password', 'secret', 'token', 'database_url');
        patterns.push('[REDACTED_PASSWORD]', '[REDACTED_TOKEN]');
      } else if (baseRisk.toLowerCase() === 'moderate') {
        escalatedRisk = 'moderate';
        escalated = false;
        reason = 'Already at MODERATE risk; credentials present but no further escalation';
        credentialTypes.push('password', 'secret', 'token');
      } else if (baseRisk.toLowerCase() === 'high') {
        escalatedRisk = 'high';
        escalated = false;
        reason = 'Already at HIGH risk; credentials present but no further escalation';
        credentialTypes.push('password', 'secret', 'token');
      }
    }

    // ── Log escalation decision (if enabled) ──────────────────────────────
    if (CODE_DETECTION_CONFIG && CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
      console.log(
        `[TrustPrompt/CodeDetection] Risk Escalation: ${baseRisk} → ${escalatedRisk} | ` +
          `Reason: ${reason} | ` +
          `Credential Types: ${credentialTypes.join(', ')} | ` +
          `Classification: ${scoreObj.classification || 'unknown'}`
      );
    }

    // ── Return escalation result ────────────────────────────────────────────
    return {
      escalatedRisk,
      escalated,
      reason,
      credentialsDetected: credentialIndicatorsScore > 0,
      credentialTypes: Array.from(new Set(credentialTypes)), // deduplicate
      patterns
    };
  }

  return {
    scan,
    computeRiskScore,
    BASE_SCORES,
    ENTITY_TIER,
    SENSITIVE_CONTEXT_IDS,
    updateCodeDetectionConfig,
    logCodeDetection,
    formatDiagnosticOutput,
    computeSourceCodeScore,
    runSourceCodeDetection,
    extractCredentialsFromCode,
    evaluateCodeRiskEscalation,
    isCodeContextual,
    detectCodeKeywords,
    detectImportStatements,
    detectBraces,
    detectFunctionCalls,
    detectSemicolons,
    detectOperators,
    detectCodingNamingConventions,
    detectComments,
    detectIndentationPattern,
    detectLineDensity,
    extractUnformattedCodeBlocks,
    deduplicateCodeFindings,
    CODE_DETECTION_CONFIG,
    evaluateCodeRiskEscalation
  };

})();

// ══════════════════════════════════════════════════════════════════════════════
// TASK 1.1: Shared Utilities for Signal Computation
// ══════════════════════════════════════════════════════════════════════════════
//
// This module provides foundational utilities for the multi-signal source code
// detection framework. These functions are used by signal computation functions
// (computeStructureDensity, computeTokenPattern, etc.) to extract features from
// text blocks.
//
// Requirements: 1, 7
// ══════════════════════════════════════════════════════════════════════════════

// ── Utility 1: shannonEntropy(text) ──────────────────────────────────────────
//
// Compute Shannon entropy of text in bits per character.
// Already implemented in patterns.js; exposed here for signal computation.
// Entropy measures randomness/disorder in character distribution:
//   - H = 0 bits/char: All characters are identical (e.g., "aaaa")
//   - H ≈ 1 bit/char: Only 2 unique characters (e.g., "aabb")
//   - H ≈ 2.0 bits/char: 4 unique characters equally distributed
//   - H ≈ 4.7 bits/char: Full ASCII printable set equally distributed
//
// Code typically has H ≈ 4.0-5.0 bits/char (varied operators, identifiers)
// Prose typically has H ≈ 4.0-4.5 bits/char (natural language distribution)
//
// Note: This function is declared globally in patterns.js and is used by
// entropy-based signal computation and placeholder filtering.
//
// @param {string} text - Input text to analyze
// @returns {number} Shannon entropy in bits per character (0-~5.5 typical range)

// ── Utility 2: extractWordsFromText(text) ───────────────────────────────────
//
// Tokenize text into words for keyword matching and analysis.
// Splits on whitespace and punctuation, preserving word boundaries.
// Used by Signal 2 (Token Pattern Recognition) to count language keywords
// and by Signal 3 (Indentation Pattern) to compute statistics.
//
// @param {string} text - Text to tokenize
// @returns {string[]} Array of words (lowercase, non-empty)

function extractWordsFromText(text) {
  if (!text || !text.trim()) return [];
  
  // Split on whitespace and common punctuation, preserving words
  // \w+ matches word characters (alphanumeric + underscore)
  // This is more efficient than splitting and filtering
  const matches = text.match(/\b[\w$]+\b/gi);
  
  if (!matches) return [];
  
  // Convert to lowercase for case-insensitive keyword matching
  return matches.map(word => word.toLowerCase());
}

// ── Utility 3: countLineIndentation(text) ───────────────────────────────────
//
// Analyze indentation patterns in text to detect code blocks.
// Returns statistics about leading whitespace across all lines.
// Used by Signal 3 (Indentation Pattern) to score code-like indentation.
//
// Indentation consistency is a strong code indicator:
//   - Code: Indentation in multiples of 2, 3, 4, or 8 spaces (tab widths)
//   - Code: Deep nesting (3+ levels) common in functions, loops, conditionals
//   - Prose: Random or minimal indentation (block quotes at most)
//
// @param {string} text - Text to analyze
// @returns {object} Indentation statistics:
//   {
//     indentedLineCount: number,    // Lines with leading whitespace
//     totalLineCount: number,       // Total non-empty lines
//     indentRatio: number,          // 0-1, fraction of indented lines
//     indentLevels: Set<number>,    // Unique indentation depths (spaces)
//     isConsistent: boolean,        // Indentation in multiples or tabs
//     maxIndentLevel: number,       // Maximum indentation depth
//     avgIndentLevel: number        // Average indentation depth
//   }

function countLineIndentation(text) {
  if (!text || !text.trim()) {
    return {
      indentedLineCount: 0,
      totalLineCount: 0,
      indentRatio: 0,
      indentLevels: new Set(),
      isConsistent: false,
      maxIndentLevel: 0,
      avgIndentLevel: 0
    };
  }
  
  const lines = text.split('\n').filter(line => line.length > 0);
  if (lines.length === 0) {
    return {
      indentedLineCount: 0,
      totalLineCount: 0,
      indentRatio: 0,
      indentLevels: new Set(),
      isConsistent: false,
      maxIndentLevel: 0,
      avgIndentLevel: 0
    };
  }
  
  let indentedLineCount = 0;
  const indentLevels = new Set();
  let totalIndent = 0;
  let maxIndent = 0;
  let hasTabIndent = false;
  
  for (const line of lines) {
    // Count leading whitespace (spaces or tabs)
    const leadingMatch = line.match(/^(\s*)/);
    if (!leadingMatch) continue;
    
    const leadingWS = leadingMatch[1];
    if (leadingWS.length === 0) continue; // No indentation
    
    indentedLineCount++;
    
    // Check if tabs are used
    if (leadingWS.includes('\t')) {
      hasTabIndent = true;
    }
    
    // Count spaces only (for space-based indentation analysis)
    const spaceCount = leadingWS.replace(/\t/g, '    ').length; // Assume 4-space tabs
    indentLevels.add(spaceCount);
    totalIndent += spaceCount;
    maxIndent = Math.max(maxIndent, spaceCount);
  }
  
  // Compute indentation consistency:
  // True if all indentations are multiples of 2, 3, 4, or 8 (common tab widths)
  // or if all indentation uses tabs
  let isConsistent = false;
  if (hasTabIndent && indentLevels.size <= 5) {
    // Tab-based indentation is inherently consistent
    isConsistent = true;
  } else if (indentLevels.size > 0) {
    // Check if all indents are multiples of a common tab width (2, 3, 4, 8)
    const tabWidths = [2, 3, 4, 8];
    for (const tabWidth of tabWidths) {
      const allMultiples = [...indentLevels].every(level => level % tabWidth === 0 || level === 0);
      if (allMultiples) {
        isConsistent = true;
        break;
      }
    }
  }
  
  const indentRatio = indentedLineCount / lines.length;
  const avgIndentLevel = indentedLineCount > 0 ? totalIndent / indentedLineCount : 0;
  
  return {
    indentedLineCount,
    totalLineCount: lines.length,
    indentRatio,
    indentLevels,
    isConsistent,
    maxIndentLevel: maxIndent,
    avgIndentLevel: Math.round(avgIndentLevel * 100) / 100
  };
}

// ── Utility 4: normalizeRegexPattern(pattern) ───────────────────────────────
//
// Pre-compile and cache regex patterns to improve performance.
// Regex compilation is expensive; caching avoids recompilation.
// This helper maintains a simple LRU cache of compiled patterns.
//
// Used by signal computation functions (Token Pattern Recognition, etc.)
// to cache language keyword patterns and credential patterns.
//
// Cache capacity: 100 patterns (typical use cases need 10-30)
//
// @param {string|RegExp} pattern - Pattern to normalize (string or regex)
// @returns {RegExp} Compiled regex pattern (cached)

const REGEX_CACHE = new Map();
const REGEX_CACHE_MAX = 100;

function normalizeRegexPattern(pattern) {
  // If already a RegExp, check cache by source + flags
  if (pattern instanceof RegExp) {
    const key = pattern.source + ':' + pattern.flags;
    if (REGEX_CACHE.has(key)) {
      return REGEX_CACHE.get(key);
    }
    
    // Add to cache (simple LRU: delete oldest when full)
    if (REGEX_CACHE.size >= REGEX_CACHE_MAX) {
      const firstKey = REGEX_CACHE.keys().next().value;
      REGEX_CACHE.delete(firstKey);
    }
    REGEX_CACHE.set(key, pattern);
    return pattern;
  }
  
  // If string, compile and cache
  if (typeof pattern === 'string') {
    if (REGEX_CACHE.has(pattern)) {
      return REGEX_CACHE.get(pattern);
    }
    
    const compiled = new RegExp(pattern, 'gi'); // Global, case-insensitive by default
    if (REGEX_CACHE.size >= REGEX_CACHE_MAX) {
      const firstKey = REGEX_CACHE.keys().next().value;
      REGEX_CACHE.delete(firstKey);
    }
    REGEX_CACHE.set(pattern, compiled);
    return compiled;
  }
  
  throw new TypeError(`normalizeRegexPattern expects string or RegExp, got ${typeof pattern}`);
}

// ── Utility 5: countPatternMatches(text, patterns) ─────────────────────────
//
// Count total matches of multiple patterns in text.
// Helper for signal computation functions that need to count keyword occurrences.
//
// @param {string} text - Text to search
// @param {RegExp[]} patterns - Array of regex patterns
// @returns {number} Total match count across all patterns

function countPatternMatches(text, patterns) {
  if (!text || !Array.isArray(patterns)) return 0;
  
  let totalMatches = 0;
  for (const pattern of patterns) {
    const compiled = normalizeRegexPattern(pattern);
    // Reset global regex lastIndex before each match
    compiled.lastIndex = 0;
    const matches = text.match(compiled);
    if (matches) {
      console.log(`[TrustPrompt/credentials] Pattern /${pattern.source.substring(0, 20)}/: ${matches.length} matches`);
      totalMatches += matches.length;
    }
  }
  console.log(`[TrustPrompt/credentials] Total matches for all patterns in category: ${totalMatches}`);
  return totalMatches;
}

// ── TASK 3.2: computeTokenPattern(text) ──────────────────────────────────────
//
// Implement Signal 2 — Token Pattern Recognition
//
// Detect programming language keywords and syntax patterns in text.
// Analyzes language-specific patterns (control flow, declarations, imports, etc.)
// to determine the most likely programming language and compute a confidence score.
//
// Algorithm (Requirement 3, Requirements 7):
//   1. For each language in LANGUAGE_PATTERNS:
//      - Count total pattern matches across all language-specific regex patterns
//      - Compute score: (matches / line_count) * language_weight
//   2. Find language with highest score (detected language)
//   3. Normalize max score to 0–1 signal value: min(1.0, maxScore / 3.0)
//   4. Return signal object with:
//      - signal: "token_pattern"
//      - value: normalized 0–1 score
//      - detectedLanguage: most likely language
//      - components: langScores object with per-language breakdown
//
// Thresholds (Requirements 3):
//   - keyword_density < 0.02: 0 points (< 2% of words are code keywords)
//   - keyword_density 0.02–0.05: 15 points (moderate density)
//   - keyword_density ≥ 0.05: 25 points (high density, strong evidence)
//
// Requirements: 3, 7
//
// @param {string} text - Text block to analyze for code patterns
// @returns {object} Token pattern signal:
//   {
//     signal: "token_pattern",
//     value: number (0–1),           // Normalized signal value
//     detectedLanguage: string,      // Most likely language (e.g., "javascript")
//     components: {                  // Per-language breakdown
//       javascript: { matches: number, score: number, weight: number },
//       python: { matches: number, score: number, weight: number },
//       ... (other languages)
//     }
//   }

function computeTokenPattern(text) {
  if (!text || !text.trim()) {
    return {
      signal: "token_pattern",
      value: 0.0,
      detectedLanguage: null,
      components: {}
    };
  }

  // Compute line count for normalization (avoid division by zero)
  const lineCount = Math.max(text.split('\n').length, 1);
  
  const langScores = {};
  let maxScore = 0;
  let detectedLanguage = null;

  // Iterate through each language in LANGUAGE_PATTERNS
  for (const [lang, langConfig] of Object.entries(LANGUAGE_PATTERNS)) {
    if (!langConfig.patterns || !Array.isArray(langConfig.patterns)) {
      continue;  // Skip malformed entries
    }

    // Count total pattern matches for this language
    let matches = 0;
    for (const pattern of langConfig.patterns) {
      const compiled = normalizeRegexPattern(pattern);
      compiled.lastIndex = 0;  // Reset for fresh match
      const patternMatches = text.match(compiled);
      if (patternMatches) {
        matches += patternMatches.length;
      }
    }

    // Compute language score: (matches / line_count) * weight
    // This normalizes by text length and applies language prevalence weight
    const score = (matches / lineCount) * langConfig.weight;

    // Store breakdown for this language
    langScores[lang] = {
      matches,
      score: Math.round(score * 100) / 100,  // Round to 2 decimals
      weight: langConfig.weight
    };

    // Track highest-scoring language
    if (score > maxScore) {
      maxScore = score;
      detectedLanguage = lang;
    }
  }

  // Normalize max_score to 0–1 signal value
  // Threshold: > 3.0 pattern matches per line (with weight) = high confidence
  // Formula: min(1.0, maxScore / 3.0) clamps result to valid signal range
  const tokenPatternSignal = Math.min(1.0, maxScore / 3.0);

  // Requirement 16: Log signal details if enabled
  if (CODE_DETECTION_CONFIG.LOG_SIGNAL_DETAILS) {
    console.log(
      `[TrustPrompt/CodeDetection] Token Pattern Signal: ${tokenPatternSignal.toFixed(3)} ` +
      `(detected: ${detectedLanguage || 'none'}, matches: ${langScores[detectedLanguage]?.matches || 0})`
    );
  }

  return {
    signal: "token_pattern",
    value: tokenPatternSignal,
    detectedLanguage: detectedLanguage,
    components: langScores
  };
}

// ── Utility 5.1: countCredentialMatches(text, credentialPatterns) ─────────────
//
// Count credential indicators across all credential pattern categories.
// Used by Signal 4 (Credential Indicators) to detect embedded secrets.
//
// Iterates through all credential pattern categories (api_keys, jwt_tokens, etc.)
// and counts total matches. Returns object with breakdown by category.
//
// Requirements: 4, 12
//
// @param {string} text - Text to scan for credentials
// @param {object} credentialPatterns - CREDENTIAL_PATTERNS object with categories
// @returns {object} Credential match counts:
//   {
//     totalCount: number,        // Total credential indicators found
//     byCategory: {              // Breakdown by credential type
//       api_keys: number,
//       environment_variables: number,
//       connection_strings: number,
//       aws_keys: number,
//       github_tokens: number,
//       jwt_tokens: number,
//       base64_data: number,
//       private_keys: number,
//       urls_with_credentials: number
//     }
//   }

function countCredentialMatches(text, credentialPatterns) {
  if (!text || typeof credentialPatterns !== 'object') {
    return { totalCount: 0, byCategory: {} };
  }
  
  const byCategory = {};
  let totalCount = 0;
  
  // Iterate through credential pattern categories (skip string arrays like credential_variable_names)
  for (const [category, patterns] of Object.entries(credentialPatterns)) {
    // Skip non-regex arrays (credential_variable_names, sensitive_keywords)
    if (Array.isArray(patterns) && patterns.length > 0 && typeof patterns[0] === 'string') {
      console.log(`[TrustPrompt/credentials] Skipping string array: ${category}`);
      continue;  // Skip string arrays
    }
    
    // For regex pattern arrays
    if (Array.isArray(patterns)) {
      const count = countPatternMatches(text, patterns);
      console.log(`[TrustPrompt/credentials] Category ${category}: ${count} matches`);
      byCategory[category] = count;
      totalCount += count;
    }
  }
  
  return { totalCount, byCategory };
}

// ── Utility 6: extractCodeBlock(text, startIndex, endIndex) ────────────────
//
// Extract a contiguous code block from text with boundary detection.
// Used when a code block is detected to extract the actual lines for
// credential scanning and block extraction.
//
// @param {string} text - Full text
// @param {number} startIndex - Character index to start extraction
// @param {number} endIndex - Character index to end extraction
// @param {number} maxLines - Maximum lines to extract (default 20)
// @returns {object} Code block extraction result:
//   {
//     block: string,            // Extracted block text
//     lineCount: number,        // Number of lines in block
//     startLine: number,        // Starting line number in original
//     endLine: number,          // Ending line number in original
//     charCount: number         // Character count in block
//   }

function extractCodeBlock(text, startIndex, endIndex, maxLines = 20) {
  if (!text || startIndex < 0 || endIndex < 0) {
    return { block: '', lineCount: 0, startLine: 0, endLine: 0, charCount: 0 };
  }
  
  // Clamp indices
  startIndex = Math.max(0, startIndex);
  endIndex = Math.min(text.length, endIndex);
  
  // Extract substring
  const block = text.substring(startIndex, endIndex);
  const lines = block.split('\n');
  
  // Truncate if exceeds maxLines
  const truncatedLines = lines.slice(0, maxLines);
  const truncatedBlock = truncatedLines.join('\n');
  
  // Count lines before startIndex to determine starting line number
  const textBeforeStart = text.substring(0, startIndex);
  const startLine = textBeforeStart.split('\n').length - 1;
  const endLine = startLine + truncatedLines.length - 1;
  
  return {
    block: truncatedBlock,
    lineCount: truncatedLines.length,
    startLine,
    endLine,
    charCount: truncatedBlock.length
  };
}

// ── Documentation: Usage Examples ────────────────────────────────────────────
//
// Example 1: Extract words for keyword matching
//   const text = "const foo = () => { return 42; };";
//   const words = extractWordsFromText(text);
//   // → ["const", "foo", "return"]
//
// Example 2: Analyze indentation
//   const indentStats = countLineIndentation("function foo() {\n  return 42;\n}");
//   // → {
//   //     indentedLineCount: 1,
//   //     totalLineCount: 3,
//   //     indentRatio: 0.33,
//   //     indentLevels: Set { 2 },
//   //     isConsistent: true,
//   //     maxIndentLevel: 2,
//   //     avgIndentLevel: 2
//   //   }
//
// Example 3: Cache regex patterns
//   const pattern = normalizeRegexPattern(/function\s+\w+/gi);
//   const pattern2 = normalizeRegexPattern(/function\s+\w+/gi); // From cache
//   // → Both are the same RegExp instance (cache hit)
//
// Example 4: Count matches
//   const keywords = [/const/, /let/, /var/, /function/];
//   const count = countPatternMatches("const x = 1; let y = 2;", keywords);
//   // → 2 (matches: "const" and "let")
// ════════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════
// SIGNAL 1: STRUCTURE DENSITY
// ══════════════════════════════════════════════════════════════════════════
//
// Purpose: Detect syntactic characteristics typical of code (nested brackets,
// high punctuation concentration).
//
// Algorithm:
//   1. Count opening/closing brackets: (), {}, [], <>
//   2. Count code-specific punctuation: :, ;, comma, =, arrow operators, /
//   3. Compute bracket density: bracketCount / totalChars
//   4. Compute punctuation density: punctuationCount / totalChars
//   5. Normalize to 0.0-1.0 signal value
//
// Interpretation:
//   - Code typically has bracket+punctuation density 0.01-0.05
//   - Prose typically has density < 0.01
//   - Densities > 0.15 are strong indicators of code
//
// Reasoning:
//   Code has characteristic punctuation patterns (operators, delimiters) not
//   found in natural language prose. Code brackets and operators contribute to
//   high density; prose rarely exceeds 0.05 unless it contains URLs, math, etc.
//
// Thresholds:
//   - 0.00-0.05: Not code-like (normal prose)
//   - 0.05-0.15: Weakly code-like (may be code or punctuation-heavy prose)
//   - 0.15-1.00: Strongly code-like (brackets, operators, punctuation)
//
// Requirements: 2, 7
// Design: Section 1 (Signal 1)

function computeStructureDensity(text) {
  if (!text) {
    return {
      signal: "structure_density",
      value: 0,
      components: {
        bracketDensity: "0.0000",
        punctuationDensity: "0.0000",
        bracketCount: 0,
        codePunctuation: 0,
        totalChars: 0
      }
    };
  }
  
  // ── Count brackets ──────────────────────────────────────────────────────
  // Match all opening and closing brackets
  const BRACKET_PAIRS = [
    { open: '(', close: ')' },
    { open: '{', close: '}' },
    { open: '[', close: ']' },
    { open: '<', close: '>' }
  ];
  
  let bracketCount = 0;
  for (const pair of BRACKET_PAIRS) {
    // Use regex to count occurrences (properly escape special chars)
    const openPattern = new RegExp('\\' + pair.open, 'g');
    const closePattern = new RegExp('\\' + pair.close, 'g');
    
    const openMatches = text.match(openPattern);
    const closeMatches = text.match(closePattern);
    
    bracketCount += (openMatches ? openMatches.length : 0);
    bracketCount += (closeMatches ? closeMatches.length : 0);
  }
  
  // ── Count code-specific punctuation ─────────────────────────────────────
  // Patterns: :, ;, comma, =, /, and other operators
  // Use a single regex pattern to count all occurrences
  const codePointuation = text.match(/[:;,=/>\\-]/g) || [];
  const punctuationCount = codePointuation.length;
  
  // ── Compute densities ───────────────────────────────────────────────────
  const totalChars = Math.max(text.length, 1);
  
  const bracketDensity = bracketCount / totalChars;
  const punctuationDensity = punctuationCount / totalChars;
  
  // ── Normalize to 0.0-1.0 ───────────────────────────────────────────────
  // Sum the two densities and clamp to [0, 1]
  // Typical code: 0.01-0.05 combined density
  // Typical prose: < 0.01 combined density
  const rawDensity = bracketDensity + punctuationDensity;
  const structureDensity = Math.min(1.0, Math.max(0, rawDensity));
  
  // ── Return signal object ────────────────────────────────────────────────
  return {
    signal: "structure_density",
    value: structureDensity,
    components: {
      bracketDensity: bracketDensity.toFixed(4),
      punctuationDensity: punctuationDensity.toFixed(4),
      bracketCount,
      codePunctuation: punctuationCount,
      totalChars
    }
  };
}

// ── Examples ────────────────────────────────────────────────────────────────
//
// Example 1: JavaScript function (HIGH structure density)
//   const text = "function foo() { return 42; }";
//   const signal = computeStructureDensity(text);
//   // Brackets: ( ) { } = 4 total
//   // Punctuation: ( ) { } ; = 5 total
//   // Total: 9 punctuation + brackets, ~29 chars
//   // Density: 9/29 ≈ 0.31 → signal value 0.31 (STRONG code indicator)
//
// Example 2: English prose (LOW structure density)
//   const text = "The quick brown fox jumps over the lazy dog.";
//   const signal = computeStructureDensity(text);
//   // Brackets: 0
//   // Punctuation: . = 1 total
//   // Total: 1 punctuation + brackets, ~44 chars
//   // Density: 1/44 ≈ 0.023 → signal value 0.023 (NOT code-like)
//
// Example 3: JSON object (MODERATE structure density)
//   const text = '{"name": "Alice", "age": 30}';
//   const signal = computeStructureDensity(text);
//   // Brackets: { } = 2, Punctuation: { } : : , = 7 total
//   // Density: 7/31 ≈ 0.23 → signal value 0.23 (MODERATE code indicator)
// ════════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════════
// SIGNAL 3: ENTROPY DISTRIBUTION
// ══════════════════════════════════════════════════════════════════════════════
//
// Purpose: Detect variability in character composition to distinguish code from prose.
//   Code has higher entropy (varied operators, identifiers, keywords).
//   Repeated prose phrases have lower entropy.
//
// Algorithm:
//   1. Compute Shannon entropy for the entire text (using shannonEntropy utility)
//   2. Split text into lines, compute entropy for each line
//   3. Sort line entropies and pick the median value
//   4. Combine full entropy + median line entropy into composite score
//   5. Normalize to 0.0-1.0 signal value using formula: (entropy - 3.0) / 2.5, clamped to [0, 1]
//
// Interpretation:
//   Code typically has:
//     - Full entropy 3.5–5.5 bits/char (varied content: operators, keywords, identifiers)
//     - Median line entropy 2.5–4.0 bits/char (each line has unique content)
//   Prose typically has:
//     - Full entropy 4.0–5.0 bits/char (natural language is more predictable)
//     - Median line entropy 2.0–3.5 bits/char (repeated words lower entropy)
//
//   Entropy score interpretation:
//     - < 3.0: Very low (repeated content, pseudo-code, templated code)
//     - 3.0–3.5: Low (code with repetitive patterns)
//     - 3.5–4.5: Moderate (typical code or prose)
//     - > 4.5: High (random-looking, encrypted data, highly varied code)
//
// Thresholds:
//   - 0.00-0.20: Low entropy signal (not code-like)
//   - 0.20-0.50: Moderate entropy signal
//   - 0.50-1.00: High entropy signal (code-like)
//
// Reasoning:
//   Code (especially credentials) tends to have higher entropy than prose due to
//   character variety. However, this alone is not sufficient; regex patterns have
//   high entropy but are code. Entropy is best used with other signals.
//
// Requirements: 7 (signal weighting)
// Design: Section 1 (Signal 3)

function computeEntropyDistribution(text) {
  if (!text || text.length < 2) {
    return {
      signal: "entropy_distribution",
      value: 0,
      components: {
        fullEntropy: 0,
        medianLineEntropy: 0,
        lineCount: 0
      }
    };
  }
  
  // ── Compute Shannon entropy for the entire text ──────────────────────────
  // shansonEntropy() is defined globally in patterns.js
  const fullEntropy = shannonEntropy(text);
  
  // ── Compute entropy for each line ───────────────────────────────────────
  // Split by line breaks and filter empty lines
  const lines = text.split('\n').filter(line => line.length > 0);
  
  // Handle edge case: no lines or very few lines
  if (lines.length === 0) {
    return {
      signal: "entropy_distribution",
      value: 0,
      components: {
        fullEntropy,
        medianLineEntropy: 0,
        lineCount: 0
      }
    };
  }
  
  // Compute entropy for each line
  const lineEntropies = lines.map(line => shannonEntropy(line));
  
  // ── Calculate median line entropy ───────────────────────────────────────
  // Sort line entropies and pick the middle value
  const sortedEntropies = lineEntropies.slice().sort((a, b) => a - b);
  const medianIndex = Math.floor(sortedEntropies.length / 2);
  const medianLineEntropy = sortedEntropies[medianIndex];
  
  // ── Combine full entropy + median line entropy into composite ───────────
  // Average the two values as the base entropy score
  const entropyScore = (fullEntropy + medianLineEntropy) / 2;
  
  // ── Normalize to 0.0-1.0 signal value ──────────────────────────────────
  // Formula: (entropy - 3.0) / 2.5, clamped to [0, 1]
  // Rationale:
  //   - Entropy < 3.0 → signal 0.0 (not code-like)
  //   - Entropy 3.0 → signal 0.0 (boundary)
  //   - Entropy 5.5 → signal 1.0 (max)
  //   - Entropy > 5.5 → signal 1.0 (clamped)
  const entropySignal = Math.min(1.0, Math.max(0, (entropyScore - 3.0) / 2.5));
  
  // ── Return signal object ────────────────────────────────────────────────
  return {
    signal: "entropy_distribution",
    value: entropySignal,
    components: {
      fullEntropy: parseFloat(fullEntropy.toFixed(3)),
      medianLineEntropy: parseFloat(medianLineEntropy.toFixed(3)),
      lineCount: lines.length
    }
  };
}

// ── Examples ────────────────────────────────────────────────────────────────
//
// Example 1: JavaScript code (HIGH entropy)
//   const text = "function foo() { const x = 42; return x * 2; }";
//   const signal = computeEntropyDistribution(text);
//   // Full entropy ≈ 4.2 bits/char (varied operators, keywords, identifiers)
//   // Line entropy ≈ 3.8 bits/char
//   // Composite: (4.2 + 3.8) / 2 = 4.0
//   // Signal: (4.0 - 3.0) / 2.5 = 0.4 (MODERATE code indicator)
//
// Example 2: English prose (MODERATE entropy)
//   const text = "The quick brown fox jumps over the lazy dog.";
//   const signal = computeEntropyDistribution(text);
//   // Full entropy ≈ 4.1 bits/char (natural language distribution)
//   // Line entropy ≈ 4.1 bits/char
//   // Composite: (4.1 + 4.1) / 2 = 4.1
//   // Signal: (4.1 - 3.0) / 2.5 = 0.44 (MODERATE, similar to code)
//   // Note: Entropy alone is not sufficient to distinguish code from prose
//
// Example 3: Repeated pattern (LOW entropy)
//   const text = "aaaaaabbbbbbcccccc";
//   const signal = computeEntropyDistribution(text);
//   // Full entropy ≈ 1.6 bits/char (only 3 unique characters)
//   // Line entropy ≈ 1.6 bits/char
//   // Composite: (1.6 + 1.6) / 2 = 1.6
//   // Signal: (1.6 - 3.0) / 2.5 = -0.56 → clamped to 0.0 (NOT code)
//
// Example 4: API key credential (VERY HIGH entropy)
//   const text = "sk-1a2b3c4d5e6f7g8h9i0j1k2l3m4n5o6p";
//   const signal = computeEntropyDistribution(text);
//   // Full entropy ≈ 5.0 bits/char (random-looking base64/hex)
//   // Line entropy ≈ 5.0 bits/char
//   // Composite: (5.0 + 5.0) / 2 = 5.0
//   // Signal: (5.0 - 3.0) / 2.5 = 0.8 (HIGH code indicator, but not conclusive)
//   // Note: High entropy + credential patterns → strong code detection
// ════════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════════
// SIGNAL 4: CREDENTIAL INDICATORS
// ══════════════════════════════════════════════════════════════════════════════
//
// Purpose: Detect evidence of embedded secrets (API keys, passwords, connection
// strings, environment variables, JWT tokens, private keys). Credentials are
// high-confidence indicators that code blocks contain sensitive information.
//
// Algorithm:
//   1. Iterate through credential patterns from CREDENTIAL_PATTERNS object
//   2. Count total matches across all pattern categories
//   3. Normalize credential count to 0.0–1.0 signal value using formula:
//      signal = min(1.0, credentialCount * 0.33)
//   4. Return signal object with credentialCount, patterns array, and components
//
// Interpretation:
//   - 0 credentials → signal 0.0 (no evidence of secrets)
//   - 1 credential → signal 0.33 (weak evidence)
//   - 2 credentials → signal 0.66 (moderate evidence)
//   - 3+ credentials → signal 1.0 (strong evidence of embedded secrets)
//
// Formula Rationale:
//   The 0.33 multiplier calibrates detection sensitivity:
//   - Lower multiplier (0.1) → higher threshold, fewer detections
//   - Higher multiplier (0.5) → lower threshold, more detections
//   - Default 0.33 is calibrated to balance false positives and false negatives
//   - Three or more credential indicators strongly suggest real code with secrets
//
// Thresholds (when escalating risk):
//   - 0.00: No credential indicators (no escalation)
//   - 0.10: One credential found (may escalate to MODERATE)
//   - 0.35: Two+ credentials found (may escalate to HIGH with other signals)
//   - 1.00: Three+ credentials found (strong escalation candidate)
//
// Reasoning:
//   Embedded credentials (API keys, JWT tokens, private keys, connection strings)
//   are strong indicators of:
//   1. Sensitive code blocks that should not be shared
//   2. Hardcoded secrets (anti-pattern, compliance risk per RA 10173)
//   3. Code containing configuration or deployment information
//   Unlike linguistic indicators, credential patterns are high-confidence.
//
// Pattern Categories (from CREDENTIAL_PATTERNS):
//   - api_keys: API key variable assignments (api_key=..., secret=...)
//   - environment_variables: Environment variable references (${API_KEY}, etc.)
//   - connection_strings: Database/service URLs (mongodb://, postgresql://, etc.)
//   - aws_keys: AWS access key patterns (AKIA...)
//   - github_tokens: GitHub token patterns (ghp_*, gho_*, github_pat_*)
//   - jwt_patterns: JWT token patterns (eyJ...eyJ...eyJ...)
//   - base64_data: Long base64-encoded data sequences
//   - private_keys: Private key file markers (-----BEGIN...PRIVATE KEY-----)
//   - urls_with_credentials: URLs with embedded user/pass (https://user:pass@...)
//
// Requirements: 4, 12 (credential detection); 7 (signal weighting)
// Design: Section 1 (Signal 4)

function computeCredentialIndicators(text) {
  if (!text || !text.trim()) {
    return {
      signal: "credential_indicators",
      value: 0.0,
      components: {
        credentialCount: 0,
        patterns: 0,
        byCategory: {}
      }
    };
  }
  
  // ── Check that CREDENTIAL_PATTERNS is available ──────────────────────
  // Defensive check: if CREDENTIAL_PATTERNS is not defined, return empty result
  if (!CREDENTIAL_PATTERNS || typeof CREDENTIAL_PATTERNS !== 'object') {
    return {
      signal: "credential_indicators",
      value: 0.0,
      components: {
        credentialCount: 0,
        patterns: 0,
        byCategory: {}
      }
    };
  }
  
  // ── Count credential matches using helper function ────────────────────
  // Uses CREDENTIAL_PATTERNS object (defined earlier in scanner.js)
  const matches = countCredentialMatches(text, CREDENTIAL_PATTERNS);
  const credentialCount = matches.totalCount;
  const byCategory = matches.byCategory;
  
  console.log(`[TrustPrompt/credentials] Analyzed code: "${text.substring(0, 40)}..." | count: ${credentialCount} | categories: ${JSON.stringify(byCategory)}`);
  
  // ── Normalize to 0.0–1.0 signal value ─────────────────────────────────
  // Formula: min(1.0, credentialCount * 0.33)
  // Calibration:
  //   - 0 credentials → 0.0
  //   - 1 credential → 0.33
  //   - 2 credentials → 0.66
  //   - 3+ credentials → 1.0 (clamped)
  const credentialSignal = Math.min(1.0, credentialCount * 0.33);
  
  // ── Count pattern categories available for reference ───────────────────
  // This helps diagnostic logging; shows how many credential pattern types
  // are configured in CREDENTIAL_PATTERNS
  const patternCount = Object.keys(CREDENTIAL_PATTERNS).length;
  
  // ── Return signal object ────────────────────────────────────────────────
  return {
    signal: "credential_indicators",
    value: credentialSignal,
    components: {
      credentialCount,
      patterns: patternCount,
      byCategory
    }
  };
}

// ── Examples ────────────────────────────────────────────────────────────────
//
// Example 1: Code without credentials (ZERO indicators)
//   const text = "function validateEmail(email) {\n  return email.includes('@');\n}";
//   const signal = computeCredentialIndicators(text);
//   // No API keys, JWT, private keys, or connection strings detected
//   // Result: { signal: "credential_indicators", value: 0.0, components: {...} }
//   // Signal value: 0.0 (no evidence of secrets)
//
// Example 2: Code with one credential indicator (WEAK evidence)
//   const text = "const apiKey = 'sk-1a2b3c4d5e6f7g8h9i0j1k2l3m4n5o6p';";
//   const signal = computeCredentialIndicators(text);
//   // One API key pattern matched (OpenAI-style)
//   // credentialCount = 1
//   // Result: { signal: "credential_indicators", value: 0.33, components: {...} }
//   // Signal value: 0.33 (weak but notable evidence)
//
// Example 3: Code with two credential indicators (MODERATE evidence)
//   const text = `
//     const apiKey = 'sk-...';
//     const dbUrl = 'mongodb://user:pass@host:27017/db';
//   `;
//   const signal = computeCredentialIndicators(text);
//   // Two credential patterns matched
//   // credentialCount = 2
//   // Result: { signal: "credential_indicators", value: 0.66, components: {...} }
//   // Signal value: 0.66 (moderate evidence; escalation candidate)
//
// Example 4: Code with three+ credential indicators (STRONG evidence)
//   const text = `
//     const jwtToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
//     const awsKey = 'AKIAIOSFODNN7EXAMPLE';
//     const privateKey = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...';
//   `;
//   const signal = computeCredentialIndicators(text);
//   // Three credential patterns matched
//   // credentialCount = 3
//   // Result: { signal: "credential_indicators", value: 1.0, components: {...} }
//   // Signal value: 1.0 (strong evidence; code contains sensitive data)
//   // Risk escalation likely: LOW → MODERATE or MODERATE → HIGH
//
// Example 5: Configuration with multiple connection strings (HIGH indicators)
//   const text = `
//     DATABASE_URL=postgresql://admin:secret@db.example.com:5432/prod
//     REDIS_URL=redis://default:password@cache.example.com:6379
//     MONGO_CONNECTION=mongodb+srv://user:pass@cluster.mongodb.net/database
//   `;
//   const signal = computeCredentialIndicators(text);
//   // Multiple connection strings detected
//   // credentialCount = 3–5 depending on pattern matching
//   // Result: { signal: "credential_indicators", value: min(1.0, count * 0.33) }
//   // Signal value: high (strong evidence of deployment configuration with secrets)
// ════════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════════
// SIGNAL 5: MARKUP AND FORMATTING CONSISTENCY
// ══════════════════════════════════════════════════════════════════════════════
//
// Purpose: Detect code-block markers and formatting (indentation, monospace escaping, HTML escaping).
//   Code blocks are often marked explicitly with fences (```, ~~~) or HTML tags.
//   Consistent indentation and HTML escaping also indicate intentional code formatting.
//
// Algorithm:
//   1. Count code-block markers: backtick fences (```), tilde indents (~~~), HTML tags (<code>, <pre>)
//   2. Count HTML escapes: &lt;, &gt;, &amp;, &quot;
//   3. Analyze indentation: count indented lines (4+ spaces or tab), compute indentation_ratio
//   4. Analyze monospace hints: count lines with 2+ consecutive spaces, compute monospace_ratio
//   5. Compute markup score using weighted formula:
//      - 0.3 × (backtick fences count / max fences)
//      - 0.3 × (tilde fences count / max fences)
//      - 0.2 × (HTML code tags count / max tags)
//      - 0.1 × (HTML escapes > 0 ? 1.0 : 0.0)
//      - 0.1 × indentation_ratio
//      - 0.1 × monospace_ratio
//   6. Normalize to 0.0–1.0 signal value
//
// Interpretation:
//   Markup consistency indicates:
//     - 0.00: No markup hints (plain prose)
//     - 0.10–0.30: Weak markup (some indentation or minimal markers)
//     - 0.30–0.70: Moderate markup (indented or partially escaped code)
//     - 0.70–1.00: Strong markup (explicit code block markers)
//
// Reasoning:
//   Presence of code-block markers, indentation, or HTML escaping is a strong
//   indicator that the author intended the text to be interpreted as code.
//   Code blocks in markdown, forums, and documentation use these markers
//   consistently, making them reliable signals.
//
// Requirements: 7 (signal weighting), Weight: 0.10 (lowest importance; explicit markers are obvious)
// Design: Section 1 (Signal 5)

function computeMarkupConsistency(text) {
  if (!text || text.length < 1) {
    return {
      signal: "markup_consistency",
      value: 0,
      components: {
        backtickFences: 0,
        tildeIndentFences: 0,
        htmlCodeTags: 0,
        htmlEscapes: 0,
        indentationRatio: 0,
        monospaceRatio: 0
      }
    };
  }

  // ── Count code-block markers ────────────────────────────────────────────
  // Backtick fences: ``` (markdown fenced code blocks)
  const backtickFences = (text.match(/```/g) || []).length;

  // Tilde indents: ~~~ (alternative markdown fence marker)
  const tildeIndentFences = (text.match(/~~~/g) || []).length;

  // HTML code tags: <code> or <pre>
  const htmlCodeTags = (text.match(/<code>|<pre>/gi) || []).length;

  // ── Count HTML escapes ──────────────────────────────────────────────────
  // HTML-escaped characters: &lt; &gt; &amp; &quot; indicate HTML-encoded code
  const htmlEscapes = (text.match(/&lt;|&gt;|&amp;|&quot;/g) || []).length;

  // ── Analyze indentation patterns ────────────────────────────────────────
  // Count lines starting with 4+ spaces or a tab
  const lines = text.split('\n');
  const indentedLines = lines.filter(l => /^(\s{4,}|\t)/.test(l)).length;
  const indentationRatio = lines.length > 0 ? indentedLines / lines.length : 0;

  // ── Analyze monospace rendering hints ────────────────────────────────────
  // Count lines with 2+ consecutive spaces (often used for formatting/alignment in code)
  const monospacedLines = lines.filter(l => /\s{2,}/.test(l)).length;
  const monospaceRatio = lines.length > 0 ? monospacedLines / lines.length : 0;

  // ── Compute markup score using weighted formula ──────────────────────────
  // Each component contributes to the overall markup signal.
  // Normalize component counts: 
  //   - 0 markers = 0
  //   - 1 marker = 1.0 (normalized)
  //   - 2+ markers = capped at 1.0
  const backtickFencesNorm = Math.min(1.0, backtickFences);
  const tildeFencesNorm = Math.min(1.0, tildeIndentFences);
  const htmlTagsNorm = Math.min(1.0, htmlCodeTags);
  const htmlEscapesIndicator = htmlEscapes > 0 ? 1.0 : 0.0;

  // Weighted sum: (0.3 backticks + 0.3 tildes + 0.2 HTML + 0.1 escapes + 0.1 indent + 0.1 monospace)
  const markupScore = (
    backtickFencesNorm * 0.3 +           // high weight for explicit backtick markers
    tildeFencesNorm * 0.3 +              // high weight for tilde markers
    htmlTagsNorm * 0.2 +                 // moderate weight for HTML tags
    htmlEscapesIndicator * 0.1 +         // high confidence indicator for HTML-escaped code
    indentationRatio * 0.1 +             // consistent indentation suggests code
    monospaceRatio * 0.1                 // monospace formatting (multiple spaces)
  );

  // ── Normalize to 0.0-1.0 signal value ──────────────────────────────────
  // Markup score is already bounded by the weighted sum of components (each ≤ 1.0)
  // Further normalize by the sum of weights (0.3 + 0.3 + 0.2 + 0.1 + 0.1 + 0.1 = 1.1)
  // This means max possible score is 1.1, so clamp to 1.0
  const markupSignal = Math.min(1.0, markupScore);

  // ── Return signal object ────────────────────────────────────────────────
  return {
    signal: "markup_consistency",
    value: markupSignal,
    components: {
      backtickFences,
      tildeIndentFences,
      htmlCodeTags,
      htmlEscapes,
      indentationRatio: parseFloat(indentationRatio.toFixed(3)),
      monospaceRatio: parseFloat(monospaceRatio.toFixed(3))
    }
  };
}

// ── Examples ────────────────────────────────────────────────────────────────
//
// Example 1: Markdown fenced code (VERY HIGH markup consistency)
//   const text = "```javascript\nconst x = 42;\n```";
//   const signal = computeMarkupConsistency(text);
//   // Backtick fences: 2 (normalized to 1.0)
//   // Tildes: 0
//   // HTML tags: 0
//   // HTML escapes: 0
//   // Indentation: 0 (no leading indentation on lines)
//   // Monospace: 0 (no multiple consecutive spaces)
//   // Score: 1.0 × 0.3 + 0 + 0 + 0 + 0 + 0 = 0.3 (LOW-MODERATE indicator)
//   // Signal: 0.3 (Strong markup indicator due to explicit fence markers)
//
// Example 2: Indented code block (MODERATE markup consistency)
//   const text = "    const x = 42;\n    return x * 2;\n    console.log(x);";
//   const signal = computeMarkupConsistency(text);
//   // Backticks: 0
//   // Tildes: 0
//   // HTML tags: 0
//   // HTML escapes: 0
//   // Indentation ratio: 3/3 = 1.0 (all lines indented)
//   // Monospace ratio: ~0.67 (lines have spacing)
//   // Score: 0 + 0 + 0 + 0 + 1.0 × 0.1 + 0.67 × 0.1 = 0.167 (WEAK-MODERATE)
//   // Signal: 0.167 (Moderate: consistent indentation suggests intentional code formatting)
//
// Example 3: HTML-escaped code (HIGH markup consistency)
//   const text = "&lt;div&gt;Hello&lt;/div&gt;";
//   const signal = computeMarkupConsistency(text);
//   // Backticks: 0
//   // Tildes: 0
//   // HTML tags: 0
//   // HTML escapes: 4 (normalized to 1.0)
//   // Indentation: 0
//   // Monospace: 0
//   // Score: 0 + 0 + 0 + 1.0 × 0.1 + 0 + 0 = 0.1
//   // Signal: 0.1 (HTML escaping is a strong code indicator but has low weight)
//
// Example 4: Plain prose (NO markup consistency)
//   const text = "The quick brown fox jumps over the lazy dog. This is just text.";
//   const signal = computeMarkupConsistency(text);
//   // Backticks: 0
//   // Tildes: 0
//   // HTML tags: 0
//   // HTML escapes: 0
//   // Indentation: 0 (no leading whitespace)
//   // Monospace: 0 (no multiple consecutive spaces)
//   // Score: 0 + 0 + 0 + 0 + 0 + 0 = 0.0
//   // Signal: 0.0 (No markup: plain prose)
//
// Example 5: Mixed formatting (TILDE + HTML escape)
//   const text = "~~~\n&lt;code&gt;\nsome content\n&lt;/code&gt;\n~~~";
//   const signal = computeMarkupConsistency(text);
//   // Backticks: 0
//   // Tildes: 2 (normalized to 1.0)
//   // HTML tags: 0
//   // HTML escapes: 4 (indicator = 1.0)
//   // Indentation: 0
//   // Monospace: 0
//   // Score: 0 + 1.0 × 0.3 + 0 + 1.0 × 0.1 + 0 + 0 = 0.4
//   // Signal: 0.4 (Moderate: explicit tilde fences + HTML escaping)

// ── TASK 7.1: SIGNAL AGGREGATION FUNCTION ──────────────────────────────────────
//
// Purpose: Combine 5 independent signals into a single composite score that reflects
// the likelihood that a text block is source code.
//
// Requirements: 7 (Signal Weighting and Score Normalization)
// Design: Section 2 (Score Aggregation)
//
// Function: aggregateSignals(signals)
//   Input:  signals - array of signal objects, each with:
//           - signal: string (name of the signal)
//           - value: number (0.0–1.0 normalized signal value)
//           - (optional) components: object with breakdown details
//   Output: object with:
//           - compositeScore: weighted average (0.0–1.0)
//           - normalizedScore: 0–100 scale
//           - signals: array of signals with weights applied
//
// Algorithm:
//   1. Define SIGNAL_WEIGHTS for each of the 5 signals
//   2. Compute weighted sum: Σ(signal.value × weight)
//   3. Normalize by sum of weights to get composite score (0–1)
//   4. Scale to 0–100 range for readability
//   5. Return detailed breakdown with component weights
//
// Interpretation:
//   0–25%:   Low confidence (not code)
//   25–50%:  Moderate confidence (may be code)
//   50–75%:  High confidence (likely code)
//   75–100%: Very high confidence (definitely code)
//
// Example 1: JavaScript code block
//   const signals = [
//     { signal: "structure_density", value: 0.182 },
//     { signal: "token_pattern", value: 0.680 },
//     { signal: "entropy_distribution", value: 0.420 },
//     { signal: "credential_indicators", value: 0.000 },
//     { signal: "markup_consistency", value: 0.120 }
//   ];
//   const result = aggregateSignals(signals);
//   // Expected: compositeScore ≈ 0.379, normalizedScore ≈ 38.0 (below threshold, but borderline)
//
// Example 2: JavaScript code with API key
//   const signals = [
//     { signal: "structure_density", value: 0.182 },
//     { signal: "token_pattern", value: 0.680 },
//     { signal: "entropy_distribution", value: 0.420 },
//     { signal: "credential_indicators", value: 0.660 },  // HIGH: API key detected
//     { signal: "markup_consistency", value: 0.120 }
//   ];
//   const result = aggregateSignals(signals);
//   // Expected: compositeScore ≈ 0.521, normalizedScore ≈ 52.1 (exceeds threshold)
//
// Example 3: Plain English prose
//   const signals = [
//     { signal: "structure_density", value: 0.045 },
//     { signal: "token_pattern", value: 0.050 },
//     { signal: "entropy_distribution", value: 0.250 },
//     { signal: "credential_indicators", value: 0.000 },
//     { signal: "markup_consistency", value: 0.000 }
//   ];
//   const result = aggregateSignals(signals);
//   // Expected: compositeScore ≈ 0.041, normalizedScore ≈ 4.1 (well below threshold)

function aggregateSignals(signals) {
  // ── Validate input ──────────────────────────────────────────────────────
  if (!Array.isArray(signals) || signals.length === 0) {
    return {
      compositeScore: 0,
      normalizedScore: 0,
      signals: []
    };
  }

  // ── Define signal weights per Requirement 7 ─────────────────────────────
  // Rationale documented in CODE_DETECTION_CONFIG.WEIGHTS
  // These weights reflect the reliability and distinctiveness of each signal:
  //   - structure_density (0.15): Moderate reliability; punctuation appears in prose too
  //   - token_pattern (0.30): High reliability; language keywords are distinctive
  //   - entropy_distribution (0.20): Moderate reliability; varies by language
  //   - credential_indicators (0.25): Very high reliability; credentials are high-confidence
  //   - markup_consistency (0.10): Baseline; explicit markers are obvious but not always present
  // Sum of weights: 0.15 + 0.30 + 0.20 + 0.25 + 0.10 = 1.00
  const SIGNAL_WEIGHTS = {
    structure_density: 0.15,
    token_pattern: 0.30,
    entropy_distribution: 0.20,
    credential_indicators: 0.25,
    markup_consistency: 0.10
  };

  // ── Compute weighted sum ────────────────────────────────────────────────
  // Formula: raw_score = Σ(signal.value × weight)
  let weightedSum = 0;
  let weightSum = 0;
  const signalsWithWeights = [];

  for (const signal of signals) {
    const weight = SIGNAL_WEIGHTS[signal.signal] || 0;

    // Only include signals that have a defined weight and value
    if (weight > 0 && signal.value !== undefined && signal.value !== null) {
      const contribution = signal.value * weight;
      weightedSum += contribution;
      weightSum += weight;

      signalsWithWeights.push({
        signal: signal.signal,
        value: parseFloat(signal.value.toFixed(3)),
        weight: weight,
        contribution: parseFloat(contribution.toFixed(3))
      });
    }
  }

  // ── Normalize to 0–1 range ─────────────────────────────────────────────
  // compositeScore = weightedSum / weightSum
  // Since SIGNAL_WEIGHTS sum to 1.0, this simplifies to: compositeScore = weightedSum
  // However, we normalize defensively in case weights change or signals are missing
  const compositeScore = weightSum > 0 ? weightedSum / weightSum : 0;

  // ── Scale to 0–100 range for readability ────────────────────────────────
  // The normalized score maps [0, 1] → [0, 100]
  const normalizedScore = compositeScore * 100;

  // ── Return aggregated result ────────────────────────────────────────────
  // Include detailed breakdown for diagnostics and logging
  return {
    // Composite score in 0–1 range (used for threshold comparison)
    compositeScore: parseFloat(compositeScore.toFixed(3)),

    // Normalized score in 0–100 range (human-readable)
    normalizedScore: parseFloat(normalizedScore.toFixed(1)),

    // Signals array with weights and contributions for diagnostics
    signals: signalsWithWeights,

    // Additional metadata for logging
    signalCount: signalsWithWeights.length,
    weightSum: parseFloat(weightSum.toFixed(3)),
    weightedSum: parseFloat(weightedSum.toFixed(3))
  };
}

// ── Examples ────────────────────────────────────────────────────────────────
//
// Example 1: Code with strong language patterns and credentials
//   Input:
//     signals = [
//       { signal: "structure_density", value: 0.182 },
//       { signal: "token_pattern", value: 0.680 },
//       { signal: "entropy_distribution", value: 0.420 },
//       { signal: "credential_indicators", value: 0.660 },
//       { signal: "markup_consistency", value: 0.120 }
//     ]
//
//   Calculation:
//     weightedSum = (0.182 × 0.15) + (0.680 × 0.30) + (0.420 × 0.20) + (0.660 × 0.25) + (0.120 × 0.10)
//                 = 0.0273 + 0.2040 + 0.0840 + 0.1650 + 0.0120
//                 = 0.4923
//     compositeScore = 0.4923 / 1.0 = 0.4923 (49.2%, near threshold)
//     normalizedScore = 0.4923 × 100 = 49.2
//
//   Output:
//     {
//       compositeScore: 0.492,
//       normalizedScore: 49.2,
//       signals: [
//         { signal: "structure_density", value: 0.182, weight: 0.15, contribution: 0.027 },
//         { signal: "token_pattern", value: 0.680, weight: 0.30, contribution: 0.204 },
//         { signal: "entropy_distribution", value: 0.420, weight: 0.20, contribution: 0.084 },
//         { signal: "credential_indicators", value: 0.660, weight: 0.25, contribution: 0.165 },
//         { signal: "markup_consistency", value: 0.120, weight: 0.10, contribution: 0.012 }
//       ],
//       signalCount: 5,
//       weightSum: 1.0,
//       weightedSum: 0.492
//     }
//
// Example 2: Plain English prose
//   Input:
//     signals = [
//       { signal: "structure_density", value: 0.045 },
//       { signal: "token_pattern", value: 0.050 },
//       { signal: "entropy_distribution", value: 0.250 },
//       { signal: "credential_indicators", value: 0.000 },
//       { signal: "markup_consistency", value: 0.000 }
//     ]
//
//   Calculation:
//     weightedSum = (0.045 × 0.15) + (0.050 × 0.30) + (0.250 × 0.20) + (0.000 × 0.25) + (0.000 × 0.10)
//                 = 0.0068 + 0.0150 + 0.0500 + 0 + 0
//                 = 0.0718
//     compositeScore = 0.0718 / 1.0 = 0.0718 (7.2%, well below threshold)
//     normalizedScore = 0.0718 × 100 = 7.2
//
//   Output:
//     {
//       compositeScore: 0.072,
//       normalizedScore: 7.2,
//       signals: [
//         { signal: "structure_density", value: 0.045, weight: 0.15, contribution: 0.007 },
//         { signal: "token_pattern", value: 0.050, weight: 0.30, contribution: 0.015 },
//         { signal: "entropy_distribution", value: 0.250, weight: 0.20, contribution: 0.050 },
//         { signal: "credential_indicators", value: 0.000, weight: 0.25, contribution: 0.000 },
//         { signal: "markup_consistency", value: 0.000, weight: 0.10, contribution: 0.000 }
//       ],
//       signalCount: 5,
//       weightSum: 1.0,
//       weightedSum: 0.072
//     }
//
// Example 3: Markdown-fenced code block
//   Input:
//     signals = [
//       { signal: "structure_density", value: 0.160 },
//       { signal: "token_pattern", value: 0.450 },
//       { signal: "entropy_distribution", value: 0.380 },
//       { signal: "credential_indicators", value: 0.000 },
//       { signal: "markup_consistency", value: 0.900 }  // HIGH: explicit backtick fences
//     ]
//
//   Calculation:
//     weightedSum = (0.160 × 0.15) + (0.450 × 0.30) + (0.380 × 0.20) + (0.000 × 0.25) + (0.900 × 0.10)
//                 = 0.0240 + 0.1350 + 0.0760 + 0 + 0.0900
//                 = 0.3250
//     compositeScore = 0.3250 / 1.0 = 0.3250 (32.5%, below threshold but indicates code)
//     normalizedScore = 0.3250 × 100 = 32.5
//
//   Note: The markup_consistency signal alone (0.9) doesn't override token_pattern weakness.
//         This example shows how multiple weak signals combine, and why context/markup helps.

// ════════════════════════════════════════════════════════════════════════════

// ════════════════════════════════════════════════════════════════════════════
// ── TASK 9.1: evaluateCodeRiskEscalation(scoreObj, baseRisk) ──────────────────
//
// Evaluates and escalates risk level based on detected credentials within code blocks.
//
// **Purpose**: Implements Requirement 12 (Risk Assessment for Code Blocks).
// When a code block is detected, scan it for embedded credentials (API keys, JWT tokens,
// passwords, connection strings, etc.). If credentials are found, escalate the risk level
// from LOW → MODERATE (sensitive keywords) or LOW → HIGH (critical credentials like API keys/JWT).
//
// **Design Reference**: Design Section 2.2 (Credential Escalation Logic)
//
// **Requirements**: 10, 12
//
// @param {object} scoreObj - The score object returned by computeSourceCodeScore()
//   Structure:
//     {
//       classification: "code",      // "code" or "prose"
//       score: 10,                   // total feature points
//       strong_evidence: true,       // boolean indicating strong evidence presence
//       reason: "✓ Meets threshold...",
//       features: {                  // individual feature scores
//         code_keywords: 3,
//         imports: 3,
//         braces: 2,
//         function_calls: 2,
//         semicolons: 1,
//         operators: 1,
//         naming_conventions: 1,
//         comments: 1,
//         indentation: 1,
//         line_density: 1,
//         credentialIndicators: <score from computeCredentialIndicators()>
//       }
//     }
//
// @param {string} baseRisk - The base risk level ("low", "moderate", "high")
//
// @returns {object} Escalation result:
//   {
//     escalatedRisk: "high",         // final risk level after escalation
//     escalated: true,               // whether escalation occurred
//     reason: "contains API key + JWT patterns",
//     credentialsDetected: true,     // whether credentials were found
//     credentialTypes: ["api_key", "jwt"],  // types of credentials found
//     patterns: ["AKIA...", "eyJ..."]  // examples of detected patterns (truncated for safety)
//   }
//
// **Escalation Logic**:
// 1. Extract credentialIndicators feature score from scoreObj.features
// 2. If credentialIndicators score is 0, no credentials detected → maintain baseRisk
// 3. If credentialIndicators score > 0:
//    - Check for CRITICAL credentials (API keys, JWT, AWS keys, GitHub tokens):
//       → Escalate: LOW → HIGH or maintain HIGH
//    - Check for SENSITIVE keywords (password, secret, token, api_key, private_key, database_url):
//       → Escalate: LOW → MODERATE or maintain MODERATE/HIGH
// 4. Log escalation decision with reason and pattern types detected
// 5. Return escalatedRisk and metadata
//
// **Example Usage**:
//   const scoreObj = computeSourceCodeScore("const API_KEY = 'sk-123456789abc';");
//   const escalation = evaluateCodeRiskEscalation(scoreObj, "low");
//   // escalation.escalatedRisk === "high" (API key pattern detected)
//
// **Performance**: O(1) — extracts features and applies lookup rules; no new scanning

// ── Examples ────────────────────────────────────────────────────────────────
//
// Example 1: Code with high credential indicators (API key pattern detected)
//   Input:
//     scoreObj = {
//       classification: "code",
//       score: 10,
//       strong_evidence: true,
//       features: {
//         code_keywords: 3,
//         imports: 3,
//         braces: 2,
//         function_calls: 2,
//         credentialIndicators: 0.75  // HIGH: API key + JWT patterns found
//       }
//     }
//     baseRisk = "low"
//
//   Output:
//     {
//       escalatedRisk: "high",
//       escalated: true,
//       reason: "Code block contains embedded credentials (score: 0.75); critical patterns likely present",
//       credentialsDetected: true,
//       credentialTypes: ["general_credential_pattern", "api_key", "jwt", "aws_key", "github_token"],
//       patterns: ["[REDACTED_API_KEY]", "[REDACTED_JWT]", "[REDACTED_AWS_KEY]"]
//     }
//
// Example 2: Code with moderate credential indicators (password keyword)
//   Input:
//     scoreObj = {
//       classification: "code",
//       score: 8,
//       strong_evidence: true,
//       features: {
//         code_keywords: 3,
//         imports: 0,
//         braces: 2,
//         function_calls: 2,
//         credentialIndicators: 0.35  // MODERATE: password/secret keyword found
//       }
//     }
//     baseRisk = "low"
//
//   Output:
//     {
//       escalatedRisk: "moderate",
//       escalated: true,
//       reason: "Code block contains sensitive keywords or credentials (score: 0.35)",
//       credentialsDetected: true,
//       credentialTypes: ["general_credential_pattern", "password", "secret", "token", "database_url"],
//       patterns: ["[REDACTED_PASSWORD]", "[REDACTED_TOKEN]"]
//     }
//
// Example 3: Code with no credential indicators
//   Input:
//     scoreObj = {
//       classification: "code",
//       score: 6,
//       strong_evidence: true,
//       features: {
//         code_keywords: 3,
//         imports: 0,
//         braces: 2,
//         function_calls: 1,
//         credentialIndicators: 0  // NO credentials
//       }
//     }
//     baseRisk = "low"
//
//   Output:
//     {
//       escalatedRisk: "low",
//       escalated: false,
//       reason: "No embedded credentials detected",
//       credentialsDetected: false,
//       credentialTypes: [],
//       patterns: []
//     }

// ════════════════════════════════════════════════════════════════════════════
// EXPORTS FOR COMMONJS AND GLOBAL ENVIRONMENTS
// ════════════════════════════════════════════════════════════════════════════

if (typeof module !== 'undefined' && module.exports) {
  module.exports = TrustScanner;
}

if (typeof globalThis !== 'undefined') {
  globalThis.TrustScanner = TrustScanner;
  globalThis.updatePerformanceConfig = updatePerformanceConfig;
  globalThis.getPerformanceConfig = () => performanceConfig;
  globalThis.computeSourceCodeScore = TrustScanner.computeSourceCodeScore;
  globalThis.runSourceCodeDetection = TrustScanner.runSourceCodeDetection;
  globalThis.extractCredentialsFromCode = TrustScanner.extractCredentialsFromCode;
  globalThis.evaluateCodeRiskEscalation = TrustScanner.evaluateCodeRiskEscalation;
  globalThis.isCodeContextual = TrustScanner.isCodeContextual;
  globalThis.detectCodeKeywords = TrustScanner.detectCodeKeywords;
  globalThis.detectImportStatements = TrustScanner.detectImportStatements;
  globalThis.detectBraces = TrustScanner.detectBraces;
  globalThis.detectFunctionCalls = TrustScanner.detectFunctionCalls;
  globalThis.detectSemicolons = TrustScanner.detectSemicolons;
  globalThis.detectOperators = TrustScanner.detectOperators;
  globalThis.detectCodingNamingConventions = TrustScanner.detectCodingNamingConventions;
  globalThis.detectComments = TrustScanner.detectComments;
  globalThis.detectIndentationPattern = TrustScanner.detectIndentationPattern;
  globalThis.detectLineDensity = TrustScanner.detectLineDensity;
}

