/**
 * Sudden death (server/battle/suddenDeath.js): the fair sea takes kings
 * that never moved in the same millisecond. That used to be a draw; now
 * the sea halts just before and the first capture — or, failing one, the
 * bigger army — decides the battle (owner, 2026-12-09).
 */

const World = require('../../server/world/World');
const Sessions = require('../../server/world/Sessions');
const BoardManager = require('../../server/game/BoardManager');
const IslandManager = require('../../server/game/IslandManager');
const ChessManager = require('../../server/game/ChessManager');
const TetrominoManager = require('../../server/game/TetrominoManager');
const pieces = require('../../server/game/pieces');
const sea = require('../../server/battle/sea');
const suddenDeath = require('../../server/battle/suddenDeath');
const { triageForSea } = require('../../server/ai/actions');
const { createBattleManager } = require('../../server/battle/BattleManager');

const { SUDDEN_DEATH } = suddenDeath;

describe('suddenDeath helpers', () => {
	const king = (x, z) => ({ position: { x, z } });

	test('due only when every standing king sinks at one moment, within the lead', () => {
		const battle = {};
		const sinkAt = (x) => (x < 100 ? 10000 : 10400);
		const same = [{ seatId: 'a', king: king(1, 0) }, { seatId: 'b', king: king(2, 0) }];
		expect(suddenDeath.dueToStart(battle, same, sinkAt, 10000 - SUDDEN_DEATH.LEAD_MS - 1)).toBeNull();
		expect(suddenDeath.dueToStart(battle, same, sinkAt, 10000 - SUDDEN_DEATH.LEAD_MS)).toBe(10000);
		const apart = [{ seatId: 'a', king: king(1, 0) }, { seatId: 'b', king: king(200, 0) }];
		expect(suddenDeath.dueToStart(battle, apart, sinkAt, 9000)).toBeNull();
		// One seat standing, a king missing, already under, or once begun: never.
		expect(suddenDeath.dueToStart(battle, same.slice(0, 1), sinkAt, 9000)).toBeNull();
		expect(suddenDeath.dueToStart(battle, [same[0], { seatId: 'b', king: null }], sinkAt, 9000)).toBeNull();
		expect(suddenDeath.dueToStart(battle, same, sinkAt, 10000)).toBeNull();
		expect(suddenDeath.dueToStart({ suddenDeath: { outcome: 'level' } }, same, sinkAt, 9000)).toBeNull();
	});

	test('material: P1 N3 B3 R5 Q9, kings nothing; a shared top is no winner', () => {
		const army = (player, types) => types.map(type => ({ player, type }));
		const material = suddenDeath.materialBySeat(
			[...army('a', ['KING', 'QUEEN', 'PAWN']), ...army('b', ['KING', 'ROOK', 'BISHOP', 'KNIGHT']), ...army('x', ['QUEEN'])],
			['a', 'b'],
		);
		expect(material).toEqual({ a: 10, b: 11 });
		expect(suddenDeath.materialWinner(material)).toBe('b');
		expect(suddenDeath.materialWinner({ a: 10, b: 10 })).toBeNull();
		expect(suddenDeath.materialWinner({ a: 10, b: 10, c: 12 })).toBe('c');
	});

	test('a playtest sea runs it faster, never under 10 s', () => {
		expect(suddenDeath.durationFor({ seaPlan: { timeScale: 1 } })).toBe(60000);
		expect(suddenDeath.durationFor({ seaPlan: { timeScale: 0.5 } })).toBe(30000);
		expect(suddenDeath.durationFor({ seaPlan: { timeScale: 0.05 } })).toBe(10000);
		expect(suddenDeath.durationFor({})).toBe(60000);
	});
});

describe('BattleManager — sudden death', () => {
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
		jest.spyOn(Sessions, 'isOnline').mockImplementation(() => true);
		emitted = [];
		jest.spyOn(Sessions, 'emitToPlayerSockets').mockImplementation((playerId, ev, payload) => {
			emitted.push({ playerId, ev, payload });
			return 1;
		});
		jest.spyOn(console, 'log').mockImplementation(() => {});
		const world = World.getWorld();
		world.players.host1 = { id: 'host1', name: 'Hosty' };
		world.players.guest1 = { id: 'guest1', name: 'Guesty' };
		manager = buildManager();
	});

	afterEach(() => jest.restoreAllMocks());

	function start(mode = 'quick') {
		const created = manager.createBattle({ hostId: 'host1', hostName: 'Hosty', seatCount: 2, mode });
		manager.joinBattle({ code: created.battle.code, playerId: 'guest1', playerName: 'Guesty' });
		const pub = manager.startBattle({ battleId: created.battle.id, playerId: 'host1' }).battle;
		return manager.getBattle(pub.id);
	}

	const world = () => World.getWorld();
	const kingOf = seat => world().chessPieces.find(p => p.player === seat.seatId && p.type === 'KING');
	const sinkOf = (battle, seat) => sea.sinkAtMs(battle, kingOf(seat).position.x, kingOf(seat).position.z);
	const pieceOf = (seat, type) => world().chessPieces.find(p => p.player === seat.seatId && p.type === type);
	const finishedEvent = () => emitted.find(e => e.ev === 'battle_finished');

	function stepKingInward(battle, seat) {
		const king = kingOf(seat);
		king.position = { x: king.position.x, z: king.position.z + Math.sign(battle.centre.z - king.position.z) };
	}

	/** Run to just inside the lead: sudden death starts. Returns its start time. */
	function reachSuddenDeath(battle) {
		const t = sinkOf(battle, battle.seats[0]);
		const now = t - SUDDEN_DEATH.LEAD_MS + 100;
		manager.seaTick({ now });
		return { t, now };
	}

	test('starts just before kings that never moved would drown together, and halts the sea', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const t = sinkOf(battle, a);
		expect(sinkOf(battle, b)).toBe(t);

		// Not yet: further off than the lead.
		manager.seaTick({ now: t - SUDDEN_DEATH.LEAD_MS - 500 });
		expect(battle.suddenDeath).toBeUndefined();

		const now = t - SUDDEN_DEATH.LEAD_MS + 100;
		const rev = Number(battle.seaRev) || 0;
		manager.seaTick({ now });
		expect(battle.suddenDeath).toMatchObject({
			startedAt: now, endsAt: now + 60000, seats: [a.seatId, b.seatId], winnerSeatId: null, outcome: null,
		});
		// The sea halted: every later sink time moved by the minute.
		expect(sinkOf(battle, a)).toBe(t + 60000);
		expect(battle.seaRev).toBe(rev + 1);
		const told = emitted.filter(e => e.ev === 'battle_sea');
		expect(told.map(e => e.playerId).sort()).toEqual(['guest1', 'host1']);
		expect(told[0].payload.sea.suddenDeath).toMatchObject({ startedAt: now, endsAt: now + 60000, outcome: null });
		expect(manager.publicState(battle).sea.suddenDeath).toMatchObject({ endsAt: now + 60000 });

		// Half a minute on, the kings' squares are still there.
		const cells = world().board.cells;
		manager.seaTick({ now: now + 30000 });
		expect(cells[`${kingOf(a).position.x},${kingOf(a).position.z}`]).toBeDefined();
		expect(kingOf(a)).toBeDefined();
		expect(kingOf(b)).toBeDefined();
		expect(battle.status).toBe('active');
	});

	test('not when one king would drown first: that is a fair win', () => {
		const battle = start();
		stepKingInward(battle, battle.seats[1]);
		const first = Math.min(sinkOf(battle, battle.seats[0]), sinkOf(battle, battle.seats[1]));
		for (let now = first - 5000; now < first; now += 200) manager.seaTick({ now });
		expect(battle.suddenDeath).toBeUndefined();
	});

	test('the first capture wins outright; a reply capture changes nothing', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const { now } = reachSuddenDeath(battle);

		pieces.removePiece(world(), pieceOf(b, 'PAWN'), {
			reason: pieces.REMOVAL_REASONS.CAPTURED, capturedBy: { playerId: a.seatId },
		});
		pieces.removePiece(world(), pieceOf(a, 'QUEEN'), {
			reason: pieces.REMOVAL_REASONS.CAPTURED, capturedBy: { playerId: b.seatId },
		});
		expect(battle.suddenDeath.winnerSeatId).toBe(a.seatId);
		manager.seaTick({ now: now + 1000 });

		expect(battle.status).toBe('finished');
		expect(battle.winnerSeatId).toBe(a.seatId);
		const finished = finishedEvent();
		expect(finished.payload.reason).toBe('sudden_death');
		expect(finished.payload.results.tiebreak).toBe('first_capture');
		expect(finished.payload.results.standings[0]).toMatchObject({ seatId: a.seatId, place: 1 });
		expect(finished.payload.results.standings[1]).toMatchObject({ seatId: b.seatId, alive: true, place: 2 });
	});

	test('losing a piece to the water, or before sudden death, is not a capture that counts', () => {
		const battle = start();
		const [a, b] = battle.seats;
		// Before: a capture changes nothing about sudden death later.
		pieces.removePiece(world(), pieceOf(b, 'PAWN'), {
			reason: pieces.REMOVAL_REASONS.CAPTURED, capturedBy: { playerId: a.seatId },
		});
		pieces.removePiece(world(), pieceOf(a, 'PAWN'), {
			reason: pieces.REMOVAL_REASONS.CAPTURED, capturedBy: { playerId: b.seatId },
		});
		reachSuddenDeath(battle);
		expect(battle.suddenDeath.winnerSeatId).toBeNull();
		pieces.removePiece(world(), pieceOf(b, 'PAWN'), { reason: pieces.REMOVAL_REASONS.FELL_TO_WATER });
		expect(battle.suddenDeath.winnerSeatId).toBeNull();
	});

	test('no capture in time: the bigger army wins', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const { now } = reachSuddenDeath(battle);
		// (the sea has taken a piece or two from each already) The smaller
		// army — a, if level — loses a pawn more.
		const before = suddenDeath.materialBySeat(world().chessPieces, [a.seatId, b.seatId]);
		const [loser, winner] = before[a.seatId] <= before[b.seatId] ? [a, b] : [b, a];
		pieces.removePiece(world(), pieceOf(loser, 'PAWN'), { reason: pieces.REMOVAL_REASONS.FELL_TO_WATER });
		manager.seaTick({ now: now + 59000 });
		expect(battle.status).toBe('active');
		manager.seaTick({ now: now + 60000 });

		expect(battle.status).toBe('finished');
		expect(battle.winnerSeatId).toBe(winner.seatId);
		const finished = finishedEvent();
		expect(finished.payload.reason).toBe('sudden_death');
		expect(finished.payload.results.tiebreak).toBe('material');
		const { material } = finished.payload.results;
		expect(material[loser.seatId]).toBe(before[loser.seatId] - 1);
		expect(material[winner.seatId]).toBeGreaterThan(material[loser.seatId]);
	});

	test('level armies: the sea picks up where it halted, once, and a shared drowning still draws', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const { t, now } = reachSuddenDeath(battle);
		// Level armies: kings alone. (Untouched they need not be level: the
		// 2-seat armies sit a column off being rotations of each other — the
		// kings line up, the rest don't — so the sea may have taken
		// different pieces from each side by now.)
		for (const p of world().chessPieces.slice()) {
			if (p.type !== 'KING') pieces.removePiece(world(), p, { reason: pieces.REMOVAL_REASONS.FELL_TO_WATER, silent: true });
		}
		const rev = battle.seaRev;
		manager.seaTick({ now: now + 60000 });
		expect(battle.status).toBe('active');
		expect(battle.suddenDeath.outcome).toBe('level');
		expect(battle.seaRev).toBe(rev + 1);
		const lastSea = emitted.filter(e => e.ev === 'battle_sea').pop();
		expect(lastSea.payload.sea.suddenDeath.outcome).toBe('level');

		// The kings' squares go when they would have, a minute late; no
		// second sudden death on the way.
		for (let tick = t + 60000 - 4000; tick < t + 60000; tick += 200) manager.seaTick({ now: tick });
		expect(battle.suddenDeath.startedAt).toBe(now);
		manager.seaTick({ now: t + 60000 });
		manager.tick({ now: t + 60001 });
		expect(battle.status).toBe('finished');
		expect(battle.winnerSeatId).toBeNull();
		expect(a.outAt).toBe(b.outAt);
		expect(finishedEvent().payload.results.tiebreak).toBe('drowned_together');
	});

	test('a capture after the clock ran out does not count', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const { now } = reachSuddenDeath(battle);
		const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now + 61000);
		pieces.removePiece(world(), pieceOf(b, 'PAWN'), {
			reason: pieces.REMOVAL_REASONS.CAPTURED, capturedBy: { playerId: a.seatId },
		});
		nowSpy.mockRestore();
		expect(battle.suddenDeath.winnerSeatId).toBeNull();
	});

	test('Tide: kings on one band go to sudden death too', () => {
		const battle = start('tide');
		const [a, b] = battle.seats;
		const t = sinkOf(battle, a);
		expect(sinkOf(battle, b)).toBe(t);
		manager.seaTick({ now: t - 1000 });
		expect(battle.suddenDeath).toMatchObject({ seats: [a.seatId, b.seatId], outcome: null });
		expect(sinkOf(battle, a)).toBe(t + 60000);
	});

	test('a restart: saved with the battle, and its clock waits with the sea', () => {
		const battle = start();
		const { t, now } = reachSuddenDeath(battle);
		manager.seaTick({ now: now + 10000 });
		// Saved and loaded (the battle record goes to disk whole).
		const saved = JSON.parse(JSON.stringify(battle.suddenDeath));
		expect(saved).toEqual(battle.suddenDeath);

		// Down for 20 s, then back.
		const back = now + 30000;
		manager.init({ now: back });
		expect(battle.suddenDeath.endsAt).toBe(now + 60000 + 20000);
		expect(sinkOf(battle, battle.seats[0])).toBe(t + 60000 + 20000);
		manager.seaTick({ now: now + 75000 });
		expect(battle.status).toBe('active');
		expect(battle.suddenDeath.outcome).toBeNull();
	});
});

describe('bots in sudden death', () => {
	test('a halted sea leaves the triage nothing to flee', () => {
		// (the sudden-death capture ordering itself lives in
		// performStrategicChessMove; here: a sea pushed back a minute
		// leaves no escapes to outrank it)
		const battle = { mode: 'quick', startedAt: 0, centre: { x: 0, z: 0 }, playRadius: 14, seatCount: 2 };
		battle.seaPlan = sea.planForBattle(battle);
		const piece = { type: 'KING', position: { x: 0, z: -12 } };
		const sink = sea.sinkAtMs(battle, 0, -12);
		const quiet = [{ piece, target: { x: 0, z: -11 } }];
		const before = triageForSea(battle, [], quiet, { now: sink - 2000, moveIntervalMs: 3000 });
		expect(before.escapes.length).toBe(1);
		sea.pauseSea(battle, 60000);
		const after = triageForSea(battle, [], quiet, { now: sink - 2000, moveIntervalMs: 3000 });
		expect(after.escapes.length).toBe(0);
	});
});
