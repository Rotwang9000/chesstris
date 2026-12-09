/**
 * Tide battles: band-by-band floods, the sea wall moving in, catch-up,
 * the downtime pause, and placement against the wall.
 *
 * The real World and game managers, transport and scheduling mocked
 * (same harness as battleSea.test.js).
 */

const World = require('../../server/world/World');
const Sessions = require('../../server/world/Sessions');
const BoardManager = require('../../server/game/BoardManager');
const IslandManager = require('../../server/game/IslandManager');
const ChessManager = require('../../server/game/ChessManager');
const TetrominoManager = require('../../server/game/TetrominoManager');
const cells = require('../../server/game/cells');
const { radialBand } = require('../../server/battle/geometry');
const battleRules = require('../../server/battle/rules');
const sea = require('../../server/battle/sea');
const seaPlan = require('../../server/battle/seaPlan');
const tide = require('../../server/battle/tide');
const { makeShipItem } = require('../../server/battle/shipRules');
const { createBattleManager } = require('../../server/battle/BattleManager');

let manager;
let emitted;

function buildManager() {
	const boardManager = new BoardManager();
	const islandManager = new IslandManager();
	const chessManager = new ChessManager(boardManager, islandManager);
	const tetrominoManager = new TetrominoManager(boardManager, islandManager);
	return createBattleManager({
		gameManager: { boardManager, chessManager, tetrominoManager },
		aiRunner: { startAiPlayer: () => {}, stopAiPlayer: () => {} },
		broadcaster: { broadcastGameUpdate: () => {} },
		persistence: { markDirty: () => {} },
		lifecycleService: { removePlayerCompletely: id => World.removePlayer(id) },
		io: { to: () => ({ emit: () => {} }) },
	});
}

beforeEach(() => {
	World.resetWorld();
	Sessions.clearAll();
	jest.spyOn(Sessions, 'isOnline').mockReturnValue(true);
	emitted = [];
	jest.spyOn(Sessions, 'emitToPlayerSockets').mockImplementation((playerId, event, payload) => {
		emitted.push({ playerId, event, payload });
		return 1;
	});
	jest.spyOn(console, 'log').mockImplementation(() => {});
	const world = World.getWorld();
	world.players.host1 = { id: 'host1', name: 'Hosty' };
	world.players.guest1 = { id: 'guest1', name: 'Guesty' };
	manager = buildManager();
});

afterEach(() => jest.restoreAllMocks());

function startTide() {
	const created = manager.createBattle({ hostId: 'host1', hostName: 'Hosty', seatCount: 2, mode: 'tide' });
	manager.joinBattle({ code: created.battle.code, playerId: 'guest1', playerName: 'Guesty' });
	const pub = manager.startBattle({ battleId: created.battle.id, playerId: 'host1' }).battle;
	return manager.getBattle(pub.id);
}

const key = (battle, dx, dz) => `${battle.centre.x + dx},${battle.centre.z + dz}`;
const board = () => World.getWorld().board.cells;
const isWall = (battle, cell) => Array.isArray(cell) && cell.some(i => i && i.battleRing === battle.id);
const flood = (battle, k) => seaPlan.floodAt(battle.seaPlan, battle.tide.holds, k);

describe('Tide battles', () => {
	test('start with a frozen tide plan and tell clients the holds', () => {
		const battle = startTide();
		expect(battle.mode).toBe('tide');
		expect(battle.seaPlan).toMatchObject({ v: 2, kind: 'tide', outerBand: 16, stepMs: 63750, calmMs: 180000 });
		expect(battle.tide).toEqual(sea.newTideState());
		const pub = manager.publicState(battle).sea;
		expect(pub).toMatchObject({ v: 2, kind: 'tide', holds: [], decided: -1, shorers: [], warningMs: 15000 });
		expect(pub.cellMs).toBeUndefined();
		expect(pub.startsAt).toBe(battle.startedAt + 180000);
		expect(pub.endsAt).toBe(battle.startedAt + 1200000);
	});

	test('nothing floods in the calm; then the whole outer band goes and the wall moves in', () => {
		const battle = startTide();
		const cellsNow = board();
		cellsNow[key(battle, 0, -14)] = [{ type: 'tetromino', player: battle.seats[0].seatId, color: '#123' }];
		expect(manager.seaTick({ now: flood(battle, 0) - 1 })).toBe(false);
		expect(cellsNow[key(battle, 0, -16)]).toBeDefined();

		expect(manager.seaTick({ now: flood(battle, 0) })).toBe(true);
		expect(battle.tide.flooded).toBe(0);
		for (const { dx, dz } of seaPlan.bandCells(16)[16]) expect(cellsNow[key(battle, dx, dz)]).toBeUndefined();
		// Band 15 (the old ring) still stands; band 14 is wall now.
		expect(isWall(battle, cellsNow[key(battle, 15, 0)])).toBe(true);
		for (const { dx, dz } of seaPlan.bandCells(16)[14]) expect(isWall(battle, cellsNow[key(battle, dx, dz)])).toBe(true);
		// Player terrain there was replaced by wall.
		expect(cellsNow[key(battle, 0, -14)].some(i => i.player === battle.seats[0].seatId)).toBe(false);
		// Band 13 untouched.
		expect(isWall(battle, cellsNow[key(battle, 0, -13)])).toBe(false);
	});

	test('the wall keeps home, markers and pieces; a ship stays a water gap; bands 0-2 never become wall', () => {
		const battle = startTide();
		const world = World.getWorld();
		const king = world.chessPieces.find(p => p.player === battle.seats[0].seatId && p.type === 'KING');
		const kingKey = `${king.position.x},${king.position.z}`;
		expect(cells.hasHome(board()[kingKey])).toBe(true);
		const band = radialBand(battle.centre, king.position.x, king.position.z);

		// A ship in the band: the wall goes round it.
		const shipKey = key(battle, 0, band);
		board()[shipKey] = [makeShipItem({ shipId: 'gap', player: battle.seats[1].seatId, battleId: battle.id })];

		expect(tide.raiseWall(world, battle, band)).toBeGreaterThan(0);
		const kingCell = board()[kingKey];
		expect(kingCell.map(i => i.type)).toEqual(['home', 'tetromino', 'chess']);
		expect(isWall(battle, kingCell)).toBe(true);
		expect(world.chessPieces).toContain(king);
		expect(board()[shipKey]).toHaveLength(1);
		expect(board()[shipKey][0].type).toBe('ship');
		// Raising it again changes nothing.
		expect(tide.raiseWall(world, battle, band)).toBe(0);

		// Run the whole tide (catch-up) and watch band 2.
		manager.seaTick({ now: flood(battle, 11) });
		expect(isWall(battle, board()[key(battle, 3, 0)])).toBe(true);
		manager.seaTick({ now: flood(battle, 13) });
		expect(isWall(battle, board()[key(battle, 2, 0)])).toBe(false);
	});

	test('wall is never line-cleared and a piece on it lasts until its band floods', () => {
		const battle = startTide();
		const world = World.getWorld();
		manager.seaTick({ now: flood(battle, 0) });
		const wallKey = key(battle, 0, -14);
		const wallCell = board()[wallKey];
		const { preserved } = cells.stripForLineClear(wallCell);
		expect(isWall(battle, preserved)).toBe(true);
		const bm = new BoardManager();
		expect(bm._cellHasClearableContent(world.board, battle.centre.x, battle.centre.z - 14)).toBe(false);

		const seatId = battle.seats[0].seatId;
		const rook = { id: 'wall-rook', type: 'ROOK', player: seatId, position: { x: battle.centre.x, z: battle.centre.z - 14 } };
		world.chessPieces.push(rook);
		wallCell.push({ type: 'chess', player: seatId, pieceId: rook.id, pieceType: 'rook' });
		manager.seaTick({ now: flood(battle, 1) });
		expect(world.chessPieces).toContain(rook);
		manager.seaTick({ now: flood(battle, 2) });
		expect(world.chessPieces).not.toContain(rook);
	});

	test('catch-up after a long gap applies each flood once, in order; twice changes nothing', () => {
		const battle = startTide();
		const sunk = [];
		const late = flood(battle, 6) + 1000;
		expect(manager.seaTick({ now: late })).toBe(true);
		expect(battle.tide.flooded).toBe(6);
		expect(battle.tide.decided).toBe(6);
		expect(battle.tide.holds).toEqual([0, 0, 0, 0, 0, 0, 0]);
		for (let b = 10; b <= 16; b++) {
			for (const { dx, dz } of seaPlan.bandCells(16)[b]) {
				if (board()[key(battle, dx, dz)]) sunk.push(b);
			}
		}
		expect(sunk).toEqual([]);
		expect(manager.seaTick({ now: late })).toBe(false);
		expect(manager.seaTick({ now: late + 100 })).toBe(false);
		expect(battle.tide.flooded).toBe(6);
	});

	test('placements beyond the moving wall are refused as sea_wall; inside are fine', () => {
		const battle = startTide();
		const world = World.getWorld();
		const seatId = battle.seats[0].seatId;
		const realNow = Date.now;
		try {
			Date.now = () => flood(battle, 0) + 1;
			const at13 = { x: battle.centre.x + 13, z: battle.centre.z };
			const at14 = { x: battle.centre.x + 14, z: battle.centre.z };
			expect(battleRules.validateArenaBounds(world, seatId, [at13]).valid).toBe(true);
			const refused = battleRules.validateArenaBounds(world, seatId, [at14]);
			expect(refused).toMatchObject({ valid: false, reason: 'sea_wall', message: 'The sea wall stands there now' });
			Date.now = () => flood(battle, 3) + 1;
			const drowned = battleRules.validateArenaBounds(world, seatId, [{ x: battle.centre.x + 13, z: battle.centre.z }]);
			expect(drowned).toMatchObject({ valid: false, reason: 'sunk_by_sea', message: 'The tide has taken that ground' });
		} finally {
			Date.now = realNow;
		}
	});

	test('kings in one band drown together: a draw; the battle ends by the end plus grace', () => {
		const battle = startTide();
		manager.seaTick({ now: flood(battle, 11) });
		manager.tick({ now: flood(battle, 11) + 1 });
		expect(battle.status).toBe('finished');
		expect(battle.winnerSeatId).toBeNull();
		const finished = emitted.find(e => e.event === 'battle_finished');
		expect(finished.payload.results.tiebreak).toBe('drowned_together');
		expect(finished.payload.results.standings.every(r => r.place === 1 && r.tied)).toBe(true);
	});

	test('a battle still going at the end of the tide finishes with reason sea', () => {
		const battle = startTide();
		// Nobody drowns (seat checks stubbed alive), so only the clock ends it.
		const end = sea.seaEndMs(battle);
		const world = World.getWorld();
		world.chessPieces = world.chessPieces.filter(p => p.type === 'KING');
		for (const p of world.chessPieces) p.position = { x: 0, z: 0 };
		manager.tick({ now: end + 30 * 1000 - 1 });
		expect(battle.status).toBe('active');
		manager.tick({ now: end + 30 * 1000 + 1 });
		expect(battle.status).toBe('finished');
		expect(emitted.find(e => e.event === 'battle_finished').payload.reason).toBe('sea');
	});
});

describe('downtime pause', () => {
	test('a restart pauses a v2 sea by the downtime (capped at 30 min, like the world thaw) and bumps the rev', () => {
		const battle = startTide();
		const t = battle.startedAt + 200000;
		manager.seaTick({ now: t });
		expect(battle.seaSunkUntil).toBe(t);
		const floodBefore = flood(battle, 1);
		const rev = battle.seaRev;
		const restarted = buildManager();
		restarted.init({ now: t + 60000 });
		expect(battle.seaPlan.offsetMs).toBe(60000);
		expect(battle.seaRev).toBe(rev + 1);
		expect(flood(battle, 1)).toBe(floodBefore + 60000);
		expect(battle.tide.holds).toEqual([0]);

		// A long outage pauses at most 30 min.
		restarted.init({ now: battle.seaSunkUntil + 60 * 60 * 1000 });
		expect(battle.seaPlan.offsetMs).toBe(60000 + 30 * 60 * 1000);
		expect(battle.seaRev).toBe(rev + 2);
	});

	// Review 2026-12-09: down just under the 30 min cap, the world's clocks
	// moved by the downtime + the 5 s hold, but the sea was cut at 30 min.
	test('after a thaw the sea waits exactly as long as the world clocks moved (past the 30 min cap)', () => {
		const battle = startTide();
		const t = battle.startedAt + 200000;
		manager.seaTick({ now: t });
		const shift = 30 * 60 * 1000 - 1000 + 5000;      // 29:59 down + the hold
		buildManager().init({ now: t + shift, maxPauseMs: shift + 2 * sea.SEA.TICK_MS });
		expect(battle.seaPlan.offsetMs).toBe(shift);
		// …and never more than the world moved.
		const battle2 = startTide();
		const t2 = battle2.startedAt + 200000;
		manager.seaTick({ now: t2 });
		buildManager().init({ now: t2 + 90000, maxPauseMs: 60000 });
		expect(battle2.seaPlan.offsetMs).toBe(60000);
		expect(sea.pauseSea(battle2, 10 * 60 * 1000, { maxMs: 1000 })).toBe(1000);
	});

	test('a quick (fronts) battle restarted in the calm waits out the downtime; nothing sinks twice', () => {
		const created = manager.createBattle({ hostId: 'host1', hostName: 'Hosty', seatCount: 2 });
		manager.joinBattle({ code: created.battle.code, playerId: 'guest1', playerName: 'Guesty' });
		const battle = manager.getBattle(manager.startBattle({ battleId: created.battle.id, playerId: 'host1' }).battle.id);
		manager.seaTick({ now: battle.startedAt + 10000 });
		expect(battle.seaSunkUntil).toBe(battle.startedAt + 10000);
		const startBefore = sea.seaStartMs(battle);
		buildManager().init({ now: battle.startedAt + 70000 });
		expect(sea.seaStartMs(battle)).toBe(startBefore + 60000);

		// Mid-sea: sunk cells are not sunk again after the pause.
		const mid = sea.seaStartMs(battle) + 10 * 800;
		manager.seaTick({ now: mid });
		const north = `${battle.centre.x},${battle.centre.z - 16}`;
		expect(board()[north]).toBeUndefined();
		buildManager().init({ now: mid + 5000 });
		expect(battle.seaSunkUntil).toBe(mid + 5000);
		expect(manager.seaTick({ now: mid + 5000 + 1 })).toBe(false);
	});

	test('after a restart, a client focusing the battle is told its paused sea', () => {
		const { registerBattleHandlers } = require('../../server/sockets/battle');
		const battle = startTide();
		manager.seaTick({ now: battle.startedAt + 200000 });
		const restarted = buildManager();
		restarted.init({ now: battle.startedAt + 260000 });
		const handlers = new Map();
		const sent = [];
		const socket = { data: {}, on: (event, fn) => handlers.set(event, fn), emit: (event, payload) => sent.push({ event, payload }) };
		registerBattleHandlers(socket, { playerId: 'host1', battleManager: restarted });
		const replies = [];
		handlers.get('battle_focus')({ battleId: battle.id }, r => replies.push(r));
		expect(replies[0].success).toBe(true);
		const told = sent.find(e => e.event === 'battle_sea');
		expect(told.payload.battleId).toBe(battle.id);
		expect(told.payload.sea.rev).toBe(battle.seaRev);
		expect(told.payload.sea.rev).toBeGreaterThan(0);
	});

	test('legacy v1 spiral battles are never paused; short gaps are ignored', () => {
		const battle = startTide();
		battle.seaSunkUntil = battle.startedAt + 1000;
		buildManager().init({ now: battle.startedAt + 2500 });
		expect(battle.seaPlan.offsetMs).toBe(0);

		const legacy = { mode: 'quick', status: 'active', centre: { x: 0, z: 0 }, playRadius: 14, seatCount: 2, startedAt: 0, seaSunkUntil: 50000 };
		expect(sea.pauseSea(legacy, 60000)).toBe(0);
		expect(legacy.seaSunkUntil).toBe(50000);
		expect(legacy.seaRev).toBeUndefined();
	});
});
