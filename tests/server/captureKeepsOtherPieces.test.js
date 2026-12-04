/**
 * Taking a piece never costs anyone a different piece (2026-12-03 soak).
 *
 * The chess handler noted the mover's index in `world.chessPieces`, the
 * capture spliced the victim out, and the mover was written back at the
 * old index: when the victim was listed earlier (any piece of a player
 * who joined first — every world bot's), the NEXT piece was overwritten
 * by a copy of the mover. Pieces vanished without a log line (a bishop,
 * a king), the mover existed twice, and stale markers stayed on the
 * board until the integrity sweep — "it took my bishop and the square
 * looked empty".
 */

const World = require('../../server/world/World');
const BoardManager = require('../../server/game/BoardManager');
const IslandManager = require('../../server/game/IslandManager');
const ChessManager = require('../../server/game/ChessManager');
const TetrominoManager = require('../../server/game/TetrominoManager');
const { registerChessHandlers } = require('../../server/sockets/chess');

const noop = () => {};

function setup() {
	World.resetWorld({ id: 'global_game' });
	const boardManager = new BoardManager();
	const islandManager = new IslandManager();
	const chessManager = new ChessManager(boardManager, islandManager);
	const tetrominoManager = new TetrominoManager(boardManager, islandManager);
	World.upsertPlayer('p1', { color: 1 });
	World.upsertPlayer('p2', { color: 2 });
	const world = World.getWorld();
	const put = (id, type, player, x, z) => {
		world.chessPieces.push({ id, type, player, position: { x, z }, hasMoved: true, moveCount: 1, orientation: 0 });
		const cell = boardManager.getCell(world.board, x, z) || [{ type: 'tetromino', player }];
		cell.push({ type: 'chess', player, pieceId: id, pieceType: type.toLowerCase() });
		boardManager.setCell(world.board, x, z, cell);
	};
	const handlers = new Map();
	const socket = { id: 's1', on: (e, h) => handlers.set(e, h), emit: noop, to: () => ({ emit: noop }) };
	registerChessHandlers(socket, {
		playerId: 'p1',
		io: { to: () => ({ emit: noop }) },
		gameManager: { boardManager, islandManager, chessManager, tetrominoManager },
		broadcaster: { broadcastGameUpdate: noop, emitFullStateTo: noop, emitIslandDecayAnimation: noop, emitToPlayer: noop, emitCapturedBasket: noop },
		integrityService: { runIslandIntegrityPass: () => ({ changed: false, decayCells: [] }) },
		spectatorRegistry: { broadcastUpdate: noop },
		activityLog: null,
	});
	return { world, put, boardManager, move: (pieceId, x, z) => new Promise(resolve => {
		handlers.get('chess_move')({ pieceId, targetPosition: { x, z } }, resolve);
	}) };
}

test('taking a piece listed before the mover leaves every other piece alone', async () => {
	const { world, put, boardManager, move } = setup();
	// p2 joined first: its pieces come earlier in the list.
	put('p2-K', 'KING', 'p2', 10, 0);
	put('p2-P', 'PAWN', 'p2', 3, 7);
	put('p1-K', 'KING', 'p1', 0, 0);
	put('p1-R', 'ROOK', 'p1', 3, 5);
	put('p1-B', 'BISHOP', 'p1', 5, 5);
	boardManager.setCell(world.board, 3, 6, [{ type: 'tetromino', player: 'p1' }]);

	const ack = await move('p1-R', 3, 7);
	expect(ack.success).toBe(true);
	expect(world.chessPieces.map(p => p.id)).toEqual(['p2-K', 'p1-K', 'p1-R', 'p1-B']);
	expect(world.chessPieces.find(p => p.id === 'p1-R').position).toEqual({ x: 3, z: 7 });
	expect(world.chessPieces.find(p => p.id === 'p1-B').position).toEqual({ x: 5, z: 5 });
});
