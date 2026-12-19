export type CopyOutcome = { ok: true } | { ok: false; reason: "insecure" | "denied" | "unsupported" };

/**
 * Надёжное копирование с резервным механизмом.
 * 1. Clipboard API — только в secure context (HTTPS или localhost);
 *    на plain HTTP, например при приёмке через Tailscale, он недоступен.
 * 2. Резерв: скрытая textarea + document.execCommand("copy") — работает
 *    в части браузеров на HTTP.
 * Сообщение об успехе показываем только при фактическом успехе.
 */
export async function copyText(text: string): Promise<CopyOutcome> {
  if (typeof window !== "undefined" && window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return { ok: true };
    } catch {
      // Clipboard API есть, но доступ запрещён — пробуем резерв.
    }
  }

  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    const helper = document.createElement("textarea");
    helper.value = text;
    helper.setAttribute("readonly", "");
    helper.style.position = "fixed";
    helper.style.opacity = "0";
    helper.style.pointerEvents = "none";
    document.body.appendChild(helper);
    try {
      helper.focus();
      helper.select();
      helper.setSelectionRange(0, text.length);
      const succeeded = document.execCommand("copy");
      return succeeded ? { ok: true } : { ok: false, reason: "denied" };
    } catch {
      return { ok: false, reason: "denied" };
    } finally {
      document.body.removeChild(helper);
    }
  }

  return {
    ok: false,
    reason: typeof window !== "undefined" && !window.isSecureContext ? "insecure" : "unsupported",
  };
}
