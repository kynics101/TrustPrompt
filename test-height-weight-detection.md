# Height & Weight Detection Test Cases

## Changes Made

### Height Detection (patterns.js - line 2639-2650)

**Improvements:**
1. ✅ Improved regex to catch height in ALL forms (not just "height is 168 cm")
2. ✅ Now matches: "my height is 168 cm", plain "168 cm", "I am 168 cm tall", etc.
3. ✅ Enhanced contextFilter to strictly distinguish PERSON vs OBJECT context
4. ✅ Detects when measurement is about a bike/furniture vs person

**New Regex Pattern:**
```javascript
/\b(?:(?:my\s+)?height|taas|tall|high|i\s+(?:am|'m))?(?:\s+is)?:?\s*(?:(\d{1,2})\s*(?:feet|ft|')\s*(\d{1,2})?\s*(?:inches?|in|")?|(\d{1,3}(?:\.\d{1,2})?)\s*(?:cm|centimeters?|m|meters?))\b|\b(\d{1,3}(?:\.\d{1,2})?)\s*(?:cm|centimeters?|m|meters?)\b/gi
```

**New Context Filter Logic:**
- Detects PERSON context: "my height", "I am 168 cm", "person profile with height", etc.
- Detects OBJECT context: "bike seat", "room 168 cm high", "furniture dimensions", etc.
- Decision: 
  - If ID document context → ALLOW (always PII)
  - If PERSON context → ALLOW
  - If OBJECT context AND NO PERSON context → SUPPRESS
  - If ambiguous → ALLOW (err on side of caution)

### Weight Detection (patterns.js - line 2724+)

**Improvements:**
1. ✅ Similar regex improvement for weight measurements
2. ✅ Matches: "my weight is 70 kg", plain "70 kg", "I weigh 70kg", etc.
3. ✅ Enhanced contextFilter to distinguish PERSON vs OBJECT (packages, food, shipping)
4. ✅ Handles food/recipe contexts, shipping/logistics, product specs

---

## Test Cases for Height

### Should DETECT (✓ ALLOW):
1. "my height is 168 cm" ← **Main fix: This was not being detected before**
2. "Height: 168 cm"
3. "I am 168 cm tall"
4. "5'10\""
5. "I'm 170 cm"
6. "My height 168 cm"
7. Plain "168 cm" in personal context (e.g., bio or profile)
8. "Height in ID document context" (always allowed)
9. "168 cm tall" with person-related words nearby

### Should SUPPRESS (✗ REJECT):
1. "The bike seat is too high at 168 cm" ← **Measurement of object, not person**
2. "Room 168 cm high" ← **Room dimension, not person**
3. "Furniture 168 cm tall" ← **Object specification, not person**
4. "Doorway is 200 cm high" ← **Building measurement**
5. "Ceiling height 168 cm" ← **Room spec**

---

## Test Cases for Weight

### Should DETECT (✓ ALLOW):
1. "My weight is 70 kg"
2. "Weight: 154 lbs"
3. "I weigh 70 kg"
4. "70 kg" in personal/health context
5. "Weight in medical document" (always allowed)
6. "154 lbs" with person-related words

### Should SUPPRESS (✗ REJECT):
1. "Package weighs 70 kg" ← **Object weight, not person**
2. "Shipment 50 kg" ← **Shipping/logistics**
3. "Recipe: 200g flour, 150g sugar" ← **Food/cooking**
4. "Order shipped, 15 kg" ← **Shipping context**
5. "Mango package 25 kg" ← **Product weight**

---

## Verification Steps

To verify the fix works:

1. **Test with your original prompt:**
   - Input: "my height is 168 cm and the seat on this bike is too high"
   - Expected: Height mention "168 cm" is DETECTED (tagged as PII)
   - Expected: Measurement is in PERSON context (from "my height")

2. **Test with bike context:**
   - Input: "The bike seat is too high at 168 cm"
   - Expected: Height mention "168 cm" is SUPPRESSED (not personal info)
   - Expected: Measurement is in OBJECT context (from "bike seat")

3. **Look for log messages:**
   - Check browser console for: `[TrustPrompt/contextFilter] height_mention suppressed` logs
   - These will show why a measurement was suppressed

---

## Technical Notes

- **Word Boundary (`\b`)**: Used to ensure we match complete words, not partial matches
- **Case Insensitivity (`i` flag)**: Handles "cm", "CM", "Cm", etc.
- **Context Window (±150 chars)**: Looks before and after the match to understand context
- **Graceful Fallback**: If contextFilter fails, it defaults to ALLOW (safe for PII)

---

## Related Files Changed

1. **patterns.js** - Line 2639-2650: Height regex & contextFilter
2. **patterns.js** - Line 2724+: Weight regex & contextFilter

Both files follow the same pattern:
- More permissive regex to catch all measurements
- Stricter contextFilter to distinguish personal vs non-personal context
