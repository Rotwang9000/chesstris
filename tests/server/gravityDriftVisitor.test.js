/**
 * World drift waits while a visitor stands on the drifting kingdom
 * (2026-12-03).
 *
 * Rule: world gravity slowly drifts an abandoned, far-flung kingdom one
 * square towards the others — its cells, pieces and home zone together.
 * It moves whole cells but only the drifting player's piece records, so
 * a footprint cell that also holds another player's items (a raider on
 * the kingdom's ground) can't be shifted safely.
 *
 * Bug: the shift went ahead and dragged the raider's chess marker a
 * square away from its record; the integrity sweep then saw two markers
 * for one piece. Now `isShiftSafe` refuses and drift just waits.
 */

'use strict';

const World = require('../../server/world/World');
const { collectPlayerFootprint, isShiftSafe } = require('../../server/world/gravity');

function kingdomRow(world) {
	world.board.cells = {};
	world.chessPieces = [];
	world.homeZones = { a: { x: 100, z: 0, width: 8, height: 2 } };
	world.players = { a: { id: 'a' }, b: { id: 'b' } };
	for (let x = 100; x <= 103; x++) world.board.cells[`${x},0`] = [{ type: 'tetromino', player: 'a' }];
}

describe('world drift and visitors', () => {
	beforeEach(() => World.resetWorld());

	test("refuses to shift a kingdom with another player's raider on it", () => {
		const world = World.getWorld();
		kingdomRow(world);
		world.chessPieces.push({ id: 'b-rook', type: 'ROOK', player: 'b', position: { x: 101, z: 0 } });
		world.board.cells['101,0'].push({ type: 'chess', player: 'b', pieceId: 'b-rook', pieceType: 'rook' });

		const footprint = collectPlayerFootprint(world, 'a');
		expect(isShiftSafe(world, footprint, -1, 0)).toBe(false);
	});

	test('drifts as normal once the kingdom is all its own', () => {
		const world = World.getWorld();
		kingdomRow(world);
		world.chessPieces.push({ id: 'a-king', type: 'KING', player: 'a', position: { x: 101, z: 0 } });
		world.board.cells['101,0'].push({ type: 'chess', player: 'a', pieceId: 'a-king', pieceType: 'king' });

		const footprint = collectPlayerFootprint(world, 'a');
		expect(isShiftSafe(world, footprint, -1, 0)).toBe(true);
	});
});
