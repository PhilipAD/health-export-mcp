#!/usr/bin/env bash
# Pack the zero-dependency Health Export MCP server into a one-click .mcpb bundle.
# An .mcpb is just a ZIP with manifest.json at the root + the server files.
# Install: drag health-export.mcpb into Claude Desktop → Settings (or any MCPB-aware client).
set -euo pipefail
cd "$(dirname "$0")"
OUT="health-export.mcpb"
rm -f "$OUT"
# -j keeps the files at the archive root (manifest.json must be at root).
# receiver.mjs is bundled too so the .mcpb supports the local-network (LAN) path like the published copy.
# events/prompts/demo are hard imports of server.mjs since 1.4: omitting any of them makes the
# bundled server crash on startup with a module-not-found error.
# envelope.mjs (encrypted exports) is a hard import of healthstore.mjs and receiver.mjs since 1.5.
# normalize.mjs + metric-catalog.mjs (canonical naming and unit table) are hard imports of
# healthstore.mjs since the cross-source normalisation slice.
# garmin.mjs (Garmin Connect through the Personal API) is a hard import of server.mjs and
# healthstore.mjs since 1.13.
# httpmcp.mjs (Streamable HTTP transport, `server.mjs http`) is imported by server.mjs since 1.16.
# httpoauth.mjs and oauth.mjs are the opt-in OAuth 2.1 front door (HEALTH_HTTP_OAUTH=1).
# logo-512.png sits beside oauth.mjs; the module reads it when that mode starts.
zip -j "$OUT" manifest.json server.mjs healthstore.mjs receiver.mjs events.mjs prompts.mjs demo.mjs envelope.mjs normalize.mjs metric-catalog.mjs garmin.mjs httpmcp.mjs httpoauth.mjs oauth.mjs logo-512.png >/dev/null
echo "built $OUT ($(du -h "$OUT" | cut -f1)) — contents:"
unzip -l "$OUT" | awk 'NR>3 && $4 {print "  " $4}' | grep -v '^\s*$' | head
echo "install: drag $OUT into Claude Desktop → Settings → Extensions"
