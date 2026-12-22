// sidepanel.js — 3-tab wizard in a Chrome side panel:
// Tab 1: reply settings (random pool of up to 10 replies + optional keyword
//        rules) + reel scope (how many reels to auto-advance through)
// Tab 2: comment filter + skip condition (when to leave a comment alone) +
//        action type (like / reply / both)
// Tab 3: action limit (per-reel or total, "all unhandled" option),
//        randomized delay profile (applies only after a real action —
//        skipped comments move on instantly), run controls (Start/Pause/
//        Stop), counters, activity log, run history + CSV export

const $ = (sel) => document.querySelector(sel);
const stepIds = ["step-rules", "step-filter", "step-run"];
let currentStep = 0;

// Escapes text before it's interpolated into an innerHTML template. Needed
// anywhere the source text isn't fully under our control — Facebook
// comment text, or AI-generated reply text (which could contain HTML if a
// malicious/compromised "Other" custom endpoint were used) — since without
// this, injected markup/script would run in this page's own privileged
// extension context, which has access to chrome.storage (holding the API
// key) and chrome.tabs.
function escapeHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function showStep(index) {
  currentStep = index;
  stepIds.forEach((id, i) => $("#" + id).classList.toggle("hidden", i !== index));
  document.querySelectorAll(".step-dot").forEach((dot, i) => {
    dot.classList.toggle("active", i === index);
    dot.classList.toggle("done", i < index);
  });
}

document.querySelectorAll(".step-dot").forEach((dot) => {
  dot.addEventListener("click", () => showStep(parseInt(dot.dataset.step, 10)));
});

// ---------- Theme (dark/light) ----------
const THEME_KEY = "fbCommentAssistTheme";

function applyTheme(theme) {
  document.body.classList.toggle("dark", theme === "dark");
  $(".icon-moon").classList.toggle("hidden", theme === "dark");
  $(".icon-sun").classList.toggle("hidden", theme !== "dark");
}

chrome.storage.local.get([THEME_KEY], (data) => {
  applyTheme(data[THEME_KEY] || "light");
});

$("#themeToggle").addEventListener("click", () => {
  const next = document.body.classList.contains("dark") ? "light" : "dark";
  applyTheme(next);
  chrome.storage.local.set({ [THEME_KEY]: next });
});

// ---------- Facebook tab-check overlay ----------
// Only checks that the active tab's domain is facebook.com (covers both
// www.facebook.com and business.facebook.com since both end in
// "facebook.com") — not a deep login-session check, per instruction.
function isFacebookUrl(url) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return host === "facebook.com" || host.endsWith(".facebook.com");
  } catch (e) {
    return false;
  }
}

function setOverlay(visible) {
  $("#tabOverlay").classList.toggle("hidden", !visible);
  $("#appContent").classList.toggle("blurred", visible);
}

function refreshTabCheck() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    // tab.url may be withheld by Chrome for tabs outside our host
    // permissions — that itself means it isn't a facebook.com tab.
    setOverlay(!tab || !isFacebookUrl(tab.url));
  });
}

chrome.tabs.onActivated.addListener(refreshTabCheck);
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" || changeInfo.url) refreshTabCheck();
});
refreshTabCheck();

// ---------- AI settings dialog (v9) ----------
const aiSettingsOverlay = $("#aiSettingsOverlay");
let aiVerified = false; // reset to false whenever key/provider/model/base URL changes

function providerLabelFor(v) {
  return { groq: "Groq", openai: "OpenAI", gemini: "Gemini", other: "Custom" }[v] || v;
}

function updateAiBaseUrlVisibility() {
  $("#aiBaseUrlRow").classList.toggle("hidden", $("#aiProvider").value !== "other");
}
$("#aiProvider").addEventListener("change", updateAiBaseUrlVisibility);

function updateLinkQueryFixedVisibility() {
  const mode = (document.querySelector('input[name="linkQueryMode"]:checked') || {}).value || "ai";
  $("#linkQueryFixedRow").classList.toggle("hidden", mode !== "fixed");
}
document.querySelectorAll('input[name="linkQueryMode"]').forEach((el) => {
  el.addEventListener("change", updateLinkQueryFixedVisibility);
});

// ---------- Request-format generator (Reply Type -> AI system prompt) ----------
// This mirrors content.js's buildAiSystemPrompt() logic exactly, so what the
// user sees/edits here in the side panel matches what a live run actually
// sends. The two files can't share a module (content.js runs injected in
// the Facebook tab, sidepanel.js runs in the extension's own page — there's
// no bundler here to share code between them) so if you ever change the
// wording in one, mirror the change in the other.
function toneGuidancePanel(tone) {
  switch (tone) {
    case "professional":
      return "Tone: professional and polished, minimal casual language.";
    case "casual":
      return "Tone: casual, friendly, and relaxed - like talking to a friend.";
    case "engaging":
    default:
      return "Tone: warm, engaging, and enthusiastic.";
  }
}
function lengthGuidancePanel(length) {
  switch (length) {
    case "short":
      return "Length: very short - under 40 characters (roughly 5-7 words).";
    case "medium":
      return "Length: concise - roughly 40-100 characters (about one sentence).";
    case "long":
      return "Length: fuller replies are fine - roughly 100-200 characters (about 2-3 sentences).";
    default:
      return ""; // "" = not set — nothing added to the prompt about length
  }
}
function emojiGuidancePanel(usage) {
  switch (usage) {
    case "off":
      return "Emoji: do not use any emoji.";
    case "minimal":
      return "Emoji: use at most one emoji, and only when it clearly fits - otherwise none.";
    case "expressive":
      return "Emoji: use emoji naturally and expressively where they fit.";
    default:
      return ""; // "" = not set — nothing added to the prompt about emoji
  }
}

// v13: signature phrase is NOT part of this at all anymore — it lives on
// Step 1 now and is appended locally (in content.js's handleComment) to
// whatever reply text comes back, on its own new line, with zero
// connection to the AI request/response. Advanced-settings fields (length,
// emoji, name personalization, anti-repetition, sentiment-skip, custom
// instructions) are each only mentioned here if the person actually set
// them — an untouched Advanced settings panel adds nothing about itself.
function generateRequestFormat(settings) {
  const linkQueryMode = settings.linkQueryMode || "ai";
  const linkReply = (settings.linkQueryFixedText || "Thanks for asking! Please DM us for details.").trim();
  const customInstructions = (settings.replyCustomInstructions || "").trim();

  const lines = [
    "You are replying to comments on a Facebook company page's Reel/post, on behalf of the page.",
    toneGuidancePanel(settings.replyTone),
    settings.replyLanguageMode === "english"
      ? "Language: always reply in English, no matter what language the comment is in."
      : "Language: reply in the same language the comment is written in (e.g. a Hindi comment gets a Hindi reply, Hinglish gets Hinglish, English gets English).",
    "Do not repeat the comment text back verbatim in your reply.",
  ];

  const lengthLine = lengthGuidancePanel(settings.replyLength);
  if (lengthLine) lines.push(lengthLine);
  const emojiLine = emojiGuidancePanel(settings.replyEmojiUsage);
  if (emojiLine) lines.push(emojiLine);

  if (settings.replyNamePersonalization) {
    lines.push('Each comment below may be given with the commenter\'s first name in brackets. Where it reads naturally, use their name in the reply (e.g. "Thanks, Raj!"). Never invent a name if none is given.');
  }
  if (settings.replyAntiRepetition) {
    lines.push("Vary your wording across replies - avoid using the exact same sentence for multiple comments, even when the comments are very similar to each other.");
  }
  if (customInstructions) {
    lines.push(`Additional instructions from the page owner: ${customInstructions}`);
  }

  if (linkQueryMode === "fixed") {
    lines.push(`If a comment asks for a link, source, course, or any verified proof/reference, do NOT provide any link, name, or claim. Instead reply exactly in this spirit: "${linkReply}"`);
  } else {
    lines.push(
      `If a comment asks a genuine question (link, source, course info, refund, duration, price, or anything else) and the reel caption below gives you enough to answer it confidently and accurately, answer it directly and helpfully. If you do NOT have enough information to answer confidently, do not guess or make anything up - instead write a short, polite reply asking them to DM the page for details, and set "flag" to "dm_fallback" for that reply.`
    );
  }

  if (settings.replySentimentSkip) {
    lines.push(
      'If a comment is an angry, serious complaint, or clearly hostile/abusive comment, do NOT write a cheerful automated reply. Instead set "reply" to an empty string "" and set "flag" to "negative_skip", so a human can handle it personally.'
    );
    lines.push(
      'For every reply, set "flag" to exactly one of: "normal" (the default, ordinary reply), "dm_fallback" (used only when you asked them to DM because you could not answer confidently), or "negative_skip" (used only for a negative/hostile comment you skipped for manual review, per the rule above).'
    );
  } else {
    // v14.1 fix: mirrors the same fix in content.js — this only ever
    // offers "normal"/"dm_fallback" when the checkbox is off, and
    // explicitly says to reply normally even to a negative comment.
    lines.push(
      'Reply normally to every comment, including negative or critical ones — write a calm, professional reply rather than skipping it. For every reply, set "flag" to exactly one of: "normal" (the default, ordinary reply) or "dm_fallback" (used only when you asked them to DM because you could not answer confidently).'
    );
  }

  lines.push("Return ONLY valid JSON matching the given schema - no extra text, no explanation.");

  return lines.join("\n");
}

// Collects just the Reply Type fields (everything generateRequestFormat()
// needs), independent of the rest of collectSettings() — used to regenerate
// the request-format preview live as the user changes dropdowns.
function collectReplyTypeFields() {
  return {
    linkQueryMode: (document.querySelector('input[name="linkQueryMode"]:checked') || {}).value || "ai",
    linkQueryFixedText: $("#linkQueryFixedText").value.trim() || "Thanks for asking! Please DM us for details.",
    replyTone: $("#replyTone").value,
    replyLength: $("#replyLength").value,
    replyEmojiUsage: $("#replyEmojiUsage").value,
    replyLanguageMode: (document.querySelector('input[name="replyLanguageMode"]:checked') || {}).value || "match",
    replyNamePersonalization: $("#replyNamePersonalization").checked,
    replyAntiRepetition: $("#replyAntiRepetition").checked,
    replySentimentSkip: $("#replySentimentSkip").checked,
    replyCustomInstructions: $("#replyCustomInstructions").value.trim(),
  };
}

// True once the user has typed directly into the request-format box since
// it was last auto-generated — lets Save avoid clobbering manual edits.
let requestFormatDirty = false;

function setRequestFormatBox(text) {
  $("#aiRequestFormatBox").value = text;
  requestFormatDirty = false;
  renderRequestFormatWarnings(text);
}

$("#aiRequestFormatBox").addEventListener("input", () => {
  requestFormatDirty = true;
  renderRequestFormatWarnings($("#aiRequestFormatBox").value);
});

// Heuristic, non-blocking sanity checks for a manually-edited request
// format — can't truly "validate" free-form AI instructions, but these
// catch the most common ways a hand-edit could quietly break replies.
function validateRequestFormat(text) {
  const warnings = [];
  const trimmed = (text || "").trim();
  if (!trimmed) {
    warnings.push('This is empty — the AI will have no instructions. Click "Reset to defaults" to restore it.');
    return warnings;
  }
  if (!/flag/i.test(trimmed)) {
    warnings.push('Doesn\'t mention "flag" — the AI may not return the required flag field, which is needed for DM-fallback and negative-skip handling to work.');
  }
  if (!/json/i.test(trimmed)) {
    warnings.push("Doesn't mention JSON — the AI may not return a validly formatted response.");
  }
  if (trimmed.length > 6000) {
    warnings.push("This is quite long (over 6000 characters) — it may slow down requests or increase your API cost per comment.");
  }
  return warnings;
}

function renderRequestFormatWarnings(text) {
  const warnings = validateRequestFormat(text);
  const el = $("#requestFormatWarnings");
  if (warnings.length === 0) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  el.classList.remove("hidden");
  el.innerHTML = "⚠️ <ul>" + warnings.map((w) => `<li>${w}</li>`).join("") + "</ul>";
}

$("#btnToggleAdvanced").addEventListener("click", () => {
  const block = $("#replyTypeAdvancedBlock");
  const nowHidden = block.classList.toggle("hidden");
  $("#btnToggleAdvanced").textContent = nowHidden ? "Advanced settings ▾" : "Advanced settings ▴";
});

$("#btnToggleRequestFormat").addEventListener("click", () => {
  const block = $("#requestFormatBlock");
  const nowHidden = block.classList.toggle("hidden");
  $("#btnToggleRequestFormat").textContent = nowHidden ? "View / edit request format ▾" : "View / edit request format ▴";
});

$("#btnResetRequestFormat").addEventListener("click", () => {
  setRequestFormatBox(generateRequestFormat(collectReplyTypeFields()));
});

$("#btnSaveReplyType").addEventListener("click", () => {
  const fields = collectReplyTypeFields();
  // Only auto-regenerate the request format if the user hasn't manually
  // diverged from the last generated version — otherwise their edits win.
  if (!requestFormatDirty) {
    setRequestFormatBox(generateRequestFormat(fields));
  } else {
    renderRequestFormatWarnings($("#aiRequestFormatBox").value);
  }
  saveSettingsDraft();

  const confirmEl = $("#replyTypeSaveConfirm");
  confirmEl.classList.remove("hidden");
  clearTimeout(confirmEl._hideTimer);
  confirmEl._hideTimer = setTimeout(() => confirmEl.classList.add("hidden"), 3000);
});

function updateAiStatusUI() {
  const enabled = $("#aiEnabled").checked;
  const hasKey = !!$("#aiApiKey").value.trim();
  const on = enabled && hasKey && aiVerified;
  $("#aiStatusDot").classList.toggle("on", on);
  $("#aiConnectStatus").classList.toggle("connected", on);
  $("#aiConnectStatus").textContent = on
    ? `AI replies: connected (${providerLabelFor($("#aiProvider").value)})`
    : enabled && hasKey
    ? "AI replies: on (not tested yet)"
    : enabled
    ? "AI replies: on (no key yet)"
    : "AI replies: not connected";
}

// Any edit to the connection details invalidates the previous test result —
// forces a fresh "Connect API" test before the green status is trusted again.
["aiProvider", "aiApiKey", "aiModel", "aiBaseUrl"].forEach((id) => {
  $(`#${id}`).addEventListener("input", () => {
    aiVerified = false;
    $("#aiTestStatus").textContent = "";
    $("#aiTestStatus").className = "ai-test-status";
    updateAiStatusUI();
  });
});

function openAiSettings() {
  updateAiBaseUrlVisibility();
  updateLinkQueryFixedVisibility();
  if (!$("#aiRequestFormatBox").value.trim()) {
    setRequestFormatBox(generateRequestFormat(collectReplyTypeFields()));
  } else {
    renderRequestFormatWarnings($("#aiRequestFormatBox").value);
  }
  $("#aiTestStatus").textContent = aiVerified ? "✅ Connected" : "";
  $("#aiTestStatus").className = aiVerified ? "ai-test-status ok" : "ai-test-status";
  aiSettingsOverlay.classList.remove("hidden");
}
function closeAiSettings() {
  aiSettingsOverlay.classList.add("hidden");
}

$("#btnConnectApi").addEventListener("click", openAiSettings);
$("#aiSettingsClose").addEventListener("click", closeAiSettings);
$("#aiSettingsCancel").addEventListener("click", closeAiSettings);

// Zero-token connection test: calls the provider's "list models" endpoint
// (pure auth/metadata check) instead of generating any text, so this never
// touches your usage quota. A real generation test is available separately
// via "Preview sample replies" below.

// The manifest only requests host access to Facebook + the three built-in
// AI providers upfront — NOT every website (that used to be an overly
// broad "https://*/*" always-on permission, which is unnecessary and shows
// a scary "access all your data on every website" warning at install time
// even for users who never touch the "Other" provider). For a custom
// OpenAI-compatible endpoint, we request access to just that one origin,
// only when the user actually tries to use it, via Chrome's optional
// permissions API — this must be called from a user gesture (a click
// handler), which is why it's awaited at the top of each Connect/Send/
// Preview handler below rather than done once ahead of time.
async function ensureOtherProviderPermission(baseUrl) {
  let origin;
  try {
    origin = new URL(baseUrl).origin + "/*";
  } catch (e) {
    throw new Error("That Base URL doesn't look like a valid URL.");
  }
  const already = await chrome.permissions.contains({ origins: [origin] });
  if (already) return;
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) {
    throw new Error(`Permission to reach ${origin} was declined — this is needed to connect to a custom ("Other") AI provider. Click Connect API again to re-allow it.`);
  }
}

$("#btnTestConnection").addEventListener("click", async () => {
  const apiKey = $("#aiApiKey").value.trim();
  const provider = $("#aiProvider").value;
  const baseUrl = $("#aiBaseUrl").value.trim();
  const statusEl = $("#aiTestStatus");

  if (!apiKey) {
    alert("Please paste an API key first.");
    return;
  }
  if (provider === "other" && !baseUrl) {
    alert('Please set a Base URL for the "Other" provider first.');
    return;
  }

  if (provider === "other") {
    try {
      await ensureOtherProviderPermission(baseUrl);
    } catch (err) {
      statusEl.textContent = `❌ ${err.message}`;
      statusEl.className = "ai-test-status fail";
      return;
    }
  }

  statusEl.textContent = "Testing...";
  statusEl.className = "ai-test-status";
  $("#btnTestConnection").disabled = true;

  chrome.runtime.sendMessage({ type: "AI_TEST_CONNECTION", payload: { provider, apiKey, baseUrl } }, (res) => {
    $("#btnTestConnection").disabled = false;
    if (chrome.runtime.lastError) {
      aiVerified = false;
      statusEl.textContent = `❌ ${chrome.runtime.lastError.message}`;
      statusEl.className = "ai-test-status fail";
      updateAiStatusUI();
      return;
    }
    if (res && res.ok) {
      aiVerified = true;
      statusEl.textContent = "✅ Connected";
      statusEl.className = "ai-test-status ok";
      // v13 bug fix: testing the connection never used to touch this
      // checkbox at all — so it was possible to fully verify AI worked
      // here, save, start a run, and have it silently use default replies
      // the whole time because "Enable AI-generated replies" was still
      // unchecked. A successful connect clearly means the person wants to
      // use AI, so turn it on for them (they can still uncheck it after).
      if (!$("#aiEnabled").checked) {
        $("#aiEnabled").checked = true;
        statusEl.textContent = "✅ Connected — AI-generated replies turned on";
      }
      updateAiStatusUI();
    } else {
      aiVerified = false;
      const errMsg = (res && res.error) || "Unknown error";
      statusEl.textContent = `❌ Failed: ${errMsg}`;
      statusEl.className = "ai-test-status fail";
      updateAiStatusUI();
    }
  });
});

// Mirrors content.js's buildAiUserPrompt() for the case where there's no
// real page/caption to pull from — used by "Preview sample replies" below.
function buildPreviewUserPrompt(commentTexts) {
  const numbered = commentTexts.map((t, i) => `${i + 1}. ${t}`).join("\n");
  return `Reel caption: No caption available (this is a manual preview, not tied to a real post).\n\nComments:\n${numbered}\n\nReply to every numbered comment above. Return a JSON object with a "replies" array, where each item has "id", "reply", and "flag".`;
}

// Fully custom preview: the user types their own sample comments (one per
// line) and sees exactly what the current Reply Type settings would reply
// with — no Facebook tab required, since it calls background.js directly.
$("#btnPreviewReplies").addEventListener("click", async () => {
  const btn = $("#btnPreviewReplies");
  const resultEl = $("#previewRepliesResult");
  const apiKey = $("#aiApiKey").value.trim();

  const commentTexts = $("#previewCommentsInput").value
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 8);

  if (!apiKey) {
    alert("Please paste an API key first.");
    return;
  }
  if (commentTexts.length === 0) {
    alert("Please type at least one sample comment, one per line.");
    return;
  }

  const provider = $("#aiProvider").value;
  const model = $("#aiModel").value.trim();
  const baseUrl = $("#aiBaseUrl").value.trim();

  if (provider === "other") {
    try {
      await ensureOtherProviderPermission(baseUrl);
    } catch (err) {
      alert(err.message);
      return;
    }
  }

  btn.disabled = true;
  resultEl.classList.remove("hidden");
  resultEl.innerHTML = '<div class="ai-test-box"><div class="ai-test-box-label">Preview</div><pre class="ai-test-box-content">Generating replies...</pre></div>';

  const systemPrompt = ($("#aiRequestFormatBox").value || "").trim() || generateRequestFormat(collectReplyTypeFields());
  const userPrompt = buildPreviewUserPrompt(commentTexts);
  const requestText = `Provider: ${providerLabelFor(provider)}\nModel: ${model || "(default)"}\n\nSystem prompt:\n${systemPrompt}\n\nUser prompt:\n${userPrompt}`;

  chrome.runtime.sendMessage(
    { type: "AI_REQUEST", payload: { provider, apiKey, model, baseUrl, systemPrompt, userPrompt, allowNegativeSkip: $("#replySentimentSkip").checked } },
    (res) => {
      btn.disabled = false;
      if (chrome.runtime.lastError) {
        resultEl.innerHTML = `<div class="ai-test-box error"><div class="ai-test-box-label">Preview failed</div><pre class="ai-test-box-content">${escapeHtml(chrome.runtime.lastError.message)}</pre></div>`;
        return;
      }
      if (!res || !res.ok) {
        resultEl.innerHTML = `<div class="ai-test-box error"><div class="ai-test-box-label">Preview failed</div><pre class="ai-test-box-content">${escapeHtml((res && res.error) || "Unknown error.")}</pre></div>`;
        return;
      }
      // Comment text is the user's own input here, and reply text comes
      // from the AI provider — escape both before writing into innerHTML.
      // Without this, a malicious/compromised custom ("Other") endpoint
      // could return HTML/script in a reply and have it execute in this
      // page's privileged extension context (which can read chrome.storage,
      // including the saved API key).
      const items = commentTexts
        .map((text, i) => {
          const entry = res.replies[i + 1];
          const flag = entry ? entry.flag || "normal" : "error";
          const reply = entry ? entry.reply || "(empty — negative_skip)" : "(no reply returned)";
          const flagTag = flag !== "normal" ? `<span class="preview-flag ${escapeHtml(flag)}">${escapeHtml(flag)}</span>` : "";
          return `<div class="preview-item"><div class="preview-comment">"${escapeHtml(text)}"${flagTag}</div><div class="preview-reply">${escapeHtml(reply)}</div></div>`;
        })
        .join("");

      // The whole batch of comments above was sent as ONE request, so
      // there's one shared request/response here rather than one per line —
      // this is what used to be the separate "Try a sample request"
      // section, now folded into the Preview results themselves.
      const responseText = JSON.stringify(res.replies, null, 2);
      const details = `<details class="preview-request-details"><summary>View request &amp; response</summary><div class="ai-test-box"><div class="ai-test-box-label">Request sent</div><pre class="ai-test-box-content">${escapeHtml(requestText)}</pre></div><div class="ai-test-box"><div class="ai-test-box-label">Response received</div><pre class="ai-test-box-content">${escapeHtml(responseText)}</pre></div></details>`;

      // v13 bug fix: same root cause as the Connect API fix above — a
      // successful preview here never used to touch the "Enable
      // AI-generated replies" checkbox, so replies could work perfectly
      // here and still be off in an actual run.
      let enabledNote = "";
      if (!$("#aiEnabled").checked) {
        $("#aiEnabled").checked = true;
        enabledNote = '<div class="health-summary ok">✅ AI-generated replies turned on</div>';
      }

      resultEl.innerHTML = enabledNote + items + details;
    }
  );
});

$("#aiSettingsSave").addEventListener("click", () => {
  const aiEnabled = $("#aiEnabled").checked;
  const aiProvider = $("#aiProvider").value;
  const aiApiKey = $("#aiApiKey").value.trim();
  const aiBaseUrl = $("#aiBaseUrl").value.trim();

  if (aiEnabled && !aiApiKey) {
    alert("Please paste an API key, or turn off 'Enable AI-generated replies'.");
    return;
  }
  if (aiEnabled && aiProvider === "other" && !aiBaseUrl) {
    alert('Please set a Base URL for the "Other" provider, or choose a different provider.');
    return;
  }
  // Safety net for the same class of bug fixed above: an API key/provider
  // is fully set up (and possibly already tested), but the checkbox itself
  // is still off — confirm this is intentional rather than saving a silent
  // mismatch that only shows up later as "AI replies: off" in a run.
  if (!aiEnabled && aiApiKey) {
    const proceed = confirm(
      "You've entered an API key, but \"Enable AI-generated replies\" is off — automation will use only your default replies/keyword rules, not AI. Save anyway?"
    );
    if (!proceed) return;
  }

  saveSettingsDraft();
  updateAiStatusUI();
  closeAiSettings();
  log(aiEnabled ? `AI replies connected — provider: ${providerLabelFor(aiProvider)}.` : "AI replies turned off.");
});

// ---------- Default replies (up to 10, random pool) ----------
const replyList = $("#replyList");
const MAX_REPLIES = 10;

function replyCount() {
  return replyList.querySelectorAll(".reply-row").length;
}

function addReplyRow(value = "") {
  if (replyCount() >= MAX_REPLIES) {
    alert("Max 10 default replies.");
    return;
  }
  const index = replyCount() + 1;
  const row = document.createElement("div");
  row.className = "reply-row";
  row.innerHTML = `
    <div class="reply-label">Reply ${index}${index === 1 ? " · required" : " · optional"}</div>
    ${index > 1 ? '<button class="remove" title="Remove">✕</button>' : ""}
    <textarea class="replyText" placeholder="Reply text..."></textarea>
  `;
  // Set via the .value property rather than interpolating into the
  // template above — the template is always static/known-safe this way,
  // and arbitrary saved reply text (which could contain characters like
  // </textarea> or quotes) can never break the row's HTML structure or
  // run as markup.
  row.querySelector(".replyText").value = value;
  if (index > 1) {
    row.querySelector(".remove").addEventListener("click", () => {
      row.remove();
      renumberReplies();
    });
  }
  replyList.appendChild(row);
}

function renumberReplies() {
  replyList.querySelectorAll(".reply-row").forEach((row, i) => {
    row.querySelector(".reply-label").textContent = `Reply ${i + 1}${i === 0 ? " · required" : " · optional"}`;
  });
}

$("#addReply").addEventListener("click", () => addReplyRow());

// ---------- Keyword rules (optional) ----------
const ruleList = $("#ruleList");

function addRuleRow(keyword = "", reply = "") {
  const row = document.createElement("div");
  row.className = "rule-row";
  row.innerHTML = `
    <button class="remove" title="Remove">✕</button>
    <input type="text" class="ruleKeywords" placeholder="keywords (comma separated)">
    <textarea class="ruleReply" placeholder="reply text"></textarea>
  `;
  row.querySelector(".ruleKeywords").value = keyword;
  row.querySelector(".ruleReply").value = reply;
  row.querySelector(".remove").addEventListener("click", () => row.remove());
  ruleList.appendChild(row);
}

$("#addRule").addEventListener("click", () => {
  if (ruleList.children.length >= 10) {
    alert("Max 10 keyword rules.");
    return;
  }
  addRuleRow();
});

// ---------- Reel scope custom number ----------
const reelScopeCustomInput = $("#reelScopeCustomInput");
document.querySelectorAll('input[name="reelScope"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    reelScopeCustomInput.classList.toggle("hidden", radio.value !== "custom" || !radio.checked);
  });
});

// ---------- Action-limit value + "all" toggle + quick chips ----------
const actionLimitValueInput = $("#actionLimitValue");
const actionLimitAllCheckbox = $("#actionLimitAll");

actionLimitAllCheckbox.addEventListener("change", () => {
  actionLimitValueInput.disabled = actionLimitAllCheckbox.checked;
  document.querySelectorAll("#actionLimitChips .chip").forEach((c) => (c.disabled = actionLimitAllCheckbox.checked));
});

document.querySelectorAll("#actionLimitChips .chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    actionLimitValueInput.value = chip.dataset.value;
    document.querySelectorAll("#actionLimitChips .chip").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
  });
});
actionLimitValueInput.addEventListener("input", () => {
  document.querySelectorAll("#actionLimitChips .chip").forEach((c) => {
    c.classList.toggle("active", c.dataset.value === actionLimitValueInput.value);
  });
});

// ---------- Delay profile custom range ----------
const customRangeInputs = $("#customRangeInputs");
document.querySelectorAll('input[name="delayProfile"]').forEach((radio) => {
  radio.addEventListener("change", () => {
    customRangeInputs.classList.toggle("hidden", radio.value !== "custom" || !radio.checked);
  });
});

// ---------- Navigation ----------
document.querySelectorAll(".next[data-next]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const targetStep = parseInt(btn.dataset.next, 10);
    if (targetStep >= 1) {
      const first = replyList.querySelector(".replyText");
      if (!first || !first.value.trim()) {
        alert("Please fill in at least Reply 1 — it's the only required field.");
        showStep(0);
        return;
      }
    }
    showStep(targetStep);
  });
});
document.querySelectorAll(".back[data-back]").forEach((btn) => {
  btn.addEventListener("click", () => showStep(parseInt(btn.dataset.back, 10)));
});

// ---------- Settings collection ----------
function collectSettings() {
  const rules = [];
  ruleList.querySelectorAll(".rule-row").forEach((row) => {
    const kw = row.querySelector(".ruleKeywords").value.trim();
    const reply = row.querySelector(".ruleReply").value.trim();
    if (kw && reply) {
      rules.push({
        keywords: kw.split(",").map((k) => k.trim().toLowerCase()).filter(Boolean),
        reply,
      });
    }
  });

  const defaultReplies = Array.from(replyList.querySelectorAll(".replyText"))
    .map((t) => t.value.trim())
    .filter(Boolean);

  const filterType = document.querySelector('input[name="filterType"]:checked').value;
  const reelScope = document.querySelector('input[name="reelScope"]:checked').value;
  const reelScopeCustomValue = parseInt($("#reelScopeCustomValue").value, 10) || 1;
  const skipCondition = document.querySelector('input[name="skipCondition"]:checked').value;
  const actionType = document.querySelector('input[name="actionType"]:checked').value;
  const actionLimitMode = document.querySelector('input[name="actionLimitMode"]:checked').value;
  const delayProfile = document.querySelector('input[name="delayProfile"]:checked').value;

  let actionLimitValue;
  if (actionLimitAllCheckbox.checked) {
    actionLimitValue = "all";
  } else {
    actionLimitValue = parseInt(actionLimitValueInput.value, 10);
    if (!Number.isFinite(actionLimitValue) || actionLimitValue < 1) actionLimitValue = 1;
  }

  return {
    rules,
    defaultReplies,
    filterType,
    reelScope,
    reelScopeCustomValue,
    skipCondition, // 'already_liked' | 'already_replied' | 'either' | 'none'
    actionType, // 'like_only' | 'reply_only' | 'like_and_reply'
    actionLimitMode, // 'per_reel' | 'total'
    actionLimitValue, // number OR 'all'
    delayProfile,
    customDelayMin: parseInt($("#customDelayMin").value, 10) || 0,
    customDelayMax: parseInt($("#customDelayMax").value, 10) || 0,
    dryRun: $("#dryRun").checked,
    runInBackground: $("#runInBackground").checked,
    aiEnabled: $("#aiEnabled").checked,
    aiProvider: $("#aiProvider").value,
    aiApiKey: $("#aiApiKey").value.trim(),
    aiModel: $("#aiModel").value.trim(),
    aiBaseUrl: $("#aiBaseUrl").value.trim(),
    aiBatchSize: parseInt($("#aiBatchSize").value, 10) || 30,
    aiOnFailure: (document.querySelector('input[name="aiOnFailure"]:checked') || {}).value || "fallback",
    aiVerified: aiVerified,

    // Reply Type (v13: Reply Style removed, Signature moved to Step 1 and
    // decoupled from the AI request entirely — applied locally in
    // content.js's handleComment() instead)
    linkQueryMode: (document.querySelector('input[name="linkQueryMode"]:checked') || {}).value || "ai",
    linkQueryFixedText: $("#linkQueryFixedText").value.trim() || "Thanks for asking! Please DM us for details.",
    replyTone: $("#replyTone").value,
    replyLength: $("#replyLength").value,
    replyEmojiUsage: $("#replyEmojiUsage").value,
    replyLanguageMode: (document.querySelector('input[name="replyLanguageMode"]:checked') || {}).value || "match",
    replySignature: $("#replySignature").value.trim(),
    replyNamePersonalization: $("#replyNamePersonalization").checked,
    replyAntiRepetition: $("#replyAntiRepetition").checked,
    replySentimentSkip: $("#replySentimentSkip").checked,
    replyCustomInstructions: $("#replyCustomInstructions").value.trim(),
    // The exact system prompt sent to the AI — auto-generated from the
    // fields above unless the user has manually edited it (see the
    // "View / edit request format" box).
    aiSystemPromptOverride: ($("#aiRequestFormatBox").value || "").trim(),
  };
}

// ---------- One-time automation risk disclaimer (v12.3) ----------
// This extension automates Facebook via simulated UI clicks/typing, not
// the official Graph API — which carries a real account/Page risk under
// Facebook's Automated Behavior policy. This is shown once, before the
// very first Start/Rerun, so the person running it makes an informed
// choice rather than finding out after the fact.
const TOS_KEY = "fbCommentAssistTosAck";
let tosAcknowledged = false;

function ensureTosAcknowledged() {
  if (tosAcknowledged) return Promise.resolve(true);
  return new Promise((resolve) => {
    const overlay = $("#tosOverlay");
    const checkbox = $("#tosCheckbox");
    const acceptBtn = $("#tosAccept");
    const cancelBtn = $("#tosCancel");

    checkbox.checked = false;
    acceptBtn.disabled = true;
    overlay.classList.remove("hidden");

    const onCheck = () => {
      acceptBtn.disabled = !checkbox.checked;
    };
    const cleanup = () => {
      overlay.classList.add("hidden");
      checkbox.removeEventListener("change", onCheck);
      acceptBtn.removeEventListener("click", onAccept);
      cancelBtn.removeEventListener("click", onCancel);
    };
    const onAccept = () => {
      tosAcknowledged = true;
      chrome.storage.local.set({ [TOS_KEY]: { acknowledged: true, at: Date.now() } });
      cleanup();
      resolve(true);
    };
    const onCancel = () => {
      cleanup();
      resolve(false);
    };

    checkbox.addEventListener("change", onCheck);
    acceptBtn.addEventListener("click", onAccept);
    cancelBtn.addEventListener("click", onCancel);
  });
}

// ---------- Settings persistence (auto-save / restore) ----------
const SETTINGS_KEY = "fbCommentAssistSettings";

function saveSettingsDraft() {
  chrome.storage.local.set({ [SETTINGS_KEY]: collectSettings() });
}

function restoreSettingsDraft(saved) {
  if (!saved) return;

  replyList.innerHTML = "";
  if (saved.defaultReplies && saved.defaultReplies.length) {
    saved.defaultReplies.forEach((r) => addReplyRow(r));
  } else {
    addReplyRow();
  }

  ruleList.innerHTML = "";
  if (saved.rules && saved.rules.length) {
    saved.rules.forEach((r) => addRuleRow(r.keywords.join(", "), r.reply));
  } else {
    addRuleRow();
  }

  if (saved.filterType) {
    const el = document.querySelector(`input[name="filterType"][value="${saved.filterType}"]`);
    if (el) el.checked = true;
  }
  if (saved.reelScope) {
    const el = document.querySelector(`input[name="reelScope"][value="${saved.reelScope}"]`);
    if (el) el.checked = true;
    reelScopeCustomInput.classList.toggle("hidden", saved.reelScope !== "custom");
  }
  if (saved.reelScopeCustomValue) $("#reelScopeCustomValue").value = saved.reelScopeCustomValue;

  if (saved.skipCondition) {
    const el = document.querySelector(`input[name="skipCondition"][value="${saved.skipCondition}"]`);
    if (el) el.checked = true;
  }
  if (saved.actionType) {
    const el = document.querySelector(`input[name="actionType"][value="${saved.actionType}"]`);
    if (el) el.checked = true;
  }

  if (saved.actionLimitMode) {
    const el = document.querySelector(`input[name="actionLimitMode"][value="${saved.actionLimitMode}"]`);
    if (el) el.checked = true;
  }
  if (saved.actionLimitValue === "all") {
    actionLimitAllCheckbox.checked = true;
    actionLimitValueInput.disabled = true;
  } else if (saved.actionLimitValue) {
    actionLimitValueInput.value = saved.actionLimitValue;
  }
  if (saved.delayProfile) {
    const el = document.querySelector(`input[name="delayProfile"][value="${saved.delayProfile}"]`);
    if (el) el.checked = true;
    customRangeInputs.classList.toggle("hidden", saved.delayProfile !== "custom");
  }
  if (saved.customDelayMin) $("#customDelayMin").value = saved.customDelayMin;
  if (saved.customDelayMax) $("#customDelayMax").value = saved.customDelayMax;
  if (saved.dryRun) $("#dryRun").checked = saved.dryRun;
  $("#runInBackground").checked = saved.runInBackground !== false; // default true

  $("#aiEnabled").checked = !!saved.aiEnabled;
  $("#aiProvider").value = saved.aiProvider || "groq";
  $("#aiApiKey").value = saved.aiApiKey || "";
  $("#aiModel").value = saved.aiModel || "";
  $("#aiBaseUrl").value = saved.aiBaseUrl || "";
  $("#aiBatchSize").value = saved.aiBatchSize || 30;
  const onFailureEl = document.querySelector(`input[name="aiOnFailure"][value="${saved.aiOnFailure || "fallback"}"]`);
  if (onFailureEl) onFailureEl.checked = true;
  aiVerified = !!saved.aiVerified;

  // Reply Type (v13: Reply Style removed; Length/Emoji moved into Advanced
  // and default to "" — not set, nothing added to the prompt; Advanced
  // checkboxes now default to OFF instead of ON)
  const linkQueryModeEl = document.querySelector(`input[name="linkQueryMode"][value="${saved.linkQueryMode || "ai"}"]`);
  if (linkQueryModeEl) linkQueryModeEl.checked = true;
  $("#linkQueryFixedText").value = saved.linkQueryFixedText || "Thanks for asking! Please DM us for details.";
  $("#replyTone").value = saved.replyTone || "engaging";
  $("#replyLength").value = saved.replyLength || "";
  $("#replyEmojiUsage").value = saved.replyEmojiUsage || "";
  const langModeEl = document.querySelector(`input[name="replyLanguageMode"][value="${saved.replyLanguageMode || "match"}"]`);
  if (langModeEl) langModeEl.checked = true;
  $("#replySignature").value = saved.replySignature || "";
  $("#replyNamePersonalization").checked = saved.replyNamePersonalization === true; // default OFF
  $("#replyAntiRepetition").checked = saved.replyAntiRepetition === true; // default OFF
  $("#replySentimentSkip").checked = saved.replySentimentSkip === true; // default OFF
  $("#replyCustomInstructions").value = saved.replyCustomInstructions || "";

  // If anything in Advanced settings was previously set, expand it by
  // default so the user immediately sees it's active, rather than
  // wondering why a setting doesn't seem to be applying.
  const hasAdvancedSet =
    (saved.replyCustomInstructions || "").trim() ||
    saved.replyLength ||
    saved.replyEmojiUsage ||
    saved.replyNamePersonalization === true ||
    saved.replyAntiRepetition === true ||
    saved.replySentimentSkip === true;
  if (hasAdvancedSet) {
    $("#replyTypeAdvancedBlock").classList.remove("hidden");
    $("#btnToggleAdvanced").textContent = "Advanced settings ▴";
  }

  if (saved.aiSystemPromptOverride && saved.aiSystemPromptOverride.trim()) {
    $("#aiRequestFormatBox").value = saved.aiSystemPromptOverride;
    requestFormatDirty = false;
  } else {
    $("#aiRequestFormatBox").value = generateRequestFormat(saved);
    requestFormatDirty = false;
  }
  renderRequestFormatWarnings($("#aiRequestFormatBox").value);

  updateAiBaseUrlVisibility();
  updateLinkQueryFixedVisibility();
  updateAiStatusUI();
}

// ---------- Per-tab reset buttons ----------
// Each button resets only its own tab's fields to defaults (matching the
// HTML's original `checked`/value defaults), then saves that merged state —
// so the reset also overwrites what's stored, and reopening the panel won't
// bring the old values back.

function resetTab1() {
  replyList.innerHTML = "";
  addReplyRow();
  ruleList.innerHTML = "";
  addRuleRow();
  $('input[name="reelScope"][value="5"]').checked = true;
  reelScopeCustomInput.classList.add("hidden");
  $("#reelScopeCustomValue").value = 7;
  saveSettingsDraft();
  log("Tab 1 reset to defaults.");
}

function resetTab2() {
  $('input[name="filterType"][value="newest"]').checked = true;
  $('input[name="skipCondition"][value="either"]').checked = true;
  $('input[name="actionType"][value="like_and_reply"]').checked = true;
  saveSettingsDraft();
  log("Tab 2 reset to defaults.");
}

function resetTab3() {
  $('input[name="actionLimitMode"][value="per_reel"]').checked = true;
  actionLimitAllCheckbox.checked = false;
  actionLimitValueInput.disabled = false;
  actionLimitValueInput.value = 20;
  document.querySelectorAll("#actionLimitChips .chip").forEach((c) => c.classList.toggle("active", c.dataset.value === "20"));
  document.querySelectorAll("#actionLimitChips .chip").forEach((c) => (c.disabled = false));
  $('input[name="delayProfile"][value="normal"]').checked = true;
  customRangeInputs.classList.add("hidden");
  $("#customDelayMin").value = 5;
  $("#customDelayMax").value = 10;
  $("#dryRun").checked = false;
  saveSettingsDraft();
  resetProgressUI();
  log("Tab 3 reset to defaults.");
}

$("#resetTab1").addEventListener("click", resetTab1);
$("#resetTab2").addEventListener("click", resetTab2);
$("#resetTab3").addEventListener("click", resetTab3);

// ---------- Run-in-background toggle (persists immediately) ----------
$("#runInBackground").addEventListener("change", saveSettingsDraft);

// ---------- Run controls ----------
function log(msg) {
  const el = document.createElement("div");
  el.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  $("#log").prepend(el);
}

$("#btnClearLog").addEventListener("click", () => {
  $("#log").innerHTML = "";
});

function setBadge(state) {
  const badge = $("#statusBadge");
  badge.className = "badge " + state;
  const label = state === "running" ? "Running" : state === "paused" ? "Paused" : state === "stopped" ? "Stopped" : "Idle";
  badge.innerHTML = `<span class="badge-dot"></span>${label}`;
}

// ---------- Progress bar — comment-count based, no timing ----------
function updateProgress(counters) {
  const limitInput = parseInt($("#actionLimitValue").value, 10);
  const isAll = $("#actionLimitAll").checked;
  const mode = document.querySelector('input[name="actionLimitMode"]:checked').value;

  const track = $("#progressTrack");
  const fill = $("#progressFill");
  const label = $("#progressLabel");
  const unboundedMsg = $("#progressUnboundedMsg");

  if (isAll || isNaN(limitInput) || limitInput <= 0) {
    // No fixed target to count toward — disable the bar rather than show a
    // misleading percentage, per your instruction.
    unboundedMsg.classList.remove("hidden");
    track.classList.add("disabled");
    fill.style.width = "0%";
    const doneSoFar = mode === "per_reel" ? counters.actionedThisReel : counters.actioned;
    label.textContent = doneSoFar > 0 ? `${doneSoFar} comment(s) replied so far` : "Not running";
    return;
  }

  unboundedMsg.classList.add("hidden");
  track.classList.remove("disabled");

  const current = mode === "per_reel" ? counters.actionedThisReel : counters.actioned;
  const pct = Math.min(100, Math.round((current / limitInput) * 100));
  fill.style.width = pct + "%";
  label.textContent =
    mode === "per_reel"
      ? `${current} / ${limitInput} comments replied (this reel)`
      : `${current} / ${limitInput} comments replied (overall)`;
}

function resetProgressUI() {
  $("#progressFill").style.width = "0%";
  $("#progressLabel").textContent = "Not running";
  $("#progressUnboundedMsg").classList.add("hidden");
  $("#progressTrack").classList.remove("disabled");
}

// ---------- Run-control state machine ----------
// idle:    Start enabled, everything else disabled — nothing has run yet.
// running: Start+Rerun disabled, Pause ("Pause") + Stop enabled.
// paused:  Start disabled, Pause ("Resume") + Stop + Rerun enabled.
// stopped: same buttons enabled as paused (a finished/stopped run can be
//          rerun immediately), Start also re-enabled.
function setRunControls(state) {
  const btnStart = $("#btnStart");
  const btnPause = $("#btnPause");
  const btnStop = $("#btnStop");
  const btnSkipReel = $("#btnSkipReel");
  const btnRerun = $("#btnRerun");

  btnStart.disabled = state === "running" || state === "paused";
  btnPause.disabled = state === "idle" || state === "stopped";
  btnStop.disabled = state === "idle" || state === "stopped";
  btnSkipReel.disabled = state === "idle" || state === "stopped";
  btnRerun.disabled = state !== "paused" && state !== "stopped";

  btnPause.textContent = state === "paused" ? "Resume" : "Pause";
  btnPause.classList.toggle("pausing", state === "paused");
  setBadge(state);
}

let isPaused = false;

// ---------- Re-sync with an already-running automation on this tab ----------
// If the side panel was closed and reopened (or the extension reloaded)
// while a run was already in progress, ask the content script for the real
// current state instead of always showing "Idle" — that mismatch could
// otherwise look exactly like "the automation stopped" when it's actually
// still running fine in the background.
async function syncStatusFromContentScript() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !isFacebookUrl(tab.url)) return;
    const resp = await chrome.tabs.sendMessage(tab.id, { type: "GET_STATUS" });
    if (resp && resp.running) {
      $("#countProcessed").textContent = resp.counters.processed;
      $("#countActioned").textContent = resp.counters.actioned;
      $("#countSkipped").textContent = resp.counters.skipped;
      $("#countReels").textContent = resp.counters.reels || 0;
      updateProgress(resp.counters);
      isPaused = !!resp.paused;
      setRunControls(resp.paused ? "paused" : "running");
      log("Reconnected — a run is already in progress on this tab.");
    }
  } catch (e) {
    // No content script listening on this tab (not Facebook, or the page
    // hasn't loaded yet) — nothing to sync, stay idle.
  }
}

function validateSettings(settings) {
  if (settings.defaultReplies.length === 0 && settings.actionType !== "like_only") {
    alert("Please fill in at least Reply 1 (or switch Action Type to Only Like).");
    showStep(0);
    return false;
  }
  if (settings.delayProfile === "custom" && settings.customDelayMax < settings.customDelayMin) {
    alert("Custom delay: max seconds should be greater than or equal to min seconds.");
    showStep(2);
    return false;
  }
  if (settings.aiEnabled && !settings.aiApiKey) {
    alert("AI replies are enabled but no API key is saved. Open 'Connect API' to add one, or turn AI off.");
    openAiSettings();
    return false;
  }
  if (settings.aiEnabled && settings.aiProvider === "other" && !settings.aiBaseUrl) {
    alert('AI provider is set to "Other" but no Base URL is saved. Open "Connect API" to add one.');
    openAiSettings();
    return false;
  }
  if (settings.aiEnabled && settings.aiProvider === "other" && !aiVerified) {
    alert('AI provider is set to "Other" — please click "Connect API" to verify it and grant access to that domain before starting.');
    openAiSettings();
    return false;
  }
  // Final safety net for settings saved before the Connect-API auto-enable
  // fix existed: if a key is on file but AI is off, this is very likely
  // not intentional — confirm rather than silently running default-only.
  if (!settings.aiEnabled && settings.aiApiKey) {
    const proceed = confirm(
      "An AI API key is saved, but AI-generated replies are off — this run will use only your default replies/keyword rules. Continue anyway?"
    );
    if (!proceed) {
      openAiSettings();
      return false;
    }
  }
  return true;
}

async function startRun(settings, isRerun) {
  saveSettingsDraft();
  await chrome.storage.local.set({ counters: { processed: 0, actioned: 0, actionedThisReel: 0, skipped: 0, reels: 0 } });
  $("#countReels").textContent = "0";
  $("#countProcessed").textContent = "0";
  $("#countActioned").textContent = "0";
  $("#countSkipped").textContent = "0";
  resetProgressUI();
  if (isRerun) $("#log").innerHTML = "";

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!isFacebookUrl(tab && tab.url)) {
    log("This tab isn't Facebook — open a Facebook Reel/Post first.");
    return false;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "START_AUTOMATION", settings });
  } catch (e) {
    log("Could not reach the page. Make sure a Facebook post/reel is open in this tab, reload it, and try again.");
    return false;
  }

  isPaused = false;
  setRunControls("running");
  const scopeLabel =
    settings.reelScope === "current"
      ? "this reel only"
      : settings.reelScope === "all"
      ? "all reels"
      : settings.reelScope === "custom"
      ? `${settings.reelScopeCustomValue} reels`
      : `${settings.reelScope} reels`;
  log(
    `${isRerun ? "Rerun: cleared log and started" : "Automation started"} — ${scopeLabel}, filter: ${settings.filterType}, action: ${settings.actionType}, run in background: ${settings.runInBackground ? "on" : "off"}, AI replies: ${settings.aiEnabled ? `on (${providerLabelFor(settings.aiProvider)})` : "off"}.`
  );
  return true;
}

// ---------- Health check (v12.3) ----------
// v13: Health Check now runs inside a popup modal instead of showing
// results inline in the panel, with a Re-check button at the top so the
// same popup can be refreshed after fixing something (or after Facebook
// changes) without closing and reopening it.
async function runHealthCheckFlow() {
  const resultEl = $("#healthCheckResult");
  const recheckBtn = $("#btnHealthRecheck");

  recheckBtn.disabled = true;
  resultEl.innerHTML = '<div class="ai-test-box"><div class="ai-test-box-label">Health check</div><pre class="ai-test-box-content">Checking this page...</pre></div>';

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  recheckBtn.disabled = false;

  if (!isFacebookUrl(tab && tab.url)) {
    resultEl.innerHTML =
      '<div class="ai-test-box error"><div class="ai-test-box-label">Can\'t check</div><pre class="ai-test-box-content">This tab isn\'t Facebook — open a Facebook Reel/Post with comments first.</pre></div>';
    return;
  }

  let resp;
  try {
    resp = await chrome.tabs.sendMessage(tab.id, { type: "HEALTH_CHECK" });
  } catch (e) {
    resultEl.innerHTML =
      '<div class="ai-test-box error"><div class="ai-test-box-label">Can\'t check</div><pre class="ai-test-box-content">Could not reach the page. If you just reloaded the extension, refresh the Facebook tab (F5) and try again.</pre></div>';
    return;
  }

  if (!resp || !resp.ok) {
    resultEl.innerHTML = `<div class="ai-test-box error"><div class="ai-test-box-label">Health check failed</div><pre class="ai-test-box-content">${escapeHtml((resp && resp.error) || "Unknown error.")}</pre></div>`;
    return;
  }

  // Comment text/filter labels reflected in "detail" come from the live
  // page (real comment content), so escape everything before it goes into
  // innerHTML.
  const { checks } = resp.result;
  const allOk = checks.every((c) => c.ok);
  const summary = `<div class="health-summary ${allOk ? "ok" : "warn"}">${allOk ? "✅ Everything looks good" : "⚠️ Something may need a look"}</div>`;
  const rows = checks
    .map(
      (c) =>
        `<div class="health-row ${c.ok ? "ok" : "fail"}"><span class="health-icon">${c.ok ? "✅" : "❌"}</span><div><div class="health-name">${escapeHtml(c.name)}</div><div class="health-detail">${escapeHtml(c.detail)}</div></div></div>`
    )
    .join("");
  resultEl.innerHTML = summary + rows;
}

$("#btnHealthCheck").addEventListener("click", () => {
  $("#healthCheckOverlay").classList.remove("hidden");
  runHealthCheckFlow();
});
$("#btnHealthRecheck").addEventListener("click", () => {
  runHealthCheckFlow();
});
$("#healthCheckClose").addEventListener("click", () => {
  $("#healthCheckOverlay").classList.add("hidden");
});

$("#btnStart").addEventListener("click", async () => {
  const settings = collectSettings();
  if (!validateSettings(settings)) return;
  if (!(await ensureTosAcknowledged())) return;
  await startRun(settings, false);
});

$("#btnRerun").addEventListener("click", async () => {
  const settings = collectSettings();
  if (!validateSettings(settings)) return;
  if (!(await ensureTosAcknowledged())) return;
  await startRun(settings, true);
});

$("#btnPause").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  isPaused = !isPaused;
  if (isPaused) {
    chrome.tabs.sendMessage(tab.id, { type: "PAUSE_AUTOMATION" });
    setRunControls("paused");
    log("Paused — click Resume to continue from exactly where it left off.");
  } else {
    chrome.tabs.sendMessage(tab.id, { type: "RESUME_AUTOMATION" });
    setRunControls("running");
    log("Resumed.");
  }
});

$("#btnStop").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  chrome.tabs.sendMessage(tab.id, { type: "STOP_AUTOMATION" });
  isPaused = false;
  setRunControls("stopped");
  $("#progressLabel").textContent = "Stopped";
  log("Stop signal sent.");
});

$("#btnSkipReel").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  chrome.tabs.sendMessage(tab.id, { type: "SKIP_REEL" });
  log("Skip this reel: requested — abandoning any remaining comments on this reel and moving to the next one.");
});

// ---------- Listen for progress updates from content script ----------
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "PROGRESS") {
    $("#countProcessed").textContent = msg.counters.processed;
    $("#countActioned").textContent = msg.counters.actioned;
    $("#countSkipped").textContent = msg.counters.skipped;
    $("#countReels").textContent = msg.counters.reels || 0;
    updateProgress(msg.counters);
    if (msg.note) log(msg.note);
  }
  if (msg.type === "AUTOMATION_DONE") {
    isPaused = false;
    setRunControls("stopped");
    $("#progressLabel").textContent = "Finished";
    log("Automation finished: " + (msg.reason || "complete"));
  }
});

// ---------- Run history (written by background.js, read here) ----------
const HISTORY_KEY = "fbCommentAssistHistory";

function renderHistory(history) {
  const el = $("#historyList");
  if (!history || history.length === 0) {
    el.innerHTML = '<div class="empty">No runs yet.</div>';
    return;
  }
  el.innerHTML = history
    .slice(0, 10)
    .map((r) => {
      const d = new Date(r.timestamp);
      const time = d.toLocaleString();
      return `<div class="history-row"><span class="h-time">${time}</span><span class="h-stats">A:${r.counters.actioned} S:${r.counters.skipped} R:${r.counters.reels || 0}</span></div>`;
    })
    .join("");
}

chrome.storage.local.get([HISTORY_KEY], (data) => renderHistory(data[HISTORY_KEY] || []));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[HISTORY_KEY]) {
    renderHistory(changes[HISTORY_KEY].newValue || []);
  }
});

$("#exportCsv").addEventListener("click", () => {
  chrome.storage.local.get([HISTORY_KEY], (data) => {
    const history = data[HISTORY_KEY] || [];
    if (history.length === 0) {
      alert("No run history to export yet.");
      return;
    }
    const rows = [["Timestamp", "Page", "Reason", "Processed", "Actioned", "Skipped", "Reels"]];
    history.forEach((r) => {
      rows.push([
        new Date(r.timestamp).toLocaleString(),
        r.pageName || "",
        r.reason || "",
        r.counters.processed || 0,
        r.counters.actioned || 0,
        r.counters.skipped || 0,
        r.counters.reels || 0,
      ]);
    });
    const csv = rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `fb-comment-assist-history-${Date.now()}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });
});

// ---------- Init ----------
chrome.storage.local.get(["counters", SETTINGS_KEY, HISTORY_KEY, TOS_KEY], (data) => {
  tosAcknowledged = !!(data[TOS_KEY] && data[TOS_KEY].acknowledged);
  if (data.counters) {
    $("#countProcessed").textContent = data.counters.processed || 0;
    $("#countActioned").textContent = data.counters.actioned || 0;
    $("#countSkipped").textContent = data.counters.skipped || 0;
    $("#countReels").textContent = data.counters.reels || 0;
  }
  if (data[SETTINGS_KEY]) {
    restoreSettingsDraft(data[SETTINGS_KEY]);
  } else {
    addReplyRow();
    addRuleRow();
    updateAiBaseUrlVisibility();
    updateAiStatusUI();
  }
  renderHistory(data[HISTORY_KEY] || []);
  setRunControls("idle");
  resetProgressUI();
  showStep(0);
  syncStatusFromContentScript();
});

// Auto-save the draft whenever the form changes, so reopening the panel
// keeps everything filled in.
document.querySelector(".app").addEventListener("input", saveSettingsDraft);
document.querySelector(".app").addEventListener("change", saveSettingsDraft);
