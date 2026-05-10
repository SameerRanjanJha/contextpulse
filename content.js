// ContextPulse — Content Script
// Injects the Thread Health chip into chatgpt.com
// All processing is local. Nothing leaves your browser.

(function () {
  "use strict";

  const MODEL_REGISTRY = {
    "gpt-5.5":          { label: "GPT-5.5",          context: 128000 },
    "gpt-5.5-instant":  { label: "GPT-5.5 Instant",  context: 128000 },
    "gpt-5.5-thinking": { label: "GPT-5.5 Thinking", context: 196000 },
    "gpt-5.4":          { label: "GPT-5.4",          context: 272000 },
    "gpt-5.4-thinking": { label: "GPT-5.4 Thinking", context: 196000 },
    "gpt-5.2":          { label: "GPT-5.2",          context: 128000 },
    "gpt-5.2-thinking": { label: "GPT-5.2 Thinking", context: 196000 },
    "gpt-5":            { label: "GPT-5",            context: 128000 },
    "gpt-5-thinking":   { label: "GPT-5 Thinking",   context: 196000 },
    "gpt-4o":           { label: "GPT-4o",           context: 128000 },
    "gpt-4o-mini":      { label: "GPT-4o Mini",      context: 128000 },
    "gpt-4-turbo":      { label: "GPT-4 Turbo",      context: 128000 },
    "gpt-4":            { label: "GPT-4",            context: 32768  },
    "gpt-3.5-turbo":    { label: "GPT-3.5",          context: 16385  },
    "o3":               { label: "o3",               context: 200000 },
    "o3-mini":          { label: "o3-mini",          context: 200000 },
    "o4-mini":          { label: "o4-mini",          context: 200000 },
    "auto":             { label: "Auto",             context: 128000 },
    "unknown":          { label: "Unknown",          context: 128000 },
  };

  const SYSTEM_RESERVE     = 900;
  const CHARS_PER_TOKEN    = 4;
  const DEBOUNCE_MS        = 800;
  const UPDATE_INTERVAL_MS = 3000;
  const BODY_SCAN_LIMIT    = 5000;
  const VIRTUAL_SCROLL_THRESHOLD = 300;

  // ── API data cache ────────────────────────────────────────────────────────
  // Populated by page-inject.js via __cp_api_event CustomEvents.
  // The DOM fallback is used only until the first API event arrives.

  const cache = {
    convId:       null,
    tokenCount:   0,
    messageCount: 0,
    fromApi:      false, // true once page-inject.js has sent real data
  };

  let widgetEl  = null;
  let domRefs   = null;
  let isExpanded = false;
  let sessionStartTokens  = null;
  let messageCountAtStart = null;
  let debounceTimer = null;
  let observer  = null;

  // ── API event listener ────────────────────────────────────────────────────
  // page-inject.js (MAIN world) dispatches CustomEvents on window.
  // Content scripts share the same window object so can receive them.

  window.addEventListener("__cp_api_event", (e) => {
    const { type, text, messageCount, convId, userText, assistantText } = e.detail ?? {};

    if (type === "full") {
      // Complete conversation snapshot — replace cache entirely.
      // Guard: ignore empty responses (e.g. unexpected API format) so they
      // cannot wipe a valid count that was already cached.
      const tokenCount = estimateTokens(text);
      if (messageCount === 0 && tokenCount === 0) return;
      cache.convId       = convId ?? null;
      cache.tokenCount   = tokenCount;
      cache.messageCount = messageCount;
      cache.fromApi      = true;
      scheduleUpdate();

    } else if (type === "delta") {
      // One user+assistant exchange completed — add incremental tokens
      const added = estimateTokens(userText) + estimateTokens(assistantText);
      if (cache.fromApi) {
        cache.tokenCount   += added;
        cache.messageCount += 2;
      } else {
        // No prior full load (e.g. brand-new conversation) — seed from delta
        cache.tokenCount   = added;
        cache.messageCount = 2;
        cache.fromApi      = true;
      }
      if (convId) cache.convId = convId;
      scheduleUpdate();
    }
  });

  // ── Token estimation ──────────────────────────────────────────────────────

  function estimateTokens(text) {
    if (!text) return 0;
    return Math.ceil(text.replace(/\s+/g, " ").trim().length / CHARS_PER_TOKEN);
  }

  // ── Model detection ───────────────────────────────────────────────────────

  function detectModel() {
    const selectors = [
      '[data-testid="model-switcher-dropdown-button"]',
      'button[aria-haspopup="menu"] span',
      '[class*="model-switcher"] span',
      '[class*="ModelSwitcher"] span',
    ];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        const text = (el.textContent || "").trim();
        if (text.length > 0 && text.length < 80) {
          const matched = matchModelName(text);
          if (matched !== "unknown") return matched;
        }
      }
    }
    return matchModelFromBody((document.body?.innerText || "").slice(0, BODY_SCAN_LIMIT));
  }

  function matchModelName(text) {
    const t = text.toLowerCase();
    if (t.includes("5.5") && t.includes("think")) return "gpt-5.5-thinking";
    if (t.includes("5.5"))                          return "gpt-5.5";
    if (t.includes("5.4") && t.includes("think")) return "gpt-5.4-thinking";
    if (t.includes("5.4"))                          return "gpt-5.4";
    if (t.includes("5.2") && t.includes("think")) return "gpt-5.2-thinking";
    if (t.includes("5.2"))                          return "gpt-5.2";
    if (t.includes("gpt-5") && t.includes("think")) return "gpt-5-thinking";
    if (t.includes("gpt-5") || t.includes("gpt 5")) return "gpt-5";
    if (t.includes("o4-mini") || t.includes("o4 mini")) return "o4-mini";
    if (t.includes("o3-mini") || t.includes("o3 mini")) return "o3-mini";
    if (t.includes("o3"))                            return "o3";
    if (t.includes("4o mini") || t.includes("4o-mini")) return "gpt-4o-mini";
    if (t.includes("4o"))                            return "gpt-4o";
    if (t.includes("4 turbo") || t.includes("4-turbo")) return "gpt-4-turbo";
    if (t.includes("gpt-4") || t.includes("gpt 4")) return "gpt-4";
    if (t.includes("3.5"))                           return "gpt-3.5-turbo";
    return "unknown";
  }

  function matchModelFromBody(text) {
    const checks = [
      [/gpt-5\.5[\s-]thinking/i, "gpt-5.5-thinking"],
      [/gpt-5\.5/i,              "gpt-5.5"],
      [/gpt-5\.4[\s-]thinking/i, "gpt-5.4-thinking"],
      [/gpt-5\.4/i,              "gpt-5.4"],
      [/gpt-5\.2[\s-]thinking/i, "gpt-5.2-thinking"],
      [/gpt-5\.2/i,              "gpt-5.2"],
      [/gpt-5[\s-]thinking/i,    "gpt-5-thinking"],
      [/gpt-5/i,                 "gpt-5"],
      [/o4-mini/i,               "o4-mini"],
      [/o3-mini/i,               "o3-mini"],
      [/\bo3\b/i,                "o3"],
      [/4o[\s-]mini/i,           "gpt-4o-mini"],
      [/gpt-4o/i,                "gpt-4o"],
      [/gpt-4[\s-]turbo/i,       "gpt-4-turbo"],
      [/gpt-4/i,                 "gpt-4"],
      [/gpt-3\.5/i,              "gpt-3.5-turbo"],
    ];
    for (const [re, key] of checks) if (re.test(text)) return key;
    return "auto";
  }

  function getModelInfo(key) {
    return MODEL_REGISTRY[key] || MODEL_REGISTRY["unknown"];
  }

  // ── Conversation data ─────────────────────────────────────────────────────
  // Returns { tokenCount, messageCount, fromApi } — either from the API cache
  // (accurate, covers the full thread) or from DOM reading (fallback, only for
  // the brief window before the first API event arrives on page load).

  function findScrollContainer() {
    const main = document.querySelector("main");
    if (!main) return null;
    if (main.scrollHeight > main.clientHeight + 50) return main;
    for (const child of main.children) {
      if (child.scrollHeight > child.clientHeight + 50) return child;
      for (const grand of child.children) {
        if (grand.scrollHeight > grand.clientHeight + 50) {
          const oy = getComputedStyle(grand).overflowY;
          if (oy === "auto" || oy === "scroll") return grand;
        }
      }
    }
    return main;
  }

  function readFromDom() {
    const main = document.querySelector("main");
    if (!main) return { tokenCount: 0, messageCount: 0, isPartial: false };

    let texts = [];
    let messageCount = 0;

    const byRole = main.querySelectorAll("[data-message-author-role]");
    if (byRole.length > 0) {
      byRole.forEach(el => texts.push(el.innerText || el.textContent || ""));
      messageCount = byRole.length;
    } else {
      const articles = main.querySelectorAll("article");
      if (articles.length > 0) {
        articles.forEach(el => texts.push(el.innerText || el.textContent || ""));
        messageCount = articles.length;
      } else {
        texts.push(main.innerText || main.textContent || "");
      }
    }

    const visibleTokens = estimateTokens(texts.join("\n"));

    // Scroll-based extrapolation for virtual-scrolled long threads
    let tokenCount = visibleTokens;
    let isPartial  = false;
    const sc = findScrollContainer();
    if (sc) {
      const { scrollTop, scrollHeight, clientHeight } = sc;
      if (scrollTop > VIRTUAL_SCROLL_THRESHOLD && scrollHeight > clientHeight) {
        const renderedPx = scrollHeight - scrollTop;
        if (renderedPx > 0) {
          const scale = scrollHeight / renderedPx;
          if (scale > 1.2) {
            tokenCount = Math.round(visibleTokens * scale);
            isPartial  = true;
          }
        }
      }
    }

    return { tokenCount, messageCount, isPartial };
  }

  function getConversationData() {
    if (cache.fromApi) {
      return { tokenCount: cache.tokenCount, messageCount: cache.messageCount, fromApi: true, isPartial: false };
    }
    const { tokenCount, messageCount, isPartial } = readFromDom();
    return { tokenCount, messageCount, fromApi: false, isPartial };
  }

  // ── Health calculation ────────────────────────────────────────────────────

  function getHealth(ratio) {
    if (ratio < 0.65) return "healthy";
    if (ratio < 0.85) return "thinning";
    return "critical";
  }

  function getBurnRate(currentTokens, msgCount) {
    if (sessionStartTokens === null || messageCountAtStart === null) {
      sessionStartTokens  = currentTokens;
      messageCountAtStart = msgCount;
      return null;
    }
    const deltaTokens = currentTokens - sessionStartTokens;
    const deltaMsgs   = msgCount - messageCountAtStart;
    if (deltaMsgs < 2) return null;
    return Math.round(deltaTokens / deltaMsgs);
  }

  // ── Widget rendering ──────────────────────────────────────────────────────

  const STATUS_CONFIG = {
    healthy:  { dot: "#22c55e", label: "Healthy"  },
    thinning: { dot: "#f59e0b", label: "Thinning" },
    critical: { dot: "#ef4444", label: "Critical" },
  };

  const STATUS_NOTE = {
    healthy:  { text: "This thread has plenty of context left.",                                            cls: "cp-status-note cp-note-healthy"  },
    thinning: { text: "The model may be starting to lose early messages. Consider summarising key points.", cls: "cp-status-note cp-note-thinning" },
    critical: { text: "Context is nearly full. Start a new thread for best results.",                       cls: "cp-status-note cp-note-critical" },
  };

  function formatNumber(n) {
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  }

  function createWidget() {
    const el = document.createElement("div");
    el.id = "cp-widget";
    el.innerHTML = `
      <div id="cp-chip">
        <span id="cp-dot"></span>
        <span id="cp-label">ContextPulse</span>
        <span id="cp-chevron">▾</span>
      </div>
      <div id="cp-expanded" style="display:none">
        <div class="cp-row cp-model-row">
          <span class="cp-key">Model</span>
          <span class="cp-val" id="cp-model-name">—</span>
        </div>
        <div class="cp-divider"></div>
        <div class="cp-row">
          <span class="cp-key">Tokens used</span>
          <span class="cp-val" id="cp-tokens-used">—</span>
        </div>
        <div class="cp-row">
          <span class="cp-key">Context window</span>
          <span class="cp-val" id="cp-context-window">—</span>
        </div>
        <div class="cp-row">
          <span class="cp-key">Remaining</span>
          <span class="cp-val" id="cp-remaining">—</span>
        </div>
        <div class="cp-bar-track">
          <div class="cp-bar-fill" id="cp-bar-fill"></div>
        </div>
        <div class="cp-row">
          <span class="cp-key">Messages</span>
          <span class="cp-val" id="cp-msg-count">—</span>
        </div>
        <div class="cp-row" id="cp-burn-row" style="display:none">
          <span class="cp-key">Avg tokens/msg</span>
          <span class="cp-val" id="cp-burn-rate">—</span>
        </div>
        <div class="cp-row" id="cp-msgs-left-row" style="display:none">
          <span class="cp-key">~Msgs remaining</span>
          <span class="cp-val" id="cp-msgs-left">—</span>
        </div>
        <div class="cp-divider"></div>
        <div class="cp-partial-note" id="cp-partial-note" style="display:none">
          ⚠ Long thread — older messages not in DOM. Token count extrapolated from scroll position.
        </div>
        <div class="cp-status-note" id="cp-status-note"></div>
        <div class="cp-divider"></div>
        <div class="cp-footer-links">
          <a href="https://github.com/sameerranjanjha/contextpulse/issues/new" target="_blank" rel="noopener noreferrer">Something broken?</a>
          <span class="cp-sep">·</span>
          <span id="cp-donate-link" style="display:none">
            <a href="https://github.com/sponsors/sameerranjanjha" target="_blank" rel="noopener noreferrer">☕ Support on GitHub</a>
          </span>
        </div>
        <div class="cp-footer-privacy">🔒 All local. Analyses your chat thread — nothing leaves your browser.</div>
      </div>
    `;
    document.body.appendChild(el);

    domRefs = {
      dot:         el.querySelector("#cp-dot"),
      label:       el.querySelector("#cp-label"),
      chevron:     el.querySelector("#cp-chevron"),
      expanded:    el.querySelector("#cp-expanded"),
      modelName:   el.querySelector("#cp-model-name"),
      tokensUsed:  el.querySelector("#cp-tokens-used"),
      ctxWindow:   el.querySelector("#cp-context-window"),
      remaining:   el.querySelector("#cp-remaining"),
      barFill:     el.querySelector("#cp-bar-fill"),
      msgCount:    el.querySelector("#cp-msg-count"),
      burnRow:     el.querySelector("#cp-burn-row"),
      burnRate:    el.querySelector("#cp-burn-rate"),
      msgsLeftRow: el.querySelector("#cp-msgs-left-row"),
      msgsLeft:    el.querySelector("#cp-msgs-left"),
      partialNote: el.querySelector("#cp-partial-note"),
      statusNote:  el.querySelector("#cp-status-note"),
      donateLink:  el.querySelector("#cp-donate-link"),
    };

    el.querySelector("#cp-chip").addEventListener("click", toggleExpanded);
    makeDraggable(el);

    const savedRight  = sessionStorage.getItem("cp-right");
    const savedBottom = sessionStorage.getItem("cp-bottom");
    if (savedRight)  el.style.right  = savedRight;
    if (savedBottom) el.style.bottom = savedBottom;

    return el;
  }

  function toggleExpanded() {
    isExpanded = !isExpanded;
    domRefs.expanded.style.display = isExpanded ? "block" : "none";
    domRefs.chevron.textContent    = isExpanded ? "▴" : "▾";
  }

  function makeDraggable(el) {
    let isDragging = false, hasMoved = false;
    let startX, startY, startRight, startBottom;

    const chip = el.querySelector("#cp-chip");
    chip.addEventListener("mousedown", (e) => {
      if (e.target.tagName === "A") return;
      isDragging = true; hasMoved = false;
      startX = e.clientX; startY = e.clientY;
      const rect  = el.getBoundingClientRect();
      startRight  = window.innerWidth  - rect.right;
      startBottom = window.innerHeight - rect.bottom;
      e.preventDefault();
    });

    document.addEventListener("mousemove", (e) => {
      if (!isDragging) return;
      const dx = e.clientX - startX, dy = e.clientY - startY;
      if (!hasMoved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
      hasMoved = true;
      el.style.right  = Math.max(8, startRight  - dx) + "px";
      el.style.bottom = Math.max(8, startBottom - dy) + "px";
    });

    document.addEventListener("mouseup", () => {
      if (isDragging && hasMoved) {
        sessionStorage.setItem("cp-right",  el.style.right);
        sessionStorage.setItem("cp-bottom", el.style.bottom);
      }
      isDragging = false; hasMoved = false;
    });
  }

  function updateWidget(data) {
    const { tokenCount, modelInfo, health, ratio, messageCount, burnRate, msgsLeft, fromApi, isPartial } = data;
    const config = STATUS_CONFIG[health];
    const r = domRefs;

    r.dot.style.background = config.dot;
    r.label.textContent    = config.label;

    const effective = modelInfo.context - SYSTEM_RESERVE;
    const remaining = Math.max(0, effective - tokenCount);
    const pct       = Math.min(100, Math.round(ratio * 100));

    // Prefix with ~ only when using the DOM scroll-extrapolation fallback
    const prefix = (!fromApi && isPartial) ? "~" : "";

    r.modelName.textContent  = modelInfo.label;
    r.tokensUsed.textContent = prefix + formatNumber(tokenCount);
    r.ctxWindow.textContent  = formatNumber(effective) + " effective";
    r.remaining.textContent  = prefix + formatNumber(remaining) + " tokens";
    r.msgCount.textContent   = messageCount > 0
      ? messageCount + (fromApi ? " messages" : " visible")
      : "—";

    r.barFill.style.width      = pct + "%";
    r.barFill.style.background = config.dot;

    if (burnRate && burnRate > 0) {
      r.burnRow.style.display     = "flex";
      r.burnRate.textContent      = formatNumber(burnRate) + " tokens";
      r.msgsLeftRow.style.display = msgsLeft !== null ? "flex" : "none";
      if (msgsLeft !== null) r.msgsLeft.textContent = "~" + msgsLeft;
    }

    // Partial note only shown for scroll-extrapolated DOM fallback, not API data
    r.partialNote.style.display = (!fromApi && isPartial) ? "block" : "none";

    const note = STATUS_NOTE[health];
    r.statusNote.textContent = note.text;
    r.statusNote.className   = note.cls;

    r.donateLink.style.display = health === "critical" ? "inline" : "none";
  }

  // ── Main update loop ──────────────────────────────────────────────────────

  function runUpdate() {
    const { tokenCount, messageCount, fromApi, isPartial } = getConversationData();

    const modelKey  = detectModel();
    const modelInfo = getModelInfo(modelKey);
    const effective = modelInfo.context - SYSTEM_RESERVE;
    const ratio     = Math.min(1, tokenCount / effective);
    const health    = getHealth(ratio);
    const burnRate  = getBurnRate(tokenCount, messageCount);
    const msgsLeft  = burnRate && burnRate > 0
      ? Math.floor((effective - tokenCount) / burnRate)
      : null;

    if (!widgetEl) widgetEl = createWidget();

    updateWidget({ tokenCount, modelKey, modelInfo, health, ratio, messageCount, burnRate, msgsLeft, fromApi, isPartial });
  }

  function scheduleUpdate() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(runUpdate, DEBOUNCE_MS);
  }

  // ── DOM observation (drives updates while API data streams in) ────────────

  function startObserver() {
    if (observer) observer.disconnect();
    const target = document.querySelector("main") || document.body;
    observer = new MutationObserver(scheduleUpdate);
    observer.observe(target, { childList: true, subtree: true, characterData: false });
  }

  // ── SPA navigation ────────────────────────────────────────────────────────

  let lastUrl = location.href;

  function handleNavigation() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    // Clear API cache — new conversation needs fresh data
    cache.convId = null; cache.tokenCount = 0; cache.messageCount = 0; cache.fromApi = false;
    sessionStartTokens = null; messageCountAtStart = null;
    setTimeout(() => { startObserver(); runUpdate(); }, 800);
  }

  // ── Boot ──────────────────────────────────────────────────────────────────

  function init() {
    if (!document.querySelector("main")) { setTimeout(init, 500); return; }
    runUpdate();
    startObserver();
    setInterval(runUpdate, UPDATE_INTERVAL_MS);
    window.addEventListener("popstate", handleNavigation);
    setInterval(handleNavigation, 1000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    setTimeout(init, 500);
  }
})();
