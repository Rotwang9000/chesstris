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
const ships = require('../../server/battle/ships');
const suddenDeath = require('../../server/battle/suddenDeath');
const { triageForSea, createAiActions } = require('../../server/ai/actions');
const { createAiRunner } = require('../../server/ai/runner');
const battleRules = require('../../server/battle/rules');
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

	test('on time: material, then captures, then moves; level on all three is no winner', () => {
		const scores = (material, captures, moves) => ({ material, captures, moves });
		expect(suddenDeath.decideOnTime(scores({ a: 9, b: 5 }, { a: 0, b: 9 }, { a: 0, b: 9 })))
			.toEqual({ by: 'material', winnerSeatId: 'a' });
		expect(suddenDeath.decideOnTime(scores({ a: 9, b: 9 }, { a: 2, b: 3 }, { a: 50, b: 1 })))
			.toEqual({ by: 'captures', winnerSeatId: 'b' });
		expect(suddenDeath.decideOnTime(scores({ a: 9, b: 9 }, { a: 3, b: 3 }, { a: 40, b: 38 })))
			.toEqual({ by: 'moves', winnerSeatId: 'a' });
		expect(suddenDeath.decideOnTime(scores({ a: 9, b: 9 }, { a: 3, b: 3 }, { a: 40, b: 40 }))).toBeNull();
		// Standings: the same order.
		const s3 = scores({ a: 9, b: 4, c: 4 }, { a: 0, b: 1, c: 2 }, { a: 0, b: 0, c: 0 });
		expect(['b', 'a', 'c'].sort((x, y) => suddenDeath.compareOnTime(s3, x, y))).toEqual(['a', 'c', 'b']);
	});

	test('only a capture between seats still in it counts', () => {
		const battle = {};
		suddenDeath.begin(battle, ['a', 'b'], 1000);
		expect(suddenDeath.noteCapture(battle, 'a', 'c', 2000)).toBe(false);   // c: out already
		expect(suddenDeath.noteCapture(battle, 'c', 'a', 2000)).toBe(false);
		expect(suddenDeath.noteCapture(battle, 'a', 'a', 2000)).toBe(false);
		expect(battle.suddenDeath.winnerSeatId).toBeNull();
		expect(suddenDeath.noteCapture(battle, 'b', 'a', 2000)).toBe(true);
		expect(battle.suddenDeath.winnerSeatId).toBe('b');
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
		// Untouched armies are level: every seat's army is an exact
		// rotation of the others and so is the sea, so it has taken the
		// same pieces from each side by now (and nobody moved or captured).
		const material = suddenDeath.materialBySeat(world().chessPieces, [a.seatId, b.seatId]);
		expect(material[a.seatId]).toBeGreaterThan(0);
		expect(material[a.seatId]).toBe(material[b.seatId]);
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

	test('Tide: rowers who would shore the kings\' flood are waited for; sudden death only if the held flood still takes them together', () => {
		const battle = start('tide');
		const [a, b] = battle.seats;
		const t = sinkOf(battle, a);
		// The floods before the kings' come unshored…
		const shoring = jest.spyOn(ships, 'shoringSeats').mockImplementation(() => ({}));
		manager.seaTick({ now: t - 5000 });
		expect(sinkOf(battle, a)).toBe(t);
		// …then a longship of a's comes to lie against the wall.
		shoring.mockImplementation(() => ({
			[a.seatId]: [{ x: battle.centre.x, z: battle.centre.z - 20 }],
		}));
		for (let now = t - 4000; now < t; now += 200) manager.seaTick({ now });
		expect(battle.suddenDeath).toBeUndefined();
		expect(shoring).toHaveBeenCalled();

		// The flood comes: its hold is decided, and the kings' flood is later.
		manager.seaTick({ now: t });
		const hold = battle.tide.holds[battle.tide.decided];
		expect(hold).toBeGreaterThan(0);
		expect(sinkOf(battle, a)).toBe(t + hold);
		expect(sinkOf(battle, b)).toBe(t + hold);
		expect(battle.suddenDeath).toBeUndefined();
		expect(kingOf(a)).toBeDefined();

		// Still together on the held flood: now sudden death.
		manager.seaTick({ now: t + hold - 1000 });
		expect(battle.suddenDeath).toMatchObject({ startedAt: t + hold - 1000, outcome: null });
	});

	test('Tide: nobody would shore it: sudden death starts as before', () => {
		const battle = start('tide');
		const t = sinkOf(battle, battle.seats[0]);
		jest.spyOn(ships, 'shoringSeats').mockImplementation(() => ({}));
		manager.seaTick({ now: t - 1000 });
		expect(battle.suddenDeath).toMatchObject({ startedAt: t - 1000 });
	});

	test('Quick: ground that falls back onto a drowned square goes under again while the sea is halted', () => {
		const battle = start();
		const [a] = battle.seats;
		const { now } = reachSuddenDeath(battle);
		expect(battle.suddenDeath).toBeDefined();
		const cells = world().board.cells;
		// One square that went long ago, one that went in the last minute
		// before the halt (the paused plan moved both on by the minute, so
		// the recent one's sink time now reads as ahead of the wall clock).
		const sunk = sea.cellsSunkBy(battle, battle.suddenDeath.endsAt);
		const old = sunk.find(c => c.t < now + 60000 - 40000);
		const recent = sunk.find(c => c.t > now + 60000 - 25000 && c.t < now + 60000 - 5000);
		expect(old).toBeDefined();
		expect(recent).toBeDefined();
		for (const c of [old, recent]) {
			expect(cells[`${c.x},${c.z}`]).toBeUndefined();
			// Line-clear gravity drops a block back onto it.
			cells[`${c.x},${c.z}`] = [{ type: 'tetromino', player: a.seatId }];
		}
		manager.seaTick({ now: now + 1000 });
		expect(cells[`${old.x},${old.z}`]).toBeUndefined();
		expect(cells[`${recent.x},${recent.z}`]).toBeUndefined();
		// The sea itself stays halted: the kings' squares are still there.
		expect(battle.status).toBe('active');
		expect(kingOf(a)).toBeDefined();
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

	test('two boots with no sea tick between: the second waits out only its own downtime', () => {
		const battle = start();
		const { t, now } = reachSuddenDeath(battle);
		manager.seaTick({ now: now + 10000 });
		manager.init({ now: now + 30000 });                // down 20 s
		manager.init({ now: now + 37000 });                // down again 7 s, before any tick
		expect(battle.suddenDeath.endsAt).toBe(now + 60000 + 27000);
		expect(sinkOf(battle, battle.seats[0])).toBe(t + 60000 + 27000);
	});

	test('the halted sea keeps the ground it took: drowned squares stay water for placement and Tide\'s wall', () => {
		const battle = start();
		const [a] = battle.seats;
		const t = sinkOf(battle, a);
		const now = t - SUDDEN_DEATH.LEAD_MS + 100;
		// A square that went under 20 s before sudden death.
		const gone = sea.cellsSunkBy(battle, now).find(c => c.t > now - 25000 && c.t < now - 15000);
		expect(gone).toBeDefined();
		expect(sea.isSunk(battle, gone.x, gone.z, now)).toBe(true);
		manager.seaTick({ now });
		expect(battle.suddenDeath).toBeDefined();
		for (const at of [now, now + 30000, now + 59000]) {
			expect(sea.seaClock(battle, at)).toBe(battle.suddenDeath.endsAt);
			expect(sea.isSunk(battle, gone.x, gone.z, at)).toBe(true);
		}
		const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now + 30000);
		const placed = battleRules.validateArenaBounds(world(), a.seatId, [{ x: gone.x, z: gone.z }]);
		nowSpy.mockRestore();
		expect(placed).toMatchObject({ valid: false, reason: 'sunk_by_sea' });
		// …and the kings' squares (due 3 s after the halt) are still land.
		expect(sea.isSunk(battle, kingOf(a).position.x, kingOf(a).position.z, now + 59000)).toBe(false);
	});

	test('Tide: the sea wall stays where it stood through sudden death', () => {
		const battle = start('tide');
		const t = sinkOf(battle, battle.seats[0]);
		const before = sea.playRadiusAt(battle, t - 1000);
		manager.seaTick({ now: t - 1000 });
		expect(battle.suddenDeath).toBeDefined();
		expect(sea.playRadiusAt(battle, t - 1000)).toBe(before);
		expect(sea.playRadiusAt(battle, t + 40000)).toBe(before);
	});

	test('started at the last moment and settled a tick late: the decider still sees the board as it stood', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const t = sinkOf(battle, a);
		manager.seaTick({ now: t - 100 });
		expect(battle.suddenDeath).toBeDefined();
		const level = suddenDeath.materialBySeat(world().chessPieces, [a.seatId, b.seatId]);
		const loser = level[a.seatId] <= level[b.seatId] ? a : b;
		pieces.removePiece(world(), pieceOf(loser, 'PAWN'), { reason: pieces.REMOVAL_REASONS.FELL_TO_WATER });
		manager.seaTick({ now: battle.suddenDeath.endsAt + 150 });
		expect(battle.status).toBe('finished');
		expect(finishedEvent().payload.reason).toBe('sudden_death');
		expect(finishedEvent().payload.results.tiebreak).toBe('material');
		expect(kingOf(a)).toBeDefined();
		expect(kingOf(b)).toBeDefined();
	});

	test('a king taken in sudden death: the sweep getting there first still says sudden death', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const { now } = reachSuddenDeath(battle);
		pieces.removePiece(world(), kingOf(b), {
			reason: pieces.REMOVAL_REASONS.CAPTURED, capturedBy: { playerId: a.seatId },
		});
		manager.tick({ now: now + 100 });   // the 5 s sweep, before any sea tick
		expect(battle.status).toBe('finished');
		expect(battle.winnerSeatId).toBe(a.seatId);
		expect(battle.suddenDeath.outcome).toBe('first_capture');
		expect(finishedEvent().payload).toMatchObject({ reason: 'sudden_death', results: { tiebreak: 'first_capture' } });
	});

	test('a battle ending another way mid sudden death closes it', () => {
		const battle = start();
		reachSuddenDeath(battle);
		manager.leaveBattle({ playerId: 'guest1', battleId: battle.id });
		manager.tick({ now: Date.now() });
		expect(battle.status).toBe('finished');
		expect(battle.suddenDeath.outcome).toBe('elimination');
		expect(sea.publicSea(battle).suddenDeath.outcome).toBe('elimination');
	});

	test('taking a piece of a seat that has left does not decide it', () => {
		const battle = start();
		const [a, b] = battle.seats;
		reachSuddenDeath(battle);
		World.getPlayer(b.seatId).eliminated = true;   // forfeited, its army still standing
		pieces.removePiece(world(), pieceOf(b, 'PAWN'), {
			reason: pieces.REMOVAL_REASONS.CAPTURED, capturedBy: { playerId: a.seatId },
		});
		expect(battle.suddenDeath.winnerSeatId).toBeNull();
	});

	test('armies level: captures made in the battle decide, then moves; the card gets the scores', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const { now } = reachSuddenDeath(battle);
		for (const p of world().chessPieces.slice()) {
			if (p.type !== 'KING') pieces.removePiece(world(), p, { reason: pieces.REMOVAL_REASONS.FELL_TO_WATER, silent: true });
		}
		World.getPlayer(a.seatId).captureCount = 2;
		World.getPlayer(b.seatId).captureCount = 3;
		World.getPlayer(a.seatId).moveCount = 40;
		manager.seaTick({ now: now + 60000 });
		expect(battle.winnerSeatId).toBe(b.seatId);
		const { results } = finishedEvent().payload;
		expect(results.tiebreak).toBe('captures');
		expect(results.suddenDeath).toMatchObject({
			outcome: 'captures',
			scores: { material: { [a.seatId]: 0, [b.seatId]: 0 }, captures: { [a.seatId]: 2, [b.seatId]: 3 } },
		});
	});

	test('captures level too: moves decide', () => {
		const battle = start();
		const [a, b] = battle.seats;
		const { now } = reachSuddenDeath(battle);
		for (const p of world().chessPieces.slice()) {
			if (p.type !== 'KING') pieces.removePiece(world(), p, { reason: pieces.REMOVAL_REASONS.FELL_TO_WATER, silent: true });
		}
		World.getPlayer(a.seatId).moveCount = 41;
		World.getPlayer(b.seatId).moveCount = 40;
		manager.seaTick({ now: now + 60000 });
		expect(battle.winnerSeatId).toBe(a.seatId);
		expect(finishedEvent().payload.results.tiebreak).toBe('moves');
	});

	test('after a restart the page still learns how sudden death ended', () => {
		const battle = start();
		const [a, b] = battle.seats;
		reachSuddenDeath(battle);
		pieces.removePiece(world(), pieceOf(b, 'PAWN'), {
			reason: pieces.REMOVAL_REASONS.CAPTURED, capturedBy: { playerId: a.seatId },
		});
		manager.seaTick({ now: Date.now() });
		expect(battle.status).toBe('finished');
		// A new process: the in-memory outcomes are gone; the record is not.
		const saved = JSON.parse(JSON.stringify(world().battles));
		const fresh = buildManager();
		world().battles = saved;
		const res = fresh.resumeBattle({ battleId: battle.id, playerId: 'host1' });
		expect(res).toMatchObject({
			status: 'finished', reason: 'sudden_death',
			results: { reason: 'sudden_death', tiebreak: 'first_capture', suddenDeath: { outcome: 'first_capture' } },
		});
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

describe('bots take the winning capture in sudden death', () => {
	let manager;
	let aiActions;
	let battle;
	let bot;
	let human;

	beforeEach(() => {
		World.resetWorld();
		Sessions.clearAll();
		jest.spyOn(Sessions, 'isOnline').mockImplementation(() => true);
		jest.spyOn(Sessions, 'emitToPlayerSockets').mockImplementation(() => 1);
		jest.spyOn(console, 'log').mockImplementation(() => {});
		World.getWorld().players.host1 = { id: 'host1', name: 'Hosty' };
		const boardManager = new BoardManager();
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
		const pub = manager.startBattle({ battleId: created.battle.id, playerId: 'host1' }).battle;
		battle = manager.getBattle(pub.id);
		bot = battle.seats.find(st => st.isAi).seatId;
		human = battle.seats.find(st => !st.isAi).seatId;
	});

	afterEach(() => jest.restoreAllMocks());

	const world = () => World.getWorld();
	const pieceOf = (owner, type) => world().chessPieces.find(p => p.player === owner && p.type === type);

	/**
	 * The bot's knight gets two captures in reach: a human pawn and the
	 * human king, each on fresh ground just in front of the bot's pawns.
	 */
	function setUpCaptures() {
		const knight = pieceOf(bot, 'KNIGHT');
		const forward = Math.sign(battle.centre.z - knight.position.z);   // toward the centre
		const squares = [-1, 1].map(dx => ({ x: knight.position.x + dx, z: knight.position.z + 2 * forward }));
		for (const sq of squares) world().board.cells[`${sq.x},${sq.z}`] = [{ type: 'tetromino', player: bot }];
		const pawn = pieceOf(human, 'PAWN');
		const king = pieceOf(human, 'KING');
		pieces.relocatePiece(world(), pawn, squares[0]);
		pieces.relocatePiece(world(), king, squares[1]);
		return { knight, pawn, king };
	}

	test('a real capture before a king attack (which only starts a check), whatever the dice say', () => {
		const { pawn, king } = setUpCaptures();
		suddenDeath.begin(battle, [bot, human], Date.now());
		for (const roll of [0, 0.49, 0.99]) {
			const spy = jest.spyOn(Math, 'random').mockReturnValue(roll);
			const order = require('../../server/ai/actions').suddenDeathCaptureOrder;
			const pieceAt = (x, z) => world().chessPieces.find(p => p.position.x === x && p.position.z === z);
			const caps = [{ piece: pieceOf(bot, 'KNIGHT'), target: { ...king.position } }, { piece: pieceOf(bot, 'KNIGHT'), target: { ...pawn.position } }];
			expect(order(world(), battle, caps, pieceAt).map(c => pieceAt(c.target.x, c.target.z).type)).toEqual(['PAWN']);
			spy.mockRestore();
		}
		jest.spyOn(Math, 'random').mockReturnValue(0.99);
		expect(aiActions.performStrategicChessMove(bot, null, null)).toBe(true);
		expect(world().chessPieces.includes(pawn)).toBe(false);
		expect(world().chessPieces.includes(king)).toBe(true);
		expect(battle.suddenDeath.winnerSeatId).toBe(bot);
		manager.seaTick({ now: Date.now() });
		expect(battle).toMatchObject({ status: 'finished', winnerSeatId: bot });
	});

	test('outside sudden death the same dice may walk past the pawn (no special order)', () => {
		setUpCaptures();
		const pieceAt = (x, z) => world().chessPieces.find(p => p.position.x === x && p.position.z === z);
		const order = require('../../server/ai/actions').suddenDeathCaptureOrder;
		expect(order(world(), battle, [{ piece: pieceOf(bot, 'KNIGHT'), target: { x: 0, z: 0 } }], pieceAt)).toEqual([]);
	});

	test('hasSuddenDeathCapture: only while it runs, only for a capture that counts', () => {
		setUpCaptures();
		expect(aiActions.hasSuddenDeathCapture(bot)).toBe(false);
		suddenDeath.begin(battle, [bot, human], Date.now());
		expect(aiActions.hasSuddenDeathCapture(bot)).toBe(true);
		battle.suddenDeath.seats = [bot, 'someone-else'];
		expect(aiActions.hasSuddenDeathCapture(bot)).toBe(false);
	});
});

describe('the AI runner in sudden death', () => {
	function runnerWith(actions) {
		return createAiRunner({
			io: { to: () => ({ emit: () => {} }) },
			gameManager: {},
			broadcaster: { broadcastGameUpdate: () => {} },
			integrityService: {},
			aiActions: actions,
			kingCaptureService: {},
			kingDetonationService: {},
			persistence: { markDirty: () => {} },
		});
	}

	beforeEach(() => {
		World.resetWorld();
		jest.spyOn(console, 'log').mockImplementation(() => {});
		const world = World.getWorld();
		world.players['battle-x-s1'] = {
			id: 'battle-x-s1', isComputer: true, battleId: 'x', difficulty: 'medium',
			strategy: { defensiveness: 0, kingProtection: 1, aggressiveness: 0, buildSpeed: 1, explorationRate: 0 },
		};
		world.chessPieces = [{ id: 'k', player: 'battle-x-s1', type: 'KING', position: { x: 0, z: 0 } }];
	});
	afterEach(() => jest.restoreAllMocks());

	test('with a winning capture on the board: chess first, no sail, no build', () => {
		const actions = {
			hasSuddenDeathCapture: jest.fn(() => true),
			performStrategicChessMove: jest.fn(() => true),
			maybeSail: jest.fn(() => 1),
			performStrategicTetrominoPlacement: jest.fn(() => true),
		};
		runnerWith(actions).performComputerAction('battle-x-s1');
		expect(actions.performStrategicChessMove).toHaveBeenCalledTimes(1);
		expect(actions.maybeSail).not.toHaveBeenCalled();
		expect(actions.performStrategicTetrominoPlacement).not.toHaveBeenCalled();
	});

	test('no such capture: the tick goes as before (sail, then build)', () => {
		const actions = {
			hasSuddenDeathCapture: jest.fn(() => false),
			performStrategicChessMove: jest.fn(() => true),
			maybeSail: jest.fn(() => 1),
			performStrategicTetrominoPlacement: jest.fn(() => true),
		};
		runnerWith(actions).performComputerAction('battle-x-s1');
		expect(actions.maybeSail).toHaveBeenCalled();
		expect(actions.performStrategicTetrominoPlacement).toHaveBeenCalled();
		expect(actions.performStrategicChessMove).not.toHaveBeenCalled();
	});
});
