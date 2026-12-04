# AWS WebSocket Real-Time Delivery Plan

## Summary

Keep Supabase as the sole game authority and database. Replace active-screen
one-second polling with AWS WebSocket push, while retaining authoritative HTTP
state fetches for reconnects and recovery. Multiple games run independently
because every room has its own versioned database row and WebSocket audience.

## Implementation changes

- Continue identifying players by the existing device ID. The WebSocket
  connection supplies `roomID` and `playerID`; the connection handler accepts
  it only when that player is a current room member.
- Create an API Gateway WebSocket API with Lambda handlers for `$connect`,
  `$disconnect`, and heartbeat. Store active connections in DynamoDB keyed by
  room and player, with heartbeat expiry and stale-record cleanup.
- Keep `game-api` as the only code that changes game state. After a successful
  commit, generate each recipient's viewer-safe snapshot and send it to a
  signed AWS fanout webhook in an `EdgeRuntime.waitUntil` background task, so
  the acting player's command response is not delayed.
- The fanout Lambda validates the webhook signature, finds each player's active
  connections, and posts the matching snapshot through API Gateway's
  connection API. Remove disconnected connection records when AWS reports them
  stale.
- Replace the active `SupabaseSync` polling loop with a WebSocket client
  connected only while the game screen is visible. Apply pushed states only
  when their server version is newer than local state; fetch `room-state` after
  connection, reconnect, socket error, and at game deadlines. Use slower
  fallback polling while disconnected.
- Keep command submission over the existing HTTPS `game-api` endpoint. Its
  response remains the acting player's immediate authoritative update; pushes
  update all connected players.

## Test plan

- Verify two simultaneous rooms with two players each: actions and private
  cards remain isolated by room and player.
- Verify near-simultaneous actions in one room: one transition commits, the
  other receives the existing stale-state recovery behavior.
- Verify a connected non-acting player receives the next state within 300 ms
  in the target deployment region; record p50 and p95 delivery latency.
- Verify reconnect, extension suspension, missed socket message, stale
  DynamoDB record, duplicate message, and API Gateway disconnect all recover
  through `room-state` without corrupting state.

## Assumptions

- Device ID continues to be the game identity and membership credential.
- AWS hosts only the real-time delivery layer; Supabase continues to store and
  authorize game state.
- Deploy the WebSocket API and Lambda in the AWS region closest to the
  Supabase project.
- DynamoDB connection entries use TTL for eventual cleanup, while
  `$disconnect`, heartbeat expiry, and failed sends provide prompt cleanup.
