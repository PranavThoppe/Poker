import "jsr:@supabase/functions-js@^2/edge-runtime.d.ts";
import { withSupabase } from "npm:@supabase/server@^1";
import { applyCommand, applyExpiredDeadline } from "../_shared/poker-engine.ts";
import { error, parseRequest, UUID, viewerState, type JsonObject } from "../_shared/contracts.ts";

const limit = 16 * 1024, windowMs = 60_000, perMinute = 30, hits = new Map<string, [number, number]>();
const salt = Deno.env.get("GAME_API_IP_HASH_SALT") ?? "local-development-only";
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
class ApiError extends Error { constructor(readonly code: string, readonly status = 400) { super(code); } }
const swiftCase = (v: unknown) => typeof v === "string" ? v : v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v)[0] ?? "" : "";
// Commands with engine checks that make applying them to fresh state safe.
// Bets and settings still depend on the exact table state the player saw.
// showCards is safe to rebase: the engine only accepts it from the player whose reveal is
// pending, and ignores a repeat from a player who has already shown.
const REBASE_KINDS = new Set(["setReady", "setSittingOut", "startGame", "leaveRoom", "showCards"]), LOBBY_PHASES = ["waiting", "handSummary"], maxRebaseAttempts = 3, maxJoinAttempts = 3;
// setSittingOut folds the player (and may advance the turn) mid-hand, so it is
// only order-independent while the room is between hands.
const canRebase = (room: any, command?: { kind?: string }) => {
  if (!command?.kind || !REBASE_KINDS.has(command.kind)) return false;
  const phase = swiftCase(room.public_state?.phase);
  if (command.kind === "setSittingOut") return LOBBY_PHASES.includes(phase);
  if (command.kind === "leaveRoom") return phase === "waiting";
  if (command.kind === "startGame") return phase === "waiting";
  if (command.kind === "showCards") return phase === "showdown";
  return true;
};
const member = (room: any, id: string) => Array.isArray(room.public_state?.players) && room.public_state.players.some((p: any) => p.id === id);
async function ip(req: Request) { const raw = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "missing"; const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${raw}`)); return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, "0")).join(""); }
function initial(id: string, player: string, name: string, avatar: number): JsonObject { return { gameID: id, hostID: player, gameMode: "classicPoker", phase: { waiting: {} }, stateVersion: 0, startingStack: 500, smallBlind: 5, players: [{ id: player, name, stack: 500, isReady: false, isDealer: false, isEliminated: false, isSittingOut: false, currentBet: 0, avatarIndex: avatar, isBot: false }], board: [null, null, null, null, null], pot: 0, bettingRound: { preFlop: {} }, activePlayerID: null, heroHoleCards: [], endStats: [], holeCardsByPlayer: {}, remainingDeck: [], handStats: {}, streetBetLevel: 0, lastRaiseSize: 10, actedThisStreet: [], callAmount: 0, raiseAmount: 0, completedHandCount: 0, manualFinishTieAttempts: 0 }; }

// Fanout is best-effort: it must never delay or fail an already committed game
// command. AWS rejects stale snapshots by version on the client.
async function notifyRealtime(roomID: string, state: JsonObject, privateState: JsonObject | null, deadlineAt: string | null, version: number) {
  const endpoint = Deno.env.get("REALTIME_FANOUT_URL"), secret = Deno.env.get("REALTIME_FANOUT_SECRET");
  if (!endpoint || !secret) return;
  const players = Array.isArray(state.players) ? state.players as JsonObject[] : [];
  const updates = players.flatMap(player => typeof player.id === "string" ? [{
    playerID: player.id,
    serverVersion: version,
    deadlineAt,
    state: viewerState(state, privateState, player.id),
  }] : []);
  const body = JSON.stringify({ roomID, updates });
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`)));
  const signature = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", "x-poker-timestamp": timestamp, "x-poker-signature": signature }, body });
  if (!response.ok) throw new Error(`realtime_fanout_${response.status}`);
}
function scheduleRealtime(roomID: string, state: JsonObject, privateState: JsonObject | null, deadlineAt: string | null, version: number) {
  const work = notifyRealtime(roomID, state, privateState, deadlineAt, version).catch(error => console.warn("realtime fanout failed", String(error)));
  // Supabase EdgeRuntime.waitUntil keeps the isolate alive without delaying the
  // client response. Local function tests may not expose EdgeRuntime.
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(work);
}

// `ctx` is supplied by @supabase/server; keeping it structural avoids coupling
// this Function to a private package-exported context type.
export default { fetch: withSupabase({ auth: ["publishable", "secret"] }, async (req: Request, ctx: any) => {
  try {
    if (req.method !== "POST") throw new ApiError("method_not_allowed", 405);
    if (Number(req.headers.get("content-length") ?? 0) > limit) throw new ApiError("payload_too_large", 413);
    const text = await req.text(); if (new TextEncoder().encode(text).byteLength > limit) throw new ApiError("payload_too_large", 413);
    const raw = JSON.parse(text);
    const body = parseRequest(raw); if (!body) throw new ApiError("malformed_body");
    const key = `${await ip(req)}:${body.roomID ?? "new"}:${body.playerID ?? ""}`, now = Date.now(), old = hits.get(key) ?? [0, now + windowMs];
    if (old[1] <= now) { old[0] = 0; old[1] = now + windowMs; } if (++old[0] > perMinute) throw new ApiError("rate_limited", 429); hits.set(key, old);
    if (body.operation === "create-room") {
      if (!body.roomID || !body.playerID || !UUID.test(body.roomID)) throw new ApiError("invalid_room_or_player");
      // `game_rooms.host_id` references `profiles.id`. Older installs or a
      // changed identifierForVendor can reach room creation without a profile
      // row, which otherwise surfaces as the opaque room_create_23503 error.
      const { error: profileError } = await ctx.supabaseAdmin.from("profiles").upsert({
        id: body.playerID,
        display_name: body.playerName?.trim() || "Player",
        avatar_index: Math.max(0, Math.floor(body.avatarIndex ?? 0))
      }, { onConflict: "id" });
      if (profileError) throw new ApiError("profile_prepare_failed", 500);
      const state = initial(body.roomID, body.playerID, body.playerName?.trim() || "Player", Math.max(0, Math.floor(body.avatarIndex ?? 0)));
      const { error: e } = await ctx.supabaseAdmin.from("game_rooms").insert({ id: body.roomID, host_id: body.playerID, game_mode: "classicPoker", phase: "waiting", public_state: state, private_state: { remainingDeck: [], holeCardsByPlayer: {} }, server_version: 0 });
      if (e?.code === "23505") {
        // The first response may have been lost while the Function was waking.
        // Treat a retry by the same creator as success, never as a second room.
        const { data: existing } = await ctx.supabaseAdmin.from("game_rooms").select("*").eq("id", body.roomID).maybeSingle();
        if (existing?.host_id === body.playerID) return json({ ok: true, serverVersion: existing.server_version, deadlineAt: existing.deadline_at, state: viewerState(existing.public_state, existing.private_state, body.playerID) });
        throw new ApiError("room_exists", 409);
      }
      if (e) throw new ApiError(`room_create_${e.code ?? "failed"}`, 500);
      return json({ ok: true, serverVersion: 0, state: viewerState(state, { remainingDeck: [], holeCardsByPlayer: {} }, body.playerID) }, 201);
    }
    if (!body.roomID || !body.playerID || !UUID.test(body.roomID)) throw new ApiError("invalid_room_or_player");
    const roomID = body.roomID;
    const loadRoom = async () => { const { data } = await ctx.supabaseAdmin.from("game_rooms").select("*").eq("id", roomID).maybeSingle(); if (!data) throw new ApiError("room_not_found", 404); return data; };
    let room = await loadRoom();
    if (body.operation === "join-room") {
      const actionID = body.actionID && UUID.test(body.actionID) ? body.actionID : crypto.randomUUID();
      for (let attempt = 1; attempt <= maxJoinAttempts; attempt++) {
        if (attempt > 1) room = await loadRoom();
        const state = structuredClone(room.public_state), players = Array.isArray(state.players) ? state.players : [], p = players.find((x: any) => x.id === body.playerID);
        if (p) {
          p.name = body.playerName?.trim() || p.name; p.avatarIndex = Math.max(0, Math.floor(body.avatarIndex ?? p.avatarIndex ?? 0));
          if (swiftCase(state.phase) === "waiting" && p.isSittingOut === true) { p.isSittingOut = false; p.isReady = false; }
        }
        else {
          const phase = swiftCase(state.phase);
          const spectatorJoin = phase === "playing" || phase === "showdown";
          if (!["waiting", "handSummary"].includes(phase) && !spectatorJoin) throw new ApiError("room_not_joinable", 409);
          const stack = Number.isSafeInteger(state.startingStack) ? state.startingStack : 500;
          players.push({ id: body.playerID, name: body.playerName?.trim() || "Player", stack, isReady: false, isDealer: false, isFolded: spectatorJoin, isEliminated: false, isSittingOut: spectatorJoin, currentBet: 0, avatarIndex: Math.max(0, Math.floor(body.avatarIndex ?? 0)), isBot: false });
        }
        state.players = players;
        if (!players.some((x: any) => x.id === state.hostID)) state.hostID = body.playerID;
        state.stateVersion = Number(room.server_version) + 1;
        const receipt = { state: viewerState(state, room.private_state, body.playerID), deadlineAt: room.deadline_at };
        const { data, error: e } = await ctx.supabaseAdmin.rpc("commit_game_transition", {
          p_room_id: body.roomID,
          p_actor_device_id: body.playerID,
          p_action_id: actionID,
          p_expected_version: room.server_version,
          p_public_state: state,
          p_private_state: room.private_state ?? { remainingDeck: [], holeCardsByPlayer: {} },
          p_deadline_at: room.deadline_at,
          p_response: receipt
        });
        if (e) throw new ApiError("join_commit_failed", 500);
        if (data?.ok) {
          scheduleRealtime(roomID, state, room.private_state ?? { remainingDeck: [], holeCardsByPlayer: {} }, room.deadline_at, Number(data.serverVersion ?? state.stateVersion));
          return json(data);
        }
        const code = data?.error?.code;
        if (code === "stale_state" && attempt < maxJoinAttempts) continue;
        throw new ApiError(code ?? "join_commit_rejected", code === "stale_state" ? 409 : 400);
      }
      throw new ApiError("join_commit_retry_exhausted", 409);
    }
    // Commands that set an absolute value do not depend on what other players
    // did in the meantime, so they are rebased onto the room's current state
    // instead of being rejected for a stale expectedVersion. Everything else
    // (bets, updateSettings, ...) keeps strict optimistic concurrency.
    for (let attempt = 1; ; attempt++) {
      const rebase = canRebase(room, body.command);
      if (body.operation === "game-command" && body.command && body.actionID) {
        const prior = Array.isArray(room.recent_command_receipts)
          ? room.recent_command_receipts.find((x: any) => x?.action_id === body.actionID && x?.actor_device_id === body.playerID) : null;
        if (prior?.response) return json(prior.response);
      }
      if (body.operation === "room-state" && !member(room, body.playerID)) throw new ApiError("not_room_member", 403);
      if (body.operation === "game-command" && !member(room, body.playerID) && body.command?.kind !== "leaveRoom") throw new ApiError("not_room_member", 403);
      if (body.command?.kind === "startGame") {
        console.info("game-api startGame attempt", JSON.stringify({ actionID: body.actionID, roomID, attempt, phase: swiftCase(room.public_state?.phase), rebase, expectedVersion: body.expectedVersion, loadedServerVersion: room.server_version }));
      }
      // Deadline processing is an authoritative transition too. Persist it before
      // serving a snapshot or evaluating a player command so a sleeping client
      // cannot leave a reveal/payout stalled indefinitely.
      const expired = applyExpiredDeadline(room.public_state, room.private_state ?? { remainingDeck: [], holeCardsByPlayer: {} }, room.deadline_at);
      if (expired) {
        expired.publicState.stateVersion = Number(room.server_version) + 1;
        const automaticReceipt = { state: viewerState(expired.publicState, expired.privateState, body.playerID), deadlineAt: expired.deadlineAt };
        const { data: automatic, error: automaticError } = await ctx.supabaseAdmin.rpc("commit_game_transition", { p_room_id: body.roomID, p_actor_device_id: body.playerID, p_action_id: crypto.randomUUID(), p_expected_version: room.server_version, p_public_state: expired.publicState, p_private_state: expired.privateState, p_deadline_at: expired.deadlineAt, p_response: automaticReceipt });
        if (rebase && !automaticError && !automatic?.ok && automatic?.error?.code === "stale_state" && attempt < maxRebaseAttempts) { room = await loadRoom(); continue; }
        if (automaticError || !automatic?.ok) throw new ApiError("deadline_commit_failed", 500);
        scheduleRealtime(roomID, expired.publicState, expired.privateState, expired.deadlineAt, Number(expired.publicState.stateVersion));
        if (body.operation === "room-state") return json(automatic);
        // A rebased command continues against the post-timeout room; its phase
        // and hand checks below decide whether it is still applicable.
        if (rebase && attempt < maxRebaseAttempts) { room = await loadRoom(); continue; }
        // Any other command was composed against the pre-timeout version. Its
        // caller must merge this snapshot and intentionally submit again.
        if (body.command?.kind === "startGame") console.warn("game-api startGame deadline forced stale response", JSON.stringify({ actionID: body.actionID, roomID, attempt, rebase, phase: swiftCase(expired.publicState.phase), loadedServerVersion: room.server_version }));
        throw new ApiError("stale_state", 409);
      }
      if (body.operation === "room-state") return json({ ok: true, serverVersion: room.server_version, deadlineAt: room.deadline_at, state: viewerState(room.public_state, room.private_state, body.playerID) });
      if (!body.command || !body.actionID || body.expectedVersion === undefined || !UUID.test(body.actionID)) throw new ApiError("malformed_command");
      // Fast-path receipts before stale checks. This mirrors the RPC's ordering and
      // is necessary when a dropped response is retried after later room changes.
      if (body.command.kind === "leaveRoom" && !member(room, body.playerID)) throw new ApiError("not_room_member", 403);
      const rejectedLeavePhase = body.command.kind === "leaveRoom" && swiftCase(room.public_state?.phase) !== "waiting";
      if (!rebase && !rejectedLeavePhase && Number(body.expectedVersion) !== Number(room.server_version)) {
        if (body.command.kind === "startGame") console.warn("game-api startGame stale version check", JSON.stringify({ actionID: body.actionID, roomID, phase: swiftCase(room.public_state?.phase), rebase, expectedVersion: body.expectedVersion, loadedServerVersion: room.server_version }));
        throw new ApiError("stale_state", 409);
      }
      // Swift JSONEncoder serializes UUID values in uppercase while
      // crypto.randomUUID() uses lowercase. UUID matching is case-insensitive.
      const roomHandID = typeof room.public_state?.handID === "string" ? room.public_state.handID.toLowerCase() : null;
      const expectedHandID = typeof body.expectedHandID === "string" ? body.expectedHandID.toLowerCase() : null;
      if (!rejectedLeavePhase && roomHandID !== expectedHandID) throw new ApiError("stale_hand", 409);
      let t; try { t = applyCommand(room.public_state, room.private_state ?? { remainingDeck: [], holeCardsByPlayer: {} }, body.playerID, body.command); } catch (e) { throw new ApiError(e instanceof Error ? e.message : "illegal_command", 409); }
      t.publicState.stateVersion = Number(room.server_version) + 1; const receipt = { state: viewerState(t.publicState, t.privateState, body.playerID), deadlineAt: t.deadlineAt };
      // For strict commands the check above guarantees this equals expectedVersion;
      // rebased commands commit against the version they were just applied to.
      const { data, error: e } = await ctx.supabaseAdmin.rpc("commit_game_transition", { p_room_id: body.roomID, p_actor_device_id: body.playerID, p_action_id: body.actionID, p_expected_version: room.server_version, p_public_state: t.publicState, p_private_state: t.privateState, p_deadline_at: t.deadlineAt, p_response: receipt });
      if (e) throw new ApiError("commit_failed", 500);
      if (data?.ok) {
        scheduleRealtime(roomID, t.publicState, t.privateState, t.deadlineAt, Number(t.publicState.stateVersion));
        return json(data);
      }
      const code = data?.error?.code;
      // Another write landed between our read and the commit. Reload and re-apply.
      if (body.command.kind === "startGame" && code === "stale_state") {
        console.warn("game-api startGame commit stale", JSON.stringify({ actionID: body.actionID, roomID, attempt, rebase, phase: swiftCase(room.public_state?.phase), expectedVersion: body.expectedVersion, attemptedVersion: room.server_version, committedVersion: data?.error?.server_version }));
      }
      if (code === "stale_state" && rebase && attempt < maxRebaseAttempts) { room = await loadRoom(); continue; }
      throw new ApiError(code ?? "commit_rejected", code === "stale_state" ? 409 : 400);
    }
  } catch (e) { const x = e instanceof ApiError ? e : new ApiError(e instanceof SyntaxError ? "malformed_body" : "internal_error", 400); return json(error(x.code, x.status).body, x.status); }
}) };
