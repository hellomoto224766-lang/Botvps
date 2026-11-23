---
name: Telegram webhook blocked by Twilio signature guard
description: The Telegram webhook route must be registered before the /api router or twilioSignatureGuard returns 403.
---

## Rule
Register `app.post("/api/telegram/webhook", bot.webhookCallback(...))` in **app.ts**, before `app.use("/api", router)`. Do NOT register it in index.ts after the router is already mounted.

**Why:** `router.use(twilioRouter)` in routes/index.ts runs for ALL /api/* paths (no path prefix). The twilioRouter applies `twilioSignatureGuard` as middleware to every request. Telegram webhooks have no Twilio signature, so they get rejected with 403. Because Express processes middleware in registration order, any route registered after `app.use("/api", router)` never gets reached for /api/* paths.

**How to apply:** Keep the Telegram webhook in app.ts before the API router. If twilioSignatureGuard is later scoped to specific paths, the constraint can be relaxed. In dev (long-polling), the route still exists but is never called by Telegram.
