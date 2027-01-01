/* Telegram message classifier for Dhan paper-trading preview.
 * Pure parser only. Never replay historical archive messages as fresh entries.
 */
(function (root) {
  "use strict";
  function numberAfter(pattern, text) { const m = text.match(pattern); return m ? Number(m[1]) : null; }
  function parseTelegramMessage(message) {
    const raw = typeof message === "string" ? message : String(message?.text || "");
    const text = raw.trim().replace(/[–—]/g, "-");
    const upper = text.toUpperCase();
    if (!text) return { type: "IGNORE", reason: "empty" };

    let m = upper.match(/\b(?:MODIFY|MODIFIED|CHANGE|TRAIL(?:ING)?)\s*(?:STOP\s*LOSS|S\.?L\.?)\s*(?:TO|[-:=])\s*(\d+(?:\.\d+)?)/i);
    if (m) return { type: "MODIFY_SL", stopLoss: Number(m[1]), raw };

    if (/\bSL\s*HIT\b/i.test(upper)) return { type: "EXIT", price: numberAfter(/\bSL\s*HIT\s*[-:]?\s*(\d+(?:\.\d+)?)/i, upper), reason: "STOP_LOSS_HIT", raw };
    m = upper.match(/\b(?:EXIT(?:\s+AT)?|CLOSE(?:\s+AT)?|BOOK\s+FULL(?:\s+QUANTITY)?(?:\s+AT)?)\s*[-:]?\s*(\d+(?:\.\d+)?)/i);
    if (m) return { type: "EXIT", price: Number(m[1]), raw };
    if (/\b(?:EXIT|CLOSE\s+(?:ALL|FULL)|BOOK\s+FULL\s+QUANTITIES|BOOK\s+FULL\s+QUANTITY)\b/i.test(upper)) return { type: "EXIT", price: null, raw };

    m = upper.match(/\bRE[\s-]?ENTRY\b[\s\S]*?(?:BUYING\s+RANGE|RANGE)?\s*[-:]?\s*(\d+(?:\.\d+)?)\s*(?:TO|-|–)\s*(\d+(?:\.\d+)?)/i);
    if (m) return { type: "RE_ENTRY", mode: "RANGE", entryMin: Number(m[1]), entryMax: Number(m[2]), raw };
    m = upper.match(/\bRE[\s-]?ENTRY\b[\s\S]*?\bBUY\s+ABOVE\s*[-:]?\s*(\d+(?:\.\d+)?)/i);
    if (m) return { type: "RE_ENTRY", mode: "ABOVE", entryMin: Number(m[1]), entryMax: null, raw };
    if (/\bRE[\s-]?ENTRY\b/i.test(upper)) return { type: "RE_ENTRY_PENDING_DETAILS", raw };

    m = upper.match(/\bBUYING\s+RANGE\s*[-:]?\s*(\d+(?:\.\d+)?)\s*(?:TO|-)?\s*(\d+(?:\.\d+)?)/i);
    if (m) return { type: "ENTRY_RANGE", mode: "RANGE", entryMin: Number(m[1]), entryMax: Number(m[2]), raw };
    m = upper.match(/\bBUY\s+ABOVE\s*[-:]?\s*(\d+(?:\.\d+)?)/i);
    if (m) return { type: "ENTRY_ABOVE", mode: "ABOVE", entryMin: Number(m[1]), entryMax: null, raw };

    const targetLine = upper.split("\n").find(line => /\bTARGETS?\s*[-:]?/.test(line)) || "";
    const targetMatch = targetLine.match(/\bTARGETS?\s*[-:]?\s*([\d., ]+)/i);
    const targets = targetMatch ? (targetMatch[1].match(/\d+(?:\.\d+)?/g) || []).map(Number) : [];
    const slLine = upper.split("\n").find(line => /\bSL\s*[-:]?\s*\d/.test(line)) || "";
    const sl = numberAfter(/\bSL\s*[-:]?\s*(\d+(?:\.\d+)?)/i, slLine);
    if (targets.length || sl !== null) return { type: "TRADE_LEVELS", targets, stopLoss: sl, raw };

    if (/\b(?:TARGET\s*[123]?\s*ACHIEVED|FIRST\s+TARGET|SECOND\s+TARGET|ALL\s+TARGETS|PRICE\s*UPDATE|BOOK\s+QUANTIT(?:Y|IES)|SAFE\s+TRADERS|RISKY\s+TRADERS)\b/i.test(upper) || /\b\d+(?:\.\d+)?\s+TO\s+\d+(?:\.\d+)?\b/i.test(upper)) return { type: "STATUS_UPDATE", raw };
    return { type: "IGNORE", reason: "unrecognized_or_non_trade_message", raw };
  }
  root.DhanTelegramSignalParser = Object.freeze({ parseTelegramMessage });
})(typeof window !== "undefined" ? window : globalThis);
