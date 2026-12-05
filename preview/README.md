# Dhan Paper Preview Dashboard

This is an isolated, read-only diagnostic page for the Preview Worker.

- Preview Worker: https://dhan-paper-preview-multi.chavanatul029.workers.dev
- Uses only GET requests: `/live` and `/active-trades`.
- Does not send PUT or POST requests.
- Does not place broker orders.
- The HISTORY_SYNC_KEY is entered by the user at runtime and is not written to localStorage or sessionStorage.
- The page clears the key field when the page is left.

## Current limitations

This is a connectivity and read-only sync diagnostic page, not the complete trading frontend. It does not implement multiple-trade entry/exit logic or Telegram auto-entry. The existing production app and its Worker URL are not changed.

## Preview

Open `index.html` from this folder in a browser or serve this folder from a local static web server. If browser CORS blocks requests, use a trusted local static server origin allowed by the Worker; do not weaken production CORS settings.
