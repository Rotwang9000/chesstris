/**
 * Expert used to farm locally (buildSpeed 0.8, Chebyshev≤1 "attack"
 * detection) and never close on humans — capturedCount stayed 0 for
 * weeks. These cover the hunt heuristics and strategy retune.
 */

const {
	COMPUTER_DIFFICULTY,
	generateComputerStrategy,
	hasAttackOpportunity,
	hasEnemyInTheatre,
	nearestEnemyFocus,
	manhattan,
} = require('../../server/ai/strategy');
const World = require('../../server/world/World');
const Sessions = require('../../server/world/Sessions');
const BoardManager = require('../../server/game/BoardManager');
const IslandManager = require('../../server/game/IslandManager');
const ChessManager = require('../../server/game/ChessManager');
const TetrominoManager = require('../../server/game/TetrominoManager');
const { createAiActions } = require('../../server/ai/actions');

describe('AI hunt strategy', () => {
	test('Expert profile hunts instead of farming', () => {
		const easy = generateComputerStrategy(COMPUTER_DIFFICULTY.EASY);
		const hard = generateComputerStrategy(COMPUTER_DIFFICULTY.HARD);
		expect(hard.aggressiveness).toBeGreaterThan(easy.aggressiveness);
		expect(hard.explorationRate).toBeGreaterThan(easy.explorationRate);
		expect(hard.huntRadius).toBeGreaterThan(easy.huntRadius);
		expect(hard.buildSpeed).toBeLessThanOrEqual(0.45);
		expect(hard.huntRadius).toBeGreaterThanOrEqual(8);
	});

	test('hasAttackOpportunity uses huntRadius, not only adjacency', () => {
		World.resetWorld();
		Sessions.clearAll();
		const world = World.getWorld();
		world.players.ai = {
			id: 'ai',
			isComputer: true,
			strategy: generateComputerStrategy(COMPUTER_DIFFICULTY.HARD),
		};
		world.players.human = { id: 'human', name: 'Human' };
		world.chessPieces = [
			{ id: 'ak', type: 'KING', player: 'ai', position: { x: 0, z: 0 } },
			{ id: 'hk', type: 'KING', player: 'human', position: { x: 8, z: 0 } },
		];
		expect(hasAttackOpportunity(world, 'ai')).toBe(true);
		expect(hasEnemyInTheatre(world, 'ai')).toBe(true);

		world.players.ai.strategy = generateComputerStrategy(COMPUTER_DIFFICULTY.EASY);
		// Easy huntRadius is 3 — 8 cells away is outside attack range
		// but still in theatre for bridging.
		expect(hasAttackOpportunity(world, 'ai')).toBe(false);
		expect(hasEnemyInTheatre(world, 'ai')).toBe(true);
	});

	test('nearestEnemyFocus prefers opposing kings', () => {
		World.resetWorld();
		Sessions.clearAll();
		const world = World.getWorld();
		world.chessPieces = [
			{ id: 'ak', type: 'KING', player: 'ai', position: { x: 0, z: 0 } },
			{ id: 'hp', type: 'PAWN', player: 'human', position: { x: 2, z: 0 } },
			{ id: 'hk', type: 'KING', player: 'human', position: { x: 10, z: 0 } },
		];
		const focus = nearestEnemyFocus(world, 'ai');
		expect(focus.piece.id).toBe('hk');
		expect(focus.distance).toBe(manhattan({ x: 0, z: 0 }, { x: 10, z: 0 }));
	});

	test('a sheltered kingdom is no target: bots march on the next nearest, or none', () => {
		World.resetWorld();
		Sessions.clearAll();
		const world = World.getWorld();
		world.players = {
			ai: { isComputer: true },
			fresh: { shelteredUntil: Date.now() + 60000 },
			old: {},
		};
		world.chessPieces = [
			{ id: 'ak', type: 'KING', player: 'ai', position: { x: 0, z: 0 } },
			{ id: 'fk', type: 'KING', player: 'fresh', position: { x: 3, z: 0 } },
			{ id: 'ok', type: 'KING', player: 'old', position: { x: 30, z: 0 } },
		];
		expect(nearestEnemyFocus(world, 'ai').piece.id).toBe('ok');
		expect(hasAttackOpportunity(world, 'ai')).toBe(false);
		world.chessPieces.pop();
		expect(nearestEnemyFocus(world, 'ai')).toBeNull();
		world.players.fresh.shelteredUntil = 0;
		expect(nearestEnemyFocus(world, 'ai').piece.id).toBe('fk');
		expect(hasAttackOpportunity(world, 'ai')).toBe(true);
	});

	test('AI capture of a rook lands in the basket', () => {
		World.resetWorld();
		Sessions.clearAll();
		const world = World.getWorld();
		const boardManager = new BoardManager();
		const islandManager = new IslandManager();
		const chessManager = new ChessManager(boardManager, islandManager);
		const tetrominoManager = new TetrominoManager(boardManager, islandManager);
		const gameManager = { boardManager, chessManager, tetrominoManager, activityLog: null };

		world.players.ai = {
			id: 'ai', name: 'Expert', isComputer: true,
			strategy: { aggressiveness: 1, explorationRate: 0.9, huntRadius: 10 },
			capturedBasket: [],
		};
		world.players.human = { id: 'human', name: 'Human', color: '#ff0000' };

		// Contiguous strip so the AI rook can slide onto the victim.
		for (let x = 0; x <= 3; x++) {
			world.board.cells[`${x},0`] = [{ type: 'tetromino', player: 'ai', color: '#0f0' }];
		}
		world.board.cells['0,0'].push({
			type: 'chess', player: 'ai', pieceId: 'ar', pieceType: 'ROOK',
		});
		world.board.cells['3,0'] = [
			{ type: 'tetromino', player: 'human', color: '#f00' },
			{ type: 'chess', player: 'human', pieceId: 'hr', pieceType: 'ROOK' },
		];
		world.chessPieces = [
			{ id: 'ar', type: 'ROOK', player: 'ai', position: { x: 0, z: 0 } },
			{ id: 'hr', type: 'ROOK', player: 'human', position: { x: 3, z: 0 } },
		];

		const aiActions = createAiActions({
			io: { to: () => ({ emit: () => {} }) },
			gameManager,
			broadcaster: { broadcastGameUpdate: () => {} },
			integrityService: { runIslandIntegrityPass: () => {} },
			spectatorRegistry: null,
			lineClearService: { runCascade: () => Promise.resolve() },
		});

		const moved = aiActions.performStrategicChessMove('ai', null, null);
		expect(moved).toBe(true);
		expect(world.chessPieces.some(p => p && p.id === 'hr')).toBe(false);
		expect(world.players.ai.capturedBasket).toEqual([
			expect.objectContaining({
				type: 'ROOK',
				originalOwner: 'human',
				originalOwnerName: 'Human',
			}),
		]);
	});

	test('a bot never drops the piece that clears the line under its own king', () => {
		World.resetWorld();
		Sessions.clearAll();
		const world = World.getWorld();
		const boardManager = new BoardManager();
		const islandManager = new IslandManager();
		const gameManager = {
			boardManager,
			chessManager: new ChessManager(boardManager, islandManager),
			tetrominoManager: new TetrominoManager(boardManager, islandManager),
			activityLog: null,
		};
		world.players.ai = { id: 'ai', isComputer: true };
		// a row of 7 with the king on it, a gap at x=7
		for (let x = 0; x < 7; x++) world.board.cells[`${x},0`] = [{ type: 'tetromino', player: 'ai' }];
		world.board.cells['3,0'].push({ type: 'chess', player: 'ai', pieceId: 'ak', pieceType: 'king' });
		world.chessPieces = [{ id: 'ak', type: 'KING', player: 'ai', position: { x: 3, z: 0 } }];
		const before = JSON.stringify(world.board.cells);
		const ai = createAiActions({
			io: { to: () => ({ emit: () => {} }) },
			gameManager,
			broadcaster: { broadcastGameUpdate: () => {} },
			integrityService: { runIslandIntegrityPass: () => {} },
			spectatorRegistry: null,
			lineClearService: { runCascade: () => Promise.resolve() },
		});
		const dot = [[1]];
		expect(ai.wouldClearUnderOwnKing(world, 'ai', dot, 7, 0)).toBe(true);   // fills the gap: the row clears
		expect(ai.wouldClearUnderOwnKing(world, 'ai', dot, 7, 1)).toBe(false);  // elsewhere
		expect(JSON.stringify(world.board.cells)).toBe(before);                 // the probe left no trace
		// a line two rows off clears too near: the cells slide toward the
		// king and the next line of the cascade runs under it
		for (let x = 0; x < 7; x++) world.board.cells[`${x},2`] = [{ type: 'tetromino', player: 'ai' }];
		expect(ai.wouldClearUnderOwnKing(world, 'ai', dot, 7, 2)).toBe(true);
		for (let x = 0; x < 7; x++) world.board.cells[`${x},5`] = [{ type: 'tetromino', player: 'ai' }];
		expect(ai.wouldClearUnderOwnKing(world, 'ai', dot, 7, 5)).toBe(false);  // far enough away
		for (let x = 0; x < 7; x++) { delete world.board.cells[`${x},2`]; delete world.board.cells[`${x},5`]; }
		world.board.cells['3,0'].unshift({ type: 'home', player: 'ai' });       // a king at home is safe
		expect(ai.wouldClearUnderOwnKing(world, 'ai', dot, 7, 0)).toBe(false);
	});
});
