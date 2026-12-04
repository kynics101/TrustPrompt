# ph_address: known limitations (local notes, added while debugging)

Each entry: what still fails, why, and an example. New entries go at the end.

1. **Lowercase comma part followed by a lowercase noun.** A lowercase comma part ends at punctuation or before a connector word, so a noun that starts the next clause is kept: `i live at 12 rizal st, manila, water is up` gives `12 rizal st, manila, water`. It is still one finding, so the score does not change.
2. **Glued words that are not request words.** Only `please`, `pls`, `kindly`, `thanks` and `call` are split off a glued city name. `Makati Cityregards` or `Makati Cityasap` keep the extra letters in the span.
3. **All-lowercase barangay names that start with a stopword.** `New`, `Old`, `Main`, `Bagong`, `General`... are accepted as the start of a barangay name only when capitalised and followed by a capitalised word. `brgy bagong silang caloocan` is not detected.
4. **Barangay names that start with other stopwords.** Names such as `Brgy. Camp Allen` are rejected because `camp` is a stopword and not in the name-leader list (`PH_AREA_NAME_LEADERS` in patterns.js).
5. **Trailing period.** An address that ends a sentence keeps the period (`Makati City.`). Display only.
6. **Fake / sample markers are read from the same sentence, before the address only.** `here is a sample address: ...` and `use a dummy address like ...` are dropped. A marker placed after the address (`45 Mabini St., Brgy. X, Makati (sample only)`) does not drop it.
7. **Creative-work filter for a full address uses a short word list** (song, album, lyrics, novel, movie, film, episode, poem). Other title words (show, play, single, title, band, track) no longer drop a full address, because they also appear in ordinary questions.
8. **Short addresses (no number, or one part) still go through the generic loose-word filters** in `shouldFilterByContext` (educational, validation, reference...). Without a residence cue, `Brgy. Poblacion, Makati City. is that safe?` is still dropped by the `is that` marker.
