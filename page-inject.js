// ContextPulse — Page-world fetch interceptor
// Runs in the MAIN world (document_start) so it wraps window.fetch before
// ChatGPT's own scripts execute. Captured data is sent to the isolated
// content script via a CustomEvent on window — nothing is sent externally.

(function () {
  "use strict";

  // Classify a request precisely so we never accidentally match the
  // /conversations (plural) list endpoint or sub-resources like /suggestions.
  //   "full"  → GET /backend(-anon)-api/conversation/{uuid}
  //   "delta" → POST /backend(-anon)-api/conversation
  //   null    → ignore
  function classifyRequest(url, method) {
    const path = url.split("?")[0]; // strip query string before matching
    const m    = method.toUpperCase();

    // Full conversation load — UUID must immediately follow /conversation/
    // The trailing $ ensures no sub-path (/title, /suggestions, etc.) follows.
    if (m === "GET" &&
        /\/backend(?:-anon)?-api\/conversation\/[0-9a-f-]{36}$/.test(path)) {
      return "full";
    }

    // New message stream — path ends exactly at /conversation (no ID, no sub-path)
    if (m === "POST" &&
        /\/backend(?:-anon)?-api\/conversation$/.test(path)) {
      return "delta";
    }

    return null;
  }

  function emit(type, detail) {
    window.dispatchEvent(
      new CustomEvent("__cp_api_event", { detail: { type, ...detail } })
    );
  }

  // ── Full conversation load ────────────────────────────────────────────────
  // ChatGPT's GET /backend-api/conversation/{id} returns the full message tree.
  // We walk the active branch (current_node → parent → … → root) so we only
  // count messages in the current thread, not edited/deleted branches.

  function extractActiveBranch(data) {
    const mapping = data?.mapping ?? {};
    let nodeId    = data?.current_node;
    const texts   = [];
    let msgCount  = 0;

    while (nodeId && mapping[nodeId]) {
      const node = mapping[nodeId];
      const msg  = node?.message;

      if (msg) {
        const role = msg.author?.role;
        // Skip system prompts and tool results — they're not user/assistant turns
        if (role && role !== "system" && role !== "tool") {
          const parts = msg.content?.parts;
          if (Array.isArray(parts)) {
            const text = parts.filter(p => typeof p === "string").join("");
            if (text.trim()) {
              texts.unshift(text); // walking backwards → unshift to preserve order
              msgCount++;
            }
          }
        }
      }

      nodeId = node?.parent;
    }

    return {
      text:         texts.join("\n"),
      messageCount: msgCount,
      convId:       data?.conversation_id ?? null,
    };
  }

  // ── Streaming response (new message) ─────────────────────────────────────
  // New messages are streamed as Server-Sent Events. Each SSE chunk contains
  // the *accumulated* assistant text so far (not deltas), so the final chunk
  // holds the complete response — we only need to keep the last value.

  async function readSSE(response) {
    if (!response.body) return { assistantText: "", convId: null };

    const reader  = response.body.getReader();
    const decoder = new TextDecoder();
    let lastText  = "";
    let convId    = null;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        for (const line of chunk.split("\n")) {
          if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
          try {
            const parsed = JSON.parse(line.slice(6));
            if (!convId) convId = parsed?.conversation_id ?? null;
            const parts = parsed?.message?.content?.parts;
            if (Array.isArray(parts)) {
              const t = parts.filter(p => typeof p === "string").join("");
              if (t) lastText = t;
            }
          } catch { /* malformed SSE line — skip */ }
        }
      }
    } catch { /* stream aborted or tab closed */ }

    return { assistantText: lastText, convId };
  }

  // ── Fetch wrapper ─────────────────────────────────────────────────────────

  const _fetch = window.fetch;

  window.fetch = async function (input, init) {
    const url    = (typeof input === "string" ? input : input?.url) ?? "";
    const method = (init?.method ?? "GET").toUpperCase();

    // Always await the real fetch first — never delay the page's request
    const response = await _fetch.call(this, input, init);

    const kind = classifyRequest(url, method);
    if (!kind) return response;

    if (kind === "full") {
      // Full conversation load — clone and parse without touching original stream
      response.clone().json()
        .then(data => {
          const { text, messageCount, convId } = extractActiveBranch(data);
          emit("full", { text, messageCount, convId });
        })
        .catch(() => {}); // silently ignore parse errors (non-JSON responses)

    } else if (kind === "delta") {
      // New message sent — capture user text from request body
      let userText = "";
      try {
        const raw   = init?.body;
        const body  = typeof raw === "string" ? JSON.parse(raw) : null;
        const parts = body?.messages?.[0]?.content?.parts;
        if (Array.isArray(parts)) {
          userText = parts.filter(p => typeof p === "string").join("");
        }
      } catch {}

      // Read the SSE stream from a clone — completes after GPT finishes responding
      readSSE(response.clone())
        .then(({ assistantText, convId }) => {
          emit("delta", { userText, assistantText, convId });
        })
        .catch(() => {});
    }

    return response; // always return the unmodified original
  };
})();
