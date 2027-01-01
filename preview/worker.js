
var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.js
import { DurableObject } from "cloudflare:workers";

var CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400"
};

function corsResponse(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}
__name(corsResponse, "corsResponse");

function base32ToBytes(input) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(input || "").toUpperCase().replace(/\s|=/g, "");
  if (!clean || /[^A-Z2-7]/.test(clean)) {
    throw new Error("invalid_totp_secret");
  }
  let bits = "";
  for (const char of clean) {
    const value = alphabet.indexOf(char);
    if (value < 0) throw new Error("invalid_totp_secret");
    bits += value.toString(2).padStart(5, "0");
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return new Uint8Array(bytes);
}
__name(base32ToBytes, "base32ToBytes");

async function generateTotp(secret) {
  const keyBytes = base32ToBytes(secret);
  const counter = BigInt(Math.floor(Date.now() / 1e3 / 30));
  const message = new Uint8Array(8);
  let value = counter;
  for (let i = 7; i >= 0; i--) {
    message[i] = Number(value & 255n);
    value >>= 8n;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"]
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, message)
  );
  const offset = digest[digest.length - 1] & 15;
  const binary =
    (digest[offset] & 127) << 24 |
    (digest[offset + 1] & 255) << 16 |
    (digest[offset + 2] & 255) << 8 |
    digest[offset + 3] & 255;
  return String(binary % 1e6).padStart(6, "0");
}
__name(generateTotp, "generateTotp");

var DhanLive = class extends DurableObject {
  static {
    __name(this, "DhanLive");
  }

  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.upstream = null;
    this.activeKey = null; // retained for legacy diagnostics only
    this.subscribedKeys = new Set();
    this.subscriptionQueue = Promise.resolve();
  }

  closeBrowserStreams(keys, code = 1012, reason = "Dhan upstream disconnected") {
    for (const key of keys) {
      for (const browserSocket of this.ctx.getWebSockets(key)) {
        try {
          if (browserSocket.readyState === WebSocket.OPEN) {
            browserSocket.close(code, reason);
          }
        } catch {}
      }
    }
  }

  async getAccessToken() {
    const saved = /** @type {any} */ (
      await this.ctx.storage.get("dhanAccessToken")
    );

    if (saved?.token && saved?.reuseUntil > Date.now() + 6e4) {
      return saved.token;
    }

    const clientId = this.env.DHAN_CLIENT_ID;
    const pin = this.env.DHAN_PIN;
    const totpSecret = this.env.DHAN_TOTP_SECRET;

    if (!clientId || !/^\d{6}$/.test(String(pin || "")) || !totpSecret) {
      throw new Error("missing_or_invalid_totp_credentials");
    }

    const totp = await generateTotp(totpSecret);
    const authUrl = new URL(
      "https://auth.dhan.co/app/generateAccessToken"
    );
    authUrl.searchParams.set("dhanClientId", clientId);
    authUrl.searchParams.set("pin", pin);
    authUrl.searchParams.set("totp", totp);

    const response = await fetch(authUrl.toString(), { method: "POST" });
    const result = await response.json().catch(() => ({}));

    if (!response.ok || !result.accessToken) {
      console.log(
        "Dhan token generation failed",
        response.status,
        result?.errorMessage || result?.message || "No access token returned"
      );
      throw new Error("dhan_token_generation_failed");
    }

    await this.ctx.storage.put("dhanAccessToken", {
      token: result.accessToken,
      reuseUntil: Date.now() + 23 * 60 * 60 * 1e3
    });

    return result.accessToken;
  }

  async fetch(request) {
    const url = new URL(request.url);

    // --------------------------------------------------
    // TELEGRAM 24-HOUR HISTORICAL ARCHIVE
    // Separate storage: does NOT create trading signals.
    // --------------------------------------------------
    if (url.pathname === "/telegram-archive") {
      const suppliedKey = (
        request.headers.get("Authorization") || ""
      ).replace(/^Bearer\s+/i, "");

      if (
        !this.env.TELEGRAM_SYNC_KEY ||
        suppliedKey !== this.env.TELEGRAM_SYNC_KEY
      ) {
        return Response.json(
          { ok: false, error: "unauthorized" },
          { status: 401 }
        );
      }

      if (!["GET", "POST"].includes(request.method)) {
        return Response.json(
          { ok: false, error: "method_not_allowed" },
          { status: 405 }
        );
      }

      const storageKey = "telegramHistoricalArchiveV1";
      const now = Date.now();
      const cutoff = now - 24 * 60 * 60 * 1000;

      if (request.method === "GET") {
        let messages =
          /** @type {any[]} */ (
            (await this.ctx.storage.get(storageKey)) || []
          );

        messages = messages.filter(item => {
          const date = Date.parse(item.messageDate);
          return Number.isFinite(date) &&
            date >= cutoff &&
            date <= now;
        });

        await this.ctx.storage.put(storageKey, messages);

        return Response.json({
          ok: true,
          count: messages.length,
          messages
        });
      }

      let incoming;
      try {
        incoming = await request.json();
      } catch {
        return Response.json(
          { ok: false, error: "invalid_json" },
          { status: 400 }
        );
      }

      if (!incoming || typeof incoming !== "object" ||
          Array.isArray(incoming)) {
        return Response.json(
          { ok: false, error: "invalid_archive_message" },
          { status: 400 }
        );
      }

      // Check actual parsed payload size, even if Content-Length is absent.
      if (JSON.stringify(incoming).length > 20000) {
        return Response.json(
          { ok: false, error: "payload_too_large" },
          { status: 413 }
        );
      }

      if (
        !["-1001628501495", "-1004460764976"].includes(
          String(incoming.channelId || "")
        ) ||
        !/^\d+$/.test(String(incoming.messageId || "")) ||
        !/^\d+$/.test(String(incoming.rootMessageId || "")) ||
        typeof incoming.text !== "string" ||
        !incoming.text.trim() ||
        incoming.text.length > 10000 ||
        !incoming.messageDate ||
        !Number.isFinite(Date.parse(incoming.messageDate))
      ) {
        return Response.json(
          { ok: false, error: "invalid_archive_message" },
          { status: 400 }
        );
      }

      const messageTime = Date.parse(incoming.messageDate);

      if (messageTime < cutoff || messageTime > now) {
        return Response.json({
          ok: true,
          status: "outside_24h_archive_window",
          saved: false
        });
      }

      const archiveId =
        `${incoming.channelId}:${incoming.messageId}`;

      const record = {
        archiveId,
        channelId: String(incoming.channelId),
        rootMessageId: String(incoming.rootMessageId),
        messageId: String(incoming.messageId),
        replyToMessageId: incoming.replyToMessageId
          ? String(incoming.replyToMessageId)
          : null,
        messageDate: new Date(messageTime).toISOString(),
        text: incoming.text,
        archivedAt: new Date().toISOString()
      };

      // Use a transaction to avoid overwriting concurrent archive updates.
      const result = await this.ctx.storage.transaction(async txn => {
        let messages =
          /** @type {any[]} */ (
            (await txn.get(storageKey)) || []
          );

        messages = messages.filter(item => {
          const date = Date.parse(item.messageDate);
          return Number.isFinite(date) &&
            date >= cutoff &&
            date <= now;
        });

        messages = messages.filter(
          item => item.archiveId !== archiveId
        );

        messages.push(record);
        messages.sort((a, b) =>
          Date.parse(a.messageDate) - Date.parse(b.messageDate)
        );

        const saved = messages.slice(-2000);
        await txn.put(storageKey, saved);

        return saved.length;
      });

      return Response.json({
        ok: true,
        status: "telegram_archive_saved",
        archiveId,
        count: result
      });
    }

    // --------------------------------------------------
    // MULTIPLE ACTIVE PAPER TRADES (backward-compatible)
    // Legacy /active-trade remains unchanged for older app versions.
    // --------------------------------------------------
    if (url.pathname === "/active-trades") {
      const suppliedKey = (
        request.headers.get("Authorization") || ""
      ).replace(/^Bearer\s+/i, "");

      if (!this.env.HISTORY_SYNC_KEY || suppliedKey !== this.env.HISTORY_SYNC_KEY) {
        return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
      }

      const storageKey = "activePaperTradesSyncV1";

      if (request.method === "GET") {
        const saved = /** @type {any} */ (await this.ctx.storage.get(storageKey));
        return Response.json({
          ok: true,
          data: saved || { revision: 0, activeTrades: [], updatedAt: null }
        });
      }

      if (request.method !== "PUT") {
        return Response.json({ ok: false, error: "method_not_allowed" }, { status: 405 });
      }

      let incoming;
      try { incoming = await request.json(); }
      catch {
        return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
      }

      if (!incoming || !Number.isInteger(incoming.expectedRevision) ||
          incoming.expectedRevision < 0 || !Array.isArray(incoming.activeTrades) ||
          incoming.activeTrades.length > 100) {
        return Response.json({ ok: false, error: "invalid_active_trades_sync_format" }, { status: 400 });
      }

      const ids = new Set();
      const contracts = new Set();
      for (const trade of incoming.activeTrades) {
        if (!trade || typeof trade !== "object" || Array.isArray(trade) ||
            !String(trade.id || "").trim() ||
            !["WAITING", "ACTIVE", "EXIT_PENDING", "TIME_EXIT_PENDING"].includes(trade.status) ||
            !String(trade.contractKey || "").trim()) {
          return Response.json({ ok: false, error: "invalid_active_trade_record" }, { status: 400 });
        }
        if (ids.has(String(trade.id))) {
          return Response.json({ ok: false, error: "duplicate_trade_id" }, { status: 400 });
        }
        ids.add(String(trade.id));
        if (contracts.has(String(trade.contractKey))) {
          return Response.json({ ok: false, error: "duplicate_active_contract" }, { status: 409 });
        }
        contracts.add(String(trade.contractKey));
      }

      if (JSON.stringify(incoming).length > 500000) {
        return Response.json({ ok: false, error: "payload_too_large" }, { status: 413 });
      }

      const outcome = await this.ctx.storage.transaction(async txn => {
        const current = /** @type {any} */ (await txn.get(storageKey)) ||
          { revision: 0, activeTrades: [], updatedAt: null };
        if (current.revision !== incoming.expectedRevision) {
          return { conflict: true, current };
        }
        const saved = {
          revision: current.revision + 1,
          activeTrades: incoming.activeTrades,
          updatedAt: new Date().toISOString(),
          updatedBy: String(incoming.deviceId || "browser").slice(0, 80)
        };
        await txn.put(storageKey, saved);
        return { conflict: false, saved };
      });

      if (outcome.conflict) {
        return Response.json({
          ok: false,
          error: "active_trades_revision_conflict",
          data: outcome.current
        }, { status: 409 });
      }

      return Response.json({
        ok: true,
        status: "active_trades_saved",
        data: outcome.saved
      });
    }

    // --------------------------------------------------
    // ACTIVE PAPER TRADE SYNC
    // --------------------------------------------------
    if (url.pathname === "/active-trade") {
      const suppliedKey = (
        request.headers.get("Authorization") || ""
      ).replace(/^Bearer\s+/i, "");

      if (
        !this.env.HISTORY_SYNC_KEY ||
        suppliedKey !== this.env.HISTORY_SYNC_KEY
      ) {
        return Response.json(
          { ok: false, error: "unauthorized" },
          { status: 401 }
        );
      }

      const storageKey = "activePaperTradeSyncV1";

      if (request.method === "GET") {
        const saved = /** @type {any} */ (
          await this.ctx.storage.get(storageKey)
        );
        return Response.json({
          ok: true,
          data: saved || {
            revision: 0,
            activeTrade: null,
            updatedAt: null
          }
        });
      }

      if (request.method === "PUT") {
        let incoming;
        try {
          incoming = await request.json();
        } catch {
          return Response.json(
            { ok: false, error: "invalid_json" },
            { status: 400 }
          );
        }

        if (
          !incoming ||
          !Number.isInteger(incoming.expectedRevision) ||
          incoming.expectedRevision < 0 ||
          !(
            incoming.activeTrade === null ||
            typeof incoming.activeTrade === "object" &&
            !Array.isArray(incoming.activeTrade) &&
            ["WAITING", "ACTIVE"].includes(incoming.activeTrade.status)
          )
        ) {
          return Response.json(
            { ok: false, error: "invalid_active_trade_sync_format" },
            { status: 400 }
          );
        }

        if (JSON.stringify(incoming).length > 1e5) {
          return Response.json(
            { ok: false, error: "payload_too_large" },
            { status: 413 }
          );
        }

        const outcome = await this.ctx.storage.transaction(
          async txn => {
            const current =
              /** @type {any} */ (await txn.get(storageKey)) || {
                revision: 0,
                activeTrade: null,
                updatedAt: null
              };

            if (current.revision !== incoming.expectedRevision) {
              return { conflict: true, current };
            }

            const saved = {
              revision: current.revision + 1,
              activeTrade: incoming.activeTrade,
              updatedAt: new Date().toISOString(),
              updatedBy: String(
                incoming.deviceId || "browser"
              ).slice(0, 80)
            };

            await txn.put(storageKey, saved);
            return { conflict: false, saved };
          }
        );

        if (outcome.conflict) {
          return Response.json(
            {
              ok: false,
              error: "active_trade_revision_conflict",
              data: outcome.current
            },
            { status: 409 }
          );
        }

        return Response.json({
          ok: true,
          status: "active_trade_saved",
          data: outcome.saved
        });
      }

      return Response.json(
        { ok: false, error: "method_not_allowed" },
        { status: 405 }
      );
    }

    // --------------------------------------------------
    // PAPER HISTORY BACKUP
    // --------------------------------------------------
    if (url.pathname === "/history") {
      const suppliedKey = (
        request.headers.get("Authorization") || ""
      ).replace(/^Bearer\s+/i, "");

      if (
        !this.env.HISTORY_SYNC_KEY ||
        suppliedKey !== this.env.HISTORY_SYNC_KEY
      ) {
        return Response.json(
          { ok: false, error: "unauthorized" },
          { status: 401 }
        );
      }

      const storageKey = "paperHistoryBackupV1";

      if (request.method === "GET") {
        const saved = /** @type {any} */ (
          await this.ctx.storage.get(storageKey)
        );
        return Response.json({
          ok: true,
          data: saved || null
        });
      }

      if (request.method === "PUT") {
        const length = Number(
          request.headers.get("Content-Length") || 0
        );
        if (length > 1e6) {
          return Response.json(
            { ok: false, error: "payload_too_large" },
            { status: 413 }
          );
        }

        let incoming;
        try {
          incoming = await request.json();
        } catch {
          return Response.json(
            { ok: false, error: "invalid_json" },
            { status: 400 }
          );
        }

        if (
          !incoming ||
          incoming.backupVersion !== 1 ||
          !Array.isArray(incoming.history) ||
          !(
            incoming.activeTrade === null ||
            typeof incoming.activeTrade === "object" &&
            !Array.isArray(incoming.activeTrade)
          )
        ) {
          return Response.json(
            { ok: false, error: "invalid_history_format" },
            { status: 400 }
          );
        }

        if (
          JSON.stringify(incoming).length > 1e6 ||
          incoming.history.length > 5e3
        ) {
          return Response.json(
            { ok: false, error: "payload_too_large" },
            { status: 413 }
          );
        }

        const existing = /** @type {any} */ (
          await this.ctx.storage.get(storageKey)
        );
        const combined = existing ? [...existing.history] : [];
        const seen = new Set(
          combined.map(item => JSON.stringify(item))
        );

        for (const item of incoming.history) {
          const signature = JSON.stringify(item);
          if (!seen.has(signature)) {
            combined.push(item);
            seen.add(signature);
          }
        }

        let activeTrade = existing?.activeTrade || null;

        if (incoming.activeTrade) {
          if (
            !activeTrade ||
            JSON.stringify(activeTrade) ===
              JSON.stringify(incoming.activeTrade)
          ) {
            activeTrade = incoming.activeTrade;
          } else {
            return Response.json(
              {
                ok: false,
                error: "active_trade_conflict",
                message:
                  "Different active paper trades exist locally and in cloud. Keep both backups and review before syncing."
              },
              { status: 409 }
            );
          }
        }

        const saved = {
          backupVersion: 1,
          updatedAt: new Date().toISOString(),
          history: combined,
          activeTrade
        };

        await this.ctx.storage.put(storageKey, saved);

        return Response.json({
          ok: true,
          status: "history_saved",
          data: saved
        });
      }

      return Response.json(
        { ok: false, error: "method_not_allowed" },
        { status: 405 }
      );
    }

    // --------------------------------------------------
    // TELEGRAM TRADING SIGNALS
    // --------------------------------------------------
    if (url.pathname === "/telegram-signal") {
      if (request.method === "GET") {
        const suppliedKey = (
          request.headers.get("Authorization") || ""
        ).replace(/^Bearer\s+/i, "");

        if (
          !this.env.TELEGRAM_SYNC_KEY ||
          suppliedKey !== this.env.TELEGRAM_SYNC_KEY
        ) {
          return Response.json(
            { ok: false, error: "unauthorized" },
            { status: 401 }
          );
        }

        const savedSignals =
          /** @type {any[]} */ (
            (await this.ctx.storage.get("telegramPaperSignalsV1")) || []
          );

        return Response.json({
          ok: true,
          count: savedSignals.length,
          signals: savedSignals
        });
      }

      if (request.method !== "POST") {
        return Response.json(
          { ok: false, error: "method_not_allowed" },
          { status: 405 }
        );
      }

      const suppliedKey = (
        request.headers.get("Authorization") || ""
      ).replace(/^Bearer\s+/i, "");

      if (
        !this.env.TELEGRAM_SYNC_KEY ||
        suppliedKey !== this.env.TELEGRAM_SYNC_KEY
      ) {
        return Response.json(
          { ok: false, error: "unauthorized" },
          { status: 401 }
        );
      }

      const length = Number(
        request.headers.get("Content-Length") || 0
      );
      if (length > 20000) {
        return Response.json(
          { ok: false, error: "payload_too_large" },
          { status: 413 }
        );
      }

      let incoming;
      try {
        incoming = await request.json();
      } catch {
        return Response.json(
          { ok: false, error: "invalid_json" },
          { status: 400 }
        );
      }

      if (
        !incoming ||
        typeof incoming !== "object" ||
        Array.isArray(incoming) ||
        !["-1001628501495", "-1004460764976"].includes(
          String(incoming.channelId || "")
        ) ||
        !incoming.rootMessageId
      ) {
        return Response.json(
          { ok: false, error: "invalid_signal_format" },
          { status: 400 }
        );
      }

      if (JSON.stringify(incoming).length > 20000) {
        return Response.json(
          { ok: false, error: "payload_too_large" },
          { status: 413 }
        );
      }

      const storageKey = "telegramPaperSignalsV1";
      const saved =
        /** @type {any[]} */ (
          (await this.ctx.storage.get(storageKey)) || []
        );

      const signalId =
        `${incoming.channelId}:${incoming.rootMessageId}`;

      if (
        incoming.update &&
        typeof incoming.update === "object" &&
        !Array.isArray(incoming.update)
      ) {
        const updateType = String(
          incoming.update.type || ""
        ).toUpperCase();
        const messageId = String(
          incoming.update.messageId || ""
        );
        const updateValue = Number(incoming.update.value);

        const reEntryMode = String(incoming.update.mode || "").toUpperCase();
        const entryMin = Number(incoming.update.entryMin);
        const entryMax = incoming.update.entryMax == null ? null : Number(incoming.update.entryMax);
        const validReEntry =
          updateType === "RE_ENTRY" &&
          ["RANGE", "ABOVE"].includes(reEntryMode) &&
          Number.isFinite(entryMin) && entryMin > 0 &&
          (reEntryMode === "ABOVE"
            ? entryMax === null
            : Number.isFinite(entryMax) && entryMax >= entryMin);

        if (
          !["CANCEL", "MODIFY_SL", "EXIT", "RE_ENTRY"].includes(updateType) ||
          !/^\d+$/.test(messageId) ||
          (updateType === "MODIFY_SL" && (!Number.isFinite(updateValue) || updateValue <= 0)) ||
          (updateType === "EXIT" && incoming.update.reason != null &&
            !["MANUAL_EXIT", "STOP_LOSS_HIT", "TARGET_EXIT", "TIME_EXIT"].includes(String(incoming.update.reason))) ||
          (updateType === "RE_ENTRY" && !validReEntry)
        ) {
          return Response.json(
            { ok: false, error: "invalid_signal_update" },
            { status: 400 }
          );
        }

        const existing = saved.find(
          item => item.signalId === signalId
        );

        if (!existing) {
          return Response.json(
            { ok: false, error: "signal_not_found" },
            { status: 404 }
          );
        }

        const updateId = `${signalId}:${messageId}`;
        const updates = Array.isArray(existing.updates)
          ? existing.updates
          : [];

        if (!updates.some(item => item.updateId === updateId)) {
          updates.push({
            updateId,
            type: updateType,
            ...(updateType === "MODIFY_SL"
              ? { value: updateValue }
              : {}),
            ...(updateType === "EXIT"
              ? { reason: String(incoming.update.reason || "MANUAL_EXIT") }
              : {}),
            ...(updateType === "RE_ENTRY"
              ? { mode: reEntryMode, entryMin, entryMax }
              : {}),
            receivedAt: new Date().toISOString()
          });

          existing.updates = updates.slice(-100);
          await this.ctx.storage.put(storageKey, saved);
        }

        return Response.json({
          ok: true,
          status: "telegram_signal_update_saved",
          signalId,
          updateId
        });
      }

      if (
        !incoming.signal ||
        typeof incoming.signal !== "object" ||
        Array.isArray(incoming.signal)
      ) {
        return Response.json(
          { ok: false, error: "invalid_signal_format" },
          { status: 400 }
        );
      }

      const priorRecord = saved.find(
        item => item.signalId === signalId
      );

      const record = {
        signalId,
        channelId: String(incoming.channelId),
        rootMessageId: String(incoming.rootMessageId),
        signal: incoming.signal,
        updates: Array.isArray(priorRecord?.updates)
          ? priorRecord.updates
          : [],
        receivedAt: new Date().toISOString()
      };

      const updated = saved.filter(
        item => item.signalId !== signalId
      );
      updated.push(record);

      await this.ctx.storage.put(
        storageKey,
        updated.slice(-500)
      );

      return Response.json({
        ok: true,
        status: "telegram_signal_saved",
        signalId
      });
    }

    // --------------------------------------------------
    // DHAN LIVE FEED
    // --------------------------------------------------
    const securityId = url.searchParams.get("securityId");
    const segment = url.searchParams.get("segment") || "NSE_FNO";

    if (!securityId || !/^\d+$/.test(securityId)) {
      return Response.json(
        { ok: false, status: "security_id_required" },
        { status: 400 }
      );
    }

    if (!["NSE_FNO", "BSE_FNO"].includes(segment)) {
      return Response.json(
        { ok: false, status: "invalid_segment" },
        { status: 400 }
      );
    }

    const key = `${segment}:${securityId}`;
    const stateKey = `feedState:${key}`;

    // Browser-facing WebSocket stream, one tagged socket per contract.
    if (request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [key]);
      server.serializeAttachment({ key });

      const saved = /** @type {any} */ (await this.ctx.storage.get(stateKey));
      server.send(JSON.stringify({
        ok: true,
        status: saved?.status || "connected_waiting_for_tick",
        marketFeed: "connected",
        streamSentAt: Date.now(),
        lastTick: saved?.lastTick || null
      }));
      return new Response(null, { status: 101, webSocket: client });
    }

    // Serialize subscription requests: the browser starts several contract feeds in parallel.
    // Without this queue, concurrent first requests can open multiple Dhan upstream sockets.
    const previousSubscription = this.subscriptionQueue;
    let releaseSubscription;
    this.subscriptionQueue = new Promise(resolve => { releaseSubscription = resolve; });
    await previousSubscription;
    try {
    // Existing upstream: add this contract without disconnecting prior contracts.
    if (this.upstream && this.upstream.readyState === WebSocket.OPEN) {
      if (!this.subscribedKeys.has(key)) {
        try {
          this.upstream.send(JSON.stringify({
            RequestCode: 15,
            InstrumentCount: 1,
            InstrumentList: [{ ExchangeSegment: segment, SecurityId: securityId }]
          }));
          this.subscribedKeys.add(key);
          await this.ctx.storage.put(stateKey, {
            status: "connected_waiting_for_tick",
            lastTick: null
          });
        } catch (error) {
          return Response.json({
            ok: false,
            status: "subscription_failed",
            securityId,
            segment
          }, { status: 502 });
        }
      }

      const saved = /** @type {any} */ (await this.ctx.storage.get(stateKey));
      return Response.json({
        ok: true,
        status: saved?.status || "connected_waiting_for_tick",
        marketFeed: "connected",
        securityId,
        segment,
        lastTick: saved?.lastTick || null,
        subscribedCount: this.subscribedKeys.size
      });
    }

    // Recover cleanly if the previous upstream has closed.
    this.upstream = null;
    this.activeKey = null;
    this.subscribedKeys.clear();

    let stage = "token_generation";

    try {
      const token = await this.getAccessToken();
      const clientId = this.env.DHAN_CLIENT_ID;

      stage = "websocket_handshake";
      const feedUrl = new URL("https://api-feed.dhan.co");
      feedUrl.searchParams.set("version", "2");
      feedUrl.searchParams.set("token", token);
      feedUrl.searchParams.set("clientId", clientId);
      feedUrl.searchParams.set("authType", "2");

      const response = await fetch(feedUrl.toString(), {
        headers: { Upgrade: "websocket" }
      });
      const ws = response.webSocket;

      if (!ws) {
        return Response.json({
          ok: false,
          status: "websocket_connection_failed",
          stage,
          httpStatus: response.status,
          statusText: response.statusText
        }, { status: 502 });
      }

      ws.accept();
      ws.binaryType = "arraybuffer";
      this.upstream = ws;
      this.activeKey = key;
      this.subscribedKeys.add(key);

      ws.addEventListener("message", async event => {
        try {
          if (!(event.data instanceof ArrayBuffer)) return;
          const data = new DataView(event.data);
          if (data.byteLength < 16) return;

          const responseCode = data.getUint8(0);
          const segmentCode = data.getUint8(3);
          const receivedSecurityId = data.getInt32(4, true);
          const segmentName = ({
            2: "NSE_FNO",
            8: "BSE_FNO"
          })[segmentCode];

          if (responseCode === 2 && segmentName) {
            const ltp = data.getFloat32(8, true);
            const tradeTime = data.getInt32(12, true);
            if (!Number.isFinite(ltp) || ltp <= 0) return;

            const receivedKey = `${segmentName}:${receivedSecurityId}`;
            const tick = {
              securityId: String(receivedSecurityId),
              segment: segmentName,
              ltp,
              tradeTime,
              receivedAt: new Date().toISOString()
            };

            await this.ctx.storage.put(`feedState:${receivedKey}`, {
              status: "tick_received",
              lastTick: tick
            });

            const message = JSON.stringify({
              ok: true,
              status: "tick_received",
              marketFeed: "connected",
              streamSentAt: Date.now(),
              lastTick: tick
            });

            for (const browserSocket of this.ctx.getWebSockets(receivedKey)) {
              if (browserSocket.readyState === WebSocket.OPEN) {
                try { browserSocket.send(message); } catch {}
              }
            }
          }

          if (responseCode === 50) {
            const disconnectedKeys = [...this.subscribedKeys];
            for (const subscribedKey of disconnectedKeys) {
              await this.ctx.storage.put(`feedState:${subscribedKey}`, {
                status: "disconnected",
                lastTick: null
              });
            }
            // Close browser streams so the Preview coordinator observes onclose
            // and performs its bounded reconnect sequence.
            this.closeBrowserStreams(disconnectedKeys, 1012, "Dhan feed requested disconnect");
            this.subscribedKeys.clear();
            if (this.upstream === ws) {
              this.upstream = null;
              this.activeKey = null;
            }
            try { ws.close(1012, "Dhan feed requested disconnect"); } catch {}
          }
        } catch {
          console.log("Dhan packet processing error");
        }
      });

      ws.addEventListener("close", async () => {
        const disconnectedKeys = [...this.subscribedKeys];
        for (const subscribedKey of disconnectedKeys) {
          await this.ctx.storage.put(`feedState:${subscribedKey}`, {
            status: "disconnected",
            lastTick: null
          });
        }
        this.closeBrowserStreams(disconnectedKeys, 1012, "Dhan upstream socket closed");
        if (this.upstream === ws) {
          this.upstream = null;
          this.activeKey = null;
          this.subscribedKeys.clear();
        }
      });

      ws.addEventListener("error", async () => {
        const failedKeys = [...this.subscribedKeys];
        for (const subscribedKey of failedKeys) {
          await this.ctx.storage.put(`feedState:${subscribedKey}`, {
            status: "error",
            lastTick: null
          });
        }
        this.closeBrowserStreams(failedKeys, 1012, "Dhan upstream socket error");
        if (this.upstream === ws) {
          this.upstream = null;
          this.activeKey = null;
          this.subscribedKeys.clear();
        }
        try { ws.close(1012, "Dhan upstream socket error"); } catch {}
      });

      stage = "subscribe_instrument";
      ws.send(JSON.stringify({
        RequestCode: 15,
        InstrumentCount: 1,
        InstrumentList: [{ ExchangeSegment: segment, SecurityId: securityId }]
      }));

      await this.ctx.storage.put(stateKey, {
        status: "connected_waiting_for_tick",
        lastTick: null
      });

      return Response.json({
        ok: true,
        status: "connected_waiting_for_tick",
        marketFeed: "connected",
        securityId,
        segment,
        subscribedCount: this.subscribedKeys.size
      });
    } catch (error) {
      console.log(
        "Dhan live connection failed at",
        stage,
        error?.message || "unknown_error"
      );

      return Response.json({
        ok: false,
        status: stage === "token_generation"
          ? "token_generation_failed"
          : "connection_error",
        stage,
        errorName: error?.name || "UnknownError"
      }, { status: 502 });
    }
    } finally {
      releaseSubscription();
    }
  }
};

var worker_default = {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS
      });
    }

    if (url.pathname === "/health") {
      return corsResponse(
        Response.json({
          ok: true,
          service: "Dhan Backend"
        })
      );
    }

    // Telegram historical archive route
    if (url.pathname === "/telegram-archive") {
      if (!["GET", "POST"].includes(request.method)) {
        return corsResponse(
          new Response("Method not allowed", { status: 405 })
        );
      }

      const id = env.DHAN_LIVE_PREVIEW.idFromName("main");
      const stub = env.DHAN_LIVE_PREVIEW.get(id);
      return corsResponse(await stub.fetch(request));
    }

    if (url.pathname === "/telegram-signal") {
      if (!["GET", "POST"].includes(request.method)) {
        return corsResponse(
          new Response("Method not allowed", { status: 405 })
        );
      }

      const id = env.DHAN_LIVE_PREVIEW.idFromName("main");
      const stub = env.DHAN_LIVE_PREVIEW.get(id);
      return corsResponse(await stub.fetch(request));
    }

    if (
      url.pathname === "/active-trade" ||
      url.pathname === "/active-trades" ||
      url.pathname === "/history"
    ) {
      if (!["GET", "PUT"].includes(request.method)) {
        return corsResponse(
          new Response("Method not allowed", { status: 405 })
        );
      }

      const id = env.DHAN_LIVE_PREVIEW.idFromName("main");
      const stub = env.DHAN_LIVE_PREVIEW.get(id);
      return corsResponse(await stub.fetch(request));
    }

    if (
      url.pathname === "/live" ||
      url.pathname === "/stream"
    ) {
      if (
        url.pathname === "/stream" &&
        request.headers.get("Upgrade") !== "websocket"
      ) {
        return corsResponse(
          new Response("WebSocket upgrade required", {
            status: 426
          })
        );
      }

      const id = env.DHAN_LIVE_PREVIEW.idFromName("main");
      const stub = env.DHAN_LIVE_PREVIEW.get(id);
      const response = await stub.fetch(request);

      return url.pathname === "/stream"
        ? response
        : corsResponse(response);
    }

    return corsResponse(
      new Response("Dhan Backend Ready")
    );
  }
};

export {
  DhanLive,
  worker_default as default
};
//# sourceMappingURL=worker.js.map