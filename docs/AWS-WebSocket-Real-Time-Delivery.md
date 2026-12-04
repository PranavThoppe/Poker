# AWS WebSocket Real-Time Delivery

AWS carries state notifications only. Supabase remains the game database and
authority, and `game-api` remains the only game-state writer. Each fanout
message contains a separate `viewerState` snapshot for each room member.

## Deploy AWS resources

The CDK app is in `aws/realtime`. It creates a regional API Gateway WebSocket
API, a small HTTP API for signed fanout, four Lambda handlers, and an encrypted
DynamoDB connection table with TTL. The table is retained when the stack is
removed.

CDK creates a Secrets Manager secret named `poker/realtime/runtime` containing
a generated HMAC secret. The `$connect` handler validates membership by calling
the existing `game-api` `room-state` operation with the existing publishable
key; it does not need a Supabase service-role key.

From `aws/realtime`, install the CDK dependencies, configure AWS credentials,
then run:

```sh
npm install
npx cdk bootstrap
npx cdk synth --strict
npx cdk diff
npx cdk deploy
```

Set the emitted `WebSocketUrl` in `RealtimeConstants.webSocketURL`. Set the
emitted `FanoutUrl` in Supabase. Copy the generated `webhookHmacSecret` value
from the `FanoutSecretArn` secret in Secrets Manager into
`REALTIME_FANOUT_SECRET`:

```sh
supabase secrets set REALTIME_FANOUT_URL="https://.../fanout" REALTIME_FANOUT_SECRET="<generated-value>"
supabase functions deploy game-api
```

The Supabase Edge Function signs the exact request body with HMAC-SHA256 and a
timestamp. The fanout Lambda rejects invalid signatures and timestamps older
than five minutes. The HTTP endpoint is publicly reachable but cannot deliver
messages without that signature.

## Connection lifecycle

The iOS extension opens its WebSocket subscription when the active room screen
subscribes and closes it when the session stops. `$connect` verifies membership
against Supabase before storing the connection. The client refreshes room state
on connect and reconnect, sends a heartbeat every 30 seconds, and polls at
deadlines. While disconnected or when no endpoint has been configured, it
continues polling `room-state` every five seconds. The existing HTTPS command
path and stale-version recovery are unchanged.

DynamoDB expires heartbeat records after two minutes. `$disconnect` deletes the
record promptly, and fanout removes connections when API Gateway reports HTTP
410. Duplicate or out-of-order pushes are ignored by the client using the
monotonic server version.

## Operational checks

Use two rooms with two devices each to confirm room isolation and viewer-only
hole cards. Check CloudWatch logs for the four Lambda functions and compare
fanout request timestamps with client receive timestamps to collect p50/p95
latency. Recovery polling covers missed messages and transient AWS delivery
failures; no AWS service is allowed to mutate game state.
