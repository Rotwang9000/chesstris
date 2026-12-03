/**
 * A paused player's ground stays a gap for line clears even with a
 * visitor standing on it (2026-12-03).
 *
 * Rule: a paused player's footprint is frozen — the line-clear scan
 * treats their cells as gaps so nobody can wipe them out while they're
 * away. Pieces may still stand on those cells, but the cells stay theirs
 * (`transferOwnership` skips paused owners), so a visitor leaves the
 * cell mixed: [paused p's terrain, q's chess marker].
 *
 * Bug: the check used `cells.getOwner`, which returns null for a mixed
 * cell, so the row cleared straight through the paused player's land.
 */

'use strict';

const BoardManager = require('../../server/game/BoardManager');

function rowWithVisitorOnPausedGround(bm) {
	const game = {
		id: 'w',
		board: bm.createEmptyBoard(),
		homeZones: {},
		players: { p: { id: 'p', paused: true }, q: { id: 'q' } },
		chessPieces: [{ id: 'q-rook', type: 'ROOK', player: 'q', position: { x: 7, z: 0 } }],
	};
	for (let x = 0; x < 7; x++) bm.setCell(game.board, x, 0, [{ type: 'tetromino', player: 'q' }]);
	bm.setCell(game.board, 7, 0, [
		{ type: 'tetromino', player: 'p' },
		{ type: 'chess', player: 'q', pieceId: 'q-rook', pieceType: 'rook' },
	]);
	return game;
}

describe("a paused player's ground under a visitor", () => {
	test('is still a gap, so the row does not clear', () => {
		const bm = new BoardManager();
		const game = rowWithVisitorOnPausedGround(bm);

		expect(bm.findClearableLines(game).rows).toEqual([]);
		bm.checkAndClearLines(game);
		expect(game.board.cells['7,0']).toEqual([
			{ type: 'tetromino', player: 'p' },
			{ type: 'chess', player: 'q', pieceId: 'q-rook', pieceType: 'rook' },
		]);
		expect(game.board.cells['0,0']).toBeTruthy();
	});

	test('clears as normal once its owner is back', () => {
		const bm = new BoardManager();
		const game = rowWithVisitorOnPausedGround(bm);
		game.players.p.paused = false;

		expect(bm.findClearableLines(game).rows).toEqual([0]);
	});
});
