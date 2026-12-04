/**
 * A king respawning onto a crowded home never shares its square
 * (2026-12-03 soak). When every square near home holds a piece, the
 * last-resort fallback lands on one: that piece used to lose its marker
 * but stay in play, two pieces on one square. It is knocked off now —
 * unless it is another king, which is never removed this way.
 */

const World = require('../../server/world/World');
const { respawnKing } = require('../../server/king/kingLives');

function crowd(world, pieceType) {
	world.homeZones = { p1: { x: 0, z: 0, width: 8, height: 2, player: 'p1' } };
	for (let x = -8; x <= 16; x++) {
		for (let z = -8; z <= 10; z++) {
			const id = `p2-${x}-${z}`;
			world.chessPieces.push({ id, type: pieceType, player: 'p2', position: { x, z } });
			world.board.cells[`${x},${z}`] = [
				{ type: 'tetromino', player: 'p2' },
				{ type: 'chess', player: 'p2', pieceId: id, pieceType: pieceType.toLowerCase() },
			];
		}
	}
	const king = { id: 'p1-K', type: 'KING', player: 'p1', position: { x: 40, z: 40 } };
	world.chessPieces.push(king);
	world.board.cells['40,40'] = [{ type: 'tetromino', player: 'p1' }, { type: 'chess', player: 'p1', pieceId: 'p1-K', pieceType: 'king' }];
	return king;
}

beforeEach(() => {
	World.resetWorld({ id: 'global_game' });
	World.upsertPlayer('p1', {});
	World.upsertPlayer('p2', {});
	jest.spyOn(console, 'warn').mockImplementation(() => {});
	jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test('the piece under the landing square is knocked off, not left beside the king', () => {
	const world = World.getWorld();
	const king = crowd(world, 'PAWN');
	const before = world.chessPieces.length;
	respawnKing({ world, player: World.getPlayer('p1'), playerId: 'p1', piece: king });
	const { x, z } = king.position;
	const here = world.chessPieces.filter(p => p.position.x === x && p.position.z === z);
	expect(here.map(p => p.id)).toEqual(['p1-K']);
	expect(world.chessPieces).toHaveLength(before - 1);
});

test('another king is never knocked off by a respawn', () => {
	const world = World.getWorld();
	const king = crowd(world, 'KING');
	const before = world.chessPieces.length;
	respawnKing({ world, player: World.getPlayer('p1'), playerId: 'p1', piece: king });
	expect(world.chessPieces).toHaveLength(before);
});
