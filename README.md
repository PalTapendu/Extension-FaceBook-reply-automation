<div align="center">

# FB Comment Assist

**Smart, human-paced comment automation for Facebook Reels & Posts — right from your Chrome Side Panel.**

![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-111827?style=flat-square&logo=googlechrome&logoColor=white)
![Version](https://img.shields.io/badge/Version-14.4.0-2563EB?style=flat-square)
![AI Providers](https://img.shields.io/badge/AI-Groq%20%7C%20OpenAI%20%7C%20Gemini-059669?style=flat-square)
![Zero Backend](https://img.shields.io/badge/Storage-100%25%20Local-6B7280?style=flat-square)

[Overview](#overview) · [Decision Pipeline](#decision-pipeline) · [Features](#features) · [Quick Start](#quick-start) · [Architecture](#architecture)

</div>

---

## Overview

Managing high-volume Facebook Reels and Posts means manually liking and replying to hundreds of comments—or risking duplicate replies, accidental unlikes, and robotic copy-paste responses.

**FB Comment Assist** runs inside your active Facebook tab (`facebook.com` / `business.facebook.com`) through a 3-step Chrome Side Panel. It combines deterministic keyword rules, randomized reply pools, and optional caption-aware AI batching with strict safety guards so you engage faster without losing control.

---

## Decision Pipeline

Every visible comment passes through a deterministic priority pipeline before any action is taken—saving AI tokens, preventing duplicate engagement, and skipping non-actionable threads instantly:

```mermaid
flowchart LR
    A["Comment Detected"] --> B{"Already Liked / Replied?"}
    B -- "Matches Skip Rule" --> S["Instant Skip (0s delay)"]
    B -- "Actionable" --> C{"Keyword Rule Match?"}
    C -- "Yes" --> K["Rule Reply (No AI cost)"]
    C -- "No" --> D{"Readable Text?"}
    D -- "Sticker / GIF Only" --> P["Default Reply Pool"]
    D -- "Text / Emoji" --> E{"AI Enabled?"}
    E -- "No" --> P
    E -- "Yes" --> F["Batch AI + Reel Caption"]
    F -- "negative_skip" --> N["Flag for Manual Review"]
    F -- "normal / dm_fallback" --> G["Append Local Signature"]
    K --> G
    P --> G
    G --> H["Like / Chunked Type + Paced Delay"]
```

---

## Features

### 3-Step Side Panel Workflow
| Step | Purpose | Highlights |
| :--- | :--- | :--- |
| **01 · Replies** | Configure responses & scope | Up to 10 randomized default replies, optional local signature, comma-separated keyword rules, and multi-reel scope (`Current`, `3`, `5`, `10`, `All`, or `Custom`) |
| **02 · Rules** | Control targeting & actions | Filter (`Newest`, `Most relevant`, `All comments`, `Hidden by you`), skip conditions, and action mode (`Only like`, `Only reply`, or `Like + Reply`) |
| **03 · Run** | Execute, monitor & export | Per-reel or total limits, randomized delay profiles, `Dry run` mode, live progress bar, Activity Log, and 50-run History with CSV export |

### Optional Caption-Aware AI Engine
Connect your own API key directly in **API Setup**—no external server or middleman:

| Provider | Default Model | Notes |
| :--- | :--- | :--- |
| **Groq** | `openai/gpt-oss-120b` | Strict JSON schema structured output |
| **OpenAI** | `gpt-4o-mini` | Strict JSON schema structured output |
| **Google Gemini** | `gemini-2.5-flash` | Native `responseSchema` support |
| **Custom Endpoint** | User-defined | Any OpenAI-compatible `/chat/completions` URL |

- **Caption Grounding:** Expands truncated Reel captions (`See more`) and sends comments in batches (default `30`) so replies stay context-aware.
- **Reply Type Controls:** Choose tone (`Professional`, `Engaging`, `Casual`), language behavior (`Match comment` or `Always English`), link/course DM fallback, length, emoji density, first-name personalization, anti-repetition, and negative/complaint skipping.
- **Pre-Flight Tools:** Zero-token **Connect API** test, custom **Preview sample replies** sandbox, and direct system prompt inspection/editing.

### Built-In Safety & Reliability
- **Pre-Run Health Check:** Verifies comment containers, Like/Reply buttons, text extraction, caption detection, and filter controls on the open page before starting.
- **Duplicate & Toggle Guards:** Detects already-liked states and Page `Author` replies so the extension never unlikes a comment or posts a second reply.
- **Checkpoint / CAPTCHA Guard:** Halts automation immediately if Facebook displays a security check, CAPTCHA, or rate-limit dialog.
- **Human-Like Pacing:** Word-chunked input for Facebook's Lexical editor plus randomized delays (`Instant`, `Fast 3–5s`, `Normal 5–8s`, `Relaxed 8–12s`, or `Custom`) applied only after real actions.
- **Background Keep-Alive:** Keeps the active Facebook tab unthrottled while you switch apps, or auto-pauses/resumes on tab change when turned off.

---

## Quick Start

1. **Clone the repository**
   ```bash
   git clone https://github.com/PalTapendu/FaceBook-reply-automation.git
   ```
2. **Load into Chrome**
   - Open `chrome://extensions`
   - Enable **Developer mode** (top right)
   - Click **Load unpacked** and select the cloned folder
3. **Run on Facebook**
   - Open a Facebook Reel or Post with visible comments
   - Click the **FB Comment Assist** toolbar icon to open the Side Panel
   - Run **Health Check** (optional), configure Replies/Rules/AI, and click **Start**

> [!TIP]
> Test your rules and selectors safely using **Dry run** mode in Tab 3 before sending live likes or replies.

---

## Architecture

```text
FaceBook-reply-automation/
├── manifest.json     # Manifest V3 config, permissions & host scopes
├── sidepanel.html    # 3-step UI, API setup modal, Health Check & risk prompt
├── sidepanel.css     # Light/dark theme tokens & card-based panel layout
├── sidepanel.js      # State persistence, prompt builder, live sync & CSV export
├── content.js        # DOM automation, interleaved batching, AI routing & guards
├── background.js     # Side panel behavior, CSP/CORS-free AI calls, badges & history
└── icon{16,48,128}.png
```

AI requests are routed through [`background.js`](background.js) rather than the page content script so Facebook's Content-Security-Policy never blocks provider API calls.

---

## Privacy & Responsible Use

- **Local-only storage:** Settings, API keys, and run history (`fbCommentAssistHistory`) are stored locally in `chrome.storage.local` and sent only to the AI provider you configure.
- **Browser-session automation:** This extension simulates UI interactions rather than using the Facebook Graph API. Automated behavior carries platform restriction risks—use conservative delays and limits, and review the built-in disclaimer before running.

---

<div align="center">

Built by **Tapendu Pal**

</div>
