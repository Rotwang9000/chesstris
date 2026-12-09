/**
 * world/worldClock.js — a world saved frozen for a restart thaws with
 * every play clock moved on by the time it was down. One test per field.
 */

const {
	thawGap, shiftWorldClocks, thawWorld, lastThaw, thawNotice, THAW_GAP_CAP_MS, THAW_NOTICE_MS, THAW_HOLD_MS,
	PLAYER_FIELDS,
} = require('../../server/world/worldClock');

const GAP = 7000;
const T = 1_700_000_000_000;

function emptyWorld() {
	return {
		players: {}, pendingChecks: {}, disconnectedSince: {}, powerUps: [],
		pendingKingCaptures: [], chessPieces: [], board: { cells: {} }, battles: {},
	};
}

/** Shift a world holding just `patch`, return it. */
function shifted(patch, gap = GAP) {
	const world = { ...emptyWorld(), ...patch };
	const result = shiftWorldClocks(world, gap);
	return { world, result };
}

describe('thawGap', () => {
	test('a save that was not a freeze: nothing to shift', () => {
		expect(thawGap(undefined, T)).toEqual({ gapMs: 0, rawGapMs: 0, overCap: false });
		expect(thawGap(null, T).gapMs).toBe(0);
		expect(thawGap(0, T).gapMs).toBe(0);
		expect(thawGap('junk', T).gapMs).toBe(0);
	});

	test('the time between the freeze and boot', () => {
		expect(thawGap(T, T + 4321)).toEqual({ gapMs: 4321, rawGapMs: 4321, overCap: false });
	});

	test('a clock that went backwards never shifts backwards', () => {
		expect(thawGap(T, T - 5000).gapMs).toBe(0);
	});

	test('down longer than the cap: the world simply resumes', () => {
		const g = thawGap(T, T + THAW_GAP_CAP_MS + 1);
		expect(g.gapMs).toBe(0);
		expect(g.overCap).toBe(true);
		expect(g.rawGapMs).toBe(THAW_GAP_CAP_MS + 1);
		expect(THAW_GAP_CAP_MS).toBe(30 * 60 * 1000);
	});
});

describe('shiftWorldClocks: players', () => {
	test.each(PLAYER_FIELDS)('players[*].%s moves on', (field) => {
		const { world, result } = shifted({ players: { a: { id: 'a', [field]: T } } });
		expect(world.players.a[field]).toBe(T + GAP);
		expect(result.fields[`players.${field}`]).toBe(1);
	});

	test('0 / null / missing mean "never" and stay so', () => {
		const { world, result } = shifted({
			players: { a: { id: 'a', lastChessMoveAt: 0, lastDisconnectAt: null, shelteredUntil: '' } },
		});
		expect(world.players.a).toEqual({ id: 'a', lastChessMoveAt: 0, lastDisconnectAt: null, shelteredUntil: '' });
		expect(result.shifted).toBe(0);
	});

	test('the legacy object lastTetrominoPlacement is left alone', () => {
		const placement = { x: 1, z: 2 };
		const { world } = shifted({ players: { a: { lastTetrominoPlacement: placement } } });
		expect(world.players.a.lastTetrominoPlacement).toBe(placement);
	});

	test('players[*].answerDue[*] (right of reply) moves on', () => {
		const { world, result } = shifted({ players: { v: { answerDue: { att1: T, att2: T + 10 } } } });
		expect(world.players.v.answerDue).toEqual({ att1: T + GAP, att2: T + 10 + GAP });
		expect(result.fields['players.answerDue']).toBe(2);
	});

	test('players[*].pauseState.pausedAt moves on for an active pause only', () => {
		const { world } = shifted({
			players: {
				on: { pauseState: { active: true, pausedAt: T, totalPausedMs: 500 } },
				off: { pauseState: { active: false, pausedAt: T } },
			},
		});
		expect(world.players.on.pauseState.pausedAt).toBe(T + GAP);
		expect(world.players.on.pauseState.totalPausedMs).toBe(500);
		expect(world.players.off.pauseState.pausedAt).toBe(T);
	});

	test('players[*].pauseState.lastResumeAt moves on', () => {
		const { world } = shifted({ players: { a: { pauseState: { active: false, lastResumeAt: T } } } });
		expect(world.players.a.pauseState.lastResumeAt).toBe(T + GAP);
	});

	test('history and kingdom stash are not play clocks', () => {
		const stash = { stowedAt: T, cells: {} };
		const { world } = shifted({ players: { a: { dormantSince: T, stowedKingdom: stash, createdAt: T } } });
		expect(world.players.a.dormantSince).toBe(T);
		expect(world.players.a.stowedKingdom.stowedAt).toBe(T);
		expect(world.players.a.createdAt).toBe(T);
	});
});

describe('shiftWorldClocks: checks', () => {
	test('pendingChecks[*].deadlineAt and startedAt move on; clockShiftMs adds up', () => {
		const check = { defenderId: 'd', attackerId: 'a', deadlineAt: T + 20000, startedAt: T };
		const { world, result } = shifted({ pendingChecks: { d: check } });
		expect(world.pendingChecks.d.deadlineAt).toBe(T + 20000 + GAP);
		expect(world.pendingChecks.d.startedAt).toBe(T + GAP);
		expect(world.pendingChecks.d.clockShiftMs).toBe(GAP);
		expect(result.fields['pendingChecks.deadlineAt']).toBe(1);
		expect(result.fields['pendingChecks.startedAt']).toBe(1);
		shiftWorldClocks(world, 1000);
		expect(world.pendingChecks.d.clockShiftMs).toBe(GAP + 1000);
	});

	test('the remaining answer time is the same after the thaw', () => {
		const frozenAt = T + 5000;            // 15 s left on the check
		const check = { deadlineAt: T + 20000, startedAt: T };
		const world = { ...emptyWorld(), pendingChecks: { d: check } };
		const bootAt = frozenAt + 42000;
		thawWorld(world, frozenAt, { now: bootAt });
		// 15 s left once play resumes, after the hold.
		expect(world.pendingChecks.d.deadlineAt - (bootAt + THAW_HOLD_MS)).toBe(15000);
	});

	test('a legacy single pendingCheck moves on too', () => {
		const { world } = shifted({ pendingCheck: { deadlineAt: T, startedAt: T - 1 } });
		expect(world.pendingCheck.deadlineAt).toBe(T + GAP);
		expect(world.pendingCheck.startedAt).toBe(T - 1 + GAP);
	});
});

describe('shiftWorldClocks: world', () => {
	test('disconnectedSince[*] (island decay) moves on, both shapes', () => {
		const { world, result } = shifted({
			disconnectedSince: { 'p:1,2': { since: T, moveSnapshot: 3 }, 'p:3,4': T + 1 },
		});
		expect(world.disconnectedSince['p:1,2']).toEqual({ since: T + GAP, moveSnapshot: 3 });
		expect(world.disconnectedSince['p:3,4']).toBe(T + 1 + GAP);
		expect(result.fields.disconnectedSince).toBe(2);
	});

	test('powerUps[*].spawnedAt and expiresAt move on', () => {
		const { world } = shifted({ powerUps: [{ id: 'o', spawnedAt: T, expiresAt: T + 60000 }] });
		expect(world.powerUps[0].spawnedAt).toBe(T + GAP);
		expect(world.powerUps[0].expiresAt).toBe(T + 60000 + GAP);
	});

	test('pendingKingCaptures[*].timestamp moves on', () => {
		const { world } = shifted({ pendingKingCaptures: [{ captorId: 'a', defeatedId: 'b', timestamp: T }] });
		expect(world.pendingKingCaptures[0].timestamp).toBe(T + GAP);
	});

	test('worldFleet.respawnAt[*] moves on', () => {
		const { world } = shifted({ worldFleet: { respawnAt: { p: T }, moorings: { p: { x: 1, z: 2 } } } });
		expect(world.worldFleet.respawnAt.p).toBe(T + GAP);
		expect(world.worldFleet.moorings.p).toEqual({ x: 1, z: 2 });
	});

	test.each(['unsupportedSince', 'awaitingPromotionAt', 'lastRespawnAt', '_suicidalDetonateAt'])(
		'chessPieces[*].%s moves on', (field) => {
			const { world } = shifted({ chessPieces: [{ id: 'k', position: { x: 0, z: 0 }, [field]: T }] });
			expect(world.chessPieces[0][field]).toBe(T + GAP);
			expect(world.chessPieces[0].position).toEqual({ x: 0, z: 0 });
		});

	test('chessPieces[*].raid.startedAt and deadline move on (a raider ashore)', () => {
		const { world } = shifted({ chessPieces: [{ id: 'n', raid: { startedAt: T, deadline: T + 180000, captures: 2 } }] });
		expect(world.chessPieces[0].raid).toEqual({ startedAt: T + GAP, deadline: T + 180000 + GAP, captures: 2 });
	});

	test('board.cells[*][*].readyAt (a longship rowing) moves on', () => {
		const { world, result } = shifted({
			board: { cells: { '1,2': [{ type: 'ship', shipId: 's', readyAt: T }], '3,4': [{ type: 'tetromino', placedAt: T }] } },
		});
		expect(world.board.cells['1,2'][0].readyAt).toBe(T + GAP);
		expect(world.board.cells['3,4'][0].placedAt).toBe(T);   // history
		expect(result.fields['board.cells.readyAt']).toBe(1);
	});

	test('history is not moved: activity log, king prison, last action', () => {
		const { world, result } = shifted({
			activityLog: [{ t: T }], kingPrison: [{ capturedAt: T }], lastAction: { timestamp: T },
			createdAt: T, updatedAt: T,
		});
		expect(world.activityLog[0].t).toBe(T);
		expect(world.kingPrison[0].capturedAt).toBe(T);
		expect(world.lastAction.timestamp).toBe(T);
		expect(world.createdAt).toBe(T);
		expect(result.shifted).toBe(0);
	});
});

describe('shiftWorldClocks: battles', () => {
	function battle(extra = {}) {
		return {
			id: 'b1', status: 'active', mode: 'quick', startedAt: T, seaSunkUntil: T + 40000,
			seaPlan: { offsetMs: 0 }, seats: [], ...extra,
		};
	}

	test.each(['createdAt', 'autoStartAt', 'finishedAt'])('battles[*].%s moves on', (field) => {
		const { world } = shifted({ battles: { b1: battle({ [field]: T + 5 }) } });
		expect(world.battles.b1[field]).toBe(T + 5 + GAP);
	});

	test('the sea is left to pause itself: startedAt, seaSunkUntil, seaPlan untouched', () => {
		const { world } = shifted({ battles: { b1: battle({ createdAt: T - 1 }) } });
		expect(world.battles.b1.startedAt).toBe(T);
		expect(world.battles.b1.seaSunkUntil).toBe(T + 40000);
		expect(world.battles.b1.seaPlan).toEqual({ offsetMs: 0 });
	});

	test('battles[*].seats[*].offlineSince moves on (outAt is history)', () => {
		const { world } = shifted({ battles: { b1: battle({ seats: [{ seatId: 's1', offlineSince: T, outAt: T - 9 }] }) } });
		expect(world.battles.b1.seats[0].offlineSince).toBe(T + GAP);
		expect(world.battles.b1.seats[0].outAt).toBe(T - 9);
	});

	test('battles[*].fleet.respawnAt[*] moves on', () => {
		const { world } = shifted({ battles: { b1: battle({ fleet: { respawnAt: { s1: T } } }) } });
		expect(world.battles.b1.fleet.respawnAt.s1).toBe(T + GAP);
	});

	test('battles[*].fleet.voyages[*].prevAt moves on', () => {
		const { world } = shifted({ battles: { b1: battle({ fleet: { voyages: { ship1: { prevAt: T, prev: { x: 1, z: 1 } } } } }) } });
		expect(world.battles.b1.fleet.voyages.ship1.prevAt).toBe(T + GAP);
	});

	test('battles[*].paceSamples[*].t moves on', () => {
		const { world } = shifted({ battles: { b1: battle({ paceSamples: [{ t: T, moves: 3 }, { t: T + 1, moves: 4 }] }) } });
		expect(world.battles.b1.paceSamples).toEqual([{ t: T + GAP, moves: 3 }, { t: T + 1 + GAP, moves: 4 }]);
	});
});

describe('thawWorld', () => {
	test('logs one line and counts what it moved', () => {
		const lines = [];
		const world = { ...emptyWorld(), players: { a: { lastActiveAt: T, shelteredUntil: T + 90000 } } };
		const r = thawWorld(world, T, { now: T + 3500, log: l => lines.push(l) });
		expect(r).toMatchObject({ thawed: true, gapMs: 3500 + THAW_HOLD_MS, rawGapMs: 3500, holdMs: THAW_HOLD_MS, shifted: 2 });
		expect(lines).toEqual([`[Freeze] thawed after 3.5s; shifted 2 timers; resuming in ${(THAW_HOLD_MS / 1000).toFixed(1)}s`]);
		expect(lastThaw()).toMatchObject({
			frozenAt: T, thawedAt: T + 3500, resumeAt: T + 3500 + THAW_HOLD_MS, gapMs: 3500 + THAW_HOLD_MS, overCap: false,
		});
	});

	test('the hold: clocks move by the downtime and the hold, so at the resume all is as at the freeze', () => {
		expect(THAW_HOLD_MS).toBe(5500);
		const frozenAt = T;
		const world = { ...emptyWorld(), players: { a: { shelteredUntil: T + 60000 } } };
		const bootAt = T + 9000;
		const r = thawWorld(world, frozenAt, { now: bootAt });
		expect(r.resumeAt).toBe(bootAt + THAW_HOLD_MS);
		// 60 s of shelter left at the freeze, 60 s left at the resume.
		expect(world.players.a.shelteredUntil - r.resumeAt).toBe(60000);
	});

	test('the clock went backwards: still a hold (and only the hold moves the clocks)', () => {
		const world = { ...emptyWorld(), players: { a: { lastActiveAt: T } } };
		const r = thawWorld(world, T, { now: T - 2000 });
		expect(r).toMatchObject({ thawed: true, gapMs: THAW_HOLD_MS, holdMs: THAW_HOLD_MS });
		expect(world.players.a.lastActiveAt).toBe(T + THAW_HOLD_MS);
	});

	test('holdMs 0: no hold (the shift is the downtime alone)', () => {
		const world = { ...emptyWorld(), players: { a: { lastActiveAt: T } } };
		const r = thawWorld(world, T, { now: T + 1000, holdMs: 0 });
		expect(r).toMatchObject({ gapMs: 1000, holdMs: 0, resumeAt: T + 1000 });
	});

	test('over the cap: nothing moves, and it says so', () => {
		const lines = [];
		const world = { ...emptyWorld(), players: { a: { lastActiveAt: T } } };
		const r = thawWorld(world, T, { now: T + THAW_GAP_CAP_MS + 60000, log: l => lines.push(l) });
		expect(r.thawed).toBe(false);
		expect(r.holdMs).toBe(0);        // simply resumes: no hold either
		expect(world.players.a.lastActiveAt).toBe(T);
		expect(lines[0]).toMatch(/over the 30 min cap.*simply resumes/);
	});

	test('a save that was not a freeze: nothing at all', () => {
		const lines = [];
		const world = { ...emptyWorld(), players: { a: { lastActiveAt: T } } };
		const r = thawWorld(world, undefined, { now: T + 5, log: l => lines.push(l) });
		expect(r.thawed).toBe(false);
		expect(r.holdMs).toBe(0);
		expect(lines).toEqual([]);
		expect(world.players.a.lastActiveAt).toBe(T);
	});
});

describe('thawNotice (server_thaw for reconnecting pages)', () => {
	test("tells pages the gap for a while after the thaw, then stops", () => {
		thawWorld({ ...emptyWorld() }, T, { now: T + 6000 });
		const resumeAt = T + 6000 + THAW_HOLD_MS;
		expect(thawNotice(T + 6000 + 1000)).toEqual({
			frozenAt: T, thawedAt: T + 6000, gapMs: 6000 + THAW_HOLD_MS, resumeAt, resumeInMs: THAW_HOLD_MS - 1000,
		});
		expect(thawNotice(resumeAt + 1).resumeInMs).toBe(0);
		expect(thawNotice(T + 6000 + THAW_NOTICE_MS + 1)).toBeNull();
	});

	test('over the cap the gap is 0: pages move nothing either', () => {
		thawWorld({ ...emptyWorld() }, T, { now: T + THAW_GAP_CAP_MS + 1 });
		expect(thawNotice(T + THAW_GAP_CAP_MS + 2).gapMs).toBe(0);
	});
});
