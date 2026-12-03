/**
 * Line-clear gravity slides a train of cells in order (2026-12-03).
 *
 * Rule: after a clear, every cell beyond it slides one square towards
 * its owner's king and the land stays joined. The engine moves cells
 * one at a time and a cell whose destination is still occupied stays
 * put, so the cell nearest the king has to go first.
 *
 * Bug: moves were sorted only by shift size, so equal shifts fell back
 * to board insertion order. A vertical I placed beside a clearing row
 * moved its far end first, hit its own next cell, stayed behind, and
 * the column split (1,2,3,5,6,7 instead of 2..7).
 */

'use strict';

const BoardManager = require('../../server/game/BoardManager');
const IslandManager = require('../../server/game/IslandManager');
const TetrominoManager = require('../../server/game/TetrominoManager');

const terrain = () => [{ type: 'tetromino', player: 'p1' }];

function gameWithKingAt(bm, king) {
	const game = {
		id: 'w',
		board: bm.createEmptyBoard(),
		players: { p1: { id: 'p1' } },
		homeZones: {},
		chessPieces: [{ id: 'k', type: 'KING', player: 'p1', position: king }],
	};
	game.board.cells[`${king.x},${king.z}`] = [
		...terrain(),
		{ type: 'chess', player: 'p1', pieceId: 'k', pieceType: 'king' },
	];
	return game;
}

describe('line-clear gravity keeps a sliding train joined', () => {
	test('a vertical I below a cleared row slides up whole (z axis)', () => {
		const bm = new BoardManager();
		const im = new IslandManager();
		const tm = new TetrominoManager(bm, im);
		const game = gameWithKingAt(bm, { x: 0, z: 7 });
		bm.setCell(game.board, 0, 6, terrain());
		for (let x = 0; x < 8; x++) bm.setCell(game.board, x, 5, terrain()); // the row that clears
		tm.placeTetromino(game, [[1], [1], [1], [1]], 0, 1, 'p1'); // I at z=1..4, via the real placer

		bm.checkAndClearLines(game);

		const column = [];
		for (let z = 0; z <= 7; z++) if (game.board.cells[`0,${z}`]) column.push(z);
		expect(column).toEqual([2, 3, 4, 5, 6, 7]);
		expect(im.hasPathToKing(game, 0, 2, 'p1')).toBeTruthy();
	});

	test('a horizontal I left of a cleared column slides right whole (x axis)', () => {
		const bm = new BoardManager();
		const im = new IslandManager();
		const tm = new TetrominoManager(bm, im);
		const game = gameWithKingAt(bm, { x: 7, z: 0 });
		bm.setCell(game.board, 6, 0, terrain());
		for (let z = 0; z < 8; z++) bm.setCell(game.board, 5, z, terrain()); // the column that clears
		tm.placeTetromino(game, [[1, 1, 1, 1]], 1, 0, 'p1'); // I at x=1..4

		bm.checkAndClearLines(game);

		const row = [];
		for (let x = 0; x <= 7; x++) if (game.board.cells[`${x},0`]) row.push(x);
		expect(row).toEqual([2, 3, 4, 5, 6, 7]);
	});
});
