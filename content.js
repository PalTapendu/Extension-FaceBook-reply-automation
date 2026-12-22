// content.js — FB Comment Assist (Manual Open, multi-reel)
//
// Assumes the user has already opened a post/reel on Facebook so its
// comments are visible on screen.
//
// Selectors verified against real exported HTML from the user's page:
//   - Comment container: [role="article"][aria-label^="Comment by ..."]
//   - Reply container (nested under a comment): [role="article"][aria-label^="Reply by ..."]
//     — this prefix is distinct from "Comment by", so the top-level
//     comment loop never mistakes a reply for its own comment.
//   - Comment/Reply Like button: [aria-label="Like"] (scoped inside the element)
//   - Comment/Reply Reply button: element with exact text "Reply"
//   - Already-liked state (verified from real HTML): the Like button's
//     <svg style> carries "--x-color: var(--secondary-icon)" when NOT
//     liked, and "--x-color: var(--accent)" when liked (an ancestor div
//     also gets style="color: var(--reaction-like, ...)" when liked).
//   - Already-replied-by-page state (verified from real HTML): a reply
//     posted by the Page shows an "Author" badge next to it
//     (aria-label="View information about identity badges" wrapping a
//     span with the text "Author") — far more reliable than name-matching.
//   - Comment filter dropdown: click the div[role="button"] currently
//     showing one of "Most relevant" / "Newest" / "All comments" /
//     "Hidden by you" -> menu opens -> click the menu item with the target
//     label. "Most relevant" <-> "Newest" verified from real HTML; "All
//     comments" / "Hidden by you" use the same menu structure and SHOULD
//     work the same way.
//   - Reply textbox: [contenteditable="true"][role="textbox"] — found via a
//     before/after DOM diff right after clicking Reply (robust to Facebook
//     using different placeholder wording in different contexts — verified
//     placeholder is "Write a reply…")
//   - "View more comments" button: div[role="button"] whose text starts
//     with "View more comments" / "View N more comments" — clicked in a
//     loop until it disappears (verified from real HTML)
//   - Submit button: [aria-label="Post comment"] (aria-disabled="true" while empty)
//   - Next-reel (down arrow) button: an SVG whose first <path> "d" starts
//     with "m15.293 10.293" — verified from real HTML. Matching on the path
//     shape rather than a class name, since Facebook's class names are
//     auto-generated and not stable, but this path geometry is. The click
//     target is the closest [role="button"] ancestor of that SVG.

let STOP_REQUESTED = false;
// v14.1: set true by the "Skip this reel" button — checked in the same
// places as STOP_REQUESTED within a reel's processing loops, but instead
// of ending the whole automation, it only abandons whatever's left on the
// CURRENT reel and lets the outer loop move on to the next one as normal.
// Reset back to false once it's been acted on.
let SKIP_REEL_REQUESTED = false;
// PAUSED has two independent sources: the user's own Pause button
// (USER_PAUSED) and an automatic pause triggered by the tab going to the
// background when "Run in background" is off (VISIBILITY_PAUSED). Kept
// separate so that coming back to the tab never overrides a pause the user
// asked for on purpose.
let USER_PAUSED = false;
let VISIBILITY_PAUSED = false;
let BLOCK_DETECTED = false;
let AUTOMATION_RUNNING = false; // true from START_AUTOMATION until done()
let RUN_IN_BACKGROUND = true;
let COUNTERS = { processed: 0, actioned: 0, actionedThisReel: 0, skipped: 0, reels: 0 };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "GET_STATUS") {
    // Lets the side panel re-sync its buttons/counters/log if it was closed
    // and reopened (or the extension was reloaded) while a run was already
    // in progress on this tab, instead of always defaulting to "Idle".
    sendResponse({
      running: AUTOMATION_RUNNING,
      paused: USER_PAUSED || VISIBILITY_PAUSED,
      counters: COUNTERS,
    });
    return;
  }
  if (msg.type === "START_AUTOMATION") {
    STOP_REQUESTED = false;
    USER_PAUSED = false;
    VISIBILITY_PAUSED = false;
    BLOCK_DETECTED = false;
    AUTOMATION_RUNNING = true;
    RUN_IN_BACKGROUND = msg.settings.runInBackground !== false; // default true
    COUNTERS = { processed: 0, actioned: 0, actionedThisReel: 0, skipped: 0, reels: 0 };
    clearProcessedCommentCache();
    if (RUN_IN_BACKGROUND) startKeepAlive();
    runAutomation(msg.settings); // fire-and-forget: reports its own progress via PROGRESS/AUTOMATION_DONE messages
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "STOP_AUTOMATION") {
    STOP_REQUESTED = true;
    USER_PAUSED = false;
    VISIBILITY_PAUSED = false;
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "PAUSE_AUTOMATION") {
    USER_PAUSED = true;
    report("Paused.");
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "RESUME_AUTOMATION") {
    USER_PAUSED = false;
    report("Resumed.");
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "SKIP_REEL") {
    if (AUTOMATION_RUNNING) {
      SKIP_REEL_REQUESTED = true;
      report("Skip requested — abandoning the rest of this reel's comments and moving to the next one.");
    }
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === "HEALTH_CHECK") {
    try {
      sendResponse({ ok: true, result: runHealthCheck() });
    } catch (err) {
      sendResponse({ ok: false, error: (err && err.message) || String(err) });
    }
    return;
  }
});

// ---------------------------------------------------------------------------
// Background-tab throttling fix
// ---------------------------------------------------------------------------
// Chrome heavily throttles (and can effectively freeze) setTimeout timers in
// a tab once its window loses OS-level focus — e.g. the user switches to
// another application. A tab that Chrome considers "audible" (actually
// producing sound) is exempted from that throttling, so we play a silent
// tone for the duration of the run when "Run in background" is on.
//
// IMPORTANT (root cause of the v7/v8 bug where this silently didn't work):
// browsers only let an AudioContext actually start producing sound
// (resume() resolving to "running") inside a real user gesture on THAT
// SAME PAGE. Our start signal arrives as a chrome.runtime message sent from
// the side panel — a different document — so it does NOT count as a user
// gesture on the Facebook tab, and resume() was silently rejecting every
// time (swallowed by an empty .catch()). The context stayed "suspended"
// forever, no audio ever actually played, Chrome never marked the tab
// audible, and background throttling kicked in exactly as if this code
// didn't exist at all.
//
// Fix: try to resume immediately (works if the page already has "sticky"
// activation from the user interacting with Facebook itself while setting
// things up), and ALSO arm one-time listeners for the next real click/key/
// touch on the page to resume it then — guaranteed to satisfy the
// autoplay policy. We verify the actual state rather than assuming success,
// and report clearly to the log either way. If it still isn't running by
// the time the tab goes to the background, we fall back to the safe
// auto-pause/auto-resume behavior instead of silently stalling.
let _keepAliveCtx = null;
let _keepAliveOsc = null;
let _keepAliveWatchdog = null;
let _keepAliveArmed = false; // true once the one-time gesture listeners are attached
let _keepAliveWarned = false; // avoid spamming the log if it never engages

function isKeepAliveActive() {
  return !!(_keepAliveCtx && _keepAliveCtx.state === "running");
}

function tryResumeKeepAlive() {
  if (!_keepAliveCtx) return;
  _keepAliveCtx
    .resume()
    .then(() => {
      if (_keepAliveCtx && _keepAliveCtx.state === "running") {
        report("Background keep-alive is active — this tab will keep running at full speed even if you switch apps.");
        _keepAliveWarned = false;
      }
    })
    .catch(() => {
      // Still blocked — the one-time gesture listeners (armed below) will
      // retry on the user's next real interaction with this page.
    });
}

function armKeepAliveGestureListeners() {
  if (_keepAliveArmed) return;
  _keepAliveArmed = true;
  const events = ["pointerdown", "mousedown", "keydown", "touchstart"];
  const handler = () => {
    tryResumeKeepAlive();
    if (isKeepAliveActive()) {
      events.forEach((ev) => document.removeEventListener(ev, handler, true));
    }
  };
  events.forEach((ev) => document.addEventListener(ev, handler, true));
}

function startKeepAlive() {
  if (_keepAliveCtx) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    _keepAliveCtx = new Ctx();
    const gain = _keepAliveCtx.createGain();
    gain.gain.value = 0.002; // very quiet, but comfortably above silence-detection thresholds
    const osc = _keepAliveCtx.createOscillator();
    osc.frequency.value = 20;
    osc.connect(gain);
    gain.connect(_keepAliveCtx.destination);
    osc.start();
    _keepAliveOsc = osc;

    tryResumeKeepAlive();
    armKeepAliveGestureListeners();

    // Watchdog: while automation is running, periodically re-check and
    // retry. This only runs meaningfully while the page itself isn't
    // throttled (i.e. right after Start, and whenever the tab regains
    // focus) — which is exactly when we need to (re)confirm it engaged.
    _keepAliveWatchdog = setInterval(() => {
      if (!AUTOMATION_RUNNING || !_keepAliveCtx) {
        clearInterval(_keepAliveWatchdog);
        _keepAliveWatchdog = null;
        return;
      }
      if (isKeepAliveActive()) return;
      tryResumeKeepAlive();
      if (!isKeepAliveActive() && !_keepAliveWarned) {
        _keepAliveWarned = true;
        report(
          "Background keep-alive hasn't activated yet (your browser blocks audio until you interact with this tab) — click anywhere on this Facebook tab once to enable full background speed. Until then, automation will safely auto-pause while this tab isn't in view."
        );
      }
    }, 4000);
  } catch (e) {
    // Best-effort only — if the browser blocks it entirely, the
    // visibility-pause fallback below still keeps things safe.
    _keepAliveCtx = null;
    _keepAliveOsc = null;
  }
}

function stopKeepAlive() {
  if (_keepAliveWatchdog) {
    clearInterval(_keepAliveWatchdog);
    _keepAliveWatchdog = null;
  }
  try {
    if (_keepAliveOsc) _keepAliveOsc.stop();
    if (_keepAliveCtx) _keepAliveCtx.close();
  } catch (e) {
    // ignore
  }
  _keepAliveCtx = null;
  _keepAliveOsc = null;
  _keepAliveArmed = false;
  _keepAliveWarned = false;
}

// When the tab goes to the background, we only skip the safe auto-pause if
// "Run in background" is on AND the keep-alive audio trick is actually,
// verifiably running. If it's on but hasn't engaged yet (e.g. no click on
// this tab since Start was pressed), we fall back to the same safe
// auto-pause/auto-resume behavior as when the toggle is off — this is what
// fixes the "silently stops and nobody knows why" symptom, since it's now
// impossible for it to sit stuck with no explanation.
document.addEventListener("visibilitychange", () => {
  if (!AUTOMATION_RUNNING) return;
  const shouldAutoManage = !RUN_IN_BACKGROUND || !isKeepAliveActive();
  if (!shouldAutoManage) return;

  if (document.hidden) {
    if (!VISIBILITY_PAUSED) {
      VISIBILITY_PAUSED = true;
      report(
        RUN_IN_BACKGROUND
          ? "Tab moved to background — auto-paused (background keep-alive hasn't activated on this tab yet)."
          : "Tab moved to background — auto-paused (Run in background is off)."
      );
    }
  } else if (VISIBILITY_PAUSED) {
    VISIBILITY_PAUSED = false;
    report("Tab back in view — auto-resumed.");
    if (RUN_IN_BACKGROUND) tryResumeKeepAlive();
  }
});

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitWhilePaused() {
  while ((USER_PAUSED || VISIBILITY_PAUSED) && !STOP_REQUESTED) {
    await sleep(400);
  }
}

function report(note) {
  chrome.runtime.sendMessage({ type: "PROGRESS", counters: COUNTERS, note });
}

function stopReason() {
  return BLOCK_DETECTED ? "Facebook showed a checkpoint/CAPTCHA/block — stopped for safety" : "stopped by user";
}

function done(reason) {
  AUTOMATION_RUNNING = false;
  VISIBILITY_PAUSED = false;
  stopKeepAlive();
  chrome.runtime.sendMessage({
    type: "AUTOMATION_DONE",
    reason,
    counters: COUNTERS,
    pageName: getPageName(),
  });
}

function click(el) {
  if (!el) return false;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.click();
  return true;
}

// Human-like typing: since Facebook's comment box uses the Lexical editor,
// execCommand/synthetic keydown don't reliably insert text — only a real
// ClipboardEvent "paste" works (established from testing). To avoid an
// instant, obviously-scripted paste, the text is split into word-sized
// chunks and pasted one at a time with a small randomized gap between them,
// so it builds up on screen the way a person typing would look.
async function typeHumanLike(el, text) {
  el.focus();
  const chunks = text.match(/\S+\s*/g) || [text];
  for (const chunk of chunks) {
    if (STOP_REQUESTED) return;
    try {
      const dt = new DataTransfer();
      dt.setData("text/plain", chunk);
      const pasteEvent = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(pasteEvent);
    } catch (e) {
      document.execCommand("insertText", false, chunk);
    }
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await sleep(60 + Math.random() * 120);
  }
}

async function waitUntilEnabled(btn, maxWaitMs = 1500) {
  const step = 150;
  let waited = 0;
  while (waited < maxWaitMs) {
    if (!btn.hasAttribute("aria-disabled") || btn.getAttribute("aria-disabled") === "false") {
      return true;
    }
    await sleep(step);
    waited += step;
  }
  return !(btn.getAttribute("aria-disabled") === "true");
}

function getPageName() {
  const marker = document.querySelector('[aria-label^="Actions for this post by"]');
  if (!marker) return "";
  return marker.getAttribute("aria-label").replace("Actions for this post by", "").trim();
}

// ---------------------------------------------------------------------------
// Reel caption extraction (v9 — for AI replies)
// ---------------------------------------------------------------------------
// v13 fix: the old locator (walk from a "See owner profile" link inside a
// "Video player" group, up to an ancestor with class "xf7dkkf", then read
// its next sibling) no longer matches Facebook's current markup — that's
// why Health Check was reporting the caption as "not found". Verified
// against real exported HTML instead: the caption's text lives in a
// <span dir="auto"> that (a) has NO lang attribute — unlike a comment's
// text span, which always carries lang="xx" — and (b) is never inside a
// comment [role="article"]. Both signals together reliably pick out the
// caption specifically, without ever matching a comment's own text by
// mistake. After "See more" is expanded, a second sibling div (hashtags)
// can appear alongside the main text — both are collected and joined,
// same idea as getCommentText()'s multi-line handling.
function findCaptionSpan() {
  return Array.from(document.querySelectorAll('span[dir="auto"]:not([lang])')).find(
    (s) => !s.closest('[role="article"]') && s.querySelector('div[class*="xdj266r"]')
  );
}

function getCaptionText() {
  const span = findCaptionSpan();
  if (!span) return "";
  const parts = Array.from(span.children)
    .filter((el) => el.tagName === "DIV")
    .map((el) => {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('[role="button"]').forEach((btn) => {
        if (/^see (more|less)$/i.test((btn.textContent || "").trim())) btn.remove();
      });
      return (clone.textContent || "").trim();
    })
    .filter(Boolean);
  return parts.join("\n");
}

// v13: Facebook only swaps the FULL caption into the DOM once "See more"
// is actually clicked — same issue as comment text. Call this before
// getCaptionText() so AI replies (and DM-fallback decisions) are based on
// the complete caption, not the truncated "...temporary pray…" version.
async function expandCaptionIfTruncated() {
  const span = findCaptionSpan();
  if (!span) return false;
  const seeMoreBtn = Array.from(span.querySelectorAll('div[role="button"]')).find((el) => el.textContent.trim() === "See more");
  if (!seeMoreBtn) return false;
  click(seeMoreBtn);
  await sleep(500);
  return true;
}

// Facebook autoplays each reel's video the instant it comes into view.
// DISABLED for now (v13.12): clicking the <video> element was the most
// recently added interaction, and its timing lines up exactly with
// comments no longer being found at all — including on reel #1, which is
// never navigated to. The most likely explanation is that clicking the
// video does something more disruptive than a simple pause (e.g.
// triggering a fullscreen/theater view), which can remove the comments
// panel from the DOM entirely. Left defined but unused so it's easy to
// re-enable and test in isolation later, once core reply functionality is
// confirmed stable again.
async function pauseReelAutoplay() {
  const video = document.querySelector('[aria-label="Video player" i][role="group"] video') || document.querySelector("video");
  if (!video) return false;
  click(video);
  await sleep(300);
  return true;
}

function randomDelayMs(minSec, maxSec) {
  if (maxSec <= minSec) return minSec * 1000;
  const sec = minSec + Math.random() * (maxSec - minSec);
  return Math.round(sec * 1000);
}

function delayRangeForProfile(settings) {
  switch (settings.delayProfile) {
    case "instant":
      return [0, 0];
    case "fast":
      return [3, 5];
    case "normal":
      return [5, 8];
    case "relaxed":
      return [8, 12];
    case "custom":
      return [settings.customDelayMin || 0, settings.customDelayMax || settings.customDelayMin || 0];
    default:
      return [5, 8];
  }
}

// ---------------------------------------------------------------------------
// Checkpoint / CAPTCHA / block detection — safety guard
// ---------------------------------------------------------------------------

function checkForBlock() {
  if (location.href.includes("/checkpoint/")) return true;
  if (document.querySelector('iframe[src*="captcha" i], iframe[title*="recaptcha" i]')) return true;
  const dialog = document.querySelector('[role="dialog"]');
  if (dialog) {
    const t = dialog.innerText || "";
    if (
      /checkpoint|confirm your identity|temporarily (blocked|restricted)|unusual activity|verify it.?s you|security check|captcha|we limit how often|suspicious activity/i.test(
        t
      )
    ) {
      return true;
    }
  }
  return false;
}

async function guardAgainstBlock() {
  if (checkForBlock()) {
    STOP_REQUESTED = true;
    BLOCK_DETECTED = true;
    report("⚠️ Facebook checkpoint / CAPTCHA / block detected — automation stopped for your safety.");
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Comment filter selection
// ---------------------------------------------------------------------------

const FILTER_LABELS = {
  most_relevant: "Most relevant",
  newest: "Newest",
  all_comments: "All comments",
  hidden_by_you: "Hidden by you",
};
const ALL_FILTER_LABEL_TEXTS = Object.values(FILTER_LABELS);

async function selectCommentFilter(filterType) {
  const targetLabel = FILTER_LABELS[filterType];
  if (!targetLabel) return { found: false, applied: false };

  const filterBtn = Array.from(document.querySelectorAll('div[role="button"], span')).find(
    (el) => ALL_FILTER_LABEL_TEXTS.some((label) => el.textContent.trim() === label) && el.offsetParent !== null
  );
  if (!filterBtn) {
    // Facebook only shows this control at all when there's at least one
    // comment to filter — its absence is itself a reliable signal this
    // reel has none, not just something to "continue without changing".
    return { found: false, applied: false };
  }

  if (filterBtn.textContent.trim() === targetLabel) {
    // v14.2 fix: Facebook can carry the filter LABEL over from the
    // previous reel (it shows as already "Newest", say) while the actual
    // comment list underneath is still the stale one from before —
    // reading it now would silently process old data. Forcing a real
    // filter change — away, then back to the same target — is what
    // actually makes Facebook refetch fresh comments for this reel; just
    // seeing the correct label alone doesn't guarantee that happened.
    await forceFilterRefresh(targetLabel);
    return { found: true, applied: true };
  }

  click(filterBtn);
  await sleep(800);

  const option = Array.from(document.querySelectorAll('div[role="menuitem"] span, span')).find(
    (el) => el.textContent.trim() === targetLabel
  );
  if (option) {
    click(option);
    await sleep(800);
    report(`Set comment filter to "${targetLabel}".`);
    return { found: true, applied: true };
  }
  report(`Found the filter dropdown but not a "${targetLabel}" option — continuing anyway.`);
  return { found: true, applied: false };
}

// v14.2: forces Facebook to genuinely reload the comment list when the
// filter dropdown already shows the target label. Opens the dropdown,
// picks whichever OTHER option is available, waits for that to take
// effect, then reopens and picks the original target again — two real
// filter changes, which is what actually triggers a fresh fetch (merely
// seeing the right label doesn't).
async function forceFilterRefresh(targetLabel) {
  // v14.3 fix: the previous version switched to a DIFFERENT filter option
  // and then back, which meant two full dropdown open/select cycles in
  // quick succession. In practice this caused two real problems: (1) the
  // rapid double-interaction sometimes left Facebook's dropdown in an
  // unstable state, making the filter button undetectable on the reel
  // right after (explains the burst of "no comment filter option found"
  // seen across many otherwise-normal reels); (2) if the final click back
  // to the target didn't fully register, the reel could be left showing
  // an ENTIRELY DIFFERENT filter's comments (e.g. "All comments") —
  // mostly old, already-liked/replied ones — which is exactly what made
  // the skip condition wrongly match everything. Re-selecting the SAME
  // already-selected option is a single dropdown open → click → close,
  // never touches any other filter, so there's no way to end up on the
  // wrong one.
  const filterBtn = Array.from(document.querySelectorAll('div[role="button"], span')).find(
    (el) => ALL_FILTER_LABEL_TEXTS.some((label) => el.textContent.trim() === label) && el.offsetParent !== null
  );
  if (!filterBtn) return;
  click(filterBtn);
  await sleep(700);

  const targetOption = Array.from(document.querySelectorAll('div[role="menuitem"] span, span')).find(
    (el) => el.textContent.trim() === targetLabel
  );
  if (targetOption) {
    click(targetOption);
    await sleep(800);
    report(`Refreshed comments by re-selecting "${targetLabel}".`);
  } else {
    // Shouldn't normally happen (we just saw this exact label on the
    // button), but close the dropdown defensively rather than leaving it
    // open if it does.
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }
}

// ---------------------------------------------------------------------------
// Load comments — incremental (v8)
// ---------------------------------------------------------------------------
// Loading everything upfront (old behavior) meant clicking "View more
// comments" dozens of times before a single like/reply happened on reels
// with thousands of comments. Now we only ever load ONE more batch at a
// time, and only once everything currently loaded has already been
// processed — see processCurrentReel() below, which drives this.

function countLoadedComments() {
  return document.querySelectorAll('[role="article"][aria-label^="Comment by"]').length;
}

function findViewMoreCommentsButton() {
  return Array.from(document.querySelectorAll('div[role="button"]')).find(
    (el) => /^view (more comments|\d+ more comments?|previous comments)/i.test(el.textContent.trim()) && el.offsetParent !== null
  );
}

// Attempts to load exactly one more batch of comments. Tries the explicit
// "View more comments" button first (the common case); if that's not there,
// falls back to a single scroll step in case the thread paginates via
// infinite scroll instead. Returns true if a load was triggered/detected.
async function loadNextCommentBatch() {
  const btn = findViewMoreCommentsButton();
  if (btn) {
    click(btn);
    await sleep(1600); // let the new batch actually render before we look for it
    return true;
  }

  const before = countLoadedComments();
  window.scrollBy(0, window.innerHeight);
  const dialog = document.querySelector('[role="dialog"]');
  if (dialog) dialog.scrollBy(0, window.innerHeight);
  await sleep(700);
  return countLoadedComments() > before;
}

// ---------------------------------------------------------------------------
// Processed-comment cache — current run only, in memory (per your
// instruction: no need to persist across reloads or previous runs). Marked
// directly on the DOM element, so it naturally resets whenever the page
// reloads or a new run starts.
// ---------------------------------------------------------------------------
const PROCESSED_MARK = "fbcaProcessed";

function getUnprocessedComments() {
  return Array.from(document.querySelectorAll('[role="article"][aria-label^="Comment by"]')).filter(
    (el) => !el.dataset[PROCESSED_MARK]
  );
}

function markCommentProcessed(el) {
  el.dataset[PROCESSED_MARK] = "1";
}

function clearProcessedCommentCache() {
  document.querySelectorAll(`[data-${PROCESSED_MARK.replace(/([A-Z])/g, "-$1").toLowerCase()}]`).forEach((el) => {
    delete el.dataset[PROCESSED_MARK];
  });
}

// ---------------------------------------------------------------------------
// Next-reel navigation (down arrow)
// ---------------------------------------------------------------------------

// v13 fix: verified against real HTML for both buttons — "Next card" and
// "Previous card" DO have different SVG path data (so the old path-prefix
// matching wasn't literally wrong), but matching by raw SVG path across
// the WHOLE document is still fragile: any other icon anywhere on the page
// that happened to share the same path prefix would get clicked instead,
// silently sending the automation to the wrong reel (this is the likely
// cause of the reported back-and-forth reel-navigation bug). aria-label
// is the far more reliable, semantic signal Facebook already provides.
function findNextReelButton() {
  const btn = document.querySelector('[aria-label="Next card"][role="button"]');
  if (!btn || btn.offsetParent === null) return null;
  return btn;
}

async function goToNextReel() {
  const btn = findNextReelButton();
  if (!btn) {
    report("Could not find the next-reel (down arrow) button — no more reels, or it's not visible right now.");
    return false;
  }
  const beforeUrl = location.href;
  const beforeFirstComment = document.querySelector('[role="article"][aria-label^="Comment by"]');
  click(btn);
  report('Clicked the "Next card" (down arrow) button — waiting for the next reel to load...');
  await waitForNextReelToLoad(beforeFirstComment);

  const moved = location.href !== beforeUrl || (beforeFirstComment ? !beforeFirstComment.isConnected : true);
  report(
    moved
      ? "Moved to the next reel."
      : "⚠️ Still looks like the same reel after clicking 'Next card' — navigation may not have worked. Run Health Check, or refresh the Facebook tab and try again."
  );
  return true;
}

async function waitForNextReelToLoad(prevFirstCommentEl, maxWaitMs = 8000, stepMs = 400) {
  let waited = 0;
  while (waited < maxWaitMs) {
    if (STOP_REQUESTED) return;
    const stillSame = prevFirstCommentEl && prevFirstCommentEl.isConnected;
    if (!stillSame) break;
    await sleep(stepMs);
    waited += stepMs;
  }
  // v13 fix: this used to be a short fixed 700-1200ms settle time, which
  // wasn't always enough for the new reel's comments panel (and the
  // filter dropdown inside it) to actually finish rendering — the
  // automation would then see zero comments, conclude the reel had none
  // at all, and immediately move to the NEXT reel without ever replying
  // to anything, rushing through reel after reel. Longer settle time here
  // plus the explicit retry-poll in processCurrentReel (see
  // waitForCommentsToAppear) fixes this.
  await sleep(1200 + Math.random() * 800);
}

// v13 fix: checks ONCE, immediately, whether any comment is present could
// easily see zero right after a reel transition — not because the reel
// has no comments, but because its comments panel simply hadn't finished
// rendering yet. Polls instead of giving up instantly, so a slightly slow
// panel load doesn't get mistaken for "no comments on this reel".
async function waitForCommentsToAppear(maxWaitMs = 6000, stepMs = 500) {
  let waited = 0;
  while (waited < maxWaitMs) {
    if (STOP_REQUESTED) return false;
    if (document.querySelector('[role="article"][aria-label^="Comment by"]')) return true;
    await sleep(stepMs);
    waited += stepMs;
  }
  return !!document.querySelector('[role="article"][aria-label^="Comment by"]');
}

// ---------------------------------------------------------------------------
// Comment / reply state detection — verified against real HTML
// ---------------------------------------------------------------------------

// A comment article's DOM subtree also contains its own nested REPLY
// articles (each with the same internal structure: its own Like button,
// its own "Reply" button, its own message text span). A plain
// commentEl.querySelector(...) can't tell the difference between "this
// comment's own X" and "a nested reply's X" — it just returns whichever
// happens to come first in document order. Normally the comment's own
// content does come first, so this mostly worked, but it's not guaranteed,
// and specifically breaks for image/GIF/sticker-only comments that have a
// text-bearing reply nested under them (getCommentText would wrongly
// return the reply's text instead of "").
//
// These two helpers walk back up from every match to find its nearest
// [role="article"] ancestor, and only keep matches whose nearest article
// IS commentEl itself — i.e. matches that belong to the comment directly,
// not to something nested inside one of its replies.
function closestOwnArticle(el, commentEl) {
  let node = el;
  while (node && node !== commentEl) {
    if (node.getAttribute && node.getAttribute("role") === "article") return node;
    node = node.parentElement;
  }
  return commentEl;
}
function queryOwn(commentEl, selector) {
  const matches = commentEl.querySelectorAll(selector);
  for (const el of matches) {
    if (closestOwnArticle(el, commentEl) === commentEl) return el;
  }
  return null;
}
function queryOwnAll(commentEl, selector) {
  return Array.from(commentEl.querySelectorAll(selector)).filter((el) => closestOwnArticle(el, commentEl) === commentEl);
}

// Finds the comment's own Like button (never a nested reply's). Facebook
// can present this with a few different aria-labels depending on state
// (observed: "Like" when not yet liked; other builds are known to switch
// it to something like "Remove Like"/"Unlike" once liked) — so this checks
// several label variants, and falls back to locating it via the icon's own
// <title>Like</title>, which stayed constant across the liked/not-liked
// HTML samples even when other attributes changed.
function getCommentLikeButton(commentEl) {
  const byLabel = queryOwn(commentEl, '[aria-label="Like"], [aria-label="Remove Like"], [aria-label="Unlike"], [aria-label="Liked"]');
  if (byLabel) return byLabel;
  const svgTitle = queryOwnAll(commentEl, "svg > title").find((t) => t.textContent.trim() === "Like");
  return svgTitle ? svgTitle.closest('[role="button"]') : null;
}

function getCommentReplyButton(commentEl) {
  return queryOwnAll(commentEl, 'div[role="button"]').find((el) => el.textContent.trim() === "Reply");
}

// Verified: not-yet-liked Like button's <svg style> is
// "--x-color: var(--secondary-icon)"; once liked it becomes
// "--x-color: var(--accent)" (an ancestor div also gets a
// "color: var(--reaction-like, ...)" inline style). Combined with the
// aria-label check above, so either signal is enough to catch it.
function isAlreadyLiked(commentEl) {
  const likeBtn = getCommentLikeButton(commentEl);
  if (!likeBtn) return false;
  const label = (likeBtn.getAttribute("aria-label") || "").toLowerCase();
  if (label.includes("remove") || label.includes("unlike") || label === "liked") return true;
  const svg = likeBtn.querySelector("svg[style]");
  if (svg && /--x-color:\s*var\(--accent\)/i.test(svg.getAttribute("style") || "")) return true;
  const wrapper = likeBtn.querySelector('[style*="reaction-like"]');
  if (wrapper) return true;
  return false;
}

// Verified: a reply posted by the Page shows an "Author" badge
// (aria-label="View information about identity badges" wrapping a span
// with the text "Author") right next to that reply. This one DELIBERATELY
// looks inside nested reply articles (that's the whole point — checking
// whether the Page has already replied within them), unlike the helpers
// above.
function isAlreadyRepliedByPage(commentEl) {
  const replies = commentEl.querySelectorAll('[role="article"][aria-label^="Reply by"]');
  for (const reply of replies) {
    const badge = reply.querySelector('[aria-label="View information about identity badges"]');
    if (badge && /\bauthor\b/i.test(badge.textContent || "")) return true;
  }
  return false;
}

async function openReplyBox(commentEl) {
  const before = new Set(document.querySelectorAll('[contenteditable="true"][role="textbox"]'));

  const replyBtn = getCommentReplyButton(commentEl);
  if (!replyBtn) return null;
  click(replyBtn);
  await sleep(700);

  const after = Array.from(document.querySelectorAll('[contenteditable="true"][role="textbox"]'));
  let box = after.find((el) => !before.has(el) && el.offsetParent !== null);

  if (!box) {
    box = queryOwn(commentEl, '[contenteditable="true"][role="textbox"]');
  }
  if (!box) {
    box = document.querySelector('[contenteditable="true"][aria-placeholder^="Write a reply"]');
  }
  return box;
}

// Verified against real exported HTML: a comment WITH text has its message
// inside <span dir="auto" lang="..."> ... <div dir="auto" style="text-align:
// start;">TEXT</div> ... </span>. A comment that's ONLY an image, GIF, or
// sticker (no typed text at all) has NO such span anywhere in it — the
// avatar/name/timestamp/"by author" bits are all still dir="auto" nodes,
// which is why the old positional "skip the first dir=auto node" approach
// could wrongly pick up "3w by author" as if it were comment text. This
// selector targets the actual message node specifically, and queryOwn()
// makes sure we never grab a NESTED REPLY's message text instead of the
// comment's own (which would otherwise happen for a sticker/image-only
// comment that has a text-bearing reply underneath it) — so it correctly
// returns "" for attachment-only comments instead of stray metadata text
// OR a reply's unrelated text. Nested "See more" / "See translation"
// buttons are stripped before reading textContent so truncated long
// comments don't get that text mixed in.
// Verified against real exported HTML (v13 fix): a multi-line comment
// doesn't put all its text in one node — EACH LINE is its own sibling
// <div dir="auto" style="text-align: start;">...</div> inside the same
// container. The old version only ever read the FIRST such div via
// queryOwn() (which returns on first match), so anything after the first
// line of a multi-line comment was silently dropped. This now collects
// every sibling line-div in that same container and joins them with line
// breaks, so multi-line comments come through in full.
function getCommentText(commentEl) {
  const firstLine = queryOwn(commentEl, 'span[lang] div[dir="auto"][style*="text-align"]');
  if (firstLine) {
    const container = firstLine.parentElement;
    const lineNodes = container
      ? Array.from(container.children).filter(
          (el) => el.tagName === "DIV" && el.getAttribute("dir") === "auto" && (el.getAttribute("style") || "").includes("text-align")
        )
      : [];
    const nodesToRead = lineNodes.length ? lineNodes : [firstLine];
    const lines = nodesToRead.map((node) => {
      const clone = node.cloneNode(true);
      clone.querySelectorAll('[role="button"]').forEach((btn) => btn.remove());
      return (clone.textContent || "").trim();
    });
    const joined = lines.filter(Boolean).join("\n");
    if (joined) return joined;
  }

  // v14.2 defensive fallback: a small number of comments have been
  // observed getting a default reply despite visibly having real text —
  // the most likely explanation is a comment structure where the primary
  // selector's assumption (a text-align style on the line div) doesn't
  // hold. Rather than giving up, fall back to reading the comment's own
  // span[lang] wrapper directly — this is less precise about multi-line
  // formatting than the primary path, but far better than silently
  // treating a real comment as empty.
  const span = queryOwn(commentEl, "span[lang]");
  if (span) {
    const clone = span.cloneNode(true);
    clone.querySelectorAll('[role="button"]').forEach((btn) => btn.remove());
    const text = (clone.textContent || "").trim();
    if (text) return text;
  }

  return "";
}

// Verified against real exported HTML (v13): a long comment is truncated
// with a "See more" button, and Facebook only puts the FULL text into the
// DOM once that button is actually clicked — reading the text before that
// (even with the button stripped out) only ever gets the truncated
// "...जय…" version. queryOwnAll (not a plain querySelectorAll) makes sure
// this only ever clicks the COMMENT's own "See more", never one belonging
// to a nested reply underneath it. Call this before getCommentText()
// whenever the full text actually matters (routing to AI, keyword
// matching) — not needed for the quick Health Check sample.
async function expandCommentTextIfTruncated(commentEl) {
  const btn = queryOwnAll(commentEl, 'div[role="button"]').find((el) => el.textContent.trim() === "See more");
  if (!btn) return false;
  click(btn);
  await sleep(400);
  return true;
}

// Verified against real exported HTML: every comment article carries
// aria-label="Comment by NAME X weeks/days/hours ago" — far more reliable
// than digging through nested profile-link spans. Returns just the first
// name (for a natural "Thanks Raj!" instead of a full/awkward handle).
function getCommenterName(commentEl) {
  const label = commentEl.getAttribute("aria-label") || "";
  const m = label.match(/^Comment by (.+?)\s+\d+\s/);
  if (!m) return "";
  return m[1].trim().split(/\s+/)[0] || "";
}

// ---------------------------------------------------------------------------
// Health check (v12.3) — read-only sanity check of every core selector this
// extension depends on, run on demand from the side panel before a live
// run. Doesn't click, type, or change anything on the page — just reports
// what it can and can't currently find, so a Facebook layout change shows
// up as a clear warning instead of a silent mid-run failure.
// ---------------------------------------------------------------------------
function runHealthCheck() {
  const checks = [];

  const commentEls = Array.from(document.querySelectorAll('[role="article"][aria-label^="Comment by"]'));
  checks.push({
    name: "Comments detected on this page",
    ok: commentEls.length > 0,
    detail: commentEls.length > 0 ? `${commentEls.length} comment(s) found` : "No comments found — make sure a Reel/post with visible comments is open",
  });

  let likeOk = false;
  let replyOk = false;
  let nameOk = false;
  let sampleText = null;
  if (commentEls.length > 0) {
    const sample = commentEls[0];
    likeOk = !!getCommentLikeButton(sample);
    replyOk = !!getCommentReplyButton(sample);
    nameOk = !!getCommenterName(sample);
    sampleText = getCommentText(sample); // "" is valid (e.g. a sticker-only first comment), not a failure on its own
  }
  checks.push({
    name: "Like button detectable",
    ok: commentEls.length === 0 || likeOk,
    detail: commentEls.length === 0 ? "skipped — no comment to test" : likeOk ? "found on the first comment" : "not found — Facebook's markup may have changed",
  });
  checks.push({
    name: "Reply button detectable",
    ok: commentEls.length === 0 || replyOk,
    detail: commentEls.length === 0 ? "skipped — no comment to test" : replyOk ? "found on the first comment" : "not found — Facebook's markup may have changed",
  });
  checks.push({
    name: "Commenter name detectable",
    ok: commentEls.length === 0 || nameOk,
    detail: commentEls.length === 0 ? "skipped — no comment to test" : nameOk ? "found on the first comment" : "not found — name personalization won't work until this is fixed",
  });
  checks.push({
    name: "Comment text extraction",
    ok: true, // extraction running without throwing is the actual test; an empty result can be legitimate (image/GIF/sticker-only comment)
    detail:
      commentEls.length === 0
        ? "skipped — no comment to test"
        : sampleText
        ? `sample: "${sampleText.slice(0, 70)}"`
        : "empty on the first comment — normal if it's an image/GIF/sticker, worth a second look otherwise",
  });

  const captionText = getCaptionText();
  checks.push({
    name: "Reel/post caption",
    ok: !!captionText,
    detail: captionText ? `found (${captionText.length} characters)` : "not found — AI link/source answers won't have caption context to work from, and DM-fallback will trigger more often",
  });

  const filterBtn = Array.from(document.querySelectorAll('div[role="button"], span')).find(
    (el) => ALL_FILTER_LABEL_TEXTS.some((label) => el.textContent.trim() === label) && el.offsetParent !== null
  );
  checks.push({
    name: "Comment filter dropdown (Most relevant / All comments / Newest)",
    ok: !!filterBtn,
    detail: filterBtn ? `found ("${filterBtn.textContent.trim()}")` : "not found — the filter setting will be skipped, comments will just load in whatever order Facebook shows them",
  });

  return { checks, commentCount: commentEls.length, url: location.href };
}

function pickReply(commentText, settings) {
  const lower = commentText.toLowerCase();
  for (const rule of settings.rules || []) {
    if (rule.keywords.some((kw) => kw && lower.includes(kw))) {
      return rule.reply;
    }
  }
  const replies = settings.defaultReplies && settings.defaultReplies.length ? settings.defaultReplies : [""];
  return replies[Math.floor(Math.random() * replies.length)];
}

// ---------------------------------------------------------------------------
// AI-generated replies (v9, routing revised in v12)
// ---------------------------------------------------------------------------
// Priority order: keyword rules always win first (skip AI entirely for
// those — saves tokens); comments with NO readable text at all — i.e. pure
// image/GIF/sticker comments, since getCommentText() returns "" for these —
// also skip AI and get a normal random-pool reply, because the AI can't see
// attachments. Everything else, INCLUDING emoji-only text, is queued and
// sent to the AI in batches (default 30 comments per request, one caption +
// numbered comments with commenter names), with the AI's JSON response
// mapped back to each comment by its serial number.

function matchesKeywordRule(text, settings) {
  const lower = (text || "").toLowerCase();
  for (const rule of settings.rules || []) {
    if (rule.keywords.some((kw) => kw && lower.includes(kw))) {
      return rule.reply;
    }
  }
  return null;
}

// Decides whether a comment should be handled immediately (skip condition /
// like-only / keyword match / no readable text) or routed into the AI batch
// queue. Mirrors handleComment's own skip-condition + action-type checks so
// this never queues something handleComment would itself have skipped.
async function routeCommentForAI(commentEl, settings) {
  const alreadyLiked = isAlreadyLiked(commentEl);
  const alreadyReplied = isAlreadyRepliedByPage(commentEl);

  let topSkip;
  switch (settings.skipCondition) {
    case "already_liked":
      topSkip = alreadyLiked;
      break;
    case "already_replied":
      topSkip = alreadyReplied;
      break;
    case "none":
      topSkip = false;
      break;
    case "either":
    default:
      topSkip = alreadyLiked || alreadyReplied;
      break;
  }
  if (topSkip) return { immediate: true, reply: null };

  const wantReply = settings.actionType === "reply_only" || settings.actionType === "like_and_reply";
  const doReply = wantReply && !alreadyReplied;
  if (!doReply) return { immediate: true, reply: null }; // like-only, or nothing left to do here

  await expandCommentTextIfTruncated(commentEl);
  const text = getCommentText(commentEl);

  const keywordReply = matchesKeywordRule(text, settings);
  if (keywordReply) return { immediate: true, reply: keywordReply };

  // No readable text at all (image/GIF/sticker-only comment) — the AI has
  // nothing to read, so fall back to the default reply pool immediately.
  // Emoji-only text comments fall through to the AI below as of v12.
  if (!text) {
    // v14.2 diagnostic: only logs when the comment element actually has
    // SOME raw text in the DOM — a genuine image/GIF-only comment has
    // none, so this stays silent for the expected case. If real text is
    // present but both getCommentText() selectors still missed it, this
    // snippet is exactly the evidence needed to fix the locator properly
    // next time this rare case comes up.
    const rawSnippet = (commentEl.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (rawSnippet) {
      report(`No text extracted for a comment that appears to have content — used the default reply pool. Raw snippet for diagnosis: "${rawSnippet}"`);
    }
    return { immediate: true, reply: pickReply(text, settings) };
  }

  return { immediate: false, text, name: getCommenterName(commentEl) };
}

function toneGuidance(tone) {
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

// v13: Length/Emoji default to "" (not set — no <select> option chosen)
// so a fresh Advanced settings panel adds nothing about them to the
// prompt at all until the person actually picks a value.
function lengthGuidance(length) {
  switch (length) {
    case "short":
      return "Length: very short - under 40 characters (roughly 5-7 words).";
    case "medium":
      return "Length: concise - roughly 40-100 characters (about one sentence).";
    case "long":
      return "Length: fuller replies are fine - roughly 100-200 characters (about 2-3 sentences).";
    default:
      return "";
  }
}

function emojiGuidance(usage) {
  switch (usage) {
    case "off":
      return "Emoji: do not use any emoji.";
    case "minimal":
      return "Emoji: use at most one emoji, and only when it clearly fits - otherwise none.";
    case "expressive":
      return "Emoji: use emoji naturally and expressively where they fit.";
    default:
      return "";
  }
}

// Builds the full instruction set sent as the system prompt, assembled from
// every Reply Type option in the AI settings modal. This is only used as a
// FALLBACK if settings.aiSystemPromptOverride isn't set (see getAIReplies
// below) — normally the side panel generates and saves the exact prompt
// text itself so the user can view/edit it before it's used.
//
// v13: signature phrase is NOT part of this prompt at all anymore — it
// moved out of AI settings entirely and is appended locally to whatever
// reply text comes back, in handleComment(), with no connection to the AI
// request/response. Advanced-settings fields (length, emoji, name
// personalization, anti-repetition, sentiment-skip, custom instructions)
// are also each only mentioned here if the person actually set them —
// nothing is assumed/defaulted for an untouched Advanced settings panel.
function buildAiSystemPrompt(settings) {
  const linkQueryMode = settings.linkQueryMode || "ai";
  const linkReply = (settings.linkQueryFixedText || "Thanks for asking! Please DM us for details.").trim();
  const customInstructions = (settings.replyCustomInstructions || "").trim();

  const lines = [
    "You are replying to comments on a Facebook company page's Reel/post, on behalf of the page.",
    toneGuidance(settings.replyTone),
    settings.replyLanguageMode === "english"
      ? "Language: always reply in English, no matter what language the comment is in."
      : "Language: reply in the same language the comment is written in (e.g. a Hindi comment gets a Hindi reply, Hinglish gets Hinglish, English gets English).",
    "Do not repeat the comment text back verbatim in your reply.",
  ];

  const lengthLine = lengthGuidance(settings.replyLength);
  if (lengthLine) lines.push(lengthLine);
  const emojiLine = emojiGuidance(settings.replyEmojiUsage);
  if (emojiLine) lines.push(emojiLine);

  if (settings.replyNamePersonalization) {
    lines.push("Each comment below may be given with the commenter's first name in brackets. Where it reads naturally, use their name in the reply (e.g. \"Thanks, Raj!\"). Never invent a name if none is given.");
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
    // v14.1 fix: previously this final line always mentioned "negative_skip"
    // as an option regardless of the setting above, even though the actual
    // instruction to use it was conditional — the model could still see it
    // as a valid, described choice and apply it on its own judgment. Now
    // the wording itself only ever offers "normal"/"dm_fallback" when this
    // is off, and explicitly says to reply normally even to a negative
    // comment (matching the schema, which also excludes "negative_skip"
    // from the allowed values entirely in this case).
    lines.push(
      'Reply normally to every comment, including negative or critical ones — write a calm, professional reply rather than skipping it. For every reply, set "flag" to exactly one of: "normal" (the default, ordinary reply) or "dm_fallback" (used only when you asked them to DM because you could not answer confidently).'
    );
  }

  lines.push("Return ONLY valid JSON matching the given schema - no extra text, no explanation.");

  return lines.join("\n");
}

function buildAiUserPrompt(captionText, queueItems) {
  const captionLine = captionText && captionText.trim() ? captionText.trim() : "No caption available.";
  const numbered = queueItems
    .map((q, i) => {
      const namePart = q.name ? `[Commenter: ${q.name}] ` : "";
      return `${i + 1}. ${namePart}${q.text}`;
    })
    .join("\n");
  return `Reel caption: ${captionLine}\n\nComments:\n${numbered}\n\nReply to every numbered comment above. Return a JSON object with a "replies" array, where each item has "id" (the comment number), "reply" (your reply text), and "flag" (see system instructions).`;
}

// Sends one batch to the background service worker (which does the actual
// fetch — see background.js for why it isn't done here in the page context).
// Resolves to { [id]: reply } on success, or null on any failure — the
// caller (flushAIQueue) decides what to do next based on settings.aiOnFailure.
// queueItems: [{ text, name }] — resolves to { [id]: { reply, flag } } on
// success, or null on any failure.
function getAIReplies(captionText, queueItems, settings) {
  const payload = {
    provider: settings.aiProvider,
    apiKey: settings.aiApiKey,
    model: (settings.aiModel || "").trim(),
    baseUrl: (settings.aiBaseUrl || "").trim(),
    // The side panel's "Reply Type" Save button generates and stores the
    // exact prompt text (editable by the user) in aiSystemPromptOverride —
    // use that so a live run matches what was previewed/edited. Falls back
    // to generating it fresh here only if it was never saved (e.g. very
    // old settings from before this existed).
    systemPrompt: (settings.aiSystemPromptOverride || "").trim() || buildAiSystemPrompt(settings),
    userPrompt: buildAiUserPrompt(captionText, queueItems),
    // v14.1: this is what actually makes the "Skip negative/complaint
    // comments" checkbox reliable — background.js excludes "negative_skip"
    // from the schema's flag enum entirely when this is false, so the AI
    // can't return it no matter what it decides, regardless of any
    // prompt-wording nuance (including a stale/manually-edited saved
    // prompt above that might still mention it).
    allowNegativeSkip: !!settings.replySentimentSkip,
  };
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "AI_REQUEST", payload }, (res) => {
      if (chrome.runtime.lastError) {
        report(`AI request failed: ${chrome.runtime.lastError.message}`);
        resolve(null);
        return;
      }
      if (!res || !res.ok) {
        report(`AI request failed: ${(res && res.error) || "unknown error"}`);
        resolve(null);
        return;
      }
      resolve(res.replies);
    });
  });
}

// Sends the queued batch to the AI, then actions each comment in order with
// the matching reply (falling back to the random pool for any comment the
// AI didn't return a reply for, or for the whole batch if the request
// failed and "Use the default reply pool instead" is selected). Returns how
// many of these were actually actioned (liked/replied), for logging.
//
// onActioned(), if given, is called synchronously right after each
// successful action — BEFORE moving to the next comment in this same
// batch. This matters because limitReachedFn() (per-reel / total action
// limit) reads a counter that lives in the caller (processCurrentReel):
// without this live callback, that counter would only update once this
// entire flush finishes, so limitReachedFn() couldn't see progress made
// earlier in the SAME flush — meaning a single AI batch (aiBatchSize, e.g.
// 30) could blow straight through a small per-reel action limit before the
// limit was ever actually checked against up-to-date numbers.
async function flushAIQueue(queue, settings, captionText, minSec, maxSec, limitReachedFn, onActioned) {
  if (queue.length === 0) return 0;
  report(`Sending ${queue.length} comment(s) to AI for replies...`);

  const aiReplies = await getAIReplies(captionText, queue, settings);

  if (!aiReplies) {
    if (settings.aiOnFailure === "stop") {
      STOP_REQUESTED = true;
      report("⚠️ AI request failed, and 'Stop the automation' is selected for AI failures — stopping.");
      return 0;
    }
    report("AI request failed — using the default reply pool for this batch instead.");
  }

  let actioned = 0;
  for (let i = 0; i < queue.length; i++) {
    if (STOP_REQUESTED || SKIP_REEL_REQUESTED) break;
    await waitWhilePaused();
    if (STOP_REQUESTED || SKIP_REEL_REQUESTED || limitReachedFn()) break;

    const { commentEl, text, name } = queue[i];
    const id = i + 1;
    const entry = aiReplies ? aiReplies[id] : null;

    // Negative/complaint comment the AI flagged for manual review — post
    // nothing automated, just log it so the page owner can find it.
    if (entry && entry.flag === "negative_skip") {
      COUNTERS.processed++;
      COUNTERS.skipped++;
      report(`⚠️ Negative/complaint comment${name ? ` from ${name}` : ""} — skipped for manual review: "${(text || "").slice(0, 80)}"`);
      continue;
    }

    let reply = entry ? entry.reply : null;
    if (!reply) {
      // v14.2: this is a genuinely different situation from "the whole AI
      // request failed" (logged above) — the request succeeded, but this
      // SPECIFIC comment's id came back missing, or with an empty reply,
      // from an otherwise-successful batch. Previously this fell back to
      // the default pool completely silently, which made it impossible to
      // tell apart from a comment that legitimately had no text at all.
      if (aiReplies) {
        report(
          `⚠️ AI didn't return a reply for this comment (id ${id}${entry ? ", empty reply" : ", missing from response"}) — using the default reply pool instead. Comment: "${(text || "").slice(0, 80)}"`
        );
      }
      reply = pickReply(text, settings);
    }

    COUNTERS.processed++;
    const result = await handleComment(commentEl, settings, reply);
    if (result.actioned) {
      actioned++;
      if (onActioned) onActioned();
      if (entry && entry.flag === "dm_fallback") {
        report(`❓ Couldn't answer confidently${name ? ` (${name})` : ""} → directed to DM. Comment: "${(text || "").slice(0, 100)}"`);
      }
      if (maxSec > 0 || minSec > 0) await sleep(randomDelayMs(minSec, maxSec));
    }
  }
  return actioned;
}

// ---------------------------------------------------------------------------
// Handle a single comment: skip condition -> action type -> safety guards
// (always avoid re-liking an already-liked comment / re-replying to an
// already-replied comment, regardless of the chosen skip condition) ->
// like/reply. Returns { actioned: boolean } — actioned is what the caller
// uses to decide whether to count toward the limit and apply the delay.
// ---------------------------------------------------------------------------

async function handleComment(commentEl, settings, aiReplyOverride) {
  const alreadyLiked = isAlreadyLiked(commentEl);
  const alreadyReplied = isAlreadyRepliedByPage(commentEl);

  let topSkip;
  switch (settings.skipCondition) {
    case "already_liked":
      topSkip = alreadyLiked;
      break;
    case "already_replied":
      topSkip = alreadyReplied;
      break;
    case "none":
      topSkip = false;
      break;
    case "either":
    default:
      topSkip = alreadyLiked || alreadyReplied;
      break;
  }

  if (topSkip) {
    COUNTERS.skipped++;
    report("Skipped (matches skip condition) — moving on instantly, no wait.");
    return { actioned: false };
  }

  const wantLike = settings.actionType === "like_only" || settings.actionType === "like_and_reply";
  const wantReply = settings.actionType === "reply_only" || settings.actionType === "like_and_reply";

  // Safety guards — always on, independent of the chosen skip condition:
  // never re-click an already-liked Like button (it would unlike it), and
  // never post a second reply on a comment the Page already replied to.
  const doLike = wantLike && !alreadyLiked;
  const doReply = wantReply && !alreadyReplied;

  if (!doLike && !doReply) {
    COUNTERS.skipped++;
    report("Nothing to do here (already liked/replied) — moving on instantly, no wait.");
    return { actioned: false };
  }

  if (doReply) await expandCommentTextIfTruncated(commentEl);
  const text = getCommentText(commentEl);
  const reply = doReply ? (aiReplyOverride !== undefined ? aiReplyOverride : pickReply(text, settings)) : null;

  // v13: signature is entirely local — never part of the AI request/response,
  // never mentioned to the AI at all. It's just appended here, after
  // whatever reply text was decided (AI, keyword rule, or default pool),
  // on its own new line, right before actually typing it into Facebook.
  const signature = (settings.replySignature || "").trim();
  const fullReplyText = doReply && reply && signature ? `${reply}\n${signature}` : reply;

  if (settings.dryRun) {
    const parts = [];
    if (doLike) parts.push("like");
    if (doReply) parts.push(`reply: "${(fullReplyText || "").slice(0, 40)}..."`);
    report(`[Dry run] Would ${parts.join(" + ")}`);
    COUNTERS.actioned++;
    return { actioned: true };
  }

  let likedNow = false;
  let repliedNow = false;

  if (doLike) {
    if (await guardAgainstBlock()) return { actioned: likedNow };
    const likeBtn = getCommentLikeButton(commentEl);
    if (likeBtn) {
      click(likeBtn);
      likedNow = true;
      await sleep(400);
    }
  }

  if (doReply) {
    if (await guardAgainstBlock()) return { actioned: likedNow };
    const editable = await openReplyBox(commentEl);
    if (editable) {
      await typeHumanLike(editable, fullReplyText);
      await sleep(300);

      if ((editable.textContent || "").trim().length === 0) {
        report("Reply box empty after typing, retrying...");
        await typeHumanLike(editable, fullReplyText);
        await sleep(500);
      }

      const form = editable.closest("form") || document;
      const submitBtn =
        form.querySelector('[aria-label="Post comment"]:not([aria-disabled="true"])') ||
        form.querySelector('[aria-label="Post comment"]');

      if (submitBtn) {
        const ready = await waitUntilEnabled(submitBtn);
        if (ready) {
          click(submitBtn);
          repliedNow = true;
          await sleep(500);
        } else {
          report("Post button stayed disabled — skipping submit for this comment.");
        }
      } else {
        editable.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        repliedNow = true;
      }
    } else {
      report("Could not find the reply text box after clicking Reply — skipping reply for this comment.");
    }
  }

  if (likedNow || repliedNow) {
    COUNTERS.actioned++;
    const parts = [];
    if (likedNow) parts.push("Liked");
    if (repliedNow) parts.push(`Replied: "${(fullReplyText || "").slice(0, 40)}..."`);
    report(parts.join(" + "));
    return { actioned: true };
  }

  COUNTERS.skipped++;
  report("Action attempted but nothing went through — counted as skipped.");
  return { actioned: false };
}

// ---------------------------------------------------------------------------
// Per-reel processing — interleaved batch loading (v8)
// ---------------------------------------------------------------------------
// Process whatever's currently loaded first. Only once every comment
// currently on screen has been handled (skipped or actioned) — and there's
// still budget left — do we load the next batch. This means action starts
// almost immediately even on reels with thousands of comments, and if the
// action limit is reached early, the remaining unseen comments are simply
// never loaded at all.

async function processCurrentReel(settings, minSec, maxSec, reelBudget) {
  COUNTERS.reels++;
  SKIP_REEL_REQUESTED = false; // defensive: never let a skip leak forward into a new reel
  if (await guardAgainstBlock()) return 0;

  // v14 fix: this used to check for comments FIRST and only apply the
  // filter afterward. But Facebook only shows the comment-filter control
  // at all when there's at least one comment on the reel — so checking
  // for comments before the filter is backwards: on a reel where nothing
  // is visible under Facebook's own default sort, the filter (which would
  // have revealed those comments) never got applied, and the reel was
  // wrongly skipped as "no comments". Filter first, exactly like a human
  // would naturally do, then confirm comments are actually there.
  // v14.4: don't conclude "no comments" from the filter check alone —
  // always check for comments directly too, and only skip the reel when
  // BOTH signals agree there's nothing here. This catches the case where
  // the filter control genuinely wasn't found/applied (a locator gap, a
  // slow render, an unusual layout) but comments are actually present —
  // previously that reel would have been skipped without ever looking.
  const filterResult = await selectCommentFilter(settings.filterType);
  const commentsAppeared = await waitForCommentsToAppear();

  if (!filterResult.found && !commentsAppeared) {
    report(`Reel #${COUNTERS.reels}: no comment filter option found and no comments detected — this reel most likely has none. Moving on.`);
    return 0;
  }
  if (!commentsAppeared) {
    report(`Reel #${COUNTERS.reels}: filter was found and applied, but no comments appeared after waiting — moving on.`);
    return 0;
  }
  if (!filterResult.found) {
    report(`Reel #${COUNTERS.reels}: comment filter option wasn't found, but comments are present — continuing without changing the filter.`);
  }

  const aiEnabled = !!settings.aiEnabled && settings.actionType !== "like_only";
  let captionText = "";
  if (aiEnabled) {
    const expanded = await expandCaptionIfTruncated();
    if (expanded) report("Expanded the truncated caption ('See more').");
    captionText = getCaptionText();
  }
  const aiBatchSize = Math.max(1, parseInt(settings.aiBatchSize, 10) || 30);
  let aiQueue = []; // { commentEl, text } — persists across "load more" cycles until full

  let actionedThisReel = 0;
  COUNTERS.actionedThisReel = 0;
  let batchNum = 0;
  const limitReached = () =>
    actionedThisReel >= reelBudget ||
    (settings.actionLimitMode === "total" && settings.actionLimitValue !== "all" && COUNTERS.actioned >= settings.actionLimitValue);
  // Passed into flushAIQueue as onActioned — updates the counters the
  // moment each comment in an AI batch is actually actioned, instead of
  // only after the whole batch finishes. Without this, limitReached() saw
  // stale numbers for as long as a flush was in progress, letting a single
  // AI batch (aiBatchSize, e.g. 30) blow straight through a small per-reel
  // action limit before it was ever actually checked.
  const bumpActionedThisReel = () => {
    actionedThisReel++;
    COUNTERS.actionedThisReel = actionedThisReel;
  };

  while (true) {
    if (STOP_REQUESTED || SKIP_REEL_REQUESTED) break;
    await waitWhilePaused();
    if (STOP_REQUESTED || SKIP_REEL_REQUESTED) break;

    const batch = getUnprocessedComments();
    if (batch.length > 0) {
      batchNum++;
      report(`Reel #${COUNTERS.reels}: processing batch ${batchNum} (${batch.length} comment(s) already loaded)...`);
    }

    for (const commentEl of batch) {
      if (STOP_REQUESTED || SKIP_REEL_REQUESTED) break;
      await waitWhilePaused();
      if (STOP_REQUESTED || SKIP_REEL_REQUESTED || limitReached()) break;

      markCommentProcessed(commentEl);

      if (!aiEnabled) {
        COUNTERS.processed++;
        const result = await handleComment(commentEl, settings);
        if (result.actioned) {
          bumpActionedThisReel();
          if (maxSec > 0 || minSec > 0) await sleep(randomDelayMs(minSec, maxSec));
        }
        continue; // skipped comments fall through instantly, same as before
      }

      // AI mode: keyword-match / skip-condition / emoji-only comments are
      // handled immediately (never sent to the AI, saves tokens); genuine
      // text comments are queued and only sent once the batch is full.
      const routed = await routeCommentForAI(commentEl, settings);
      if (routed.immediate) {
        COUNTERS.processed++;
        const result = await handleComment(commentEl, settings, routed.reply);
        if (result.actioned) {
          bumpActionedThisReel();
          if (maxSec > 0 || minSec > 0) await sleep(randomDelayMs(minSec, maxSec));
        }
      } else {
        aiQueue.push({ commentEl, text: routed.text, name: routed.name });
        if (aiQueue.length >= aiBatchSize) {
          await flushAIQueue(aiQueue, settings, captionText, minSec, maxSec, limitReached, bumpActionedThisReel);
          aiQueue = [];
          if (STOP_REQUESTED || SKIP_REEL_REQUESTED || limitReached()) break;
        }
      }
    }

    if (STOP_REQUESTED || SKIP_REEL_REQUESTED || limitReached()) break;

    // Everything currently loaded is handled and there's still budget —
    // load exactly one more batch before continuing.
    const gotMore = await loadNextCommentBatch();
    if (!gotMore) {
      // Nothing left to load anywhere in this reel — per your instruction,
      // send whatever's left in the AI queue as a final smaller batch
      // rather than leaving those comments unreplied. Skipped if the user
      // asked to skip this reel — that queue is exactly what they wanted
      // to abandon.
      if (aiEnabled && aiQueue.length > 0 && !limitReached() && !SKIP_REEL_REQUESTED) {
        await flushAIQueue(aiQueue, settings, captionText, minSec, maxSec, limitReached, bumpActionedThisReel);
        aiQueue = [];
      }
      break;
    }

    report(`Loaded next batch (${countLoadedComments()} comment(s) total so far)...`);
    await waitWhilePaused();
    if (STOP_REQUESTED || SKIP_REEL_REQUESTED) break;
    await sleep(randomDelayMs(2, 3)); // small pause between batches, per your spec
  }

  if (SKIP_REEL_REQUESTED) {
    SKIP_REEL_REQUESTED = false;
    report(`Reel #${COUNTERS.reels}: skipped by user — moving to the next reel.`);
  }

  return actionedThisReel;
}

// ---------------------------------------------------------------------------
// Main loop — walks through the requested number of reels
// ---------------------------------------------------------------------------

function computeMaxReels(settings) {
  return settings.reelScope === "current"
    ? 1
    : settings.reelScope === "all"
    ? Infinity
    : settings.reelScope === "custom"
    ? settings.reelScopeCustomValue || 1
    : parseInt(settings.reelScope, 10);
}

async function runAutomation(settings) {
  const [minSec, maxSec] = delayRangeForProfile(settings);
  const maxReels = computeMaxReels(settings);

  while (COUNTERS.reels < maxReels) {
    if (STOP_REQUESTED) return done(stopReason());
    await waitWhilePaused();
    if (STOP_REQUESTED) return done(stopReason());

    if (settings.actionLimitMode === "total" && settings.actionLimitValue !== "all" && COUNTERS.actioned >= settings.actionLimitValue) {
      return done("total action limit reached");
    }

    const reelBudget =
      settings.actionLimitMode === "per_reel"
        ? settings.actionLimitValue === "all"
          ? Infinity
          : settings.actionLimitValue
        : settings.actionLimitValue === "all"
        ? Infinity
        : settings.actionLimitValue - COUNTERS.actioned;

    await processCurrentReel(settings, minSec, maxSec, reelBudget);
    if (STOP_REQUESTED) return done(stopReason());

    if (COUNTERS.reels >= maxReels) break;

    const moved = await goToNextReel();
    if (!moved) return done("no more reels found");
    if (STOP_REQUESTED) return done(stopReason());
    // Defensive: processed-comment marks live on the DOM elements themselves
    // and are expected to naturally disappear once Facebook swaps in the
    // next reel's comment nodes. Clearing explicitly here too means a run
    // can't accidentally skip a new reel's comments even in the unlikely
    // case Facebook ever reuses/recycles old comment DOM nodes instead of
    // replacing them outright.
    clearProcessedCommentCache();
  }

  done("reel scope completed");
}
