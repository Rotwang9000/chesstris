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

const state = { frozen: false, at: 0, reason: null, expectedMs: EXPECTED_RESTART_MS };

function isFrozen() {
	return state.frozen;
}

/**
 * Freeze. Idempotent: a second signal keeps the first freeze's time.
 * @returns {{reason:string, at:number, expectedMs:number}} the broadcast payload
 */
function enter({ reason = 'restart', now = Date.now(), expectedMs = EXPECTED_RESTART_MS } = {}) {
	if (!state.frozen) {
		state.frozen = true;
		state.at = now;
		state.reason = reason;
		state.expectedMs = expectedMs;
	}
	return payload();
}

/** What `server_freeze` carries. */
function payload() {
	return { reason: state.reason || 'restart', at: state.at, expectedMs: state.expectedMs };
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
}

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
	isFrozen,
	enter,
	payload,
	refusal,
	reset,
	attachFreezeGuard,
};
