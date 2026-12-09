/**
 * The realm frozen for a restart.
 *
 * A deploy used to restart the server in the middle of play (2026-12-09
 * 08:09: SIGINT, the battle restored from disk a second later): the
 * clocks ran on while the server was away, and the player came back to
 * a floating piece, refused placements and a flurry of errors. The
 * owner's idea: "when the server is going for a restart we turn
 * everything in the game to ice and so it can resume cleanly".
 *
 * So on SIGINT / SIGTERM the server first FREEZES: nothing advances
 * (every loop and timer that moves play stops), every game action is
 * refused with `{ success: false, error: 'frozen', reason: 'frozen' }`,
 * and every page is told (`server_freeze`) so it can turn to ice. The
 * world is saved with `frozenAt`; on boot every play clock is moved on
 * by however long it was frozen (world/worldClock.js), so the game
 * resumes exactly where it stopped.
 *
 * Back from the restart, the server stays frozen a few seconds more
 * (worldClock.THAW_HOLD_MS, serverFreeze.holdAfterThaw): entered again
 * with `resumeAt`, left with `leaveHold()` at that moment. Pages coming
 * back may re-join meanwhile (HOLD_ALLOWED_EVENTS); play waits.
 *
 * Pure state (no Node APIs): the offline engine bundles services.js and
 * the AI runner reads `isFrozen()`.
 */

'use strict';

/** Socket events that change the game: refused while frozen. Reads
 * (state, battle_state, pause_status, activity log, spectating) still
 * answer, so a page can show what it has. */
const FROZEN_EVENTS = Object.freeze(new Set([
	// tetrominoes
	'tetromino_placed', 'request_tetromino', 'draw_piece', 'skip_chess_move',
	// chess
	'chess_move', 'promote_pawn', 'redeem_promotion', 'deploy_promotion',
	'detonate_pawn', 'launch_promotion_ship', 'king_duel_response',
	// longships
	'ship_sail',
	// battles
	'battle_create', 'battle_join', 'battle_leave', 'battle_quickmatch',
	'battle_start', 'battle_resume',
	// kingdom / lifecycle
	'join_game', 'create_game', 'restart_game', 'exit_game', 'disconnect_game',
	'restore_kingdom', 'pause_player', 'resume_player', 'change_name', 'dev_add_ai',
]));

const FROZEN_TEXT = 'The realm is frozen for a moment — back shortly.';

/** How long a restart is expected to take (the page's hint, not a promise). */
const EXPECTED_RESTART_MS = 10 * 1000;

const state = { frozen: false, at: 0, reason: null, expectedMs: EXPECTED_RESTART_MS, resumeAt: 0 };

function isFrozen() {
	return state.frozen;
}

/** Frozen only for the hold after a thaw (it ends by itself)? */
function isHolding() {
	return state.frozen && state.resumeAt > 0;
}

/**
 * Freeze. Idempotent: a second signal keeps the first freeze's time.
 *
 * `resumeAt` (epoch ms) marks the hold after a thaw: frozen until then
 * (serverFreeze.holdAfterThaw calls `leaveHold()`). A restart freeze
 * arriving during a hold takes over: it no longer ends by itself.
 *
 * @returns {{reason:string, at:number, expectedMs:number, resumeAt?:number, resumeInMs?:number}}
 *   the broadcast payload
 */
function enter({ reason = 'restart', now = Date.now(), expectedMs = EXPECTED_RESTART_MS, resumeAt = 0 } = {}) {
	const hold = Number(resumeAt) > 0 ? Number(resumeAt) : 0;
	if (!state.frozen || (state.resumeAt > 0 && !hold)) {
		state.frozen = true;
		state.at = now;
		state.reason = reason;
		state.expectedMs = expectedMs;
		state.resumeAt = hold;
	}
	return payload(now);
}

/** When the hold after a thaw ends (epoch ms), or 0 when not in one. */
function holdResumeAt() {
	return isHolding() ? state.resumeAt : 0;
}

/**
 * "Now" for a play clock started during the hold: the moment play
 * resumes (the world's clocks already stand there — the thaw moved them
 * by the hold). Outside a hold, simply now.
 */
function playNow(now = Date.now()) {
	return isHolding() ? Math.max(now, state.resumeAt) : now;
}

/**
 * The hold after a thaw is over: play resumes. Does nothing (false) if
 * the realm is not in a hold — a restart froze it again meanwhile.
 */
function leaveHold() {
	if (!isHolding()) return false;
	state.frozen = false;
	state.at = 0;
	state.reason = null;
	state.expectedMs = EXPECTED_RESTART_MS;
	state.resumeAt = 0;
	return true;
}

/**
 * What `server_freeze` carries. During the hold after a thaw it also
 * says when play resumes: `resumeInMs` is relative (a page's own clock
 * may be off), `resumeAt` the server's epoch ms.
 */
function payload(now = Date.now()) {
	const out = { reason: state.reason || 'restart', at: state.at, expectedMs: state.expectedMs };
	if (state.resumeAt > 0) {
		out.resumeAt = state.resumeAt;
		out.resumeInMs = Math.max(0, state.resumeAt - now);
	}
	return out;
}

/** The answer to a game action while frozen. */
function refusal() {
	return { success: false, error: 'frozen', reason: 'frozen', message: FROZEN_TEXT };
}

/** Tests only. */
function reset() {
	state.frozen = false;
	state.at = 0;
	state.reason = null;
	state.expectedMs = EXPECTED_RESTART_MS;
	state.resumeAt = 0;
}

/**
 * Let in during the hold after a thaw: a page coming back (or reloading
 * into the new build) re-joins the world or its battle, so it is in
 * place when play resumes. Nothing here moves play.
 */
const HOLD_ALLOWED_EVENTS = Object.freeze(new Set(['join_game', 'battle_resume', 'restore_kingdom']));

/**
 * Refuse game actions on this socket while frozen (Socket.IO inbound
 * middleware, after packetShape so the ack is the packet's last item).
 * A refused packet never reaches its handler.
 */
function attachFreezeGuard(socket) {
	if (!socket || typeof socket.use !== 'function') return;
	socket.use((packet, next) => {
		if (!state.frozen) return next();
		const eventName = Array.isArray(packet) ? packet[0] : undefined;
		if (!FROZEN_EVENTS.has(eventName)) return next();
		if (state.resumeAt > 0 && HOLD_ALLOWED_EVENTS.has(eventName)) return next();
		const ack = packet[packet.length - 1];
		if (packet.length > 1 && typeof ack === 'function') {
			try { ack(refusal()); } catch (_e) { /* the socket is closing */ }
		}
		// (no next(): the handler never runs)
	});
}

module.exports = {
	FROZEN_EVENTS,
	FROZEN_TEXT,
	EXPECTED_RESTART_MS,
	HOLD_ALLOWED_EVENTS,
	isFrozen,
	isHolding,
	holdResumeAt,
	playNow,
	enter,
	leaveHold,
	payload,
	refusal,
	reset,
	attachFreezeGuard,
};
