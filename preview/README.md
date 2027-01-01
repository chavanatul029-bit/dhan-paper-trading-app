# Dhan Paper Candidate Worker (Preview only)

This folder contains an isolated Cloudflare Worker for the multi-contract paper-trading preview. It is separate from Production.

## Safety boundary

- Worker name: dhan-paper-candidate
- Durable Object binding: DHAN_LIVE_PREVIEW
- Do not change or deploy this code as dhan-paper-backend-2026 or dhan-paper-live-feed.
- The UI rejects the production Worker URL for multi-trade preview.
- No broker order-placement function is included. This Worker is for Dhan market data and paper-state synchronization only.
- Keep the existing Telegram Reader pointed at dhan-paper-preview-multi; it remains the separate Telegram signal/archive service.

## Required secrets

Set these secrets on the dhan-paper-candidate Worker only. Enter values directly in the local terminal; never paste them into chat or commit them to GitHub. Use a dedicated Preview HISTORY_SYNC_KEY rather than reusing the production sync key.

From the repository root, run each command and enter the value when Wrangler prompts:

```powershell
npx wrangler secret put DHAN_CLIENT_ID --config preview/wrangler.toml
npx wrangler secret put DHAN_PIN --config preview/wrangler.toml
npx wrangler secret put DHAN_TOTP_SECRET --config preview/wrangler.toml
npx wrangler secret put HISTORY_SYNC_KEY --config preview/wrangler.toml
```

## Deploy only after review

From the repository root:

```powershell
npx wrangler deploy --config preview/wrangler.toml
```

Wrangler should report a dhan-paper-candidate workers.dev URL. Keep that URL; the Preview UI asks for it when starting the multi-contract feed.

## Safe first checks

1. Confirm the deployed service name is exactly dhan-paper-candidate.
2. Open https://<candidate-worker>.workers.dev/health and confirm the health response.
3. In the Preview UI, use TEST MULTI-TRADE CLOUD (READ ONLY) first. It performs GET only.
4. Only after the read-only check passes, add one CSV-verified four-lot paper test trade and start the Preview feed during market hours.
5. Verify fresh matching Dhan ticks, reconnect behavior, cloud revision updates, and STOP behavior. Do not use the legacy one-click control for this multi-trade test.

## Important limitations

Automated GitHub tests do not prove Cloudflare deployment, Dhan authentication, the live upstream WebSocket, or market ticks. The candidate Worker must be exercised in Cloudflare with a real Dhan market-data session before this Preview can be considered validated. A browser tab must remain open for this browser-managed paper engine to process ticks.
