// ui.js — TrustPrompt shared UI layer v0.0.5
// Three visual components:
//   1. BADGE   — pill floating above the input box (all tiers)
//   2. BAR     — colored strip below the input box (low / moderate / high)
//   3. PANEL   — side panel sliding in from the right (moderate / high only)
//
// Tier behaviour:
//   none     → badge: green "No Detected Privacy Risk",  no bar,  no panel
//   low      → badge: yellow,  bar: yellow,  panel: items only
//   moderate → badge: orange,  bar: orange,  panel: items + why
//   high     → badge: red,     bar: red,     panel: items + safe ver + why + Copy/Send btns
//
// Day/Night mode (panel only):
//   A ☀/☾ toggle lives inside the panel header.
//   Preference is persisted in localStorage under "tp-theme".
//   Only the panel re-renders on toggle — badge and bar are unaffected.

/* global TrustUI */

const TrustUI = (() => {

  // ── IDs ────────────────────────────────────────────────────────────────────
  const ID_BADGE   = "tp-badge";
  const ID_BAR     = "tp-bar";
  const ID_PANEL   = "tp-panel";
  const ID_OVERLAY = "tp-overlay";

  // ── Context-indicator pattern IDs → badge label ─────────────────────────────
  // Financial, medical, and nationality terms are context indicators: they have
  // NO independent risk score and only participate in the Sensitive-Context
  // Co-occurrence governance rule. In the panel they are shown with a blue
  // category-specific badge ("Context: …") rather than a LOW/MODERATE/HIGH tier,
  // so it is clear they have no individual bearing. Religion is NOT a context
  // indicator; it is a scored Low entity and uses the normal tier badge.
  const CONTEXT_INDICATOR_LABELS = {
    gazetteer_financial:            "CONTEXT: FINANCIAL",
    trigger_financial:              "CONTEXT: FINANCIAL",
    gazetteer_medical:              "CONTEXT: HEALTH",
    trigger_health:                 "CONTEXT: HEALTH",
    gazetteer_nationality:          "CONTEXT: NATIONALITY",
  };

  // ── Day / Night state (panel only) ─────────────────────────────────────────
  let isDark = (localStorage.getItem("tp-theme") ?? "dark") === "dark";

  // ── Badge / bar theme (unchanged by day/night toggle) ─────────────────────
  const THEME = {
    scanning: { bg: "#e5e7eb", text: "#6b7280", dot: "#9ca3af", label: "TrustPrompt is scanning…" },
    none:     { bg: "#dcfce7", text: "#15803d", dot: "#22c55e", label: "No Detected Privacy Risk" },
    low:      { bg: "#fef9c3", text: "#a16207", dot: "#eab308", label: "Low risk detected"      },
    moderate: { bg: "#ffedd5", text: "#c2410c", dot: "#f97316", label: "Moderate risk detected"  },
    high:     { bg: "#fee2e2", text: "#b91c1c", dot: "#ef4444", label: "High risk detected"      },
  };

  // ── Accent colours — bar & panel ───────────────────────────────────────────
  const ACCENT = {
    low:      { solid: "#eab308", text: "#fff", dark: "#854d0e" },
    moderate: { solid: "#f97316", text: "#fff", dark: "#7c2d12" },
    high:     { solid: "#ef4444", text: "#fff", dark: "#7f1d1d" },
  };

  // ── Panel palette — changes with day/night ─────────────────────────────────
  function PANEL_COLORS() {
    return isDark ? {
      // Night mode — unified dark surface, high contrast text
      panelBg:      "#1a1d27",   // deep navy-dark — whole panel
      headerBorder: "#2a2d3a",   // slightly lighter — dividers
      summaryBg:    "#23263a",   // same dark family — summary block
      summaryText:  "#f3f4f6",   // near-white — heading
      subtitleText: "#9ca3af",   // medium gray — subtitle
      cardBg:       "#23263a",   // same dark family — cards blend cleanly
      cardBorder:   "#2e3245",   // subtle separation between card and bg
      cardText:     "#e5e7eb",   // light gray — body text
      detectedText: "#9ca3af",   // medium gray — "Detected" label
      whyBg:        "#1a1d27",   // same as panel — "why" drawer recessed
      whyText:      "#9ca3af",   // medium gray — why body text
      btnSendBg:    "#23263a",   // dark — Send Anyway button
      btnSendText:  "#e5e7eb",   // light gray — button label
      btnSendBorder:"#3a3f55",   // visible border
      btnRefText:   "#6b7280",   // dimmed gray — Refresh link
      legendBorder: "#2a2d3a",   // same as dividers
      legendLabel:  "#6b7280",   // dimmed gray — "RISK LEVELS"
      legendText:   "#9ca3af",   // medium gray — legend text
      footerBorder: "#2a2d3a",   // divider
      lowFooterText:"#9ca3af",   // medium gray
      toggleBg:     "#2a2d3a",   // dark pill
      toggleText:   "#f3f4f6",   // near-white icon
      toggleBorder: "#3a3f55",   // subtle border
      toggleIcon:   "&#9728;",   // ☀  — click to go light
      toggleLabel:  "",          // icon only
    } : {
      // Day mode — pure white, high contrast
      panelBg:      "#ffffff",   // Pure white — panel background
      headerBorder: "#e5e7eb",   // Light gray — dividers
      summaryBg:    "#f3f4f6",   // Off-white — risk summary block
      summaryText:  "#0F5132",   // Forest — strong heading text
      subtitleText: "#4b5563",   // Dark gray — subtitles
      cardBg:       "#f9fafb",   // Very light gray — cards (subtle contrast from bg)
      cardBorder:   "#e5e7eb",   // Light gray — card outline
      cardText:     "#111827",   // Near-black — card body text
      detectedText: "#374151",   // Dark gray — "Detected" label
      whyBg:        "#f3f4f6",   // Light gray — "why" drawer
      whyText:      "#374151",   // Dark gray — why body text
      btnSendBg:    "#0F5132",   // Forest — Send Anyway button (prominent)
      btnSendText:  "#ffffff",   // White — button label
      btnSendBorder:"#0F5132",   // Forest — button border
      legendBorder: "#e5e7eb",   // Light gray — legend top border
      legendLabel:  "#4b5563",   // Dark gray — "RISK LEVELS" label
      legendText:   "#111827",   // Near-black — legend item text
      footerBorder: "#e5e7eb",   // Light gray — footer divider
      lowFooterText:"#374151",   // Dark gray — footer text
      toggleBg:     "#0F5132",   // Forest — toggle pill background
      toggleText:   "#ffffff",   // White — toggle label
      toggleBorder: "#0F5132",   // Forest — toggle border
      toggleIcon:   "&#9790;",   // ☾  — click to go dark
      toggleLabel:  "",          // icon only
    };
  }

  // ── "Why is this flagged?" explanations ────────────────────────────────────
  // Written for non-technical readers. Each entry has four short lines:
  //   What we found   - plain description of the thing detected
  //   Why it matters  - what could go wrong if it is shared
  //   Why we flag it  - the privacy law or security guidance behind the flag
  //   Type            - the category shown to the user
  const DPA       = "the Philippine Data Privacy Act (RA 10173) protects personal details like this.";
  const DPA_GOVID = "the Philippine Data Privacy Act (RA 10173) treats government-issued ID numbers as sensitive personal information.";
  const DPA_HEALTH = "the Philippine Data Privacy Act (RA 10173) treats health information as sensitive personal information.";
  const OWASP     = "this is a secret, not personal data. Security guidance (OWASP LLM02:2025) warns against sharing secrets with AI tools.";
  const GOVID_WHY = "someone could use this number to pretend to be you or to open or access accounts in your name.";
  const CONTEXT_ONLY = " On its own, this word does not identify anyone and does not add to your risk score. It only matters if personal details appear nearby.";

  function why(found, matters, rule, type) {
    return "What we found: " + found +
         "\nWhy it matters: " + matters +
         "\nWhy we flag it: " + rule +
         "\nType: " + type;
  }

  const WHY = {
    credit_card:      why("A credit or debit card number (it passed a card-number check).", "Anyone who gets it could try to make purchases or commit fraud, especially if the AI service stores your chat.", "the Philippine Data Privacy Act (RA 10173) and the card industry standard (PCI DSS) both require card numbers to be protected.", "Financial Information"),
    api_key:          why("An API key or access token, which works like a password for an app or service.", "Anyone who has it may be able to get into your accounts or systems without your password.", OWASP, "Login Secret"),
    jwt:              why("A login token (JWT), which a website gives you to prove you are signed in.", "Until it expires, someone holding it could act as you on that website.", OWASP, "Login Secret"),
    email:            why("An email address.", "It points to a real person, and it can be used to contact you or to send you phishing emails.", DPA, "Contact Information"),
    ph_mobile:        why("A Philippine mobile phone number.", "It points to a real person, and it can be used to contact you or to send you scam calls and texts.", DPA, "Contact Information"),
    phone_intl:       why("A phone number from outside the Philippines.", "It points to a real person and can be used to contact them.", DPA, "Contact Information"),
    ipv4:             why("An IP address (a number that identifies a device on the internet).", "It can help someone work out which network or device is yours, and roughly where you are.", "the Philippine Data Privacy Act (RA 10173) counts it as personal information when it can be linked to a person.", "Device / Network Identifier"),
    ipv6:             why("An IP address (a number that identifies a device on the internet).", "It can help someone work out which network or device is yours, and roughly where you are.", "the Philippine Data Privacy Act (RA 10173) counts it as personal information when it can be linked to a person.", "Device / Network Identifier"),
    mac_address:      why("A device hardware address (MAC address), a fixed ID built into a phone, laptop or router.", "It never changes, so it can be used to recognize and track one specific device.", "the Philippine Data Privacy Act (RA 10173) counts it as personal information when it can be linked to a person.", "Device / Network Identifier"),
    source_code:      why("A block of computer code.", "Code can contain company secrets or hidden passwords. TrustPrompt cannot tell whether this particular code is sensitive, so it asks you to check.", "this is not personal data, but it may be confidential. Security guidance (OWASP LLM02:2025) warns against sharing it.", "Technical Data"),
    personal_label:   why("A labeled personal field, such as \"Name:\", \"Age:\" or \"Religion:\", followed by a value.", "A label like this means the text after it describes a specific person.", DPA, "Personal Details"),
    context_label:    why("A labeled personal field, such as \"Name:\" or \"Age:\".", "A label like this means the text after it describes a specific person.", DPA, "Personal Details"),
    ph_address:       why("A home or work address in the Philippines.", "It tells others where you live or work, which can lead to stalking, unwanted visits or scams.", DPA, "Location"),
    ph_id_philid:     why("A Philippine National ID (PhilSys) number.", GOVID_WHY, DPA_GOVID, "Government ID"),
    ph_id_umid:       why("A UMID (Unified Multi-Purpose ID) number.", GOVID_WHY, DPA_GOVID, "Government ID"),
    ph_id_passport:   why("A Philippine passport number.", GOVID_WHY, DPA_GOVID, "Government ID"),
    ph_id_prc:        why("A PRC (Professional Regulation Commission) license number.", GOVID_WHY, DPA_GOVID, "Professional ID"),
    ph_id_postal:     why("A Postal ID number.", GOVID_WHY, DPA_GOVID, "Government ID"),
    ph_id_pwd:        why("A PWD (Person with Disability) ID number.", "It reveals that a person has a disability, and it can be used to pretend to be you.", DPA_GOVID, "Government ID"),
    ph_id_senior_citizen: why("A Senior Citizen ID number.", GOVID_WHY, DPA_GOVID, "Government ID"),
    ph_id_sss:        why("An SSS (Social Security System) number.", "It is linked to your social security and benefits records, and someone could misuse it to claim benefits or loans.", DPA_GOVID, "Government / Work ID"),
    ph_id_philhealth: why("A PhilHealth number.", "It is linked to your health insurance and medical records.", DPA_GOVID, "Government / Health ID"),
    birthday_date:    why("A date that looks like a birthday.", "A birthdate is often used to confirm who you are, so combined with your name it can help someone steal your identity.", DPA, "Personal Details"),
    age_value:        why("An age, such as \"25 years old\".", "Your age is a small detail, but together with your name or location it makes you easier to identify.", "the Philippine Data Privacy Act (RA 10173) lists age as sensitive personal information.", "Personal Details"),
    blood_type_mention: why("A blood type.", "Blood type is part of your medical information.", DPA_HEALTH, "Health Information"),
    height_mention:   why("A height measurement.", "Height describes your body, and it helps identify you when combined with other details.", DPA, "Physical Details"),
    weight_mention:   why("A weight measurement.", "Weight describes your body, and it helps identify you when combined with other details.", DPA, "Physical Details"),
    sex_mention:      why("A sex or gender entry, such as \"Sex: Female\".", "It is a personal detail that helps identify you when combined with your name, age or location.", DPA, "Personal Details"),
    eye_color_mention: why("An eye color.", "It describes your physical appearance and helps identify you when combined with other details.", DPA, "Physical Details"),
    nlp_person_name:  why("A word or phrase that looks like a person's name.", "A name points to a real person, and it becomes more revealing when other details appear nearby. TrustPrompt guesses names from how a sentence is written, so it can occasionally be wrong.", DPA, "Personal Identifier"),
    nlp_job_title:    why("A job title or occupation.", "Your job is a clue to who you are, especially together with your name, workplace or location. It does not identify you alone.", DPA, "Work Information"),
    nlp_organization: why("The name of an organization, such as a company, school or hospital.", "Saying where you work or study helps others narrow down who you are. It does not identify you alone.", DPA, "Work / School Information"),
    gazetteer_medical:     why("A health-related word.", "Health details are private when they are tied to a real person." + CONTEXT_ONLY, DPA_HEALTH, "Health Information"),
    gazetteer_financial:   why("A money-related word.", "Money details can be misused when they are tied to a real person." + CONTEXT_ONLY, "money details are sensitive in context, though the Philippine Data Privacy Act (RA 10173) does not list them as a special category.", "Financial Information"),
    gazetteer_nationality: why("A nationality.", "Nationality helps identify a person when combined with other details. It is shown for awareness only." + CONTEXT_ONLY, "TrustPrompt only raises the risk when a nationality appears together with other personal details.", "Nationality"),
    gazetteer_religion:    why("A religion or belief.", "Religious belief is private when it is tied to a real person.", "the Philippine Data Privacy Act (RA 10173) treats religious affiliation as sensitive personal information. It is rated Low risk here.", "Religion / Belief"),
    gazetteer_organizations: why("The name of an organization.", "Saying where you work or study helps others narrow down who you are. It does not identify you alone.", DPA, "Work / School Information"),
    gazetteer_medical_term:  why("A health-related word.", "Health details are private when they are tied to a real person." + CONTEXT_ONLY, DPA_HEALTH, "Health Information"),
    gazetteer_fin_term:      why("A money-related word.", "Money details can be misused when they are tied to a real person." + CONTEXT_ONLY, "money details are sensitive in context, though the Philippine Data Privacy Act (RA 10173) does not list them as a special category.", "Financial Information"),
    gazetteer_legal_term:    why("A legal word.", "Legal matters, such as cases or complaints, are private when they are tied to a real person." + CONTEXT_ONLY, DPA, "Legal Information"),
    gazetteer_eye_color:     why("An eye color.", "It describes your physical appearance and helps identify you when combined with other details.", DPA, "Physical Details"),
    gazetteer_sex_gender:    why("A word about sex or gender.", "It is a personal detail that helps identify you when combined with other details.", DPA, "Personal Details"),
    trigger_person_name: why("A phrase like \"my name is\" followed by a name.", "A name points to a real person, and it becomes more revealing when other details appear nearby.", DPA, "Personal Identifier"),
    trigger_location:    why("A phrase like \"I live in\" followed by a place.", "A specific place can show where you live or work.", DPA, "Location"),
    location_field:      why("A \"Location:\" field that names a place.", "A place name alone does not identify you, but it adds to other details about where someone lives or works. Shown for awareness only and not added to your score.", "TrustPrompt highlights it so you can decide whether the place is specific enough to matter.", "Location"),
    trigger_health:      why("A phrase where you describe a health condition.", "Health details are private when they are tied to a real person.", DPA_HEALTH, "Health Information"),
    trigger_financial:   why("A phrase where you share income, salary or account details.", "Money details can be misused when they are tied to a real person.", "money details are sensitive in context, though the Philippine Data Privacy Act (RA 10173) does not list them as a special category.", "Financial Information"),
    trigger_age:         why("A phrase where you state your age.", "Your age is a small detail, but together with your name or location it makes you easier to identify.", "the Philippine Data Privacy Act (RA 10173, Sec. 3(l)(1)) lists age as sensitive personal information.", "Personal Details"),
    trigger_dob:         why("A phrase where you state your date of birth.", "A birthdate is often used to confirm who you are, so combined with your name it can help someone steal your identity.", DPA, "Personal Details"),
    trigger_religion:    why("A phrase where you state your religion or belief.", "Religious belief is private when it is tied to a real person.", "the Philippine Data Privacy Act (RA 10173) treats religious affiliation as sensitive personal information.", "Religion / Belief"),
    trigger_eye_color:   why("A phrase where you describe your eye color.", "It describes your physical appearance and helps identify you when combined with other details.", DPA, "Physical Details"),
    trigger_sex_gender:  why("A phrase where you state your sex or gender.", "It is a personal detail that helps identify you when combined with other details.", DPA, "Personal Details"),
    trigger_employer:    why("A phrase where you name your employer or workplace.", "Where you work helps others narrow down who you are.", DPA, "Work Information"),
    trigger_phone_number: why("A phrase like \"call me at\" followed by a phone number.", "It points to a real person, and it can be used to contact you or to send you scam calls and texts.", DPA, "Contact Information"),
    trigger_ip_address:  why("A phrase like \"my IP is\" followed by an IP address.", "An IP address can help someone work out which network or device is yours, and roughly where you are.", "the Philippine Data Privacy Act (RA 10173) counts it as personal information when it can be linked to a person.", "Device / Network Identifier"),
  };

  // Used when a finding has no written explanation above. Built from the
  // finding's own label and risk so the text is never a generic "matched a pattern".
  function fallbackWhy(f) {
    const label = (f && f.label) ? f.label : "this item";
    const level = f && f.risk === "high" ? "a high chance"
                : f && f.risk === "moderate" ? "a moderate chance"
                : "a small chance";
    return why(
      "Text that looks like \"" + label + "\".",
      "Details like this carry " + level + " of identifying you or exposing private information, especially when shared together with other details.",
      "the Philippine Data Privacy Act (RA 10173) protects personal information, and TrustPrompt flags anything that could point to a real person.",
      label
    );
  }
  // ── Utilities ──────────────────────────────────────────────────────────────
  function esc(s) {
    return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;")
                    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  }
  function trunc(s, n) { return s.length > n ? s.slice(0, n) + "…" : s; }

  // ── 1. BADGE ───────────────────────────────────────────────────────────────

  function findComposerRect(el) {
    if (!el) return null;
    let best = el;
    let cur  = el;
    const viewW = window.innerWidth;
    while (cur && cur !== document.body) {
      const r = cur.getBoundingClientRect();
      if (r.width > 300 && r.width < viewW * 0.98) best = cur;
      cur = cur.parentElement;
    }
    return best.getBoundingClientRect();
  }

  function ensureBadge() {
    let badge = document.getElementById(ID_BADGE);
    if (badge) return badge;
    badge = document.createElement("div");
    badge.id = ID_BADGE;
    badge.style.cssText = [
      "all:initial",
      "position:fixed",
      "top:-9999px",   // keep off-screen until positionBadge places it correctly
      "left:-9999px",
      "display:inline-flex",
      "align-items:center",
      "gap:6px",
      "padding:4px 12px",
      "border-radius:999px",
      "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
      "font-size:11px",
      "font-weight:500",
      "white-space:nowrap",
      "z-index:10000",
      "box-shadow:0 1px 6px rgba(0,0,0,0.18)",
      "pointer-events:none",
      "transition:background 0.25s,color 0.25s,opacity 0.25s",
    ].join(";");
    document.body.appendChild(badge);
    return badge;
  }

  function positionBadge(inputEl) {
    const badge = document.getElementById(ID_BADGE);
    if (!badge || !inputEl) return;
    const input = inputEl.getBoundingClientRect();
    // Skip if the input element has not been laid out yet.
    if (!input || input.width === 0 || input.height === 0) return;
    const card  = getCardRect(inputEl);
    if (!card || card.width === 0) return;
    const BADGE_H = 28;
    const badgeW  = badge.getBoundingClientRect().width || 160;
    const top  = input.top - BADGE_H - 4;
    const left = card.left + card.width / 2 - badgeW / 2;
    // Only write if the computed position is within a plausible visible area.
    // A top value less than 10 px means the input rect is a stale/transitional
    // snapshot taken mid-reflow (ChatGPT redraws the conversation area after
    // each response). Skip rather than flash to 0,0.
    if (top < 10) return;
    badge.style.top  = top + "px";
    badge.style.left = left + "px";
  }

  function setBadge(riskLevel, inputEl) {
    const badge = ensureBadge();
    const t     = THEME[riskLevel] || THEME.none;
    badge.style.background = t.bg;
    badge.style.color      = t.text;
    badge.style.border     = `1px solid ${t.dot}66`;
    badge.innerHTML = `<span style="width:7px;height:7px;border-radius:50%;` +
      `background:${t.dot};display:inline-block;flex-shrink:0;"></span>${esc(t.label)}`;
    positionBadge(inputEl);
  }

  // ── 2. BOTTOM BAR ─────────────────────────────────────────────────────────

  function removeBar() { document.getElementById(ID_BAR)?.remove(); }

  function getCardRect(inputEl) {
    if (!inputEl) return null;
    const inputRect = inputEl.getBoundingClientRect();
    const inputH    = inputRect.height || 40;
    const maxH      = inputH * 3;
    const inputW    = inputRect.width || 400;
    const maxW      = Math.min(inputW * 1.05, 760);
    let best        = inputRect;
    let el          = inputEl.parentElement;
    while (el && el !== document.body) {
      const r = el.getBoundingClientRect();
      if (r.height > maxH) break;
      if (r.width > best.width && r.width <= maxW) best = r;
      el = el.parentElement;
    }
    return best;
  }

  function showBar(riskLevel, findingsCount, inputEl, onOpen) {
    removeBar();
    if (riskLevel === "none" || riskLevel === "scanning") return;

    const acc = ACCENT[riskLevel] || ACCENT.moderate;
    const box = inputEl.getBoundingClientRect();
    if (!box) return;

    // Walk up to clear the send-button row
    let composerBottom = box.bottom;
    let composerLeft   = box.left;
    let composerWidth  = box.width;
    let el = inputEl.parentElement;
    while (el && el !== document.body) {
      const r = el.getBoundingClientRect();
      if (r.height > box.height + 200) break;
      composerBottom = r.bottom;
      composerLeft   = r.left;
      composerWidth  = r.width;
      if (r.bottom >= box.bottom + 30) break;
      el = el.parentElement;
    }

    const barTop    = composerBottom + 6;
    const riskLabel = riskLevel.charAt(0).toUpperCase() + riskLevel.slice(1);

    // Day mode bar uses a slightly darker tint for readability
    const barBg   = isDark ? acc.solid : acc.solid;   // same solid for both modes
    const barText = "#fff";

    const bar = document.createElement("div");
    bar.id = ID_BAR;
    bar.style.cssText = [
      "all:initial",
      "position:fixed",
      `left:${composerLeft}px`,
      `top:${barTop}px`,
      `width:${composerWidth}px`,
      "max-width:760px",
      "display:flex",
      "align-items:center",
      "justify-content:space-between",
      `background:${barBg}`,
      `color:${barText}`,
      "padding:7px 12px",
      "border-radius:8px",
      "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
      "font-size:12px",
      "font-weight:500",
      "cursor:pointer",
      "z-index:9999",
      "box-sizing:border-box",
      "box-shadow:0 2px 8px rgba(0,0,0,0.18)",
    ].join(";");

    bar.innerHTML = `
      <span style="display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden;">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" style="flex-shrink:0;">
          <path d="M12 2L4 5v6c0 5.25 3.5 10.15 8 11.35C16.5 21.15 20 16.25 20 11V5l-8-3z"
                fill="rgba(255,255,255,0.9)"/>
        </svg>
        <strong style="white-space:nowrap;">${riskLabel} risk</strong>
        <span style="opacity:0.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
          — ${findingsCount} sensitive item${findingsCount !== 1 ? "s" : ""} found
        </span>
      </span>
      <span style="opacity:0.9;font-size:11px;white-space:nowrap;margin-left:8px;flex-shrink:0;">
        View details →
      </span>`;

    bar.addEventListener("click", () => { if (typeof onOpen === "function") onOpen(); });

    document.body.appendChild(bar);
  }

  // ── 3. SIDE PANEL ─────────────────────────────────────────────────────────

  function removePanel() {
    document.getElementById(ID_PANEL)?.remove();
    document.getElementById(ID_OVERLAY)?.remove();
  }

  // Renders a "Why is this flagged?" text with the four line titles in bold.
  // Everything after the title is escaped, so no markup from the text is trusted.
  function formatWhy(text) {
    return String(text).split("\n").map(line => {
      const m = line.match(/^(What we found|Why it matters|Why we flag it|Type):\s*(.*)$/);
      return m ? "<strong>" + esc(m[1]) + ":</strong> " + esc(m[2]) : esc(line);
    }).join("\n");
  }
  function buildFindingCard(f, tier) {
    const pc       = PANEL_COLORS();
    // ── Context indicators (financial / medical / nationality) ──
    // These carry NO independent risk score. They only matter when the
    // Sensitive-Context Co-occurrence governance rule fires (a scored personal
    // entity is also present). We render them with a distinct blue
    // category-specific badge ("Context: Health", "Context: Financial",
    // "Context: Nationality") instead of the yellow LOW badge so the user
    // understands they have no individual bearing on the risk level.
    const contextTag = CONTEXT_INDICATOR_LABELS[f.patternId];  // undefined if not a context indicator
    const isContextIndicator = Boolean(contextTag);
    const CONTEXT_BLUE = "#3b82f6";
    const dotColor = isContextIndicator ? CONTEXT_BLUE
                   : f.risk === "high" ? "#ef4444"
                   : f.risk === "moderate" ? "#f97316"
                   : "#eab308";
    const riskTag  = isContextIndicator ? contextTag : f.risk.toUpperCase();
    const why      = WHY[f.patternId] || fallbackWhy(f);
    const showSafe = (tier === "high" || tier === "moderate") && !isContextIndicator;

    const card = document.createElement("div");
    card.style.cssText = [
      `background:${pc.cardBg}`,
      `border:1px solid ${pc.cardBorder}`,
      "border-radius:8px",
      "padding:10px 12px",
      "margin-bottom:8px",
      "font-size:12px",
      `color:${pc.cardText}`,
    ].join(";");

    card.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
        <span style="display:flex;align-items:center;gap:6px;font-weight:600;font-size:12.5px;">
          <span style="width:8px;height:8px;border-radius:50%;background:${dotColor};
                display:inline-block;flex-shrink:0;"></span>
          ${esc(f.label)}
        </span>
        <span style="background:${dotColor};color:#fff;border-radius:4px;
              padding:1px 7px;font-size:10px;font-weight:700;letter-spacing:.5px;
              white-space:nowrap;flex-shrink:0;">
          ${esc(riskTag)}
        </span>
      </div>
      <div style="display:grid;grid-template-columns:60px 1fr;gap:3px 8px;margin-bottom:6px;">
        <span style="color:${pc.detectedText};font-size:11px;">Detected</span>
        <span style="color:#f87171;font-family:monospace;word-break:break-all;font-size:11px;">
          ${esc(trunc(f.rawMatch, 60))}
        </span>
        ${showSafe ? `
        <span style="color:${pc.detectedText};font-size:11px;">Safe ver.</span>
        <span style="color:#4ade80;font-family:monospace;word-break:break-all;font-size:11px;">
          ${esc(f.safeVersion)}
        </span>` : ""}
      </div>
      <details style="margin-top:4px;">
        <summary style="color:${pc.whyText};font-size:11px;cursor:pointer;list-style:none;
                        display:flex;align-items:center;gap:4px;">
          <span style="font-size:9px;">▶</span> Why is this flagged?
        </summary>
        <div style="margin-top:6px;padding:8px;background:${pc.whyBg};border-radius:6px;
                    color:${pc.whyText};font-size:11px;line-height:1.6;white-space:pre-line;">
          ${formatWhy(why)}
        </div>
      </details>`;
    return card;
  }

  function openPanel(findings, riskLevel, safeText, onSendAnyway, onRefresh) {
    removePanel();
    const tier = riskLevel;
    const acc  = ACCENT[tier] || ACCENT.moderate;
    const t    = THEME[tier] || THEME.moderate;
    const pc   = PANEL_COLORS();

    const overlay = document.createElement("div");
    overlay.id = ID_OVERLAY;
    overlay.style.cssText = "position:fixed;inset:0;z-index:99998;";
    overlay.addEventListener("click", removePanel);
    document.body.appendChild(overlay);

    const panel = document.createElement("div");
    panel.id = ID_PANEL;
    panel.style.cssText = [
      "position:fixed",
      "top:0", "right:0", "bottom:0",
      "width:340px",
      `background:${pc.panelBg}`,
      "z-index:99999",
      "display:flex",
      "flex-direction:column",
      "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif",
      "box-shadow:-4px 0 24px rgba(0,0,0,0.4)",
      "overflow:hidden",
    ].join(";");
    panel.addEventListener("click", e => e.stopPropagation());
    document.body.appendChild(panel);
    buildPanelContent(panel, findings, riskLevel, tier, acc, t, pc, safeText, onSendAnyway, onRefresh);
  }

  function buildPanelContent(panel, findings, riskLevel, tier, acc, t, pc, safeText, onSendAnyway, onRefresh) {
    const header = document.createElement("div");
    header.style.cssText = `padding:14px 16px 10px;border-bottom:1px solid ${pc.headerBorder};flex-shrink:0;background:${pc.panelBg};`;
    header.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;">
        <div style="width:32px;height:32px;border-radius:8px;background:#166534;
                    display:flex;align-items:center;justify-content:center;flex-shrink:0;">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path d="M12 2L4 5v6c0 5.25 3.5 10.15 8 11.35C16.5 21.15 20 16.25 20 11V5l-8-3z"
                  fill="white"/>
            <text x="12" y="16" text-anchor="middle" font-size="8" font-weight="700"
                  fill="#166534" font-family="Arial,sans-serif">TP</text>
          </svg>
        </div>
        <div>
          <div style="font-weight:700;font-size:14px;color:${pc.summaryText};">TrustPrompt</div>
          <div style="font-size:10px;color:${pc.subtitleText};">Prompt privacy shield — v0.0.5</div>
        </div>
        <div style="margin-left:auto;display:flex;align-items:center;gap:6px;">
          <button id="tp-theme-toggle"
            title="Toggle day / night mode"
            style="background:${pc.toggleBg};color:${pc.toggleText};border:1px solid ${pc.toggleBorder};
                   border-radius:999px;padding:4px 8px;font-size:13px;line-height:1;
                   cursor:pointer;font-family:inherit;white-space:nowrap;">
            ${pc.toggleIcon}
          </button>
          <button id="tp-panel-close"
            style="background:none;border:none;color:${pc.subtitleText};
                   font-size:18px;cursor:pointer;padding:2px 4px;line-height:1;">×</button>
        </div>
      </div>
      <div style="margin-top:10px;display:flex;align-items:center;justify-content:space-between;
                  background:${pc.summaryBg};border-radius:8px;padding:8px 12px;">
        <span style="display:flex;align-items:center;gap:7px;font-weight:600;
                     font-size:13px;color:${pc.summaryText};">
          <span style="width:9px;height:9px;border-radius:50%;background:${t.dot};
                display:inline-block;"></span>
          ${esc(riskLevel.charAt(0).toUpperCase() + riskLevel.slice(1))} risk detected
        </span>
        <span style="background:${acc.solid};color:#fff;border-radius:5px;
              padding:2px 9px;font-size:10px;font-weight:700;letter-spacing:.5px;">
          ${esc(riskLevel.toUpperCase())}
        </span>
      </div>`;
    panel.appendChild(header);

    panel.querySelector("#tp-panel-close").addEventListener("click", removePanel);

    // Toggle button — flip isDark, persist, rebuild panel in place
    panel.querySelector("#tp-theme-toggle").addEventListener("click", () => {
      isDark = !isDark;
      localStorage.setItem("tp-theme", isDark ? "dark" : "light");
      // Update the panel container background immediately before rebuild
      const newPc  = PANEL_COLORS();
      panel.style.background = newPc.panelBg;
      panel.innerHTML = "";
      const newAcc = ACCENT[tier] || ACCENT.moderate;
      const newT   = THEME[tier]  || THEME.moderate;
      buildPanelContent(panel, findings, riskLevel, tier, newAcc, newT, newPc, safeText, onSendAnyway, onRefresh);
    });

    const listWrap = document.createElement("div");
    listWrap.id = "tp-panel-list";
    listWrap.style.cssText = `flex:1;overflow-y:auto;padding:12px 16px 8px;background:${pc.panelBg};`;
    // Scrollbar — thin, theme-aware (day/night)
    listWrap.style.scrollbarWidth = "thin";   // Firefox
    listWrap.style.scrollbarColor = isDark
      ? "#3a3f55 #1a1d27"   // thumb track — night
      : "#c7ccd6 #f3f4f6";  // thumb track — day
    // WebKit (Chrome/Edge): inject themed scrollbar style, replacing any prior rule
    const existingStyle = document.getElementById("tp-scrollbar-style");
    if (existingStyle) existingStyle.remove();
    const s = document.createElement("style");
    s.id = "tp-scrollbar-style";
    if (isDark) {
      s.textContent = [
        "#tp-panel-list::-webkit-scrollbar { width: 5px; }",
        "#tp-panel-list::-webkit-scrollbar-track { background: #1a1d27; border-radius: 0 0 0 0; }",
        "#tp-panel-list::-webkit-scrollbar-thumb { background: #3a3f55; border-radius: 4px; }",
        "#tp-panel-list::-webkit-scrollbar-thumb:hover { background: #52597a; }",
      ].join("\n");
    } else {
      s.textContent = [
        "#tp-panel-list::-webkit-scrollbar { width: 5px; }",
        "#tp-panel-list::-webkit-scrollbar-track { background: #f3f4f6; border-radius: 0 0 0 0; }",
        "#tp-panel-list::-webkit-scrollbar-thumb { background: #c7ccd6; border-radius: 4px; }",
        "#tp-panel-list::-webkit-scrollbar-thumb:hover { background: #9ca3af; }",
      ].join("\n");
    }
    document.head.appendChild(s);
    listWrap.innerHTML = `<div style="font-size:10px;font-weight:600;letter-spacing:.8px;
      color:${pc.subtitleText};margin-bottom:8px;">DETECTIONS (${findings.length})</div>`;
    for (const f of findings) listWrap.appendChild(buildFindingCard(f, tier));
    panel.appendChild(listWrap);

    const footer = document.createElement("div");
    footer.style.cssText = `padding:12px 16px;border-top:1px solid ${pc.footerBorder};flex-shrink:0;background:${pc.panelBg};`;

    if (tier === "low") {
      footer.innerHTML = `
        <div style="font-size:11px;color:${pc.lowFooterText};text-align:center;padding:4px 0;">
          Low risk — no action required. You may continue.
        </div>`;
    } else {
      if (tier === "high") {
        const btnCopy = document.createElement("button");
        btnCopy.textContent = "Use Safe Version";
        btnCopy.style.cssText = "width:100%;background:#166534;color:#fff;border:none;" +
          "border-radius:8px;padding:10px;font-size:13px;font-weight:600;" +
          "cursor:pointer;font-family:inherit;margin-bottom:8px;";
        btnCopy.addEventListener("click", () => {
          if (!safeText) return;
          // Also keep a copy on the clipboard in case the page rejects the edit.
          if (navigator.clipboard) navigator.clipboard.writeText(safeText).catch(() => {});
          let replaced = false;
          if (typeof _lastOnUseSafe === "function") {
            try { replaced = _lastOnUseSafe(safeText) === true; } catch (_) { replaced = false; }
          }
          if (replaced) {
            // The message box now holds the masked text; it is rescanned automatically.
            removePanel();
            return;
          }
          btnCopy.textContent = "✔ Copied to clipboard! (paste it to replace)";
          setTimeout(() => { btnCopy.textContent = "Use Safe Version"; }, 2500);
        });
        footer.appendChild(btnCopy);
      }

      const btnSend = document.createElement("button");
      btnSend.textContent = "Send Anyway";
      btnSend.style.cssText = `width:100%;background:${pc.btnSendBg};color:${pc.btnSendText};` +
        `border:1px solid ${pc.btnSendBorder};` +
        "border-radius:8px;padding:9px;font-size:13px;cursor:pointer;font-family:inherit;margin-bottom:6px;";
      btnSend.addEventListener("click", () => {
        removePanel();
        if (typeof onSendAnyway === "function") onSendAnyway();
      });

      const btnRefresh = document.createElement("button");
      btnRefresh.textContent = "↺ Refresh Rules";
      btnRefresh.style.cssText = `width:100%;background:none;color:${pc.btnRefText};border:none;` +
        "font-size:11px;cursor:pointer;font-family:inherit;padding:4px;";
      btnRefresh.addEventListener("click", () => {
        btnRefresh.textContent = "Refreshing…";
        chrome.runtime.sendMessage({ type: "REFRESH_RULES" }, () => {
          btnRefresh.textContent = "✅ Rules updated";
          setTimeout(() => { btnRefresh.textContent = "↺ Refresh Rules"; }, 2000);
        });
      });

      footer.appendChild(btnSend);
      footer.appendChild(btnRefresh);
    }

    // NOTE: build the legend as a real DOM node and append it.
    // Using `footer.innerHTML += ...` here would re-parse the footer's markup
    // and destroy the click listeners already attached to the buttons above,
    // which previously made Use Safe Version / Send Anyway do nothing.
    const legend = document.createElement("div");
    legend.style.cssText = `margin-top:10px;padding-top:8px;border-top:1px solid ${pc.legendBorder};`;
    legend.innerHTML = `
      <div style="font-size:9px;letter-spacing:.7px;color:${pc.legendLabel};margin-bottom:4px;">RISK LEVELS</div>
      <div style="font-size:10px;color:${pc.legendText};line-height:1.8;">
        <span style="color:#ef4444;">●</span> High — Cards, IDs, Keys, or accumulated data types present<br>
        <span style="color:#f97316;">●</span> Moderate — Email, phone, address, or date of birth<br>
        <span style="color:#eab308;">●</span> Low — Limited details, such as name or age/ labels<br>
        <span style="color:#3b82f6;">●</span> Context (Health / Financial / Nationality) — Not risky on their own, but they raise your risk level when shared with your personal info<br>
        <span style="color:#22c55e;">●</span> No Detected Privacy Risk present - No supported sensitive data found
      </div>`;
    footer.appendChild(legend);
    panel.appendChild(footer);
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  // State kept for live re-render on theme toggle
  let _currentInputEl  = null;
  let _currentComposer = null;
  let _lastRiskLevel   = null;
  let _lastFindings    = null;
  let _lastSafeText    = null;
  let _lastOnSendAnyway = null;
  let _lastOnUseSafe    = null;

  function update(riskLevel, findings, safeText, inputEl, _composerEl, onSendAnyway, onUseSafe) {
    _currentInputEl   = inputEl;
    _currentComposer  = inputEl;
    _lastRiskLevel    = riskLevel;
    _lastFindings     = findings;
    _lastSafeText     = safeText;
    _lastOnSendAnyway = onSendAnyway;
    _lastOnUseSafe    = onUseSafe;

    setBadge(riskLevel, inputEl);

    if (riskLevel === "none" || riskLevel === "scanning") {
      // Safe / scanning — clear bar and panel
      removeBar();
      removePanel();
      return;
    }

    // Show bar; clicking it (re)opens the detail panel for every risk level
    showBar(riskLevel, findings.length, inputEl,
      () => openPanel(findings, riskLevel, safeText, onSendAnyway, null)
    );

    // High risk: auto-open the panel immediately (single call, removePanel is inside openPanel)
    if (riskLevel === "high") {
      openPanel(findings, riskLevel, safeText, onSendAnyway, null);
      return;
    }

    // Low / moderate: re-render panel only if it was already open
    if (document.getElementById(ID_PANEL)) {
      openPanel(findings, riskLevel, safeText, onSendAnyway, null);
    }
  }

  function _reposition() {
    if (!_currentInputEl) return;
    positionBadge(_currentInputEl);  // positionBadge already guards zero-rects
    const bar = document.getElementById(ID_BAR);
    if (bar) {
      const box = _currentInputEl.getBoundingClientRect();
      if (!box || box.width === 0 || box.height === 0) return;
      let composerBottom = box.bottom;
      let composerLeft   = box.left;
      let composerWidth  = box.width;
      let el = _currentInputEl.parentElement;
      while (el && el !== document.body) {
        const r = el.getBoundingClientRect();
        if (r.height > box.height + 200) break;
        composerBottom = r.bottom;
        composerLeft   = r.left;
        composerWidth  = r.width;
        if (r.bottom >= box.bottom + 30) break;
        el = el.parentElement;
      }
      // Skip writing if the bar's computed top would be nonsensical (zero or
      // negative — same transient-reflow scenario as the badge guard).
      if (composerBottom < 10) return;
      bar.style.left  = composerLeft + "px";
      bar.style.top   = (composerBottom + 6) + "px";
      bar.style.width = composerWidth + "px";
    }
  }

  // Use requestAnimationFrame on scroll so the reposition always runs after
  // the browser has completed its layout pass. This prevents the badge and bar
  // from being placed at 0,0 when scroll events fire mid-reflow (e.g. while
  // ChatGPT is re-rendering the conversation after a response).
  let _rafPending = false;
  function _rafReposition() {
    if (_rafPending) return;
    _rafPending = true;
    requestAnimationFrame(() => {
      _rafPending = false;
      _reposition();
    });
  }

  window.addEventListener("scroll", _rafReposition, true);
  window.addEventListener("resize", _rafReposition);

  function setScanning(inputEl) {
    _currentInputEl  = inputEl;
    _currentComposer = inputEl;
    _lastRiskLevel   = "scanning";
    setBadge("scanning", inputEl);
    removeBar();
  }

  function reset(inputEl) {
    _currentInputEl  = inputEl;
    _currentComposer = inputEl;
    _lastRiskLevel   = "none";
    setBadge("none", inputEl);
    removeBar();
    removePanel();
  }

  function teardown() {
    document.getElementById(ID_BADGE)?.remove();
    removeBar();
    removePanel();
    _currentInputEl   = null;
    _currentComposer  = null;
    _lastRiskLevel    = null;
    _lastFindings     = null;
    _lastSafeText     = null;
    _lastOnSendAnyway = null;
  }

  return {
    update,
    setScanning,
    reset,
    teardown,
    removePanel,
    ID_BADGE, ID_BAR, ID_PANEL,
  };

})();
