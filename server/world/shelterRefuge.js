'use strict';

/**
 * A sheltered kingdom (world/captureShield.js) loses no pieces to the
 * board itself while its shelter lasts: a piece a line clear would drop
 * in the water or knock off (game/BoardManager.js), or one aboard a
 * longship hemmed in by land (world/worldShipService.js), steps to the
 * nearest free square of its own ground instead.
 */

const cells = require('../game/cells');
const captureShield = require('./captureShield');
const { findNearestOwnedCell } = require('../game/territory');
const { cellHasShip } = require('../battle/shipRules');

/** How far a sheltered piece may step to dodge a line clear's loss. */
const SHELTER_REFUGE_RADIUS = 6;

/**
 * A sheltered kingdom (world/captureShield.js) loses no pieces to a line
 * clear: the nearest free square of its own ground for `piece`, or null
 * (not sheltered, or nowhere near to go).
 */
function shelterRefuge(game, piece) {
	if (!piece || piece.player == null || !piece.position) return null;
	if (!captureShield.isSheltered(game, piece.player)) return null;
	const cellsMap = game.board && game.board.cells ? game.board.cells : {};
	const spot = findNearestOwnedCell(game, piece.player, {
		target: piece.position,
		skip: (x, z) => {
			const items = cellsMap[`${x},${z}`];
			return !Array.isArray(items)
				|| items.some(i => i && i.type === cells.CHESS_TYPE)
				|| cellHasShip(items)
				|| !items.some(cells.isStandableItem);
		},
	});
	if (!spot) return null;
	const far = Math.max(Math.abs(spot.x - piece.position.x), Math.abs(spot.z - piece.position.z));
	return far <= SHELTER_REFUGE_RADIUS ? spot : null;
}

module.exports = { shelterRefuge, SHELTER_REFUGE_RADIUS };
