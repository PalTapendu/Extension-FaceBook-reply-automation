// background.js — opens the side panel on icon click, updates the tab
// badge, fires an end-of-run notification, and persists run history so
// it survives even if the side panel was closed when a run finished.

const HISTORY_KEY = "fbCommentAssistHistory";
const HISTORY_MAX = 50;

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((err) => console.error("sidePanel setPanelBehavior failed:", err));

// ---------------------------------------------------------------------------
// AI reply requests (v9) — performed here in the background service worker,
// not in content.js. Two reasons: (1) Facebook's own Content-Security-Policy
// can block a content script from fetching third-party domains directly,
// which the service worker isn't subject to; (2) the declared
// host_permissions above let the extension bypass CORS for these domains,
// which a plain page-context fetch cannot do anyway.
// ---------------------------------------------------------------------------

const AI_DEFAULT_MODELS = {
  groq: "openai/gpt-oss-120b",
  openai: "gpt-4o-mini",
  gemini: "gemini-2.5-flash",
};

const AI_DEFAULT_BASE_URLS = {
  groq: "https://api.groq.com/openai/v1/chat/completions",
  openai: "https://api.openai.com/v1/chat/completions",
  // Gemini's URL is built per-model below since the model name is part of the path.
};

// The one schema every provider is asked to fill: an array of {id, reply}
// pairs so content.js can reliably map replies back to the right comment,
// no matter how many comments were in the batch.
// NOTE: strict JSON-schema mode (Groq/OpenAI) requires `additionalProperties:
// false` on EVERY object in the schema, including nested ones inside arrays
// — missing it on the `items` object here was the actual root cause of
// every AI request failing with an "invalid JSON schema" 400 error.
// "flag" (added in v12) lets the model tell content.js how to treat each
// reply: "normal" (post as-is), "dm_fallback" (the model couldn't answer a
// genuine question confidently from the caption and is asking them to DM
// instead — logged specially so the page owner can match the DM back to
// this comment), or "negative_skip" (the comment is a hostile/serious
// complaint — content.js won't post anything and flags it for manual
// review instead of a cheerful automated reply).
//
// v14.1 fix: "negative_skip" is now only included in the enum at all when
// allowNegativeSkip is true (i.e. the "Skip negative/complaint comments"
// checkbox is on). Previously the enum always included it regardless of
// that setting — the system prompt's instruction to actually USE it was
// conditional, but the enum option (and its description) were always
// visible to the model, which could still choose to apply it on its own
// judgment even when the feature was meant to be off. Excluding it from
// the schema entirely makes that structurally impossible, not just
// discouraged by wording.
function buildReplySchema(allowNegativeSkip) {
  const flagEnum = allowNegativeSkip ? ["normal", "dm_fallback", "negative_skip"] : ["normal", "dm_fallback"];
  return {
    type: "object",
    properties: {
      replies: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "integer" },
            reply: { type: "string" },
            flag: { type: "string", enum: flagEnum },
          },
          required: ["id", "reply", "flag"],
          additionalProperties: false,
        },
      },
    },
    required: ["replies"],
    additionalProperties: false,
  };
}

// Deep-clones a JSON-schema-like object and removes every `additionalProperties`
// key, since Gemini's schema format doesn't accept it (unlike Groq/OpenAI,
// which require it in strict mode).
function stripAdditionalProperties(schema) {
  if (Array.isArray(schema)) return schema.map(stripAdditionalProperties);
  if (schema && typeof schema === "object") {
    const out = {};
    for (const key of Object.keys(schema)) {
      if (key === "additionalProperties") continue;
      out[key] = stripAdditionalProperties(schema[key]);
    }
    return out;
  }
  return schema;
}

async function callOpenAiCompatible(baseUrl, apiKey, model, systemPrompt, userPrompt, schema) {
  const res = await fetch(baseUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: "comment_replies", strict: true, schema },
      },
    }),
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${bodyText.slice(0, 300)}`);
  }
  const data = await res.json();
  const text = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) throw new Error("Empty response from AI provider.");
  return JSON.parse(text);
}

async function callGemini(apiKey, model, systemPrompt, userPrompt, schema) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  // Gemini's schema format is a subset of OpenAPI/JSON Schema and has
  // historically rejected `additionalProperties` (unlike Groq/OpenAI, which
  // require it in strict mode) — strip it here so the same schema object
  // can be reused safely for both.
  const geminiSchema = stripAdditionalProperties(schema);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: geminiSchema,
      },
    }),
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${bodyText.slice(0, 300)}`);
  }
  const data = await res.json();
  const text =
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts &&
    data.candidates[0].content.parts[0] &&
    data.candidates[0].content.parts[0].text;
  if (!text) throw new Error("Empty response from Gemini.");
  return JSON.parse(text);
}

// Lightweight, zero-token-cost connection check — calls each provider's
// "list models" endpoint (pure authentication/metadata, not a generation
// call) so testing a key never uses any of your usage quota.
async function testAiConnection(payload) {
  const { provider, apiKey, baseUrl } = payload;
  if (!apiKey) throw new Error("No API key entered.");

  if (provider === "gemini") {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url);
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
    }
    return true;
  }

  let url;
  if (provider === "groq") {
    url = "https://api.groq.com/openai/v1/models";
  } else if (provider === "openai") {
    url = "https://api.openai.com/v1/models";
  } else if (provider === "other") {
    if (!baseUrl) throw new Error("No Base URL set for the 'Other' provider.");
    // Most OpenAI-compatible providers expose /models alongside /chat/completions.
    url = baseUrl.replace(/\/chat\/completions\/?$/i, "/models");
  } else {
    throw new Error("Unknown provider.");
  }

  const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
  }
  return true;
}

async function handleAiRequest(payload) {
  const { provider, apiKey, model, baseUrl, systemPrompt, userPrompt, allowNegativeSkip } = payload;
  if (!apiKey) throw new Error("No API key saved — open Connect API and paste your key.");

  const schema = buildReplySchema(!!allowNegativeSkip);

  let parsed;
  if (provider === "gemini") {
    parsed = await callGemini(apiKey, model || AI_DEFAULT_MODELS.gemini, systemPrompt, userPrompt, schema);
  } else if (provider === "other") {
    if (!baseUrl) throw new Error("No Base URL set for the 'Other' provider.");
    parsed = await callOpenAiCompatible(baseUrl, apiKey, model, systemPrompt, userPrompt, schema);
  } else {
    const url = AI_DEFAULT_BASE_URLS[provider];
    const chosenModel = model || AI_DEFAULT_MODELS[provider];
    parsed = await callOpenAiCompatible(url, apiKey, chosenModel, systemPrompt, userPrompt, schema);
  }

  // Normalize into { [id]: { reply, flag } } for easy lookup by content.js.
  const out = {};
  (parsed.replies || []).forEach((item) => {
    if (item && item.id != null && typeof item.reply === "string") {
      out[item.id] = { reply: item.reply, flag: item.flag || "normal" };
    }
  });
  return out;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "AI_TEST_CONNECTION") {
    testAiConnection(msg.payload)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  }
  if (msg.type === "AI_REQUEST") {
    handleAiRequest(msg.payload)
      .then((replies) => sendResponse({ ok: true, replies }))
      .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true; // keeps the message channel open for the async sendResponse above
  }
  if (msg.type === "PROGRESS" && sender.tab) {
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: String(msg.counters.actioned) });
    chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: "#1E3A5F" });
  }

  if (msg.type === "AUTOMATION_DONE" && sender.tab) {
    chrome.action.setBadgeText({ tabId: sender.tab.id, text: "✓" });

    const counters = msg.counters || { processed: 0, actioned: 0, skipped: 0, reels: 0 };

    // Notification with a run summary.
    chrome.notifications.create({
      type: "basic",
      iconUrl: "icon128.png",
      title: "FB Comment Assist — run finished",
      message: `Actioned: ${counters.actioned} · Skipped: ${counters.skipped} · Reels: ${counters.reels}\n${msg.reason || ""}`,
      priority: 1,
    });

    // Persist to run history.
    chrome.storage.local.get([HISTORY_KEY], (data) => {
      const history = data[HISTORY_KEY] || [];
      history.unshift({
        timestamp: Date.now(),
        pageName: msg.pageName || "",
        reason: msg.reason || "",
        counters,
      });
      chrome.storage.local.set({ [HISTORY_KEY]: history.slice(0, HISTORY_MAX) });
    });
  }
});
