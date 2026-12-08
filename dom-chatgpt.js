// dom-chatgpt.js — TrustPrompt ChatGPT DOM driver v0.0.6
/* global TrustWorkerBridge, TrustUI, chrome */

console.log("[TrustPrompt] ChatGPT driver loaded");

const TP_CHATGPT = (() => {

  const DEBOUNCE_MS          = 400;
  const OBSERVER_DEBOUNCE_MS = 120;

  // ── Scan state machine ────────────────────────────────────────────────────
  // IDLE     → box empty / freshly loaded, no pending scan
  // PENDING  → user typed, debounce timer is running
  // SCANNING → debounce fired, worker is running
  // DONE     → scan completed, lastResult is valid
  const STATE = { IDLE: "IDLE", PENDING: "PENDING", SCANNING: "SCANNING", DONE: "DONE" };
  let scanState      = STATE.IDLE;

  let promptBox          = null;
  let debounceTimer      = null;
  let observerDebounce   = null;
  let lastScannedText    = "";
  let pendingScanPromise = null;
  let lastResult         = null;

  // ── Consent gate ─────────────────────────────────────────────────────────
  // TrustPrompt does nothing on this page until the user allows it and it is
  // not paused (see consent-state.js). Every listener below checks this flag.
  let tpActive = false;

  // ── Scan token system (for interruption handling) ──────────────────────────
  let scanToken = 0;
  let activeScanToken = null;

  // Track which elements already have listeners so we never double-attach
  const listenedElements = new WeakSet();

  // ── Performance tracking ──────────────────────────────────────────────────
  let performanceMarkers = {};

  function markStart(label) {
    performance.mark(`${label}-start`);
    performanceMarkers[label] = performance.now();
  }

  function markEnd(label) {
    performance.mark(`${label}-end`);
    const duration = performance.now() - performanceMarkers[label];
    console.log(`[TrustPrompt/Performance] ${label}: ${duration.toFixed(2)}ms`);
    performanceMarkers[`${label}-duration`] = duration;
    return duration;
  }

  function reportScanTiming() {
    const total = performanceMarkers['scan-total-duration'] || 0;
    const workerCall = performanceMarkers['scan-worker-call-duration'] || 0;
    const resultApply = performanceMarkers['scan-result-apply-duration'] || 0;
    
    console.group("[TrustPrompt/Performance] Scan Timeline Summary");
    console.log(`Total scan time: ${total.toFixed(2)}ms`);
    console.log(`  ├─ Worker call (async): ${workerCall.toFixed(2)}ms`);
    console.log(`  └─ Result rendering: ${resultApply.toFixed(2)}ms`);
    console.groupEnd();
  }

  // ── 1. CASCADING SELECTOR ─────────────────────────────────────────────────

  function findPromptBox() {
    // Priority 0 — Check the actively focused element first
    // This ensures we pick the textbox the user is currently typing in,
    // not an earlier message box that's scrolled up in the conversation.
    const activeEl = document.activeElement;
    if (activeEl && isVisible(activeEl)) {
      if (
        activeEl.tagName === "TEXTAREA" ||
        activeEl.tagName === "INPUT" ||
        (activeEl.tagName === "DIV" && activeEl.contentEditable === "true")
      ) {
        console.log("[TP/chatgpt] Found via activeElement (focused)");
        return activeEl;
      }
    }

    // Layer 1 — ARIA / Role
    for (const sel of [
      '[aria-label="Message ChatGPT"]', '[aria-label="Send a message"]',
      '[aria-label="Message"]', 'div[contenteditable="true"][aria-label]',
      'div[contenteditable="true"][role="textbox"]',
      '[aria-describedby*="prompt"]', '[role="textbox"]'
    ]) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) { console.log("[TP/chatgpt] ARIA:", sel); return el; }
    }
    // Layer 2 — Form anchor
    for (const sel of [
      'main form div[contenteditable="true"]', 'main form textarea',
      'form div[contenteditable="true"]', 'form textarea'
    ]) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) { console.log("[TP/chatgpt] Form:", sel); return el; }
    }
    // Layer 3 — Attribute wildcard
    const wc = document.querySelectorAll(
      '[id*="prompt"],[id*="composer"],[id*="chat-input"],[id*="message-input"],' +
      '[class*="ProseMirror"],[class*="composer"],[class*="chat-input"]'
    );
    for (const el of wc) {
      if ((el.tagName === "TEXTAREA" || el.contentEditable === "true") && isVisible(el)) {
        console.log("[TP/chatgpt] Wildcard"); return el;
      }
    }
    // Layer 4 — Visible text / placeholder proximity + send-button sibling
    const edits = document.querySelectorAll('textarea,div[contenteditable="true"]');
    for (const el of edits) {
      if (/message|prompt|ask|type|send/i.test(el.getAttribute("placeholder") || "") && isVisible(el)) {
        console.log("[TP/chatgpt] Placeholder"); return el;
      }
    }
    const sb = findSendButton();
    if (sb) {
      const c = sb.closest('form,[class*="composer"],[class*="input"]');
      if (c) { const i = c.querySelector('textarea,div[contenteditable="true"]');
               if (i && isVisible(i)) { console.log("[TP/chatgpt] SendSibling"); return i; } }
    }
    // Layer 5 — Last resort: first visible editable
    for (const el of edits) {
      if (isVisible(el)) { console.warn("[TP/chatgpt] Fallback"); return el; }
    }
    return null;
  }

  // ── 1b. EVENT-PROXIMITY DETECTION ─────────────────────────────────────────
  // If findPromptBox() returned null (UI changed), we piggyback on focus and
  // keydown events: the first editable element the user interacts with is
  // adopted as the prompt box. This is our "keyboard / mouse event" fallback.

  function onProximityEvent(e) {
    if (!tpActive) return;
    if (promptBox && isVisible(promptBox)) return; // already have a valid box
    const t = e.target;
    if (!t || !(t.tagName === "TEXTAREA" || t.contentEditable === "true")) return;
    if (!isVisible(t)) return;
    console.log("[TP/chatgpt] ProximityEvent — adopting element via", e.type);
    adoptPromptBox(t);
  }

  document.addEventListener("focusin", onProximityEvent, true);
  document.addEventListener("keydown", (e) => {
    // Only fire when no box yet and a printable key is pressed
    if (promptBox && isVisible(promptBox)) return;
    if (e.key.length !== 1 && e.key !== "Backspace") return;
    onProximityEvent(e);
  }, true);

  function findSendButton() {
    return (
      document.querySelector('button[aria-label="Send prompt"]')  ||
      document.querySelector('button[aria-label="Send message"]') ||
      document.querySelector('button[data-testid="send-button"]') ||
      [...document.querySelectorAll("button")].find(b =>
        /^send$/i.test((b.getAttribute("aria-label") || b.textContent).trim()))
    );
  }

  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect(), s = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  }

  // ── 2. TEXT HELPERS ───────────────────────────────────────────────────────

  // Reads the composer with innerText (a textarea: value). In a rich-text composer every line is a block element, so innerText returns
  // "\n" for a soft break and "\n\n" between paragraphs: the line breaks survive, and normalizePath_C collapses them later.
  // Debug mode (localStorage "tp-debug" = "1") logs what was read, with the element structure, as JSON.
  function extractText(el) {
    const t = (!el ? "" : (el.tagName === "TEXTAREA" ? el.value : el.innerText)) || "";
    try {
      if (el && localStorage.getItem("tp-debug") === "1") {
        console.log("[TrustPrompt/composer] " + JSON.stringify({ tag: el.tagName, innerText: t, textContent: el.textContent, p: el.querySelectorAll("p").length, br: el.querySelectorAll("br").length, div: el.querySelectorAll("div").length }));
      }
    } catch (_) { /* debug only */ }
    return t;
  }

  function buildSafeText(orig, findings) {
    let safe = orig;
    for (const f of [...findings].sort((a,b) => b.rawMatch.length - a.rawMatch.length)) {
      const e = f.rawMatch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      safe = safe.replace(new RegExp(e, "g"), f.safeVersion);
    }
    return safe;
  }

  // ── 3. SCAN ───────────────────────────────────────────────────────────────

  let allowSubmit = false; // Flag to control whether submission is allowed

  function triggerScan(rawText) {
    // Performance tracking START
    markStart('scan-total');
    
    // Increment scan token and mark as active
    scanToken++;
    activeScanToken = scanToken;
    const currentToken = scanToken;  // Capture in closure
    
    console.log("[TP/chatgpt] triggerScan called with:", rawText.substring(0, 50), "token:", currentToken);
    scanState          = STATE.SCANNING;
    lastScannedText    = rawText;
    allowSubmit        = false; // Block submission while scanning
    updateSendButtonState();
    
    console.log("[TP/chatgpt] typeof TrustWorkerBridge:", typeof TrustWorkerBridge);
    
    if (typeof TrustWorkerBridge === 'undefined') {
      console.error("[TP/chatgpt] TrustWorkerBridge is not defined!");
      const fallback = { findings: [], riskLevel: "none", score: 0 };
      applyResult(fallback, rawText);
      markEnd('scan-total');
      reportScanTiming();
      return Promise.resolve(fallback);
    }
    
    try {
      console.log("[TP/chatgpt] Calling TrustWorkerBridge.scan()");
      markStart('scan-worker-call');
      pendingScanPromise = TrustWorkerBridge.scan(rawText)
        .then(result => {
          markEnd('scan-worker-call');
          
          // Only apply result if this scan is still the active one
          if (currentToken !== activeScanToken) {
            console.log("[TP/chatgpt] Scan interrupted, discarding stale results (token mismatch)");
            return result;  // Don't apply
          }
          
          console.log("[TP/chatgpt] Scan promise resolved");
          
          markStart('scan-result-apply');
          scanState  = STATE.DONE;
          lastResult = result;
          allowSubmit = true; // Allow submission after scan completes
          applyResult(result, rawText);
          updateSendButtonState();
          markEnd('scan-result-apply');
          
          markEnd('scan-total');
          reportScanTiming();  // Report the timing summary
          
          return result;
        })
        .catch(err => {
          console.error("[TP/chatgpt] scan promise rejected:", err);
          markEnd('scan-worker-call');
          
          // Don't apply fallback if this scan was interrupted
          if (currentToken !== activeScanToken) {
            console.log("[TP/chatgpt] Scan interrupted before completion, ignoring error");
            return;
          }
          
          const fallback = { findings: [], riskLevel: "none", score: 0 };
          
          markStart('scan-result-apply');
          scanState  = STATE.DONE;
          lastResult = fallback;
          allowSubmit = true; // Allow submission after scan completes
          applyResult(fallback, rawText);
          updateSendButtonState();
          markEnd('scan-result-apply');
          
          markEnd('scan-total');
          reportScanTiming();  // Report the timing summary
          
          return fallback;
        });
    } catch (syncError) {
      console.error("[TP/chatgpt] sync error calling TrustWorkerBridge.scan():", syncError);
      const fallback = { findings: [], riskLevel: "none", score: 0 };
      scanState  = STATE.DONE;
      lastResult = fallback;
      allowSubmit = true; // Allow submission after scan completes
      applyResult(fallback, rawText);
      markEnd('scan-total');
      reportScanTiming();
      return Promise.resolve(fallback);
    }
    
    return pendingScanPromise;
  }

  function updateSendButtonState() {
    const btn = findSendButton();
    if (!btn) return;
    if (scanState === STATE.SCANNING || !allowSubmit) {
      console.log("[TP/chatgpt] Disabling send button — scan in progress");
      btn.disabled = true;
      btn.setAttribute("data-disabled-by-trustprompt", "true");
      btn.style.opacity = "0.5";
      btn.style.pointerEvents = "none";
    } else {
      console.log("[TP/chatgpt] Enabling send button");
      btn.disabled = false;
      btn.removeAttribute("data-disabled-by-trustprompt");
      btn.style.opacity = "1";
      btn.style.pointerEvents = "auto";
    }
  }

  function applyResult(result, rawText) {
    const { findings, riskLevel } = result;
    const safeText   = buildSafeText(rawText, findings);
    const composerEl = getComposerCard();
    TrustUI.update(riskLevel, findings, safeText, promptBox, composerEl, sendAnyway, useSafeVersion);
    chrome.runtime.sendMessage({ type: "SCAN_RESULT", riskLevel, findings, rawText });
  }

  // ── USE SAFE VERSION ───────────────────────────────────────────────────────
  // Called by the "Use Safe Version" button. Replaces the whole prompt in the
  // message box with the masked text. Typing the text in through the browser's
  // editing command makes the page's editor treat it as user input, so the
  // normal input listener fires and the new text is rescanned automatically.
  // Returns true when the box now holds the safe text.
  function useSafeVersion(safeText) {
    const done = replacePromptText(safeText);
    showToast(done
      ? "Your message was replaced with the safe version. Sensitive details are masked."
      : "Couldn't edit the message box. The safe version was copied, so paste it to replace your message.",
      done ? "success" : undefined);
    return done;
  }

  function replacePromptText(safeText) {
    if (!promptBox || !safeText) return false;
    // (this box is never locked read-only, so no unlock is needed)
    promptBox.focus();

    const same = () => extractText(promptBox).replace(/\s+/g, " ").trim() ===
                       safeText.replace(/\s+/g, " ").trim();

    if (promptBox.tagName === "TEXTAREA") {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(promptBox, safeText);
      promptBox.dispatchEvent(new Event("input", { bubbles: true }));
      return same();
    }

    // Rich-text box: the composer text reads "\n\n" between paragraphs, but one
    // "\n" is enough to start a new paragraph when typing it in.
    const typed = safeText.replace(/\n{2,}/g, "\n");
    const sel   = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(promptBox);
    sel.removeAllRanges();
    sel.addRange(range);

    let ok = false;
    try { ok = document.execCommand("insertText", false, typed); } catch (_) { ok = false; }
    if (ok && same()) return true;

    // Fallback: simulate a paste of plain text over the selection.
    try {
      const sel2 = window.getSelection();
      const r2   = document.createRange();
      r2.selectNodeContents(promptBox);
      sel2.removeAllRanges();
      sel2.addRange(r2);
      const dt = new DataTransfer();
      dt.setData("text/plain", typed);
      promptBox.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch (_) { /* fall through to the check below */ }
    return same();
  }
  // ── SEND ANYWAY ────────────────────────────────────────────────────────────
  // Submit the user's original prompt immediately, exactly like the native send
  // button. Clears the submission gate so our own interceptors let the click
  // through, then clicks the site's send button (the send primitive used
  // everywhere else in this driver). Finally clears the TrustPrompt UI.
  function sendAnyway() {
    allowSubmit = true;
    scanState   = STATE.DONE;
    updateSendButtonState();

    const btn = findSendButton();
    if (btn) {
      console.log("[TP/chatgpt] Send Anyway — clicking native send button");
      btn.click();
    } else {
      console.warn("[TP/chatgpt] Send Anyway — send button not found");
    }

    // Tear down the TrustPrompt UI completely rather than resetting to a "none"
    // badge. The prompt box is cleared and the composer reflows as the response
    // renders; a persisted badge would be repositioned over the response
    // content. teardown() removes the badge and clears _currentInputEl so the
    // scroll/resize repositioner no-ops. The driver re-establishes the badge on
    // the next input/scan via its listeners.
    TrustUI.teardown();
    chrome.runtime.sendMessage({ type: "UPDATE_BADGE", riskLevel: "active" });
  }

  // Walk up from the textarea to find the outermost card/form wrapper
  function getComposerCard() {
    if (!promptBox) return promptBox;
    let el = promptBox.parentElement, best = el;
    while (el && el !== document.body) {
      const r = el.getBoundingClientRect();
      if (r.width > 400) { best = el; break; }
      best = el;
      el = el.parentElement;
    }
    return best;
  }

  // Legacy alias used in init/observer
  function getComposerWrapper() { return getComposerCard(); }

  // ── SCAN INTERRUPTION ─────────────────────────────────────────────────────
  // Interrupt the current scan when user types (except Enter/Shift+Enter)
  // This allows users to continue typing while analysis is in progress
  
  function interruptScan() {
    if (scanState !== STATE.SCANNING) return;
    
    console.log("[TP/chatgpt] Scan interrupted by keystroke");
    
    // Mark current scan as stale (results will be discarded when they arrive)
    activeScanToken = null;
    
    // Reset state to PENDING (debounce will handle next scan)
    scanState = STATE.PENDING;
    
    // Clear any existing debounce timer
    clearTimeout(debounceTimer);
    
    // Re-enable promptBox for typing immediately
    // For ChatGPT, we don't have the lock/unlock functions, so just focus
    if (promptBox) {
      promptBox.focus();
    }
    updateSendButtonState();
    
    // Show user feedback
    showToast("Keystroke detected — restarting analysis");
    
    // Restart 400ms debounce timer for new scan
    debounceTimer = setTimeout(() => {
      if (!promptBox) return;
      const rawText = extractText(promptBox);
      console.log("[TP/chatgpt] Debounce (after interrupt) fired, text:", rawText.substring(0, 50));
      
      if (!rawText.trim()) {
        scanState = STATE.IDLE;
        TrustUI.reset(promptBox);
        chrome.runtime.sendMessage({ type: "UPDATE_BADGE", riskLevel: "active" });
        lastScannedText = ""; 
        return;
      }
      
      if (rawText === lastScannedText) {
        console.log("[TP/chatgpt] Text unchanged after interrupt, scan still DONE");
        scanState = STATE.DONE;
        return;
      }
      
      console.log("[TP/chatgpt] Debounce triggered after interrupt - starting new scan");
      scanState = STATE.SCANNING;
      allowSubmit = false;
      triggerScan(rawText);
    }, DEBOUNCE_MS);
  }

  // ── 4. SUBMIT BLOCKING ────────────────────────────────────────────────────
  //
  // Simple approach: only block when scan is PENDING (hasn't started yet).
  // If scan is SCANNING or DONE, let it through.
  // When user presses Enter during PENDING, cancel debounce and trigger scan NOW.

  // variant "success" = light green toast with a progress line that shows when it will close.
  // Any other value keeps the original orange toast.
  function showToast(message, variant) {
    const success  = variant === "success";
    const duration = success ? 4000 : 3000;
    // Remove any existing toast
    const existing = document.getElementById("tp-submit-toast");
    if (existing) existing.remove();

    const toast = document.createElement("div");
    toast.id = "tp-submit-toast";
    toast.setAttribute("style", 
      "position:fixed !important;" +
      "bottom:20px !important;" +
      "left:50% !important;" +
      "transform:translateX(-50%) !important;" +
      "background:" + (success ? "#15803d" : "#f97316") + " !important;" +
      "color:#fff !important;" +
      "overflow:hidden !important;" +
      "padding:12px 20px !important;" +
      "border-radius:12px !important;" +
      "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif !important;" +
      "font-size:13px !important;" +
      "font-weight:500 !important;" +
      "z-index:99999 !important;" +
      "box-shadow:0 4px 12px rgba(0,0,0,0.3) !important;" +
      "pointer-events:auto !important;"
    );

    // Add animation style if not present
    if (!document.getElementById("tp-toast-styles")) {
      const style = document.createElement("style");
      style.id = "tp-toast-styles";
      style.textContent = `
        @keyframes tp-slideUp {
          from {
            opacity: 0;
            transform: translateX(-50%) translateY(20px);
          }
          to {
            opacity: 1;
            transform: translateX(-50%) translateY(0);
          }
        }
        #tp-submit-toast {
          animation: tp-slideUp 0.3s ease-out !important;
        }
      `;
      document.head.appendChild(style);
    }

    toast.textContent = message;

    if (success) {
      // Easier to read on dark pages: outline, slightly larger bold text, short pop-up entrance.
      toast.style.setProperty("border", "1px solid #4ade80", "important");
      toast.style.setProperty("font-size", "14px", "important");
      toast.style.setProperty("font-weight", "600", "important");
      toast.style.setProperty("animation", "tp-popIn 0.35s cubic-bezier(0.34, 1.56, 0.64, 1) both", "important");
      if (!document.getElementById("tp-toast-progress-styles")) {
        const ps = document.createElement("style");
        ps.id = "tp-toast-progress-styles";
        ps.textContent = "@keyframes tp-toastProgress { from { width: 100%; } to { width: 0%; } } " +
          "@keyframes tp-popIn { 0% { opacity: 0; transform: translateX(-50%) translateY(16px) scale(0.92); } " +
          "100% { opacity: 1; transform: translateX(-50%) translateY(0) scale(1); } }";
        document.head.appendChild(ps);
      }
      const line = document.createElement("div");
      line.setAttribute("style",
        "position:absolute !important;left:0 !important;bottom:0 !important;height:3px !important;" +
        "background:#86efac !important;width:100% !important;" +
        "animation:tp-toastProgress " + duration + "ms linear forwards !important;"
      );
      toast.appendChild(line);
    }

    document.body.appendChild(toast);
    console.log("[TP/chatgpt] Toast shown:", message);

    // Auto-remove after 3 seconds
    setTimeout(() => {
      if (toast.parentElement) toast.remove();
    }, duration);
  }

  function handleSubmitAttempt(e) {
    if (!promptBox) return;
    const raw = extractText(promptBox);
    if (!raw.trim()) return; // empty box — let it through

    // ALWAYS prevent Enter from going through initially
    if (e && e.key === "Enter") {
      e.preventDefault();
      e.stopImmediatePropagation();
    }

    // If scan is already DONE, allow submit
    if (scanState === STATE.DONE) {
      console.log("[TP/chatgpt] handleSubmitAttempt — scan DONE, allowing through");
      if (e && e.key === "Enter") {
        const btn = findSendButton();
        if (btn) {
          console.log("[TP/chatgpt] Clicking send button since scan is complete");
          btn.click();
        }
      }
      return;
    }

    // If scan is SCANNING, wait for it to complete before allowing submit
    if (scanState === STATE.SCANNING) {
      console.log("[TP/chatgpt] handleSubmitAttempt — state is SCANNING, waiting for completion");
      // Don't show toast - just wait quietly
      return;
    }

    // We're in PENDING or IDLE — trigger scan immediately
    console.log("[TP/chatgpt] handleSubmitAttempt — state is", scanState, ", triggering scan immediately");
    
    // Cancel debounce and scan immediately
    clearTimeout(debounceTimer);
    scanState = STATE.SCANNING;
    TrustUI.setScanning(promptBox);
    triggerScan(raw);
  }

  // ── 5. INPUT LISTENER ────────────────────────────────────────────────────

  function onInput() {
    if (!tpActive) return;
    console.log("[TP/chatgpt] onInput triggered");
    
    // If scan is done, check if text has changed
    if (scanState === STATE.DONE) {
      const currentText = extractText(promptBox);
      if (currentText === lastScannedText) {
        console.log("[TP/chatgpt] onInput ignored — text unchanged, scan still DONE");
        return;
      }
      // Text has changed, so reset and trigger new scan
      console.log("[TP/chatgpt] Text changed after scan completed, triggering new scan");
      TrustUI.setScanning(promptBox);
      clearTimeout(debounceTimer);
      scanState = STATE.PENDING;
      lastResult = null;
    } else {
      // Normal path when not in DONE state
      TrustUI.setScanning(promptBox);
      clearTimeout(debounceTimer);
      scanState = STATE.PENDING;
      lastResult = null;
    }

    debounceTimer = setTimeout(() => {
      if (!promptBox) return;
      const rawText = extractText(promptBox);
      console.log("[TP/chatgpt] Debounce fired, text:", rawText.substring(0, 50));
      if (!rawText.trim()) {
        scanState = STATE.IDLE;
        TrustUI.reset(promptBox);
        chrome.runtime.sendMessage({ type: "UPDATE_BADGE", riskLevel: "active" });
        lastScannedText = ""; 
        return;
      }
      if (rawText === lastScannedText) {
        console.log("[TP/chatgpt] Text unchanged, skipping scan");
        scanState = STATE.DONE;
        return;
      }
      console.log("[TP/chatgpt] Triggering scan");
      triggerScan(rawText);
    }, DEBOUNCE_MS);
  }

  function attachListeners(el) {
    if (listenedElements.has(el)) {
      console.log("[TP/chatgpt] Listeners already attached to this element");
      return; // idempotent guard
    }
    listenedElements.add(el);
    console.log("[TP/chatgpt] Attaching input/keyup/paste listeners to element:", el.tagName, el.className.slice(0, 50));
    el.addEventListener("input",  onInput);
    el.addEventListener("keyup",  onInput);
    el.addEventListener("paste", () => {
      // Clear debounce timer and reset scan state when pasting new content
      clearTimeout(debounceTimer);
      scanState = STATE.IDLE;
      lastScannedText = "";
      lastResult = null;
      allowSubmit = false;
      setTimeout(onInput, 0);
    });
    
    // Attach Enter key handler with proper blocking
    el.addEventListener("keydown", (e) => {
      if (!tpActive) return; // inactive: let the keystroke through untouched
      // ── INTERRUPTION: Shift+Enter during SCANNING interrupts scan ──────────
      // Plain Enter during SCANNING still blocks (prevents submission)
      if (scanState === STATE.SCANNING) {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          
          // Shift+Enter: interrupt scan and insert line break
          if (e.shiftKey) {
            console.log("[TP/chatgpt] Shift+Enter during SCANNING — interrupting for line break");
            interruptScan();
            
            // Manually insert line break
            setTimeout(() => {
              if (promptBox && promptBox.contentEditable === "true") {
                document.execCommand("insertText", false, "\n");
              }
            }, 0);
            return false;
          }
          
          // Plain Enter: block it (prevent submission without scan)
          console.log("[TP/chatgpt] Enter pressed during SCANNING — blocking (no submit without scan)");
          return false;
        }
        
        // Any other key: interrupt the scan
        if (e.key.length === 1 || e.key === "Backspace" || e.key === "Delete") {
          console.log("[TP/chatgpt] Interruption key pressed during SCANNING:", e.key);
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          
          // Interrupt the scan and let the keystroke through
          interruptScan();
          
          // Re-enable the promptBox and allow the character to be typed
          setTimeout(() => {
            if (promptBox && promptBox.contentEditable === "true") {
              // Manually insert the character for contentEditable elements
              // (since we prevented default, the character won't appear automatically)
              if (e.key.length === 1) {
                document.execCommand("insertText", false, e.key);
              } else if (e.key === "Backspace") {
                document.execCommand("delete", false);
              } else if (e.key === "Delete") {
                document.execCommand("forwardDelete", false);
              }
            }
          }, 0);
          
          return false;
        }
      }
      
      // ── NORMAL ENTER KEY HANDLING ─────────────────────────────────────────
      if (e.key !== "Enter" || e.shiftKey) return;
      
      console.log("[TP/chatgpt] Enter pressed — allowSubmit:", allowSubmit, "scanState:", scanState);
      
      // Block if scanning or not allowed
      if (scanState === STATE.SCANNING || !allowSubmit) {
        console.log("[TP/chatgpt] Enter BLOCKED");
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        
        // If PENDING, trigger immediate scan
        if (scanState === STATE.PENDING) {
          console.log("[TP/chatgpt] PENDING — triggering immediate scan");
          clearTimeout(debounceTimer);
          const raw = extractText(promptBox);
          if (raw.trim()) {
            scanState = STATE.SCANNING;
            allowSubmit = false;
            TrustUI.setScanning(promptBox);
            triggerScan(raw);
          }
        }
        return false;
      }
      
      // Allow Enter to proceed by clicking the send button
      console.log("[TP/chatgpt] Enter allowed — clicking send button");
      const btn = findSendButton();
      if (btn) {
        e.preventDefault();
        btn.click();
      }
    }, true);
    
    // Hijack the send button to control submission
    hijackSendButton();
    
    console.log("[TP/chatgpt] Listeners attached successfully");
  }

  // Intercept the send button's actual click handler
  function hijackSendButton() {
    setTimeout(() => {
      const btn = findSendButton();
      if (!btn) {
        console.log("[TP/chatgpt] Send button not found, retrying...");
        setTimeout(hijackSendButton, 200);
        return;
      }
      
      // Store original click handler if it exists
      const originalOnClick = btn.onclick;
      
      // Replace with our gated version using addEventListener (CSP-compliant)
      const sendButtonClickHandler = function(e) {
        console.log("[TP/chatgpt] Send button clicked — allowSubmit:", allowSubmit, "scanState:", scanState);
        
        if (!allowSubmit || scanState === STATE.SCANNING) {
          console.log("[TP/chatgpt] Send button click BLOCKED");
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          
          // If PENDING, trigger immediate scan
          if (scanState === STATE.PENDING) {
            console.log("[TP/chatgpt] Triggering immediate scan before send");
            clearTimeout(debounceTimer);
            const raw = extractText(promptBox);
            if (raw.trim()) {
              scanState = STATE.SCANNING;
              allowSubmit = false;
              TrustUI.setScanning(promptBox);
              triggerScan(raw);
            }
          }
          return false;
        }
        
        // Call original handler if it exists
        if (originalOnClick) {
          console.log("[TP/chatgpt] Allowing send button click — calling original handler");
          return originalOnClick.call(this, e);
        }
      };
      
      // Remove old onclick and use addEventListener instead (CSP-compliant)
      btn.onclick = null;
      btn.addEventListener("click", sendButtonClickHandler, true);
      
      console.log("[TP/chatgpt] Send button hijacked successfully");
    }, 100);
  }

  // Central helper: switch to a new prompt box, tear down old UI, re-attach
  function adoptPromptBox(el) {
    if (!tpActive) return;
    if (el === promptBox) return;
    promptBox = el;
    scanState  = STATE.IDLE;
    lastResult = null; lastScannedText = "";
    TrustUI.teardown();
    attachListeners(promptBox);
    chrome.runtime.sendMessage({ type: "UPDATE_BADGE", riskLevel: "active" });
    console.log("[TP/chatgpt] prompt box adopted:", el.tagName,
      el.getAttribute("aria-label") || el.className.slice(0, 40));
    
    // Check if newly adopted box has text and trigger scan if needed
    const existingText = extractText(promptBox);
    if (existingText.trim() && scanState === STATE.IDLE) {
      console.log("[TP/chatgpt] Newly adopted box has text, triggering scan");
      triggerScan(existingText);
    } else {
      TrustUI.setScanning(promptBox);
    }
  }

  // ── Submit intercept — Enter key ──────────────────────────────────────────
  document.addEventListener("keydown", (e) => {
    if (!tpActive) return;
    if (e.key !== "Enter" || e.shiftKey) return;
    if (!promptBox || !isVisible(promptBox)) return;
    
    // Block Enter if scan is currently in progress
    if (scanState === STATE.SCANNING) {
      console.log("[TP/chatgpt] Enter blocked — scan still in progress");
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    
    handleSubmitAttempt(e);
  }, true);

  // ── Submit intercept — send button click ──────────────────────────────────
  document.addEventListener("click", (e) => {
    if (!tpActive) return;
    const btn = e.target.closest("button");
    if (!btn) return;
    const lbl = (btn.getAttribute("aria-label") || btn.textContent || "").toLowerCase();
    if (!lbl.includes("send")) return;
    if (!promptBox || !isVisible(promptBox)) return;
    
    // Block send button clicks while scanning
    if (scanState === STATE.SCANNING) {
      console.log("[TP/chatgpt] Send button blocked — scan still in progress");
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    
    handleSubmitAttempt(e);
  }, true);

  // ── SEND_ANYWAY from side panel ───────────────────────────────────────────
  // The extension side panel also offers a "Send Anyway" button; honor it by
  // performing the same immediate submit as the in-page panel button.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.type === "SEND_ANYWAY") {
      console.log("[TP/chatgpt] SEND_ANYWAY received from side panel");
      sendAnyway();
    }
    // The side panel's Use Safe Version button sends the masked text to put in the box.
    if (message && message.type === "USE_SAFE_VERSION" && typeof message.safeText === "string") {
      console.log("[TP/chatgpt] USE_SAFE_VERSION received from side panel");
      sendResponse({ ok: useSafeVersion(message.safeText) });
    }
  });

  // ── 6. MUTATION OBSERVER + INIT ──────────────────────────────────────────

  const observer = new MutationObserver(() => {
    if (!tpActive) return;
    // Debounce the re-resolution check — React can fire hundreds of mutations
    // per interaction; we only need to act once the storm settles.
    clearTimeout(observerDebounce);
    observerDebounce = setTimeout(() => {
      if (!promptBox || !isVisible(promptBox)) {
        const found = findPromptBox();
        if (found && found !== promptBox) {
          adoptPromptBox(found);
          console.log("[TP/chatgpt] prompt box re-resolved via MutationObserver");
        }
      }
    }, OBSERVER_DEBOUNCE_MS);
  });

  // childList covers node insertions/removals (SPA navigation, lazy-loaded UI)
  // attributes covers aria-label / contenteditable swaps on existing nodes
  // subtree ensures we watch the entire document tree
  observer.observe(document.body, { childList: true, subtree: true, attributes: true });

  function init() {
    if (!tpActive) return;
    // Hide scrollbar on ChatGPT's prompt textarea/contenteditable — it's
    // unnecessary in a single-input box and adds visual clutter.
    if (!document.getElementById("tp-chatgpt-no-scroll")) {
      const s = document.createElement("style");
      s.id = "tp-chatgpt-no-scroll";
      s.textContent = [
        '[aria-label="Message ChatGPT"]::-webkit-scrollbar,',
        '[aria-label="Send a message"]::-webkit-scrollbar,',
        '[role="textbox"]::-webkit-scrollbar,',
        'main form textarea::-webkit-scrollbar',
        '{ display: none; }',
        '[aria-label="Message ChatGPT"],',
        '[aria-label="Send a message"],',
        '[role="textbox"],',
        'main form textarea',
        '{ scrollbar-width: none; -ms-overflow-style: none; }',
      ].join(" ");
      document.head.appendChild(s);
    }

    promptBox = findPromptBox();
    if (promptBox) {
      attachListeners(promptBox);
      listenedElements.add(promptBox);
      
      // Check if textbox already contains text on reload
      const existingText = extractText(promptBox);
      if (existingText.trim()) {
        console.log("[TP/chatgpt] Text found on reload, triggering scan:", existingText.substring(0, 50));
        triggerScan(existingText);
      } else {
        scanState = STATE.IDLE;
        TrustUI.setScanning(promptBox);
        console.log("[TP/chatgpt] init complete — waiting for user input");
      }
    } else {
      console.warn("[TP/chatgpt] not found — waiting via MutationObserver + ProximityEvents");
    }
  }

  // ── CONSENT GATE: start and stop ─────────────────────────────────────────
  // Scanning starts only when consent is "allowed" and not paused. Turning it
  // off clears the scan state and removes the TrustPrompt UI from the page.
  function setActive(active) {
    if (active === tpActive) return;
    tpActive = active;
    if (active) {
      console.log("[TP/chatgpt] TrustPrompt active — starting");
      // Show the grey "ON" badge right away, without waiting for a page refresh.
      chrome.runtime.sendMessage({ type: "UPDATE_BADGE", riskLevel: "active" });
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init, { once: true });
      else setTimeout(init, 1200); // Delay so the page finishes loading
    } else {
      console.log("[TP/chatgpt] TrustPrompt inactive — stopping");
      deactivate();
    }
  }

  function deactivate() {
    clearTimeout(debounceTimer);
    clearTimeout(observerDebounce);
    activeScanToken = null;
    scanState  = STATE.IDLE;
    allowSubmit = true;
    lastResult = null;
    lastScannedText = "";
    TrustUI.teardown();
    if (promptBox) {
      // Undo any read-only lock left by an in-flight scan. Does not move focus.
      promptBox.readOnly = false;
      if (promptBox.tagName !== "TEXTAREA") promptBox.contentEditable = "true";
      promptBox.removeAttribute("data-tp-readonly");
      promptBox.style.pointerEvents = "";
      promptBox.style.opacity = "";
    }
    updateSendButtonState();
  }

  // Fail closed: if consent-state.js did not load, TrustPrompt stays inactive.
  if (typeof TrustPromptConsent === "undefined") {
    console.warn("[TP/chatgpt] consent-state.js missing — staying inactive");
  } else {
    TrustPromptConsent.getState().then(s => setActive(TrustPromptConsent.isActive(s)));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes[TrustPromptConsent.STORAGE_KEY]) return;
      TrustPromptConsent.getState().then(s => setActive(TrustPromptConsent.isActive(s)));
    });
  }

})();
