// age-detector.js — Implicit age detection module for TrustPrompt
//
// This module handles detection of age information when expressed implicitly
// in natural language, without the explicit "years old" suffix.
//
// Patterns detected:
//   1. Implicit age after personal marker: "I'm 29" (without "years old")
//   2. Physical stats context: "I'm 29, 171cm and 70kg"
//   3. Birth year (computed): "I was born in 1995"
//   4. Profile format: "29M" or "29F"
//   5. Future tense: "I'll be 30 next year"

const TrustAgeDetector = (() => {

  // ── VALIDATION HELPERS ─────────────────────────────────────────────────────

  /**
   * Validate if a number is a plausible human age
   * Rejects clearly non-age numbers (too young, too old)
   * Also rejects common false positives like ordinals and time expressions
   * 
   * @param {number|string} candidateNumber - The number to validate
   * @param {Object} options - Optional validation parameters
   * @returns {boolean} true if the number is a valid age
   */
  function validateAge(candidateNumber, options = {}) {
    const num = parseInt(candidateNumber, 10);
    
    // Parse options (allow customization for testing)
    const { minAge = 13, maxAge = 130 } = options;
    
    // Reject: clearly not human age
    if (num < 1 || num > 200) return false;
    
    // Reject: very common false positives from time/ordinals
    // 1st, 2nd, 3rd, 4th (ordinals) — usually preceded by "Chapter", "Day", "Step"
    if (num === 1 || num === 2 || num === 3 || num === 4) return false;
    
    // Reject: 24/7 time notation is extremely common
    if (num === 24 || num === 7) return false;
    
    // Reject: years in common contexts (cost $29, model 2024, etc.)
    // These will be rejected by context checking anyway, but catching early helps performance
    
    // Accept: valid age range (typically 13-130, but customizable)
    return num >= minAge && num <= maxAge;
  }

    /**
     * Extract age from implicit pattern: "I'm 29" or "I'm 29, ..."
     * Checks left context (personal marker) and right context (what follows)
     * 
     * @param {string} text - Full prompt text
     * @param {number} matchIndex - Position where the regex match starts
     * @param {string} number - The extracted number (before validation)
     * @param {string} fullMatch - The full matched text
     * @returns {Object|null} { number, confidence } or null if rejected
     */
    function extractAgeImplicit(text, matchIndex, number, fullMatch) {
      if (!validateAge(number)) return null;
      
      // Find where the number actually appears in the full match
      // For "I'm 29", the number "29" starts at position 4 in the match
      const numberPosInMatch = fullMatch.indexOf(number);
      const numberIndex = matchIndex + numberPosInMatch;
      
      // Check left context: preceded by "I'm", "I am", etc.
      const leftStart = Math.max(0, numberIndex - 30);
      const leftContext = text.substring(leftStart, numberIndex).toLowerCase();
      
      // Personal marker regex: "I'm", "I am", "I'll be" at or near the start of a sentence
      const personalMarkerPattern = /(?:^|\s|\W)(i'?m|i am|i'?ll be)\s*$/;
      if (!personalMarkerPattern.test(leftContext)) {
        return null;  // Not preceded by personal marker
      }
      
      // Check right context: what follows the number?
      const rightStart = numberIndex + number.length;
      const rightEnd = Math.min(text.length, rightStart + 50);
      const rightContext = text.substring(rightStart, rightEnd).toLowerCase();
      
      // REJECT: if followed only by a measurement unit with no comma/punctuation
      // This catches "171 cm" but allows "36, 171 cm" (comma separates age from measurements)
      if (/^\s+(?:cm|kg|lbs?|pounds?|g|stone|feet|inches?)\b/.test(rightContext)) {
        return null;  // This is a measurement, not an age
      }
      
      // Valid following contexts:
      //   ", " — physical stats ("I'm 29, 171cm...")
      //   ", " — age with other info
      //   " and " — continuation
      //   space + gender/descriptor — "I'm 29 male", "I'm 29 years"
      //   punctuation — "I'm 29." or "I'm 29!"
      //   EOL — "I'm 29" (end of line/clause)
      const validFollowingPattern = /^(?:[,.\s;:!?]|and\s|years|male|female|m|f|$)/i;
      
      if (!validFollowingPattern.test(rightContext)) {
        return null;  // Not followed by valid context
      }
      
      return {
        number,
        confidence: 0.95,
        pattern: 'implicit'
      };
    }

  /**
   * Extract age from physical stats context: "I'm 29, 171cm and 70kg"
   * This pattern is high-confidence because height/weight rarely appear without age
   * 
   * @param {string} text - Full prompt text
   * @param {number} matchOffset - Position of the number
   * @param {string} number - The extracted number
   * @returns {Object|null} { number, confidence } or null if rejected
   */
  function extractAgeFromPhysicalStats(text, matchOffset, number) {
    if (!validateAge(number)) return null;
    
    // Look for physical measurements nearby: cm, kg, lbs, feet, inches, height, weight
    const contextStart = Math.max(0, matchOffset - 10);
    const contextEnd = Math.min(text.length, matchOffset + 200);
    const fullContext = text.substring(contextStart, contextEnd).toLowerCase();
    
    // Physical measurement markers
    const hasPhysicalMarkers = /(?:cm|kg|lbs?|pounds?|\bfeet\b|\binches?\b|height|weight)\s*\d+/i.test(fullContext);
    
    if (!hasPhysicalMarkers) {
      return null;  // No physical measurements detected
    }
    
    return {
      number,
      confidence: 0.98,  // Higher confidence — physical stats are strong context
      pattern: 'physical_stats'
    };
  }

  /**
   * Extract age from birth year: "I was born in 1995"
   * Computes implied age from the year
   * 
   * @param {string} year - The birth year (string)
   * @param {Object} options - Optional parameters
   * @returns {Object|null} { number, computed, confidence } or null if invalid
   */
  function extractAgeFromBirthYear(year, options = {}) {
    const currentYear = options.currentYear || new Date().getFullYear();
    const yearNum = parseInt(year, 10);
    
    // Validate it's a reasonable year
    if (yearNum < 1900 || yearNum > currentYear) return null;
    
    const computedAge = currentYear - yearNum;
    
    // Computed age should still be in valid range
    if (!validateAge(computedAge)) return null;
    
    return {
      number: computedAge.toString(),
      computed: true,
      sourceYear: year,
      confidence: 0.80,  // Lower confidence — requires year calculation
      pattern: 'birth_year'
    };
  }

  /**
   * Extract age from profile format: "29M" or "29F"
   * Common in social contexts: age + gender shorthand
   * 
   * @param {string} number - The extracted number
   * @param {string} gender - The gender marker (M or F)
   * @returns {Object|null} { number, confidence } or null if invalid
   */
  function extractAgeFromProfileFormat(number, gender) {
    if (!validateAge(number)) return null;
    
    // Gender must be single letter M or F
    if (!['m', 'f'].includes(gender.toLowerCase())) return null;
    
    return {
      number,
      gender: gender.toUpperCase(),
      confidence: 0.92,
      pattern: 'profile_format'
    };
  }

  /**
   * Extract age from future-tense context: "I'll be 30 next year"
   * Confidence is lower — user is describing a future state
   * 
   * @param {string} number - The extracted number
   * @param {string} fullMatch - The full matched text for context analysis
   * @returns {Object|null} { number, confidence } or null if invalid
   */
  function extractAgeFromFutureTense(number, fullMatch) {
    if (!validateAge(number)) return null;
    
    // Verify it matches the pattern: "I will/I'll be X next/this year"
    if (!/(?:i\s+(?:will\s+)?be|i'?ll be)\s+\d+\s+(?:next|this)\s+year/i.test(fullMatch)) {
      return null;
    }
    
    return {
      number,
      confidence: 0.75,  // Lower confidence — speculative/future
      pattern: 'future_tense'
    };
  }

  /**
   * Check if an extracted age value should be suppressed
   * (filtered as a false positive)
   * 
   * @param {string} extractedText - The full text that was extracted
   * @param {string} number - The age number itself
   * @param {string} pattern - The pattern type that matched
   * @returns {boolean} true if this should be suppressed
   */
  function shouldSuppressAgeMatch(extractedText, number, pattern) {
    const lower = extractedText.toLowerCase();
    
    // Suppress if preceded by cost/price context
    if (/\$|cost|price|fee|charge|rate|per/.test(lower)) return true;
    
    // Suppress if it's clearly about a time period ("24 hours", "7 days", "30 minutes")
    if (/(?:hours?|minutes?|seconds?|days?|weeks?|years?|months?|times?)\b/.test(lower)) return true;
    
    // Suppress if preceded by "version", "model", "room", "chapter", "question"
    if (/(?:version|model|room|chapter|question|page|step|rule|law|code|article|section)\s+\d/i.test(lower)) return true;
    
    // For profile format, suppress if not at sentence start
    if (pattern === 'profile_format' && !/^(?:\s*\()?/.test(extractedText)) return true;
    
    return false;
  }

  /**
   * Build a consolidated regex for all implicit age patterns
   * Called once at module load time for performance
   * 
   * @returns {Object} Object with individual regex patterns
   */
  function buildAgeRegexPatterns() {
    return {
      // Pattern 1: "I'm 29" (implicit, no "years old")
      implicitAge: /(?:^|\s|\W)(i'?m|i am)\s+(\d{1,2})(?=[,.\s;:!?\n]|and\s|years|$)/gi,
      
      // Pattern 2: "I'm 29, [height] and [weight]"
      physicalStats: /(?:^|\s|\W)(i'?m|i am)\s+(\d{1,2}),\s+([^,]+?)\s+and\s+(\d+(?:\s*kg|lbs?|pounds?))/gi,
      
      // Pattern 3: "born in 1995" or "i was born 1995"
      birthYear: /(?:(?:i\s+)?was\s+)?born\s+(?:in\s+)?(\d{4})/gi,
      
      // Pattern 4: "29M" or "29F" (profile format at sentence start)
      profileFormat: /^(\d{1,2})\s*([mf])\b/gi,
      
      // Pattern 5: "I'll be 30 next/this year"
      futureAge: /(?:i\s+(?:will\s+)?be|i'?ll\s+be)\s+(\d{1,2})\s+(?:next|this)\s+year/gi
    };
  }

  // ── PUBLIC API ───────────────────────────────────────────────────────────

  const publicAPI = {
    /**
     * Validate if a number is a plausible age
     * @param {number|string} num
     * @returns {boolean}
     */
    validateAge,

    /**
     * Extract age from various implicit patterns
     * Returns the first valid match found
     * 
     * @param {string} text - The prompt text to scan
     * @param {Object} options - Optional parameters (minAge, maxAge, currentYear)
     * @returns {Object|null} { number, confidence, pattern } or null
     */
    detectImplicitAge: function(text, options = {}) {
      if (!text || typeof text !== 'string') return null;
      
      const patterns = buildAgeRegexPatterns();
      let match;
      
      // Try implicit age: "I'm 29"
      patterns.implicitAge.lastIndex = 0;
      match = patterns.implicitAge.exec(text);
      if (match) {
        const result = extractAgeImplicit(text, match.index, match[2], match[0]);
        if (result && !shouldSuppressAgeMatch(match[0], match[2], result.pattern)) {
          return result;
        }
      }
      
      // Try physical stats: "I'm 29, 171cm and 70kg"
      patterns.physicalStats.lastIndex = 0;
      match = patterns.physicalStats.exec(text);
      if (match) {
        const result = extractAgeFromPhysicalStats(text, match.index, match[2]);
        if (result && !shouldSuppressAgeMatch(match[0], match[2], result.pattern)) {
          return result;
        }
      }
      
      // Try birth year: "born in 1995"
      patterns.birthYear.lastIndex = 0;
      match = patterns.birthYear.exec(text);
      if (match) {
        const result = extractAgeFromBirthYear(match[1], options);
        if (result && !shouldSuppressAgeMatch(match[0], match[1], result.pattern)) {
          return result;
        }
      }
      
      // Try profile format: "29M" or "29F"
      patterns.profileFormat.lastIndex = 0;
      match = patterns.profileFormat.exec(text);
      if (match) {
        const result = extractAgeFromProfileFormat(match[1], match[2]);
        if (result && !shouldSuppressAgeMatch(match[0], match[1], result.pattern)) {
          return result;
        }
      }
      
      // Try future tense: "I'll be 30 next year"
      patterns.futureAge.lastIndex = 0;
      match = patterns.futureAge.exec(text);
      if (match) {
        const result = extractAgeFromFutureTense(match[1], match[0]);
        if (result && !shouldSuppressAgeMatch(match[0], match[1], result.pattern)) {
          return result;
        }
      }
      
      return null;  // No valid age pattern found
    },

    /**
     * Get all patterns that match in the text (for testing)
     * @param {string} text
     * @returns {Array<Object>}
     */
    detectAllAges: function(text, options = {}) {
      if (!text || typeof text !== 'string') return [];
      
      const results = [];
      const patterns = buildAgeRegexPatterns();
      let match;
      
      // Implicit age
      patterns.implicitAge.lastIndex = 0;
      while ((match = patterns.implicitAge.exec(text)) !== null) {
        const result = extractAgeImplicit(text, match.index, match[2], match[0]);
        if (result && !shouldSuppressAgeMatch(match[0], match[2], result.pattern)) {
          results.push(result);
        }
      }
      
      // Physical stats
      patterns.physicalStats.lastIndex = 0;
      while ((match = patterns.physicalStats.exec(text)) !== null) {
        const result = extractAgeFromPhysicalStats(text, match.index, match[2]);
        if (result && !shouldSuppressAgeMatch(match[0], match[2], result.pattern)) {
          results.push(result);
        }
      }
      
      // Birth year
      patterns.birthYear.lastIndex = 0;
      while ((match = patterns.birthYear.exec(text)) !== null) {
        const result = extractAgeFromBirthYear(match[1], options);
        if (result && !shouldSuppressAgeMatch(match[0], match[1], result.pattern)) {
          results.push(result);
        }
      }
      
      // Profile format
      patterns.profileFormat.lastIndex = 0;
      while ((match = patterns.profileFormat.exec(text)) !== null) {
        const result = extractAgeFromProfileFormat(match[1], match[2]);
        if (result && !shouldSuppressAgeMatch(match[0], match[1], result.pattern)) {
          results.push(result);
        }
      }
      
      // Future tense
      patterns.futureAge.lastIndex = 0;
      while ((match = patterns.futureAge.exec(text)) !== null) {
        const result = extractAgeFromFutureTense(match[1], match[0]);
        if (result && !shouldSuppressAgeMatch(match[0], match[1], result.pattern)) {
          results.push(result);
        }
      }
      
      return results;
    }
  };

  return publicAPI;
})();

// Export for use in content scripts and workers
if (typeof module !== 'undefined' && module.exports) {
  module.exports = TrustAgeDetector;
}
