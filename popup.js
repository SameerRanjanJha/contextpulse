// ContextPulse — Popup Script

const HEALTH_LABELS = {
  healthy:  "Healthy",
  thinning: "Thinning",
  critical: "Critical",
};

function formatK(n) {
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(n);
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  const url = tab?.url ?? "";
  const isOnChatGPT = url.includes("chatgpt.com") || url.includes("chat.openai.com");

  if (!isOnChatGPT) {
    document.getElementById("active-section").style.display    = "none";
    document.getElementById("not-active-section").style.display = "block";
    return;
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        // Read current state directly from the injected widget's DOM
        const dot      = document.querySelector("#cp-dot");
        const label    = document.querySelector("#cp-label");
        const tokensEl = document.querySelector("#cp-tokens-used");
        const ctxEl    = document.querySelector("#cp-context-window");
        const modelEl  = document.querySelector("#cp-model-name");

        if (!dot || !label) return null;

        const labelText   = label.textContent || "";
        const tokensText  = tokensEl?.textContent || "—";
        const contextText = ctxEl?.textContent   || "—";
        const modelText   = modelEl?.textContent  || "—";

        let health = "healthy";
        if (labelText === "Thinning") health = "thinning";
        if (labelText === "Critical") health = "critical";

        return { health, tokensText, contextText, modelText, labelText };
      },
    });

    const data = results?.[0]?.result;

    if (!data) {
      document.getElementById("health-label").textContent = "Loading…";
      return;
    }

    const badge = document.getElementById("health-badge");
    badge.className = "health-badge " + data.health;
    document.getElementById("health-label").textContent = HEALTH_LABELS[data.health] ?? data.labelText;

    document.getElementById("popup-model").textContent   = data.modelText;
    document.getElementById("popup-tokens").textContent  = data.tokensText;
    document.getElementById("popup-context").textContent = data.contextText;
    document.getElementById("popup-pct").textContent =
      data.health === "healthy"  ? "< 65%"  :
      data.health === "thinning" ? "65–85%" :
      "> 85%";

  } catch (err) {
    console.error("ContextPulse popup error:", err);
    document.getElementById("health-label").textContent = "Unavailable";
  }
}

init();
