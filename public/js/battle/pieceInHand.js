/**
 * The piece in hand belongs to ONE identity (a battle seat, or the
 * player's kingdom in the world). When the local identity switches —
 * taking a battle seat, a rematch's new seat, going back to the world —
 * the falling tetromino, its ghost and any chess selection left over
 * from the old identity must go.
 *
 * Kept, a stale piece hovered over the OLD arena: the new seat never got
 * a piece of its own (spawns only happen while nothing is in hand), and
 * the home-view camera "panned halfway toward the waiting piece", so a
 * Rematch parked the camera over empty sea between the two arenas.
 *
 * Pure apart from the injected clean-up hooks, so it is unit-testable.
 */

/**
 * @param {object} gameState
 * @param {object} [deps] best-effort clean-up hooks (scene + UI side):
 *   cleanupCurrentTetromino, cleanupGhostPiece, clearChessSelection,
 *   cancelSkipChessTimer, cancelSkipDropTimer
 * @returns {boolean} true if a piece was in hand
 */
export function dropPieceInHand(gameState, deps = {}) {
	if (!gameState) return false;
	const hadPiece = !!gameState.currentTetromino;
	const run = (name) => {
		const fn = deps[name];
		if (typeof fn !== 'function') return;
		try { fn(gameState); } catch (_e) { /* clean-up is best-effort */ }
	};
	run('cleanupCurrentTetromino');
	run('cleanupGhostPiece');
	run('clearChessSelection');
	run('cancelSkipChessTimer');
	run('cancelSkipDropTimer');
	// Whatever the scene hooks managed, the state must not keep the piece
	// (cleanupCurrentTetromino is a no-op without a tetromino group).
	gameState.currentTetromino = null;
	gameState.currentTetrominoShapeGroup = null;
	gameState.ghostTetromino = null;
	gameState.selectedChessPiece = null;
	gameState.validMoves = [];
	gameState.processingMove = false;
	return hadPiece;
}
