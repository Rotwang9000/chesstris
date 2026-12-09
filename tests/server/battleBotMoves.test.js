/**
 * Battle bots must actually PLAY — regression tests for the "computer
 * player never moves its pieces in battle mode" report.
 *
 * Root cause: the old strategic chess mover sampled random cells from
 * the WHOLE board as move targets. A battle arena is a small island
 * ~2,000 cells from the organic world, so over 80 samples virtually
 * none landed anywhere near the bot's pieces — chess ticks were pure
 * no-ops. The mover now enumerates moves outward from each piece, so
 * an arena bot finds its legal moves on the first tick.
 */

const World = require('../../server/world/World');
const Sessions = require('../../server/world/Sessions');
const BoardManager = require('../../server/game/BoardManager');
const IslandManager = require('../../server/game/IslandManager');
const ChessManager = require('../../server/game/ChessManager');
const TetrominoManager = require('../../server/game/TetrominoManager');
const { createBattleManager } = require('../../server/battle/BattleManager');
const { createAiActions } = require('../../server/ai/actions');

describe('battle bot gameplay', () => {
	let manager;
	let aiActions;
	let boardManager;
	let botSeatId;
	let battle;

	beforeEach(() => {
		World.resetWorld();
		Sessions.clearAll();
		const world = World.getWorld();
		world.players.host1 = { id: 'host1', name: 'Hosty' };

		boardManager = new BoardManager();
		const islandManager = new IslandManager();
		const chessManager = new ChessManager(boardManager, islandManager);
		const tetrominoManager = new TetrominoManager(boardManager, islandManager);
		const gameManager = { boardManager, chessManager, tetrominoManager, activityLog: null };

		manager = createBattleManager({
			gameManager,
			aiRunner: { startAiPlayer: () => {}, stopAiPlayer: () => {} },
			broadcaster: { broadcastGameUpdate: () => {} },
			persistence: { markDirty: () => {} },
			lifecycleService: { removePlayerCompletely: id => World.removePlayer(id) },
			io: { to: () => ({ emit: () => {} }) },
		});

		aiActions = createAiActions({
			io: { to: () => ({ emit: () => {} }) },
			gameManager,
			broadcaster: { broadcastGameUpdate: () => {} },
			integrityService: { runIslandIntegrityPass: () => {} },
			spectatorRegistry: null,
			lineClearService: { runCascade: () => Promise.resolve() },
		});

		const created = manager.createBattle({ hostId: 'host1', hostName: 'Hosty', seatCount: 2 });
		const started = manager.startBattle({ battleId: created.battle.id, playerId: 'host1' });
		battle = started.battle;
		botSeatId = battle.seats.find(s => s.isAi).seatId;
	});

	test('fresh arena: no chess move exists yet, but a tetromino placement succeeds', () => {
		// Every home-zone cell is occupied by a piece and the gap between
		// the seats is open water — chess is genuinely impossible.
		const moved = aiActions.performStrategicChessMove(botSeatId, null, null);
		expect(moved).toBe(false);

		// The bot's real first action is building terrain.
		const placed = aiActions.performStrategicTetrominoPlacement(botSeatId);
		expect(placed).toBe(true);

		const world = World.getWorld();
		const botCells = Object.entries(world.board.cells).filter(([, contents]) =>
			Array.isArray(contents) && contents.some(
				item => item && item.player === botSeatId && item.type === 'tetromino'
			)
		);
		expect(botCells.length).toBeGreaterThanOrEqual(4);
	});

	test('with terrain in front of the pawns, the bot finds a chess move on the first try', () => {
		const world = World.getWorld();
		const zone = world.homeZones[botSeatId];
		expect(zone).toBeTruthy();

		// Lay a bot-owned strip directly in front of the pawn row so
		// pawn-forward becomes legal (mirrors what its tetrominoes do).
		// Orientation 0 ⇒ pawns advance +z (bot is the north seat).
		const pawnRow = zone.orientation === 0 ? zone.z + 1 : zone.z;
		const stripZ = zone.orientation === 0 ? pawnRow + 1 : pawnRow - 1;
		for (let dx = 0; dx < zone.width; dx++) {
			world.board.cells[`${zone.x + dx},${stripZ}`] = [{
				type: 'tetromino', player: botSeatId, color: '#123456',
			}];
		}

		const before = world.chessPieces
			.filter(p => String(p.player) === botSeatId)
			.map(p => `${p.id}@${p.position.x},${p.position.z}`)
			.join('|');

		const moved = aiActions.performStrategicChessMove(botSeatId, null, null);
		expect(moved).toBe(true);

		const after = world.chessPieces
			.filter(p => String(p.player) === botSeatId)
			.map(p => `${p.id}@${p.position.x},${p.position.z}`)
			.join('|');
		expect(after).not.toBe(before);
	});

	test('the bot prefers capturing an adjacent enemy piece', () => {
		const world = World.getWorld();
		const zone = world.homeZones[botSeatId];
		const pawnRow = zone.orientation === 0 ? zone.z + 1 : zone.z;
		const stepZ = zone.orientation === 0 ? 1 : -1;

		// Enemy piece diagonally in front of a bot pawn (a legal pawn
		// capture) on a real board cell.
		const humanSeatId = battle.seats.find(s => !s.isAi).seatId;
		const targetX = zone.x + 3;
		const targetZ = pawnRow + stepZ;
		world.board.cells[`${targetX + 1},${targetZ}`] = [
			{ type: 'tetromino', player: humanSeatId, color: '#abcdef' },
			{ type: 'chess', player: humanSeatId, pieceId: 'victim-1', pieceType: 'ROOK' },
		];
		world.chessPieces.push({
			id: 'victim-1', type: 'ROOK', player: humanSeatId,
			position: { x: targetX + 1, z: targetZ },
		});

		// Aggressive strategy ⇒ captures always preferred.
		World.getPlayer(botSeatId).strategy = {
			aggressiveness: 1, defensiveness: 0.5, buildSpeed: 0.5, kingProtection: 0.5,
		};

		const moved = aiActions.performStrategicChessMove(botSeatId, null, null);
		expect(moved).toBe(true);
		expect(world.chessPieces.some(p => p && p.id === 'victim-1')).toBe(false);
	});
	describe('king-pull never outranks taking a king', () => {
		const sea = require('../../server/battle/sea');
		let humanSeatId;
		let setup;

		// Bot king on a square the sea reaches in 25 s, with an enemy piece
		// and two empty squares round it that the sea reaches later.
		const stage = (victimType) => {
			const world = World.getWorld();
			humanSeatId = battle.seats.find(s => !s.isAi).seatId;
			const record = world.battles[String(battle.id)];
			expect(record.seaPlan).toBeTruthy();
			const { centre } = record;
			const sinkOf = (x, z) => sea.sinkAtMs(record, x, z);
			const near = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
			let found = null;
			expect(Number.isFinite(sinkOf(centre.x, centre.z))).toBe(true);
			for (let dx = -6; dx <= 6 && !found; dx++) {
				for (let dz = -6; dz <= 6 && !found; dz++) {
					const k = { x: centre.x + dx, z: centre.z + dz };
					const later = near.map(([ox, oz]) => ({ x: k.x + ox, z: k.z + oz }))
						.filter(c => sinkOf(c.x, c.z) > sinkOf(k.x, k.z) + 5000);
					if (later.length >= 3) found = { king: k, victim: later[0], free: later.slice(1, 3) };
				}
			}
			expect(found).toBeTruthy();
			world.board.cells = {};
			world.chessPieces = [];
			const ground = player => ({ type: 'tetromino', player, color: '#123456' });
			const put = (at, player, extra) => {
				world.board.cells[`${at.x},${at.z}`] = [ground(player)].concat(extra ? [extra] : []);
			};
			put(found.king, botSeatId, { type: 'chess', player: botSeatId, pieceId: 'bot-king', pieceType: 'KING' });
			put(found.victim, humanSeatId, { type: 'chess', player: humanSeatId, pieceId: 'victim', pieceType: victimType });
			found.free.forEach(at => put(at, botSeatId));
			world.chessPieces.push(
				{ id: 'bot-king', type: 'KING', player: botSeatId, position: { ...found.king } },
				{ id: 'victim', type: victimType, player: humanSeatId, position: { ...found.victim } },
			);
			jest.spyOn(Date, 'now').mockReturnValue(sinkOf(found.king.x, found.king.z) - 25000);
			return found;
		};
		const botKing = () => World.getWorld().chessPieces.find(p => p && p.id === 'bot-king');
		const victimLeft = () => World.getWorld().chessPieces.some(p => p && p.id === 'victim');

		afterEach(() => jest.restoreAllMocks());

		test('a calm bot (no capture preferred this tick) still takes the enemy king', () => {
			setup = stage('KING');
			World.getPlayer(botSeatId).strategy = {
				aggressiveness: 0, defensiveness: 0.5, buildSpeed: 0.5, kingProtection: 0.5,
			};
			// 0.99: no capture preferred, and the jitter takes the LAST
			// entry of its window (a king-pull move before the fix).
			jest.spyOn(Math, 'random').mockReturnValue(0.99);
			expect(aiActions.performStrategicChessMove(botSeatId, null, null)).toBe(true);
			expect(botKing().position).toEqual(setup.victim);
			expect(victimLeft()).toBe(false);
		});

		test('a tick that prefers captures takes the piece before pulling the king', () => {
			setup = stage('ROOK');
			World.getPlayer(botSeatId).strategy = {
				aggressiveness: 1, defensiveness: 0.5, buildSpeed: 0.5, kingProtection: 0.5,
			};
			jest.spyOn(Math, 'random').mockReturnValue(0.99);
			expect(aiActions.performStrategicChessMove(botSeatId, null, null)).toBe(true);
			expect(victimLeft()).toBe(false);
		});

		test('otherwise the king is pulled to ground the sea reaches later', () => {
			setup = stage('ROOK');
			World.getPlayer(botSeatId).strategy = {
				aggressiveness: 0, defensiveness: 0.5, buildSpeed: 0.5, kingProtection: 0.5,
			};
			jest.spyOn(Math, 'random').mockReturnValue(0.99);
			expect(aiActions.performStrategicChessMove(botSeatId, null, null)).toBe(true);
			expect(victimLeft()).toBe(true);
			expect(setup.free).toContainEqual(botKing().position);
		});
	});
});
