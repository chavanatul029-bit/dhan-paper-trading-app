# Dhan Paper Preview Dashboard

Isolated read-only diagnostic page for the Preview Worker.

- Worker: https://dhan-paper-preview-multi.chavanatul029.workers.dev
- Uses GET only: /live and /active-trades.
- No PUT/POST, no trade writes, and no broker order placement.
- HISTORY_SYNC_KEY is entered at runtime and is not stored in localStorage/sessionStorage.
- Key field is cleared when the page is left.

This is a connectivity and read-only sync dashboard, not the complete trading frontend. Multi-trade entry/exit logic and Telegram auto-entry are not included. Existing production app and Worker are unchanged.
