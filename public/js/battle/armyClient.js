/**
 * Battle armies, client side: how many pieces each seat starts with.
 * Mirrors server/battle/army.js (tests/ui/battleArmyClient.test.js keeps
 * the two equal). Quick battles deal 'five' (R N K Q B + 5 pawns), Tide
 * the full army, unless a battle chose its own.
 */

export const ARMY_PIECES = Object.freeze({ full: 16, half: 8, five: 10 });

export const DEFAULT_ARMY_BY_MODE = Object.freeze({ quick: 'five', tide: 'full' });

/** Pieces per seat for a new battle of `mode` (no army chosen). */
export function piecesForMode(mode) {
	const army = DEFAULT_ARMY_BY_MODE[String(mode || '').toLowerCase()] || 'full';
	return ARMY_PIECES[army];
}

/**
 * Pieces per seat in this battle (its published `armySize`, else its
 * `army`; a battle from before armies existed deals the full army).
 */
export function battlePieces(battle) {
	const size = Number(battle?.armySize);
	if (Number.isInteger(size) && size > 0) return size;
	return ARMY_PIECES[String(battle?.army || '').toLowerCase()] || ARMY_PIECES.full;
}

/** "10 pieces" */
export function piecesLabel(count) {
	return `${count} pieces`;
}
