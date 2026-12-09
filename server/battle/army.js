/**
 * Battle army layouts — how many pieces each seat starts with.
 *
 * The world game always deals the full chess army. A battle is short
 * (Quick 6–8 min, Tide ~20 min), so it may deal a smaller one instead
 * (2026-12-09 owner's question: "half the number of pieces… 1 of each
 * thing that has 2, a queen and 3 pawns?"). Each layout is a two-row
 * home zone: a back row of pieces, read left to right in the zone's own
 * frame (the same frame as the full army's R N B Q K B N R), and pawns
 * on the listed columns of the front row. Front-row columns without a
 * pawn are still home ground.
 *
 *   full  8 wide  R N B Q K B N R / 8 pawns        16 pieces
 *   half  5 wide  R N K Q B / pawns in front of N K Q   8 pieces
 *   five  5 wide  R N K Q B / 5 pawns              10 pieces (minichess)
 *
 * New battles deal the mode's army unless one is chosen: Quick 'five'
 * (a 2026-12-09 bot study: the same ~6 min, earlier contact, more kings
 * taken rather than drowned, less clutter on phones), Tide 'full' (it
 * has the time for the whole army). Battles saved without one: full.
 *
 * The small back row puts the king in the middle, guarded by the queen
 * and knight beside it and the pawns in front; the rook and bishop sit
 * on the open flanks, free to come out first.
 */

'use strict';

const ARMIES = Object.freeze({ FULL: 'full', HALF: 'half', FIVE: 'five' });

const SMALL_BACK_ROW = Object.freeze(['ROOK', 'KNIGHT', 'KING', 'QUEEN', 'BISHOP']);

const LAYOUTS = Object.freeze({
	[ARMIES.FULL]: Object.freeze({
		width: 8,
		backRow: Object.freeze(['ROOK', 'KNIGHT', 'BISHOP', 'QUEEN', 'KING', 'BISHOP', 'KNIGHT', 'ROOK']),
		pawnColumns: Object.freeze([0, 1, 2, 3, 4, 5, 6, 7]),
	}),
	[ARMIES.HALF]: Object.freeze({
		width: 5,
		backRow: SMALL_BACK_ROW,
		pawnColumns: Object.freeze([1, 2, 3]),
	}),
	[ARMIES.FIVE]: Object.freeze({
		width: 5,
		backRow: SMALL_BACK_ROW,
		pawnColumns: Object.freeze([0, 1, 2, 3, 4]),
	}),
});

/** New battles of each mode deal this army unless one is chosen. */
const DEFAULT_ARMY_BY_MODE = Object.freeze({ quick: ARMIES.FIVE, tide: ARMIES.FULL });

/** Is this (untrusted) value one of the armies? */
function isKnownArmy(value) {
	const v = String(value || '').trim().toLowerCase();
	return Object.prototype.hasOwnProperty.call(LAYOUTS, v);
}

/** The army a new battle of `mode` deals when none is chosen. */
function defaultArmyForMode(mode) {
	return DEFAULT_ARMY_BY_MODE[String(mode || '').toLowerCase()] || ARMIES.FULL;
}

/**
 * A new battle's army: the one asked for if it is known (`chosen`),
 * otherwise the mode's default.
 * @returns {{ army: string, chosen: boolean }}
 */
function armyForNewBattle(mode, requested) {
	if (isKnownArmy(requested)) return { army: normaliseArmy(requested), chosen: true };
	return { army: defaultArmyForMode(mode), chosen: false };
}

/** Untrusted value → a known army (unknown → full; new battles pick
 * their mode's default first, see armyForNewBattle). */
function normaliseArmy(value) {
	const v = String(value || '').trim().toLowerCase();
	return Object.prototype.hasOwnProperty.call(LAYOUTS, v) ? v : ARMIES.FULL;
}

/** The layout for an army name (unknown → full). */
function armyLayout(value) {
	return LAYOUTS[normaliseArmy(value)];
}

/** Pieces a seat starts with. */
function armySize(value) {
	const layout = armyLayout(value);
	return layout.backRow.length + layout.pawnColumns.length;
}

module.exports = {
	ARMIES,
	LAYOUTS,
	DEFAULT_ARMY_BY_MODE,
	isKnownArmy,
	defaultArmyForMode,
	armyForNewBattle,
	normaliseArmy,
	armyLayout,
	armySize,
};
