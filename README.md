# FB Comment Assist — v14.4 (dual signal for "does this reel have comments")

Created by Tapendu Pal.

## v14.4

**No longer relies on the filter check alone to decide a reel has no
comments.** Previously, if the comment-filter dropdown wasn't found, the
reel was skipped immediately — the comments check never even ran. Now
both signals are checked independently every time: the filter control's
presence, and a direct check for comment elements on the page. A reel is
only treated as "no comments" when **both** agree there's nothing there.
If the filter genuinely isn't found but comments are actually present,
the reel is processed anyway (filter left as-is), instead of being
skipped on a single, possibly-wrong signal.

---

## v14.3 — the filter-refresh fix from v14.2 caused a worse regression

Your Activity Log showed the actual damage clearly: 8 of 18 reels in one
run reported "no comment filter option found" — far too many to be
genuinely commentless reels — and reels that *did* process comments were
having every single one wrongly caught by the skip condition, even ones
you could see had no like or reply yet.

**Root cause**: v14.2's fix for stale/carried-over comments switched the
filter to a *different* option and back to force a refresh — two full
dropdown open/select cycles in quick succession. This turned out to
cause two real problems: (1) the rapid double-interaction sometimes left
Facebook's dropdown in an unstable state, making the filter button
undetectable on the very next reel; (2) if the final click back to the
target filter didn't fully register, the reel could be left showing an
entirely different filter's comments (e.g. "All comments" instead of
"Newest") — mostly old, already-liked/replied ones — which is exactly
what made the skip condition wrongly match everything it saw.

**Fixed**: `forceFilterRefresh()` now does a single, safe action —
re-select the *same* already-selected filter option, once. One dropdown
open → click → close, never touching any other filter option, so there's
no way to end up on the wrong one. Load-more/pagination logic was
reviewed against the same log and confirmed already working correctly
(multi-batch loading was happening fine even in the affected run) — no
change was needed there.

---

## v14.2

**Fixed: stale comments carried over between reels even with the correct
filter shown.** Facebook can display the target filter (e.g. "Newest") as
already selected on a freshly-loaded reel while the actual comment list
underneath is still the one from the *previous* reel — the label persists
across reel navigation without the data actually refreshing. Previously,
seeing the correct label meant the extension did nothing further and read
whatever was on screen. Now, whenever the filter already shows the target
label, it's forced through a genuine change: switch to a different
available option, wait, then switch back to the original target — two
real filter changes, which is what actually makes Facebook refetch fresh
comments. Applies to every reel, including the first one.

**Fixed: AI response gaps for individual comments were completely
silent.** A batch AI request can succeed overall while still coming back
without a reply for one specific comment (missing id, or an empty
`reply` string) — this used to fall back to the default reply pool with
no distinguishing log line, making it indistinguishable from a comment
that legitimately had no text. Now logged explicitly: `⚠️ AI didn't
return a reply for this comment (id N, missing from response / empty
reply) — using the default reply pool instead.`

**Added a defensive fallback + diagnostic logging for text extraction.**
A small number of comments were reported getting a default reply despite
visibly having real text. `getCommentText()` now falls back to reading
the comment's whole `span[lang]` wrapper directly if the primary
(style-attribute-dependent) selector finds nothing. On top of that, if a
comment is still read as having no text, the routing stage now logs a
short raw-text snippet from the comment element **only when there
actually is some raw text present** (a genuine image/GIF-only comment
stays silent, so the log isn't spammed) — giving concrete evidence to
pin down the exact cause if this rare case comes up again.

---

## v14.1

**Fixed: "Skip negative/complaint comments" checkbox wasn't reliably
respected when off.** Two layers of the bug, both fixed:
1. **Schema-level (the real guarantee)** — the JSON schema sent to the AI
   provider always included `"negative_skip"` as a valid value for the
   `flag` field, regardless of the checkbox. The model could technically
   choose it any time, even if the prompt's instruction to use it wasn't
   present. Now the schema itself only includes `"negative_skip"` as an
   allowed value when the checkbox is on — when it's off, the AI
   structurally cannot return it, no matter what it decides.
2. **Prompt wording** — the final "set flag to..." line always mentioned
   and described `negative_skip`, even when the checkbox was off. It's
   now fully conditional: off, it explicitly says to reply normally, with
   a calm/professional tone, to every comment including negative ones,
   and only ever offers `"normal"`/`"dm_fallback"` as flag options.

This also protects against a stale saved request format (edited or saved
while the checkbox was previously on) — even if the prompt TEXT still
mentions `negative_skip` for some reason, the schema-level fix means the
AI still can't return it once the checkbox is off, since it's simply not
a valid enum value in that request anymore.

**New: "Skip this reel" button**, next to Pause/Stop on the Run Settings
step. Click it while a run is in progress to abandon whatever's left of
the CURRENT reel's comments (any in-flight AI batch finishes, but no
further ones start) and move straight to the next reel — the rest of the
automation keeps running normally from there, this only affects the reel
you're currently on.

---

## v14

**The real root cause of comments being skipped, finally fixed**: the
process used to check for comments FIRST and apply the filter afterward.
But Facebook only shows the comment-filter dropdown at all when a reel
has at least one comment — so on any reel where nothing was visible under
Facebook's own default sort, the filter (which would have revealed those
comments) never got a chance to run, and the reel was wrongly written off
as having none. Order is now:

1. Check whether the filter control exists at all — its absence now means
   "this reel most likely has no comments" (matching how Facebook itself
   behaves), not "something went wrong, continuing anyway".
2. If it exists, apply the selected filter (Newest / Most relevant / All
   comments / Hidden by you).
3. Only then check whether comments are actually present, as a secondary
   safety net.

**Full end-to-end flow review**, confirmed against the complete intended
behavior end to end:
- Filter → comments present → skip-condition check → keyword rule (with
  signature appended on its own new line if set) → AI batch queue → batch
  size reached → sent to AI → replies applied → more comments loaded as
  needed → per-reel/total limit enforced → next reel, repeat.
- **Like and Reply confirmed to happen together**, for the same comment,
  in the same step — not like-all-first-then-reply-all-later. This was
  already correct and is unchanged; verified explicitly per your request.

No other logic changes in this version — this was a full audit, not a
rewrite, and everything else checked out consistent with how it's meant
to work.

---

# FB Comment Assist — v13.12 (fixed reels rushing past with zero comments processed)

Created by Tapendu Pal.

## v13.12.1 — found why comments stopped being found at all

Your latest log showed **every** reel failing to find comments —
including Reel #1, which is never navigated to (it's whatever reel was
already open when you clicked Start). That ruled out a reel-navigation
timing issue and pointed at something actively breaking the comments
panel itself.

The most likely cause: the "tap the video to stop autoplay" step added in
the previous round was the most recently introduced page interaction, and
its timing lines up exactly with this regression. Clicking a `<video>`
element on Facebook Reels can plausibly do more than just pause it (e.g.
trigger a fullscreen/theater view), which could remove the comments panel
from the DOM entirely — explaining why comments, the filter dropdown, and
replies all stopped working at once, even on the very first reel.

**Fixed**: the video-click/autoplay-pause step is now disabled (the
function is still there, just not called, so it's easy to bring back and
test properly in isolation later). Caption expansion ("See more") was
also moved to run only after comments are confirmed present on the page,
and only when AI replies are actually on — instead of running upfront on
every single reel regardless.

Core reply functionality (finding comments, the filter, and replying)
should be back to the same reliable behavior as before autoplay-pause was
introduced.

---

## v13.12 — the real reel-navigation bug

Your latest Activity Log made this obvious: every reel after the first
logged `Could not find the comment filter dropdown`, then immediately
moved to the next reel — with **no** "Reel #N: processing batch..." line
at all for any of them. The reel-navigation click itself (`aria-label="Next
card"`) was working correctly the whole time; the real problem was
**timing**. Right after landing on a new reel, its comments panel (and the
filter dropdown inside it) needs a moment to actually render — checking for
comments only once, immediately, could see zero and wrongly conclude "this
reel has no comments," instantly jumping to the next one without ever
replying to anything. That's why it looked like it was "rushing through"
reels.

Fixed two ways:
1. **Longer settle time after a reel transition** — `waitForNextReelToLoad`
   now waits a bit longer once the reel itself has changed.
2. **New retry-poll before doing anything else on a reel**
   (`waitForCommentsToAppear`) — instead of checking once, it polls for up
   to 6 seconds for a comment to actually show up before concluding there
   are none. If a reel genuinely has zero comments, you'll now see an
   explicit `Reel #N: no comments found on this reel after waiting —
   moving on.` line in the log instead of it happening silently.

---

## v13 follow-up fixes, round 3 (same v13)

- **Found the actual cause of "AI works in testing but not in a real run"**:
  the Activity Log you shared showed `AI replies: off` at automation
  start, even though Connect API and Preview both worked. The reason:
  **neither Connect API nor Preview Sample Replies ever checked or touched
  the "Enable AI-generated replies" checkbox** — so it was fully possible
  to test the connection, preview real AI replies, save, and start a run,
  all without that one checkbox ever getting checked. Automation then
  correctly (if unhelpfully) ran with AI off the whole time, using only
  default replies — this wasn't actually a routing/request bug at all.
  Fixed three ways:
  1. A successful **Connect API** test now auto-checks "Enable
     AI-generated replies" for you.
  2. A successful **Preview sample replies** run does the same.
  3. As a last safety net, clicking **Save** or **Start** with an API key
     saved but AI still off now asks you to confirm first, instead of
     silently proceeding.
- **Reel-navigation logging improved** — `goToNextReel()` now explicitly
  reports whether the reel actually changed after clicking "Next card"
  (`⚠️ Still looks like the same reel...` if not), instead of always
  assuming the click worked. The log you shared only covered the first
  reel's first batch (you stopped it manually before any reel transition
  was attempted), so there wasn't yet direct evidence either way for the
  reel-navigation issue — the `[aria-label="Next card"]` fix from the
  previous round is still in place; this logging will make it much easier
  to confirm from your next test run whether it's working or not.

---

## v13 follow-up fixes, round 2 (same v13)

- **Reel-navigation bug fixed** — verified against the real HTML for both
  buttons: "Previous card" and "Next card" do have different SVG path data,
  but the old code matched by scanning the raw path data across the WHOLE
  page, which is fragile — any other icon anywhere with a similar-looking
  path could get clicked instead, sending the automation to the wrong reel
  (the likely cause of the reported back-and-forth "reel 1 → next → reel 1
  → next" behavior). Now uses `[aria-label="Next card"]` directly, which
  Facebook already provides and is unambiguous.
- **"Try a sample request" section removed** from AI Settings, and its
  request/response inspection folded into **Preview sample replies**
  instead: after sending, a "▸ View request & response" dropdown appears
  below the results showing exactly what was sent and received for that
  batch (one shared request, since all the preview comments are sent
  together) — same information as before, without the separate section.

---

## v13 follow-up fixes (same v13)

- **Caption locator fixed** — the old approach (walk from a "See owner
  profile" link up to an ancestor with class "xf7dkkf", then read its next
  sibling) no longer matched Facebook's current markup, which is why
  Health Check was reporting the caption as "not found". Replaced with a
  locator verified directly against real HTML you provided (both the
  truncated and expanded "See more" states): the caption's `<span
  dir="auto">` never carries a `lang` attribute (unlike a comment's own
  text span, which always does) and never lives inside a comment. Also now
  collects a second sibling block (e.g. hashtags) that can appear once
  "See more" is expanded, joining it with the main caption text.
- **Health Check is now a popup** — clicking the button opens a modal with
  the results, instead of showing them inline in the panel. A **↻
  Re-check** button sits at the top of the popup so you can re-run the
  check (e.g. after fixing something, or after Facebook changes) and see
  the updated results in the same popup without closing and reopening it.

---

## v13

**Locator/logic fixes (based on new real HTML samples):**
1. **Multi-line comment text bug** — a comment's text can span several
   separate line-divs (one per line), and the extraction previously only
   ever read the first one, silently dropping the rest. Now collects every
   line in the comment's own message container and joins them.
2. **"See more" now actually expanded before reading text** — both for
   comment text and the reel/post caption. Previously the truncation
   button was stripped out of the text, but the underlying text was still
   truncated (e.g. "...जय…") since Facebook only puts the full text into
   the DOM once "See more" is actually clicked. Now clicks it first, then
   reads.
3. **Autoplay is now stopped on every reel** — Facebook autoplays each
   reel's video the moment it's in view; the extension now taps the video
   once (same as a person tapping to pause) right after moving to a reel.
4. **New per-reel order of operations**, run once for every reel including
   the first: expand the caption's "See more" → tap the video to pause
   autoplay → then start the normal comment-processing work.

**UI reorganization:**
5. **Top actions row** — Run in background, API Setup, and Health Check
   are now grouped together in one row right under the header, instead of
   scattered across different steps.
6. **Hover tooltips** — every field/section description that used to be a
   permanent line of text underneath it is now a small "ⓘ" button next to
   the label; hover (or focus, for keyboard use) to see it, move away and
   it disappears. Applied throughout every step and the AI settings modal.
7. **Reply Style removed entirely** — the Acknowledgement/Discussion/Both
   dropdown is gone, along with its instruction in the AI prompt.
8. **Emoji usage and Reply length moved into Advanced settings**, and now
   default to "Not set — let the AI decide" instead of a preset value.
9. **Advanced settings now defaults to fully OFF** for a first-time user —
   every checkbox unchecked, both dropdowns on "not set". Whatever is left
   untouched is left out of the AI request entirely; only what's actually
   changed gets added.
10. **Signature moved out of AI settings entirely**, onto Step 1 between
    Default Replies and Keyword Rules. It's now completely disconnected
    from the AI request/response — it's appended locally, on its own new
    line, to whatever reply text was decided (from AI, a keyword rule, or
    the default pool), right before it's typed into Facebook. The AI never
    sees or is told about it.

Settings from earlier versions carry over automatically — Reply Style is
simply dropped if it was set, and Advanced settings will show as
collapsed/off until you open and set them again (nothing was silently
turned on for you).

---

## v12.3 — three new additions

1. **One-time risk disclaimer** — before the very first Start (or Rerun),
   a one-time dialog explains that this extension automates Facebook by
   simulating clicks/typing rather than using the official Graph API,
   which carries a real risk under Facebook's Automated Behavior policy
   (account/Page restrictions), even with the delay/CAPTCHA-detection
   safeguards already built in. You have to explicitly check "I understand
   this risk" before Continue becomes clickable. Your choice is saved
   locally so it's only shown once.
2. **Advanced settings** — the Reply Type card now only shows Tone, Style,
   Length, Emoji, Language, and link/source handling by default. Signature
   phrase, name personalization, anti-repetition, sentiment-skip, and
   custom instructions are tucked behind a collapsible "Advanced settings"
   toggle (collapsed by default) — cuts first-time setup down to the
   handful of choices that matter most, while everything is still there
   for anyone who wants full control. If you'd previously saved a
   signature or custom instructions, Advanced settings auto-expands so you
   can see them.
3. **Run a quick health check** — a new button on the Run Settings step
   that checks, without clicking or changing anything: whether comments
   are detected on the page, whether the Like/Reply buttons and commenter
   name are detectable on the first comment, whether comment-text
   extraction is working, whether the reel/post caption was found, and
   whether the comment filter dropdown is detectable. Shows a clear
   pass/fail checklist — meant to catch a Facebook layout change (which
   would otherwise fail silently mid-run) before you commit to a real run.

## v12.3 — bug fixes from a full line-by-line logic review

Four bugs found in a full audit of the automation logic, all fixed:

1. **Wrong text/button could be picked when a comment has nested replies
   (high severity)** — `getCommentText()`, `getCommentLikeButton()`, and
   `getCommentReplyButton()` used `commentEl.querySelector(...)`, which
   searches the comment's *entire* subtree — including any nested reply
   articles under it, which have the exact same internal structure (their
   own Like button, their own "Reply" button, their own message text).
   Concretely: if a comment was image/GIF/sticker-only (no text of its
   own) but had a text-bearing reply nested underneath it, `getCommentText()`
   would wrongly return that reply's text as if it were the comment's own
   — breaking the "attachment-only → default reply pool" routing and
   potentially sending someone else's reply text to the AI as if it were
   the parent comment. Fixed with new `queryOwn()` / `queryOwnAll()`
   helpers that walk back up from every match and only keep the ones whose
   nearest `[role="article"]` ancestor is the comment itself, not a nested
   reply.
2. **AI batch replies could overshoot the per-reel action limit (high
   severity)** — the per-reel action-limit check (`limitReached()`) read a
   counter that was only updated *after* an entire AI batch (`aiBatchSize`,
   default 30) finished sending replies — so if you set e.g. a per-reel
   limit of 5, the first batch could still send all 30 queued replies
   before the limit was ever actually enforced. Fixed by having
   `flushAIQueue()` report each successful action back immediately via a
   new callback, so the limit is checked against live numbers even in the
   middle of a batch (same behavior the non-AI path already had).
3. **`START_AUTOMATION` (and `STOP`/`PAUSE`/`RESUME`) didn't send a
   response** — harmless in practice, but inconsistent with `GET_STATUS`
   and relied on Chrome's implicit behavior. All four now send an explicit
   `{ ok: true }` acknowledgement.
4. **Processed-comment cache only ever cleared once, at run start** — it's
   marked directly on DOM elements and was relying entirely on Facebook
   replacing (not reusing) comment nodes between reels. Now also cleared
   defensively right after moving to the next reel, so a run can't
   accidentally skip a new reel's comments even in the unlikely case
   Facebook ever recycles old nodes.

None of these change any settings or require reconfiguring anything —
just update the extension files and reload.

---

## Security & bug-fix pass (same v12)

A full code-quality/security review found and fixed:

1. **XSS in Preview Sample Replies (high severity)** — comment text and
   AI-generated reply text were written into `innerHTML` unescaped. A
   malicious or compromised custom ("Other") AI endpoint could have
   returned HTML/script in a reply, which would then execute inside the
   side panel's own privileged extension page — with access to
   `chrome.storage` (where the API key is saved) and `chrome.tabs`. Fixed
   by adding an `escapeHtml()` helper and using it everywhere untrusted
   text is written into `innerHTML`, including error messages.
2. **Same class of bug in the default-reply / keyword-rule rows** —
   saved reply/keyword text was interpolated directly into an HTML
   template (`value="${...}"` / `<textarea>${...}</textarea>`), which
   could both break the row's markup (e.g. text containing `</textarea>`)
   and, in principle, self-inject markup. Fixed by building the row
   markup as static HTML and setting the actual text via the `.value`
   property instead, which is never HTML-parsed.
3. **Overly broad `host_permissions` (high severity, trust/security)** —
   the manifest requested `https://*/*`, i.e. access to every HTTPS
   website, just to support the optional custom ("Other") AI provider.
   This triggers a "read and change all your data on every website"
   warning at install for every user, even those who never touch that
   feature, and is unnecessary blanket exposure if the extension were
   ever compromised. Fixed by moving it to `optional_host_permissions`
   and requesting access to just the one specific domain the user enters,
   only when they actually try to use "Other" (via `chrome.permissions.request`,
   triggered from the Connect API / sample-test / preview buttons). Starting
   a live run with an unverified "Other" provider is now also blocked with
   a clear message, since that verification step is what grants the
   permission.
4. **Unused `"scripting"` permission** — declared in the manifest but
   never actually used anywhere in the code (content.js is registered
   statically, not injected via `chrome.scripting`). Removed.

None of these affect existing settings or saved data — no migration
needed. If you'd previously granted the extension broad site access,
Chrome will simply stop showing that warning after this update; the
extension will ask again, scoped to just the domain you use, the next
time you test a custom "Other" provider.

---

## Follow-up refinements (same v12)

- The link/source/course radio + fixed-reply field now lives **inside** the
  Reply Type card instead of its own separate section above it.
- Signature phrase placeholder is now a generic `e.g. — Team (your page
  name)` instead of a specific example name, with a 60-character limit.
- The old "Never mention" avoid-list textarea is replaced with a **Custom
  instructions** free-text field (300 char limit) — describe the kind of
  comment/reply you want in your own words, e.g. "keep replies upbeat and
  avoid mentioning exact refund amounts."
- **Save Reply Type** button under the Reply Type card: saves your
  selections and (re)generates the exact AI request format from them.
- **View / edit request format**: a collapsible box showing exactly what
  gets sent to the AI as instructions, generated from your Reply Type
  choices. You can edit it directly for full manual control — edits are
  preserved until you click **Reset to defaults** (which regenerates from
  your current dropdown selections) or the box is empty. A small warning
  banner appears if an edited format looks like it might break replies
  (missing "JSON"/"flag" mentions, empty, or unusually long).
- **Connect API** flow simplified: no more "Yes, test it? / No thanks"
  prompt. After a successful connection, a "Try a sample request" box
  appears directly below it — type any comment, click Send, see the real
  reply (and its flag) using your current saved/edited request format.
- **Preview sample replies** section moved below Connect API, and is now
  fully custom: type one or more sample comments yourself (one per line, up
  to 8), click Send, and see each one's generated reply + flag —
  no Facebook tab required at all anymore, since it calls the AI directly
  from the side panel.
- Layout order is now: Reply Type (with Save + request-format viewer) →
  Connect API (with optional sample-request test) → Preview sample replies.

---

## What's new in v12

### Reply Type section (replaces the old single "link reply" field)
The AI settings modal now has a full **Reply Type** section that lets you
shape exactly how the AI talks on your behalf:

- **Link/source/course requests** — choose between "I'll handle this
  comment myself" (the AI answers from the reel caption if it confidently
  can, otherwise politely asks the commenter to DM the page) or "Send a
  fixed default reply" (your own canned text, always used for these asks).
- **Tone** — Professional / Engaging / Casual
- **Reply style** — Acknowledgement only / Discussion-based (may ask a
  follow-up) / Both
- **Reply length** — Short (~<40 chars) / Medium (~40-100 chars) / Long
  (~100-200 chars), mapped to concrete character guidance sent to the AI
- **Emoji usage** — Off / Minimal / Expressive
- **Reply language** — match the comment's own language, or always reply
  in English
- **Signature phrase** — optional text appended to every normal reply
  (e.g. a page name or tagline)
- **Name personalization** — uses the commenter's first name in the reply
  when available (e.g. "Thanks, Raj!")
- **Anti-repetition** — instructs the AI to vary wording so similar
  comments don't all get the identical reply
- **Sentiment handling** — negative/hostile/serious-complaint comments are
  **not** auto-replied to; they're skipped and flagged in the Activity Log
  (`⚠️ Negative/complaint comment ... skipped for manual review`) so you can
  handle them personally instead of sending a cheerful bot reply to an
  angry customer
- **Avoid list** — a free-text list of words/topics the AI must never
  mention or commit to (e.g. refund amounts, exact prices, legal claims)

### DM-fallback logging
When "I'll handle this comment myself" is selected for link/source/course
asks (or more generally, any genuine question the AI can't answer
confidently from the reel caption), the AI now writes its own polite
"please DM us" reply and the Activity Log tags it specially:
`❓ Couldn't answer confidently (Name) → directed to DM. Comment: "..."`
— so when a DM comes in, you can immediately see which comment triggered it.

### Preview sample replies
A new **"Preview sample replies"** button in the AI settings modal runs
your current Reply Type settings against a few real, already-loaded
comments on the page and shows the generated replies right there —
so you can sanity-check tone, length, and language before starting a
live run. This uses a small amount of real API quota (it's a genuine
generation call, not the free connection check).

### Routing fix: image/GIF/sticker comments vs emoji-only comments
Per your latest instruction, the routing logic changed:
- **Keyword rules** — still checked first, same as before.
- **Comments with literally no readable text** — i.e. an image, GIF, or
  sticker with no typed words — now correctly skip the AI and use the
  default reply pool, because the AI can't see attachments.
- **Everything else, including emoji-only comments** (e.g. just "🔥🔥🔥") —
  now goes to the AI, since the previous version incorrectly routed these
  to the default pool too.

This was also a genuine bug fix: the old `getCommentText()` grabbed *every*
`[dir="auto"]` element inside a comment and just skipped the first one
(assumed to be the name). But the timestamp ("2w") and "by author" badge
are *also* `dir="auto"` elements — so for a sticker-only comment with no
message text at all, the old code was picking up stray text like "3w by
author" and incorrectly sending that to the AI as if it were the comment.
The new version targets the actual message span specifically
(`span[lang] div[dir="auto"][style*="text-align"]`, verified against your
uploaded sample HTML for both a real sticker comment and six real text
comments), so it now reliably returns empty text only for genuine
attachment-only comments, and also strips nested "See more" / "See
translation" buttons from the extracted text.

### Commenter name extraction
Names are now extracted directly from each comment's
`aria-label="Comment by NAME X weeks ago"` attribute via a simple, stable
regex — far more reliable than digging through Facebook's auto-generated
nested profile-link markup, and verified against your sample HTML across
7 different real commenter names.

### Schema change
The AI's JSON response now includes a `"flag"` field per reply
(`"normal"` / `"dm_fallback"` / `"negative_skip"`) alongside `"id"` and
`"reply"`, so content.js knows how to treat each reply (post normally, log
as a DM-fallback, or skip and flag for manual review). `additionalProperties:
false` is still present at every schema level (the v11.1 fix), so this
doesn't reintroduce the strict-mode schema bug.

manifest.json version bumped to `12.0.0`.

---

# v11.1 (fixed the actual schema bug breaking every AI reply)

## What's fixed in v11.1

### The real root cause of AI replies always falling back — found via your deep test
Groq (and OpenAI in strict mode) require `additionalProperties: false` on
**every** object in a JSON schema, including ones nested inside arrays. Our
schema had it on the outer object but not on the inner `replies[]` item
object — so **every single AI request was rejected with a 400 error**,
no matter which model was used. This is why replies always fell back to
the default pool during real runs, and it's a separate bug from the
deprecated-model issue fixed in v10 (both were breaking things).

Fixed by adding `additionalProperties: false` to both levels of the
schema. Gemini's schema format doesn't accept that key, so it's now
automatically stripped before requests go to Gemini specifically —
Groq/OpenAI (which require it) and Gemini (which rejects it) are both
handled correctly from the same schema definition now.

### Deep test request is now much smaller
The optional "Yes, test it" deep-test request now sends a one-word dummy
comment instead of a full paragraph — same verification, faster reply,
fewer tokens used.

## Recap of v11 (still included)

### Deep connection test — see the actual request and response
"Connect API" still starts with the free "list models" check. If that
passes, a new inline prompt appears: **"Send one small test reply request
to fully confirm replies work end-to-end?"** (opt-in — only runs if you
click Yes, since it uses a small amount of real API quota, unlike the
initial free check).

Clicking **Yes** sends one real, tiny request through the *exact same*
production code path a live run uses (same prompt structure, same schema,
same model). You'll see two boxes right there in the dialog:
- **Request sent** — the system + user prompt actually sent, and which
  provider/model
- **Response received** — either the generated reply text, or the exact
  error if it failed (wrong model, schema not supported, HTTP error, etc.)

This is the fastest way to see *why* AI replies aren't coming through
during a real run — it reproduces the same call a live run makes, so
whatever breaks here is the same thing breaking mid-run.

### Progress bar — now comment-count based, no timing
The old time-based ETA bar wasn't reliable, so it's gone. The new bar
counts actual comments replied to, live, e.g. **"6 / 10 comments replied
(overall)"**:
- If your comment limit is set to **Per reel**, the bar tracks the
  *current reel only* and resets to 0 at the start of each new reel.
- If set to **Overall**, the bar tracks the running total across the
  whole run.
- If the limit is set to **All** (no fixed number), there's nothing to
  count toward — the bar shows disabled/greyed out with a short note above
  it explaining why, instead of a misleading percentage.

### Clear Activity Log — repositioned
Moved to sit directly next to **Rerun**, below **Stop** (previously it was
a full-width bar under Rerun). Still only clears the live Activity Log —
Run History is untouched.

## Recap of v10 (still included)

### Fixed: default Groq model was deprecated — this was why AI wasn't connecting
Groq deprecated `llama-3.3-70b-versatile` (the model this extension defaulted
to when the Model field was left blank) on June 17, 2026. Since the Model
field being blank is the normal, correct way to use this — you don't need
to pick a model — every AI request was silently failing against a model
that no longer exists. The default is now `openai/gpt-oss-120b`, Groq's own
recommended replacement, still selected automatically whenever the Model
field is left blank.

### Setup API → Connect API, with a real connection test
The top button is renamed from "Connect API" to **"Setup API"** — it opens
the dialog where you enter your provider and key. Inside that dialog,
there's now a **"Connect API"** button next to Save: clicking it sends a
small request to your provider to confirm the key actually works —
specifically, a call to the provider's "list models" endpoint, which is a
pure authentication check and does **not** generate any text, so it never
uses any of your usage quota/tokens.

- **Success:** a popup confirms "API is connected!", the status text turns
  green with a checkmark, and the top status row switches to a green dot
  reading "AI replies: connected (Provider)".
- **Failure:** a popup shows what went wrong (e.g. invalid key, wrong Base
  URL), and the status stays un-verified.
- **Editing the key, provider, model, or Base URL afterward** resets the
  verified status back to "not tested yet" — this is intentional, so a
  stale green checkmark can never be shown after something's been changed.
  Just click Connect API again after making changes.

### Clear Activity Log button
A new **"Clear Activity Log"** button sits below Start/Pause/Stop/Rerun. It
only clears the live Activity Log shown while a run is going — Run History
(the saved record of past runs, viewable/exportable separately) is
untouched.

## Recap of v9 (AI-generated replies, all still included)

### AI-generated replies
Instead of only picking from your default reply pool or keyword rules, the
automation can now generate a contextual reply for each comment using an AI
provider of your choice — reading the reel's caption plus the comment text,
and replying accordingly.

**How it decides what to send to the AI (in this order, to save tokens):**
1. **Keyword rule match** → always wins first. That comment is never sent to
   the AI at all — it gets your keyword-based reply immediately.
2. **Emoji/sticker-only comment** (no readable text) → also skipped from AI,
   gets a normal reply from your default random pool.
3. **Everything else** → queued for AI. Once the queue reaches your **batch
   size** (default 30), it's sent to the AI in a single request: the reel
   caption once at the top, then every queued comment numbered below —
   this keeps token cost down since the caption isn't repeated per comment.
4. If there aren't enough comments loaded yet to fill a batch, the
   automation loads the next batch of comments (same "View more comments"
   mechanism as before) and keeps adding to the queue until it's full.
5. If the reel runs out of comments entirely with a partial batch still
   queued (say, only 12 left), that partial batch is still sent — no
   comment is left unreplied just because the batch wasn't full.

**Reply style (fixed, not configurable per your spec):** every AI reply is
in **English only** regardless of the comment's language, kept **short**
(about one sentence), and **polite, professional, and thankful**. If a
comment asks for a link, source, course, or any kind of verified proof, the
AI is instructed not to provide one — it replies asking them to DM the page
instead (exact wording is your "Reply when someone asks for a link/source/
course" field in Connect API).

**Structured output, not guesswork parsing:** the AI is asked to return a
strict JSON object (`{"replies": [{"id": 1, "reply": "..."}, ...]}`) rather
than a plain numbered list, so each reply maps back to the correct comment
reliably — no risk of the AI's numbering drifting out of sync with a
free-text format.

**If the AI request fails** (bad key, rate limit, network issue, ran out of
credits) — your choice, set in Connect API:
- **Use the default reply pool instead** (default) — that batch's comments
  fall back to your normal random-pool reply, and the run continues.
- **Stop the automation** — the run stops cleanly right there.

Either way, if only some comments in a batch come back without a reply (the
AI skipped one), just those fall back to the random pool — the rest of the
batch still uses their AI replies.

### Setup API — settings dialog
A **"Setup API"** button sits at the top of the panel, next to the
"Run in background" toggle, showing at a glance whether AI replies are
connected. Clicking it opens a dialog to:
- Turn AI replies on/off
- Choose a provider — **Groq, OpenAI, Google Gemini**, or **Other** (any
  OpenAI-compatible endpoint, for providers not listed)
- Paste your own API key (each end user pays for their own usage — the key
  is saved only in this browser's extension storage, never sent anywhere
  except directly to the provider you chose)
- Optionally override the model name (sensible defaults are used per
  provider if left blank)
- Set the AI batch size (comments per request)
- Choose the on-failure behavior described above
- Customize the "please DM us" reply text used for link/source requests

### Where the reel caption comes from
The caption is read directly from the reel's own DOM (not the Graph API),
verified against two real examples — one with a long, truncated caption
(has a "See more" button) and one with a short caption with no truncation
at all — both resolve correctly with the same selector logic. If a reel has
no caption at all, the AI still runs — it's just told "No caption
available."

**Known limitation:** caption extraction is scoped to **Reels only** for
now (matching the "post/reel" automation this extension already runs on
reels). Regular image/text Page posts use a different layout and aren't
covered yet — if you'd like that added, share an example post's HTML the
same way you did for the reel caption, and it can be added in a future
version.

## Recap of v8.1 (bug fixes, all still included)

### Fixed: "Run in background" wasn't actually keeping the tab awake
You reported that switching to another app still stopped the automation,
and it only picked back up once you returned to the tab — even with
"Run in background" turned on. Found and fixed the root cause, plus went
through every other function in the extension checking for bugs.

**Root cause:** browsers only allow a Web Audio tone (the trick used to
keep Chrome from throttling this tab in the background) to actually
start playing inside a real user gesture on *that same page*. The
"Start" click happens in the side panel — a separate document — so it
never counted as a gesture on the Facebook tab itself. The silent-tone
`resume()` call was quietly failing every single time (swallowed by an
empty error handler), so **no audio ever actually played**, Chrome never
marked the tab as active, and background throttling kicked in exactly
as if the fix wasn't there at all — with nothing in the log to explain
why.

**Fix:**
- The moment automation starts, it now also arms a one-time listener for
  your next real click/tap/keypress on the Facebook tab itself, and uses
  that moment to properly activate the background keep-alive — this
  satisfies the browser's requirement in a way the old code couldn't.
- It now verifies the keep-alive is actually running (not just assumes
  it), and tells you clearly in the Activity Log either way:
  - ✅ *"Background keep-alive is active — this tab will keep running at
    full speed even if you switch apps."*
  - ⚠️ *"...click anywhere on this Facebook tab once to enable full
    background speed."* if it's still waiting on that first click.
- **Safety net:** if it truly can't activate, the automation no longer
  sits there silently doing nothing when you switch away. It now falls
  back to the same safe auto-pause/auto-resume behavior as when "Run in
  background" is off — so the worst case is a clean pause with a log
  entry, never an unexplained stall.

**What this means for you:** after pressing Start, give the Facebook tab
itself one click/tap (e.g. scroll a comment, click anywhere on the page)
before switching apps, and the Activity Log will confirm background
mode is active. If you switch away before doing that, it'll just
auto-pause cleanly instead of stopping.

### Fixed: side panel showed "Idle" even if a run was still going
If the side panel was closed and reopened (or the extension reloaded)
while a run was already in progress on the tab, it always showed "Idle"
with all the wrong buttons enabled/disabled — even though the automation
was still running fine underneath. It now asks the page for its real
status the moment the panel opens and syncs the buttons, counters, and
progress bar to match, logging "Reconnected — a run is already in
progress on this tab." when this happens.

### Full recheck — no other bugs found
Went through every function in content.js, sidepanel.js, and
background.js line by line specifically looking for bugs. Selectors,
skip-condition logic, the interleaved comment-loading loop, the ETA
calculation, run history/CSV export, and the settings save/restore path
all check out correctly — the two issues above were the only real bugs
found.

## Recap of v8 features (all still included)

### Fixed: slow start on reels with thousands of comments
**Old behavior:** the automation loaded every single comment on a reel
(clicking "View more comments" over and over) before touching any of
them. On a reel with 2,000–5,000+ comments, that loading phase alone
could take a long time before a single like/reply happened.

**New behavior — incremental, interleaved loading:** the automation now
processes whatever comments are currently loaded first. Only once
everything in that batch has been handled (liked/replied, or skipped per
your Skip Condition) — **and** there's still room left in the Action
Limit — does it click "View more comments" for the next batch. A small
2–3 second pause happens between batches. This means:
- Action starts almost immediately, instead of waiting through dozens of
  "View more" clicks.
- If your Action Limit is reached early, the remaining thousands of
  unseen comments are **never loaded at all** — no wasted time.
- A per-run "already processed" cache (in memory, cleared automatically
  whenever a run starts or the page reloads) makes sure no comment gets
  handled twice within the same run.

### Real-time estimated time remaining
*(Replaced in v11 — see "Progress bar — now comment-count based, no timing"
at the top. The time-based ETA below was v8's original version, kept here
for history.)*

Tab 3 now shows a progress bar and a live ETA under the run counters.
Unlike a fixed guess, it **recalculates continuously** from the actual
average time per action seen so far in this run — so it tightens up as
the run goes and reflects your real delay settings, network speed, etc.
If the run is open-ended (e.g. "All reels"), there's no fixed target to
count down to, so it shows a live rate (actions/min) instead.

### Redesigned UI — premium look, easier to scan
Went through the whole panel with fresh eyes as a UI/UX pass:
- **Section icons** — every setting group (Replies, Rules, Reel Scope,
  Filter, Skip Condition, Action Type, Action Limit, Delay, Log, History)
  now has a small SVG icon next to its heading, purely as a visual anchor
  so you can scan the panel faster.
- **Card grouping** — related settings are now visually grouped into
  distinct cards with their own border and soft shadow, instead of one
  long continuous scroll, so each section reads as its own clear block.
- **Progress bar + live ETA** (Tab 3) — see above.
- **Animated status badge** — the "Running" badge now has a small pulsing
  dot, so it's obvious at a glance that something is actively happening.
- **Smoother tab switching** — a subtle fade/slide transition when moving
  between Tab 1/2/3, instead of an instant jump.
- **Button feedback** — buttons now give a small press animation on
  click, so the panel feels more responsive.

No functional settings changed as part of the redesign — every field,
default, and behavior from v7 is exactly where it was, just organized
and styled more clearly.

## Recap of v7 features (all still included)

### Per-tab Reset buttons
Each tab has a **Reset** button that resets only that tab's fields to
defaults and re-saves, without touching the other tabs.

### Rerun button (Tab 3)
Clears the Activity Log and restarts with current settings. Enabled only
once paused or stopped.

### Background-tab throttling fix
A silent, inaudible tone keeps the Facebook tab at normal Chrome
priority while automation runs, so switching to another app doesn't
slow things down. Toggle **"Run in background"** at the top of the
panel — off reverts to the safer auto-pause/auto-resume behavior when
the tab is out of view.

## Recap of v6.1 (bug fix, all still included)

### Fixed: "Skip if already liked" wasn't skipping
The already-liked detection was only looking for a Like button with
exactly `aria-label="Like"`. On an already-liked comment, Facebook can
present that button with a different label (e.g. something like "Remove
Like"/"Unlike"), so the button wasn't being found at all, `isAlreadyLiked`
always came back `false`, and the comment got replied to instead of
skipped.

Fixed by widening how the Like button is located — it now checks several
label variants, and falls back to finding it via the icon's own
`<title>Like</title>` (which stayed constant across your liked/not-liked
HTML samples even as other attributes changed). The verified style check
(`--x-color: var(--accent)` vs `var(--secondary-icon)`) is still used
alongside the label as a second signal.

### Skip Condition logic — re-checked
Went through all four options again against the fixed detection:
- Skip if already liked by you
- Skip if already replied by you
- Skip if either
- No skip

The switch logic itself was already correct in v6.0 — the bug was purely
in the already-liked *detection*, which fed wrong data into it. With that
fixed, all four should now behave as expected.

If "already liked" still doesn't skip correctly after this, it's most
likely a timing issue (Facebook loading the reaction state slightly after
the page renders) rather than a selector issue — if you hit that, a fresh
HTML export of a comment that's showing as liked *at the moment you copy
it* would help pin that down.

## Recap of v6.0 features (all still included)

### Layout
- **Reel Scope** moved from Tab 2 to **Tab 1**, alongside replies and rules.
- **Tab 2** is now Comment Filter + **Skip Condition** + **Action Type**.
- **Tab 3**: "Reply Limit" renamed to **Action Limit** (since an action can
  now be a like without a reply), plus Pause, run history, and CSV export.

### Skip Condition (Tab 2)
Choose when a comment should be left alone entirely — no like, no reply,
no time spent on it:
- Skip if already liked by you
- Skip if already replied by you
- Skip if either (previous default behavior)
- No skip — process every comment

### Action Type (Tab 2)
- Only like
- Only reply
- Like with reply

### Built-in safety guards (always on, regardless of Skip Condition)
- **Never re-clicks an already-liked Like button.** Facebook's Like button
  is a toggle — clicking it again would *unlike* the comment. So even if
  your Skip Condition doesn't check "already liked", the automation still
  independently checks before liking and skips just the like action if
  it's already liked.
- **Never posts a second reply on a comment the Page already replied to** —
  same logic, independent of the Skip Condition, to avoid stacking
  duplicate replies.
- If both guards apply to a comment (nothing left to do), it's counted as
  skipped and moved past instantly.

### Verified detection (no more guesswork)
Using the real HTML you sent:
- **Already-liked**: the Like button's icon carries
  `--x-color: var(--secondary-icon)` when not liked, and
  `--x-color: var(--accent)` once liked. No more `// ADJUST ME`.
- **Already-replied-by-page**: a reply posted by the Page shows an
  "Author" badge next to it — checked directly, instead of matching the
  page's display name as text (which could break on emoji/spelling
  differences).

### Delay only on real actions
Skipped comments (via Skip Condition or the safety guards) move to the
next comment **instantly, no wait**. The delay profile only applies right
after a comment is actually liked/replied — this was specifically to fix
the slowdown you hit with large comment threads where most comments were
already handled.

### Facebook tab check
If the current tab isn't on facebook.com, the whole panel is blurred with
an overlay: *"This tab isn't Facebook — please open a Facebook Reel or
Post with its comment section."* It clears automatically once you switch
to a facebook.com tab. This is a domain check only (not a deep
login-session check), per your confirmation.

### Checkpoint / CAPTCHA / block detection
If Facebook shows a checkpoint page, a CAPTCHA, or a dialog mentioning
things like "confirm your identity" / "temporarily blocked" / "unusual
activity", the automation stops immediately and reports it in the log
instead of continuing to click around a blocked account.

### Human-like typing
Replies are now typed in word-sized chunks with a small randomized gap
between each (not one instant paste). Facebook's Lexical editor only
reliably accepts text via a real paste event (confirmed from earlier
testing — `execCommand`/synthetic keystrokes don't work), so this chunks
that same paste mechanism instead of sending it all at once.

### Pause / Resume
Alongside Start/Stop there's now a **Pause** button. Pausing holds the
automation exactly where it is (same tab session) until you hit Resume —
no progress lost, unlike Stop which ends the run.

### Run history + CSV export (Tab 3, bottom)
Every finished run is saved (timestamp, page, reason it ended, and all
counters) and shown as a short list. **Export history as CSV** downloads
the full stored history (last 50 runs) as a spreadsheet-ready file.

### End-of-run notification
A browser notification appears when a run finishes, with a summary
(Actioned / Skipped / Reels), even if the side panel is closed at the
time.

## Workflow
1. Open a reel manually on Facebook (the panel will nudge you if the
   current tab isn't Facebook). Check the **Run in background** toggle at
   the top matches what you want for this session.
1a. (Optional) Click **Setup API** to turn on AI-generated replies —
   pick a provider, paste your API key, click **Connect API** to verify it
   works (free — doesn't use any quota), then Save. Skip this if you just
   want the default reply pool / keyword rules as before.
2. Tab 1 — Replies, Rules, Reel Scope. Reset button at top if you want to
   start this tab fresh. Note: even with AI on, Reply 1 is still required
   here — it's used as the fallback whenever the AI is skipped or fails.
3. Tab 2 — Comment Filter, Skip Condition, Action Type. Reset button at top.
4. Tab 3 — Action Limit, Delay Profile → Start. If "Run in background" is
   on, give the Facebook tab one click/tap right after Start — the log
   will confirm "Background keep-alive is active" once it engages. Watch
   the comment-count progress bar as it runs (per-reel or overall,
   matching your Action Limit mode). Pause/Resume/Stop as needed,
   or Rerun once paused/stopped to clear the log and go again with the
   same settings. Check Run History or export CSV afterward.

## Install
Unzip fresh, `chrome://extensions` → Developer mode → **Load unpacked** on
this folder. Click the extension icon to open the side panel.

## Known limitations
- Automates your own browser session, not the Graph API.
- Background keep-alive needs one click/tap/keypress on the Facebook tab
  itself after pressing Start (browser security requirement, explained
  above) — the log will confirm once it's active. Until then, or if it
  never gets that click, the automation safely auto-pauses/resumes
  instead of running at full speed in the background.
- The processed-comment cache is per-run only (in memory) — if the tab is
  reloaded mid-run, that cache is cleared along with everything else,
  same as the existing pause-state limitation below.
- The real-time ETA is an estimate based on the actual average speed seen
  so far in this run — it settles down and gets more accurate the longer
  the run has been going, so it may look a bit off in the first few
  actions.
- Pause/Resume only holds within the same tab session — if the tab is
  reloaded mid-run, that in-memory pause state is lost (this is a soft
  pause, not a durable checkpoint across reloads).
- The down-arrow / checkpoint-text selectors depend on Facebook keeping
  their current shape/wording; if Facebook changes them, send the new
  HTML.
- "All comments" / "Hidden by you" filter options — same mechanism as the
  verified "Most relevant"/"Newest" pair; send HTML if either misbehaves.
- **AI replies:** caption extraction depends on Facebook keeping the
  current DOM structure around the owner-profile link; if a caption stops
  being picked up correctly, send new HTML the same way as before. Caption
  reading currently only supports Reels, not regular Page posts.
- **AI replies:** your API key is stored in this browser's local extension
  storage (`chrome.storage.local`) — it isn't encrypted at rest, so anyone
  with access to this Chrome profile/device could technically retrieve it.
  Don't share your exported settings or this device with anyone you
  wouldn't trust with that key.
- **AI replies:** if the run stops (Stop button, or "Stop the automation"
  on AI failure) partway through an AI batch, the comments already queued
  in that batch are marked as handled for this run's in-memory cache even
  though they didn't get a reply — running again (which clears that cache)
  will pick them back up normally.
- **AI replies:** the "Other" provider option requires an OpenAI-compatible
  `/chat/completions`-style endpoint with `response_format: json_schema`
  support; providers that don't support structured output aren't
  guaranteed to return parseable replies.
- **AI replies:** the free "Connect API" check confirms the key and Base
  URL are valid and reachable, but doesn't verify the specific model
  supports structured JSON output — use the optional deep test (the "Yes,
  test it" prompt that appears after a successful check) for that; it
  sends one real request through the same path a live run uses.

## Files
`manifest.json`, `sidepanel.html`, `sidepanel.css`, `sidepanel.js`,
`content.js`, `background.js`, icons
