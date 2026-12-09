/**
 * What the page does when its connection drops and comes back.
 *
 * Seen after a deploy restarted the server mid-battle (2026-12-09): the
 * page carried on with the board it had, missed everything that changed
 * while it was away (updates are deltas against the previous broadcast,
 * and a battle player never re-joins the world, so nothing ever sent it
 * a fresh snapshot), and the drop it had in flight never got its reply,
 * so every later drop was refused by its own "still submitting" flag.
 * Pieces sat on squares they had left and placements failed, each with
 * its own toast.
 *
 * Offline: the piece stops falling (a drop can't be sent) and one notice
 * says so. Back: whatever the dead connection left half-done is dropped,
 * a battle asks for a full snapshot (a world player's re-join brings
 * one), and one notice says so.
 */

export const CONNECTION_LOST_TEXT = 'Connection lost — reconnecting…';
export const RECONNECTED_TEXT = 'Reconnected!';

/**
 * @param {Object} gameState
 * @param {Object} deps
 * @param {Function} [deps.toast] showToastMessage
 */
export function noteConnectionLost(gameState, { toast } = {}) {
	if (!gameState) return;
	// Already said (a failed reconnect round doesn't say it again).
	const already = gameState.connectionLost === true;
	gameState.connectionLost = true;
	if (!already && typeof toast === 'function') toast(CONNECTION_LOST_TEXT, 4000);
}

/**
 * @param {Object} gameState
 * @param {Object} deps
 * @param {Function} [deps.toast] showToastMessage
 * @param {Function} [deps.requestFullState] ask the server for a snapshot
 * @param {Function} [deps.clearInFlightMove] drop the optimistic move pin
 * @param {Function} [deps.clearAirbornePieces] land any winged pieces
 * @returns {{ wasLost: boolean, fullStateRequested: boolean }}
 */
export function recoverAfterReconnect(gameState, deps = {}) {
	const out = { wasLost: false, fullStateRequested: false };
	if (!gameState) return out;
	const wasLost = gameState.connectionLost === true;
	out.wasLost = wasLost;
	gameState.connectionLost = false;
	// NetworkManager.initialize() re-emits 'connect' on an already-live
	// socket (PLAY, lite mode, world preview). Nothing was lost then, and
	// clearing the flags would let a second drop race one in flight.
	if (!wasLost) return out;
	// A drop or move sent on the dead socket was failed when it went
	// (NetworkManager.failPendingRequests); these flags must not
	// outlive it and refuse the next one.
	gameState.isSubmittingTetrominoPlacement = false;
	gameState.processingMove = false;
	try { deps.clearInFlightMove?.(gameState); } catch (_e) { /* best-effort */ }
	// Wings raised for a clear whose outcome never arrived: the snapshot
	// puts the pieces where they really are.
	try { deps.clearAirbornePieces?.(); } catch (_e) { /* best-effort */ }
	if (gameState.activeBattle && typeof deps.requestFullState === 'function') {
		try { out.fullStateRequested = deps.requestFullState() !== false; } catch (_e) { /* next reconnect */ }
	}
	if (wasLost && typeof deps.toast === 'function') deps.toast(RECONNECTED_TEXT, 2000);
	return out;
}
