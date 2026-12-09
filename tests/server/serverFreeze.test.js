/**
 * The realm frozen for a restart: world/freeze.js (refusals),
 * world/serverFreeze.js (the shutdown), the frozen save and its thaw.
 */

const freeze = require('../../server/world/freeze');
const { createFreezeShutdown, thawAfterRestart, holdAfterThaw } = require('../../server/world/serverFreeze');
const { createPowerUpManager } = require('../../server/game/PowerUpManager');
const World = require('../../server/world/World');
const { buildSnapshot } = require('../../server/persistence');
const { thawWorld, THAW_HOLD_MS } = require('../../server/world/worldClock');
const { createPauseService } = require('../../server/world/pause');
const { createLineClearService } = require('../../server/game/LineClearService');
const { createManagers, createGame, addPlayer } = require('./testHelpers');

/** A socket that records its middleware and runs packets through it. */
function fakeSocket() {
	const middleware = [];
	return {
		use(fn) { middleware.push(fn); },
		/** @returns {boolean} whether the handler would run */
		send(packet) {
			let reached = false;
			let i = 0;
			const next = () => {
				const fn = middleware[i++];
				if (!fn) { reached = true; return; }
				fn(packet, next);
			};
			next();
			return reached;
		},
	};
}

afterEach(() => freeze.reset());

describe('freeze guard', () => {
	test('not frozen: every packet reaches its handler', () => {
		const socket = fakeSocket();
		freeze.attachFreezeGuard(socket);
		expect(socket.send(['tetromino_placed', {}, () => {}])).toBe(true);
	});

	test.each([
		'tetromino_placed', 'chess_move', 'skip_chess_move', 'ship_sail', 'promote_pawn',
		'battle_create', 'battle_join', 'battle_start', 'battle_quickmatch', 'join_game', 'pause_player',
	])('frozen: %s is refused with reason "frozen"', (event) => {
		const socket = fakeSocket();
		freeze.attachFreezeGuard(socket);
		freeze.enter({ now: 1000 });
		const ack = jest.fn();
		expect(socket.send([event, { any: 1 }, ack])).toBe(false);
		expect(ack).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: 'frozen', reason: 'frozen' }));
	});

	test.each(['get_game_state', 'request_game_state', 'battle_state', 'pause_status', 'get_activity_log', 'battle_focus'])(
		'frozen: the read %s still answers', (event) => {
			const socket = fakeSocket();
			freeze.attachFreezeGuard(socket);
			freeze.enter();
			expect(socket.send([event, {}, () => {}])).toBe(true);
		});

	test('a refused action without an ack is dropped quietly', () => {
		const socket = fakeSocket();
		freeze.attachFreezeGuard(socket);
		freeze.enter();
		expect(socket.send(['chess_move', {}])).toBe(false);
	});

	test('a second freeze keeps the first one\'s time', () => {
		freeze.enter({ now: 111 });
		expect(freeze.enter({ now: 999 })).toMatchObject({ reason: 'restart', at: 111 });
	});
});

function deps(overrides = {}) {
	const order = [];
	const io = { emit: jest.fn((event, payload) => order.push(['emit', event, payload, freeze.isFrozen()])) };
	const services = {
		aiRunner: { stopAll: jest.fn(() => order.push(['ai'])) },
		checkService: { reset: jest.fn(() => order.push(['checks'])) },
		pauseService: { shutdown: jest.fn() },
		kingDuelService: { reset: jest.fn() },
		homeZoneDegradation: { reset: jest.fn() },
		loneKingSweep: { reset: jest.fn() },
		ghostPlayerSweep: { reset: jest.fn() },
		powerUpManager: { reset: jest.fn() },
		lineClearService: { settleNow: jest.fn(async () => { order.push(['cascades']); return true; }) },
	};
	const persistence = {
		stopAutoSave: jest.fn(),
		saveWorldSync: jest.fn((opts) => { order.push(['save', opts]); return true; }),
	};
	const exit = jest.fn((code) => order.push(['exit', code]));
	const timer = setInterval(() => {}, 100000);
	const records = { alice: { id: 'alice', lastDisconnectAt: 5 }, bob: { id: 'bob', lastDisconnectAt: 5 } };
	return {
		order, io, services, persistence, exit, timer, records,
		d: {
			io, services, persistence, exit, timers: [timer],
			Disconnects: { clearAll: jest.fn() },
			Sessions: { listOnlinePlayerIds: () => ['alice'], clearAll: jest.fn() },
			World: { getPlayer: (id) => records[id] || null },
			now: () => 50_000,
			log: () => {},
			flushMs: 5,
			...overrides,
		},
	};
}

describe('freeze shutdown', () => {
	test('freezes, stops the clocks, settles cascades, tells the pages, saves frozen, exits', async () => {
		const t = deps();
		const shutdown = createFreezeShutdown(t.d);
		await shutdown('SIGINT');

		expect(freeze.isFrozen()).toBe(true);
		const kinds = t.order.map(o => o[0]);
		expect(kinds).toEqual(['ai', 'checks', 'cascades', 'emit', 'save', 'exit']);
		const emit = t.order.find(o => o[0] === 'emit');
		expect(emit[1]).toBe('server_freeze');
		expect(emit[2]).toEqual({ reason: 'restart', at: 50_000, expectedMs: expect.any(Number) });
		expect(emit[3]).toBe(true);                       // frozen before the pages hear of it
		expect(t.persistence.saveWorldSync).toHaveBeenCalledWith({ frozenAt: 50_000 });
		expect(t.persistence.stopAutoSave).toHaveBeenCalled();
		expect(t.d.Disconnects.clearAll).toHaveBeenCalled();
		expect(t.exit).toHaveBeenCalledWith(0);
		clearInterval(t.timer);
	});

	test('an online player\'s disconnect is the freeze; offline ones keep theirs', async () => {
		const t = deps();
		await createFreezeShutdown(t.d)('SIGTERM');
		expect(t.records.alice.lastDisconnectAt).toBe(50_000);
		expect(t.records.bob.lastDisconnectAt).toBe(5);
	});

	test('the pages get a moment to hear before the save', async () => {
		const t = deps({ flushMs: 60 });
		const started = Date.now();
		await createFreezeShutdown(t.d)('SIGINT');
		expect(Date.now() - started).toBeGreaterThanOrEqual(50);
	});

	test('a second signal does not freeze (or save) twice', async () => {
		const t = deps();
		const shutdown = createFreezeShutdown(t.d);
		const a = shutdown('SIGINT');
		const b = shutdown('SIGTERM');
		await Promise.all([a, b]);
		expect(t.persistence.saveWorldSync).toHaveBeenCalledTimes(1);
		expect(t.io.emit).toHaveBeenCalledTimes(1);
	});

	test('a failing subsystem does not stop the save', async () => {
		const t = deps();
		t.services.aiRunner.stopAll = () => { throw new Error('boom'); };
		await createFreezeShutdown(t.d)('SIGINT');
		expect(t.persistence.saveWorldSync).toHaveBeenCalled();
		expect(t.exit).toHaveBeenCalledWith(0);
	});
});

describe('the frozen save', () => {
	beforeEach(() => World.resetWorld());

	test('records frozenAt; an ordinary save does not', () => {
		World.upsertPlayer('a', { name: 'A' });
		expect(buildSnapshot({ frozenAt: 1234 }).frozenAt).toBe(1234);
		expect(buildSnapshot().frozenAt).toBeUndefined();
	});

	test('an active pause survives a frozen save (and only a frozen one)', () => {
		const p = World.upsertPlayer('a', { name: 'A' });
		Object.assign(p, { paused: true, pauseState: { active: true, pausedAt: 5000, usesRemaining: 3, totalPausedMs: 0 } });
		const frozen = buildSnapshot({ frozenAt: 9000 }).world.players.a;
		expect(frozen.paused).toBe(true);
		expect(frozen.pauseState).toMatchObject({ active: true, pausedAt: 5000 });
		const plain = buildSnapshot().world.players.a;
		expect(plain.paused).toBeUndefined();
		expect(plain.pauseState).toMatchObject({ active: false, pausedAt: 0 });
	});

	test('save frozen → restore → thaw: the check, the shelter and the pause resume where they stopped', () => {
		jest.useFakeTimers();
		try {
			const frozenAt = 1_000_000;
			const p = World.upsertPlayer('a', { name: 'A' });
			Object.assign(p, {
				shelteredUntil: frozenAt + 30_000,
				paused: true,
				pauseState: { active: true, pausedAt: frozenAt - 60_000, usesRemaining: 3, totalPausedMs: 0 },
			});
			World.getWorld().pendingChecks = { a: { defenderId: 'a', attackerId: 'b', deadlineAt: frozenAt + 12_000, startedAt: frozenAt - 8000 } };
			const snapshot = JSON.parse(JSON.stringify(buildSnapshot({ frozenAt })));

			World.resetWorld();
			World.restoreWorldFromSnapshot(snapshot.world);
			const bootAt = frozenAt + 9000;
			jest.setSystemTime(bootAt);
			thawWorld(World.getWorld(), snapshot.frozenAt, { now: bootAt });

			// As they stood at the freeze, once play resumes after the hold.
			const resumeAt = bootAt + THAW_HOLD_MS;
			const back = World.getPlayer('a');
			expect(back.shelteredUntil - resumeAt).toBe(30_000);
			expect(World.getWorld().pendingChecks.a.deadlineAt - resumeAt).toBe(12_000);

			const pauseService = createPauseService({});
			expect(pauseService.rehydrate()).toEqual({ kept: ['a'], ended: [] });
			expect(back.paused).toBe(true);
			// 60 s of a 30 min pause used before the freeze: the rest runs
			// on from the resume.
			jest.advanceTimersByTime(30 * 60 * 1000 - 60_000 + THAW_HOLD_MS - 1000);
			expect(back.pauseState.active).toBe(true);
			jest.advanceTimersByTime(2000);
			expect(back.pauseState.active).toBe(false);
			expect(back.paused).toBe(false);
		} finally {
			jest.useRealTimers();
		}
	});

	test('a pause whose time ran out while frozen ends at boot', () => {
		const p = World.upsertPlayer('a', { name: 'A' });
		Object.assign(p, { paused: true, pauseState: { active: true, pausedAt: Date.now() - 31 * 60 * 1000, usesRemaining: 3, totalPausedMs: 0 } });
		const pauseService = createPauseService({});
		expect(pauseService.rehydrate()).toEqual({ kept: [], ended: ['a'] });
		expect(p.paused).toBe(false);
		expect(p.pauseState.active).toBe(false);
	});
});

describe('the frozen save keeps the power-up orbs', () => {
	beforeEach(() => World.resetWorld());

	test('an orb on the board at the freeze is still in the saved world', async () => {
		World.upsertPlayer('a', { name: 'A' });
		const orb = { id: 'orb-1', x: 4, z: 7, pieceType: 'KNIGHT', spawnedAt: 40_000, expiresAt: 400_000 };
		World.getWorld().powerUps = [orb];
		// The real manager: its reset() empties world.powerUps.
		const powerUpManager = createPowerUpManager({
			io: { emit() {}, to: () => ({ emit() {} }) },
			broadcaster: { broadcastGameUpdate() {} },
			persistence: { markDirty() {} },
		});
		let saved = null;
		const t = deps({
			persistence: {
				stopAutoSave() {},
				saveWorldSync: (opts) => { saved = JSON.parse(JSON.stringify(buildSnapshot(opts))); return true; },
			},
			World,
		});
		t.d.services.powerUpManager = powerUpManager;
		await createFreezeShutdown(t.d)('SIGTERM');
		clearInterval(t.timer);
		expect(saved.frozenAt).toBe(50_000);
		expect(saved.world.powerUps).toEqual([orb]);
		expect(World.getWorld().powerUps).toEqual([orb]);
	});
});

describe('boot after a freeze: no pause is left on without its timer', () => {
	const MIN = 60 * 1000;
	const frozenAt = 1_000_000_000;
	let warn;

	/** Save frozen with `a` paused `pausedFor` before the freeze, then restore. */
	function frozenWorldWithPause(pausedFor) {
		World.resetWorld();
		const p = World.upsertPlayer('a', { name: 'A' });
		Object.assign(p, { paused: true, pauseState: { active: true, pausedAt: frozenAt - pausedFor, usesRemaining: 3, totalPausedMs: 0 } });
		const snapshot = JSON.parse(JSON.stringify(buildSnapshot({ frozenAt })));
		World.resetWorld();
		World.restoreWorldFromSnapshot(snapshot.world);
		expect(World.getPlayer('a').paused).toBe(true);   // as saved
		return snapshot;
	}

	beforeEach(() => {
		jest.useFakeTimers();
		warn = jest.fn();
	});
	afterEach(() => jest.useRealTimers());

	test('not a frozen save: nothing to thaw, no pause touched', () => {
		const pauseService = { rehydrate: jest.fn() };
		expect(thawAfterRestart({ snapshot: { world: {} }, World, pauseService })).toBeNull();
		expect(pauseService.rehydrate).not.toHaveBeenCalled();
	});

	test('thawed: the pause runs on for what is left of it', () => {
		const snapshot = frozenWorldWithPause(5 * MIN);
		const bootAt = frozenAt + 20_000;
		jest.setSystemTime(bootAt);
		const out = thawAfterRestart({ snapshot, World, pauseService: createPauseService({}), now: bootAt, log() {}, warn });
		expect(out.thaw.thawed).toBe(true);
		expect(out.pausesKept).toEqual(['a']);
		const p = World.getPlayer('a');
		jest.advanceTimersByTime(25 * MIN + THAW_HOLD_MS - 1000);
		expect(p.paused).toBe(true);
		jest.advanceTimersByTime(2000);
		expect(p.paused).toBe(false);
	});

	test('over the 30 min cap: the pause ends at boot, charged only what ran before the freeze', () => {
		const snapshot = frozenWorldWithPause(5 * MIN);
		const bootAt = frozenAt + 3 * 60 * MIN;            // down 3 hours
		jest.setSystemTime(bootAt);
		const out = thawAfterRestart({ snapshot, World, pauseService: createPauseService({}), now: bootAt, log() {}, warn });
		expect(out.thaw).toMatchObject({ thawed: false, overCap: true });
		expect(out.pausesEnded).toEqual(['a']);
		const p = World.getPlayer('a');
		expect(p.paused).toBe(false);
		expect(p.pauseState.active).toBe(false);
		expect(p.pauseState.totalPausedMs).toBe(5 * MIN);
		expect(p.pauseState.usesRemaining).toBe(3);
	});

	test('the clock went backwards (only the hold to shift): the pause is kept, with its timer', () => {
		const snapshot = frozenWorldWithPause(5 * MIN);
		const bootAt = frozenAt - 10_000;
		jest.setSystemTime(bootAt);
		const out = thawAfterRestart({ snapshot, World, pauseService: createPauseService({}), now: bootAt, log() {}, warn });
		expect(out.thaw).toMatchObject({ gapMs: THAW_HOLD_MS, rawGapMs: 0 });
		expect(out.pausesKept).toEqual(['a']);
		const p = World.getPlayer('a');
		expect(p.paused).toBe(true);
		jest.advanceTimersByTime(30 * MIN);
		expect(p.paused).toBe(false);
	});

	test('the thaw throws: the pause still ends at boot (and the boot goes on)', () => {
		const snapshot = frozenWorldWithPause(5 * MIN);
		const bootAt = frozenAt + 20_000;
		jest.setSystemTime(bootAt);
		const persistence = { markDirty: jest.fn() };
		const out = thawAfterRestart({
			snapshot, World, pauseService: createPauseService({}), persistence, now: bootAt, log() {}, warn,
			thaw: () => { throw new Error('bad clock'); },
		});
		expect(warn).toHaveBeenCalled();
		expect(out.thaw).toBeNull();
		expect(out.pausesEnded).toEqual(['a']);
		expect(World.getPlayer('a').paused).toBe(false);
		expect(World.getPlayer('a').pauseState.totalPausedMs).toBe(5 * MIN);
		expect(persistence.markDirty).toHaveBeenCalled();
	});

	test('a pause service that throws does not stop the boot', () => {
		const snapshot = frozenWorldWithPause(5 * MIN);
		const out = thawAfterRestart({
			snapshot, World, now: frozenAt + 1000, log() {}, warn,
			pauseService: { rehydrate: () => { throw new Error('boom'); } },
		});
		expect(out.thaw.thawed).toBe(true);
		expect(warn).toHaveBeenCalledWith('[Freeze] pause rehydrate failed:', 'boom');
	});
});

describe('a cascade in flight when the realm freezes', () => {
	test('finishes at once instead of waiting out its flash', async () => {
		const { boardManager } = createManagers();
		const game = createGame(boardManager);
		game.id = 'global_game';
		addPlayer(game, 'p1');
		const emissions = [];
		const service = createLineClearService({
			io: { to: () => ({ emit: (event) => emissions.push(event) }) },
			gameManager: { boardManager },
			broadcaster: { broadcastGameUpdate() {} },
			integrityService: { runIslandIntegrityPass: () => ({ changed: false }) },
			persistence: { markDirty() {} },
		});
		for (let x = 0; x < 8; x++) boardManager.setCell(game.board, x, 5, [{ type: 'tetromino', player: 'p1' }]);

		const started = Date.now();
		const run = service.runCascade({ world: game, playerId: 'p1', animate: true });
		await Promise.resolve();
		expect(emissions).toContain('cells_clearing');
		await expect(service.settleNow({ capMs: 1000 })).resolves.toBe(true);
		const totals = await run;
		expect(totals.rows).toEqual([5]);
		expect(Date.now() - started).toBeLessThan(service.FLASH_DURATION_MS);
		expect(emissions).toContain('row_cleared');
	});

	test('nothing in flight: settles at once', async () => {
		const { boardManager } = createManagers();
		const service = createLineClearService({
			io: { to: () => ({ emit() {} }) },
			gameManager: { boardManager },
			broadcaster: { broadcastGameUpdate() {} },
			integrityService: { runIslandIntegrityPass: () => ({}) },
			persistence: { markDirty() {} },
		});
		await expect(service.settleNow()).resolves.toBe(true);
	});
});

describe('the hold after a thaw (a few seconds frozen, then play)', () => {
	beforeEach(() => jest.useFakeTimers());
	afterEach(() => jest.useRealTimers());

	function boot(thaw, now = 2_000_000) {
		const io = { emit: jest.fn() };
		const startPlay = jest.fn();
		const out = holdAfterThaw({ thaw, startPlay, io, now, log() {} });
		return { io, startPlay, out };
	}

	test('frozen for the hold: actions refused, re-joins let in, then play and server_resume', () => {
		const now = 2_000_000;
		const { io, startPlay, out } = boot({ holdMs: THAW_HOLD_MS, resumeAt: now + THAW_HOLD_MS }, now);
		expect(out).toEqual({ resumeAt: now + THAW_HOLD_MS, holdMs: THAW_HOLD_MS });
		expect(freeze.isFrozen()).toBe(true);
		expect(freeze.isHolding()).toBe(true);
		expect(startPlay).not.toHaveBeenCalled();

		const socket = fakeSocket();
		freeze.attachFreezeGuard(socket);
		const ack = jest.fn();
		expect(socket.send(['chess_move', {}, ack])).toBe(false);
		expect(ack).toHaveBeenCalledWith(expect.objectContaining({ error: 'frozen' }));
		expect(socket.send(['tetromino_placed', {}, () => {}])).toBe(false);
		for (const event of freeze.HOLD_ALLOWED_EVENTS) expect(socket.send([event, {}, () => {}])).toBe(true);

		// A page arriving now is told how long is left.
		expect(freeze.payload(now + 2000)).toMatchObject({ reason: 'thawing', resumeAt: now + THAW_HOLD_MS, resumeInMs: THAW_HOLD_MS - 2000 });

		jest.advanceTimersByTime(THAW_HOLD_MS - 1);
		expect(freeze.isFrozen()).toBe(true);
		expect(io.emit).not.toHaveBeenCalled();
		jest.advanceTimersByTime(1);
		expect(freeze.isFrozen()).toBe(false);
		expect(startPlay).toHaveBeenCalledTimes(1);
		expect(io.emit).toHaveBeenCalledWith('server_resume', expect.objectContaining({ at: expect.any(Number) }));
		expect(socket.send(['chess_move', {}, () => {}])).toBe(true);
	});

	test('no hold (not a freeze, over the cap, the thaw failed): play starts at once', () => {
		for (const thaw of [null, { holdMs: 0, resumeAt: 1 }, undefined]) {
			const { io, startPlay, out } = boot(thaw);
			expect(out).toBeNull();
			expect(startPlay).toHaveBeenCalledTimes(1);
			expect(freeze.isFrozen()).toBe(false);
			expect(io.emit).not.toHaveBeenCalled();
		}
	});

	test('a restart during the hold takes over: no resume, no play', () => {
		const now = 2_000_000;
		const { io, startPlay } = boot({ holdMs: THAW_HOLD_MS, resumeAt: now + THAW_HOLD_MS }, now);
		const p = freeze.enter({ reason: 'restart', now: now + 1000 });
		expect(p).toEqual({ reason: 'restart', at: now + 1000, expectedMs: freeze.EXPECTED_RESTART_MS });
		expect(freeze.isHolding()).toBe(false);
		jest.advanceTimersByTime(THAW_HOLD_MS * 2);
		expect(freeze.isFrozen()).toBe(true);
		expect(startPlay).not.toHaveBeenCalled();
		expect(io.emit).not.toHaveBeenCalled();
		// …and the re-joins are refused again (the server is going).
		const socket = fakeSocket();
		freeze.attachFreezeGuard(socket);
		expect(socket.send(['join_game', {}, () => {}])).toBe(false);
	});

	test('play failing to start still ends the hold', () => {
		const now = 2_000_000;
		const io = { emit: jest.fn() };
		holdAfterThaw({ thaw: { holdMs: 10, resumeAt: now + 10 }, io, now, log() {}, startPlay: () => { throw new Error('boom'); } });
		jest.advanceTimersByTime(10);
		expect(freeze.isFrozen()).toBe(false);
		expect(io.emit).toHaveBeenCalledWith('server_resume', expect.any(Object));
	});
});

// Review 2026-12-09 of the hold.
describe('the hold: review fixes', () => {
	beforeEach(() => jest.useFakeTimers());
	afterEach(() => jest.useRealTimers());

	test('a restart during the hold saves the hold\'s end as the freeze (no double shift)', async () => {
		const boot = 2_000_000;
		holdAfterThaw({ thaw: { holdMs: THAW_HOLD_MS, resumeAt: boot + THAW_HOLD_MS }, startPlay() {}, now: boot, log() {} });
		const t = deps({ now: () => boot + 1000 });
		const done = createFreezeShutdown(t.d)('SIGINT');
		await jest.advanceTimersByTimeAsync(50);
		await done;
		clearInterval(t.timer);
		const save = t.order.find(e => e[0] === 'save');
		expect(save[1]).toEqual({ frozenAt: boot + THAW_HOLD_MS });
		// The online player's disconnect is stamped in the same frame.
		expect(t.records.alice.lastDisconnectAt).toBe(boot + THAW_HOLD_MS);
		// (pages are told a plain restart freeze, not the hold)
		const told = t.order.find(e => e[1] === 'server_freeze');
		expect(told[2]).toEqual({ reason: 'restart', at: boot + 1000, expectedMs: freeze.EXPECTED_RESTART_MS });
	});

	test('no hold: the freeze is simply now', async () => {
		const t = deps();
		const done = createFreezeShutdown(t.d)('SIGINT');
		await jest.advanceTimersByTimeAsync(50);
		await done;
		clearInterval(t.timer);
		expect(t.order.find(e => e[0] === 'save')[1]).toEqual({ frozenAt: 50_000 });
	});

	test('playNow: during the hold, play clocks start at the resume; otherwise now', () => {
		expect(freeze.playNow(1000)).toBe(1000);
		expect(freeze.holdResumeAt()).toBe(0);
		freeze.enter({ reason: 'thawing', now: 1000, resumeAt: 6000 });
		expect(freeze.playNow(2000)).toBe(6000);
		expect(freeze.holdResumeAt()).toBe(6000);
		expect(freeze.playNow(7000)).toBe(7000);
		freeze.enter({ reason: 'restart', now: 3000 });   // a restart takes over
		expect(freeze.playNow(3000)).toBe(3000);
	});

	test('a pause started just before the freeze runs its full time from the resume', () => {
		const MIN = 60 * 1000;
		const frozenAt = 1_000_000_000;
		World.resetWorld();
		const p = World.upsertPlayer('a', { name: 'A' });
		// Paused 1 s before the freeze: less than the hold.
		Object.assign(p, { paused: true, pauseState: { active: true, pausedAt: frozenAt - 1000, usesRemaining: 3, totalPausedMs: 0 } });
		const snapshot = JSON.parse(JSON.stringify(buildSnapshot({ frozenAt })));
		World.resetWorld();
		World.restoreWorldFromSnapshot(snapshot.world);
		const bootAt = frozenAt + 2000;
		jest.setSystemTime(bootAt);
		const out = thawAfterRestart({ snapshot, World, pauseService: createPauseService({}), now: bootAt, log() {}, warn() {} });
		expect(out.pausesKept).toEqual(['a']);
		const back = World.getPlayer('a');
		// 30 min pause, 1 s used before the freeze: 29:59 left from the resume.
		const resumeAt = bootAt + THAW_HOLD_MS;
		jest.advanceTimersByTime(resumeAt - bootAt + 30 * MIN - 1000 - 50);
		expect(back.paused).toBe(true);
		jest.advanceTimersByTime(100);
		expect(back.paused).toBe(false);
	});
});
