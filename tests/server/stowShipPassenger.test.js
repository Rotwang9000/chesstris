/**
 * A piece aboard its own longship survives stow + relocate (2026-12-03).
 *
 * Rule: a dormant kingdom is lifted off the board and pasted near a new
 * home slot on return. Longships aren't stowed (they sink with the stow
 * and are rebuilt at the new mooring), so a piece standing on its ship's
 * deck is stashed with no ground under it.
 *
 * Bug: its shifted square never became the kingdom's own land, so
 * `transplantStowed` silently dropped the piece. Now a passenger goes
 * ashore onto the nearest free square of the relocated kingdom.
 */

'use strict';

const World = require('../../server/world/World');
const { collectTerritory, transplantStowed } = require('../../server/world/dormantKingdom');

function kingdomWithQueenAboard(world) {
	world.board.cells = {};
	world.chessPieces = [];
	world.players = { a: { id: 'a' } };
	world.homeZones = { a: { x: 0, z: 0, width: 8, height: 2, orientation: 0 } };
	for (let x = 0; x < 8; x++) {
		world.board.cells[`${x},0`] = [{ type: 'home', player: 'a' }, { type: 'tetromino', player: 'a' }];
	}
	world.board.cells['3,-1'] = [
		{ type: 'ship', shipId: 'w-ship-1', player: 'a', homeSeatId: 'a', world: true, readyAt: 0 },
		{ type: 'chess', player: 'a', pieceId: 'a-queen', pieceType: 'queen' },
	];
	world.board.cells['4,0'].push({ type: 'chess', player: 'a', pieceId: 'a-king', pieceType: 'king' });
	world.chessPieces.push({ id: 'a-king', type: 'KING', player: 'a', position: { x: 4, z: 0 } });
	world.chessPieces.push({ id: 'a-queen', type: 'QUEEN', player: 'a', position: { x: 3, z: -1 } });
}

describe('stowing a kingdom with a piece aboard its longship', () => {
	beforeEach(() => World.resetWorld());

	test('the passenger lands on the nearest free square of the relocated kingdom', () => {
		const world = World.getWorld();
		kingdomWithQueenAboard(world);
		const stash = collectTerritory(world, 'a');
		// Strip (as stowPlayer does), then relocate 100 squares east.
		world.board.cells = {};
		world.chessPieces = [];
		delete world.homeZones.a;
		const log = jest.spyOn(console, 'log').mockImplementation(() => {});

		const stats = transplantStowed(world, 'a', stash, { x: 100, z: 0, width: 8, height: 2, orientation: 0 });

		log.mockRestore();
		expect(stats.placedPieces).toBe(2);
		expect(world.chessPieces.map(p => p.id).sort()).toEqual(['a-king', 'a-queen']);
		const king = world.chessPieces.find(p => p.id === 'a-king');
		const queen = world.chessPieces.find(p => p.id === 'a-queen');
		expect(king.position).toEqual({ x: 104, z: 0 });
		// Was at (103,-1) over water; the nearest free land is (103,0).
		expect(queen.position).toEqual({ x: 103, z: 0 });
		expect(world.board.cells['103,0'].some(i => i.type === 'chess' && i.pieceId === 'a-queen')).toBe(true);
	});
});
