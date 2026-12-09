/**
 * Tests for the GhostPlayerSweep (server/world/ghostPlayerSweep.js).
 *
 * Covers the user's "There are still LOADS of empty players that need
 * to be cleared" bug — verifies that players with 0 chess pieces get
 * flagged as eliminated and that offline eliminated records get fully
 * reaped after the removal grace window.
 */

const path = require('path');

const World = require(path.join('..', '..', 'server', 'world', 'World'));
const Sessions = require(path.join('..', '..', 'server', 'world', 'Sessions'));
const {
	createGhostPlayerSweepService,
	NO_PIECES_GRACE_MS,
	REMOVAL_GRACE_MS,
} = require(path.join('..', '..', 'server', 'world', 'ghostPlayerSweep'));

function makeBroadcaster() {
	let calls = 0;
	return {
		broadcastGameUpdate() { calls++; },
		get callCount() { return calls; },
	};
}

function makePersistence() {
	return { markDirty() { this.calls = (this.calls || 0) + 1; }, calls: 0 };
}

function makeLifecycle() {
	const removed = [];
	return {
		removed,
		removePlayerCompletely(playerId) {
			removed.push(playerId);
			const world = World.getWorld();
			delete world.players[playerId];
		},
	};
}

function makeAiRunner() {
	const stopped = [];
	return {
		stopped,
		stopAiPlayer(id) { stopped.push(id); },
	};
}

function seed({ playerCount = 2 } = {}) {
	World.resetWorld();
	for (let i = 0; i < playerCount; i++) {
		World.upsertPlayer(`p${i + 1}`, {
			name: `P${i + 1}`,
			isComputer: i === 0,
		});
	}
	return World.getWorld();
}

describe('GhostPlayerSweep', () => {
	afterEach(() => {
		Sessions.clearAll();
	});

	test('player with 0 pieces gets flagged as eliminated after the grace window', () => {
		const world = seed();
		world.chessPieces.push({
			id: 'piece-1',
			type: 'PAWN',
			player: 'p2',
			position: { x: 0, z: 0 },
		});

		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: makeLifecycle(),
			aiRunner: makeAiRunner(),
		});

		const t0 = 1_000_000;
		let { flagged } = sweep.tick({ now: t0 });
		expect(flagged).toEqual([]);
		expect(world.players.p1.eliminated).toBe(false);

		({ flagged } = sweep.tick({ now: t0 + NO_PIECES_GRACE_MS / 2 }));
		expect(flagged).toEqual([]);

		({ flagged } = sweep.tick({ now: t0 + NO_PIECES_GRACE_MS + 1 }));
		expect(flagged).toEqual(['p1']);
		expect(world.players.p1.eliminated).toBe(true);
	});

	test('eliminated AI with 0 pieces gets fully removed after REMOVAL_GRACE_MS', () => {
		const world = seed();
		world.players.p1.eliminated = true;
		world.players.p1.eliminatedAt = 100;

		const lifecycle = makeLifecycle();
		const aiRunner = makeAiRunner();
		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: lifecycle,
			aiRunner,
		});

		const removalAfter = 100 + REMOVAL_GRACE_MS + 1;
		const result = sweep.tick({ now: removalAfter });
		expect(result.removed).toEqual(['p1']);
		expect(world.players.p1).toBeUndefined();
		expect(aiRunner.stopped).toEqual(['p1']);
		expect(lifecycle.removed).toEqual(['p1']);
	});

	test('reapImmediately purges any persisted zero-piece player on boot', () => {
		const world = seed({ playerCount: 3 });
		world.chessPieces.push({
			id: 'piece',
			type: 'PAWN',
			player: 'p3',
			position: { x: 0, z: 0 },
		});

		const lifecycle = makeLifecycle();
		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: lifecycle,
			aiRunner: makeAiRunner(),
		});

		const result = sweep.reapImmediately();
		expect(result.removed).toHaveLength(2);
		expect(result.removed).toContain('p1');
		expect(result.removed).toContain('p2');
		expect(world.players.p3).toBeDefined();
	});

	test('does not reap a player who later recovers (basket-fed pawn promotion)', () => {
		const world = seed();
		world.chessPieces.push({
			id: 'p2-pawn',
			type: 'PAWN',
			player: 'p2',
			position: { x: 10, z: 0 },
		});

		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: makeLifecycle(),
		});

		const t0 = 5_000_000;
		sweep.tick({ now: t0 });
		world.chessPieces.push({
			id: 'p1-pawn',
			type: 'PAWN',
			player: 'p1',
			position: { x: 0, z: 0 },
		});

		const { flagged } = sweep.tick({ now: t0 + NO_PIECES_GRACE_MS + 1 });
		expect(flagged).toEqual([]);
		expect(world.players.p1.eliminated).toBe(false);
	});

	test('player records with online sockets are NOT removed even when eliminated', () => {
		const world = seed();
		world.players.p1.eliminated = true;
		world.players.p1.eliminatedAt = 100;
		world.players.p1.isComputer = false;

		const fakeSocket = { id: 'sock-1', emit() {} };
		Sessions.bind(fakeSocket, 'p1');

		const lifecycle = makeLifecycle();
		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: lifecycle,
		});

		const result = sweep.tick({ now: 100 + REMOVAL_GRACE_MS + 1 });
		expect(result.removed).toEqual([]);
		expect(world.players.p1).toBeDefined();
	});

	test('a visitor still on the welcome screen is never flagged; once gone, the empty record goes', () => {
		// (2026-12-04: the record is made on connect, before PLAY; after a
		// minute reading the welcome screen the join was refused with
		// "Your kingdom has fallen")
		const world = seed();
		world.players.p2.lastActiveAt = 1_000_000;
		const fakeSocket = { id: 'sock-v', emit() {} };
		Sessions.bind(fakeSocket, 'p2');
		const lifecycle = makeLifecycle();
		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: lifecycle,
		});
		const t0 = 1_000_000;
		for (const dt of [0, NO_PIECES_GRACE_MS / 2, NO_PIECES_GRACE_MS + 1, 5 * NO_PIECES_GRACE_MS]) {
			expect(sweep.tick({ now: t0 + dt }).flagged).not.toContain('p2');
		}
		expect(world.players.p2.eliminated).toBeFalsy();
		expect(lifecycle.removed).not.toContain('p2');

		Sessions.clearAll();   // they leave without playing
		sweep.tick({ now: t0 + 5 * NO_PIECES_GRACE_MS + REMOVAL_GRACE_MS });
		expect(lifecycle.removed).toContain('p2');
	});

	test('a human who entered the world (has a home zone) and lost every piece is still flagged', () => {
		const world = seed();
		world.homeZones = { p2: { x: 0, z: 0, width: 8, height: 2 } };
		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: makeLifecycle(),
		});
		sweep.tick({ now: 1_000_000 });
		expect(sweep.tick({ now: 1_000_000 + NO_PIECES_GRACE_MS + 1 }).flagged).toContain('p2');
	});

	test('battle-only real players (activeBattleId) are never flagged despite 0 pieces', () => {
		const world = seed();
		// p1 sits in a battle lobby / arena via their seat — their REAL
		// record owns no pieces in the shared world by design.
		world.players.p1.isComputer = false;
		world.players.p1.activeBattleId = 'ABC123';

		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: makeLifecycle(),
			aiRunner: makeAiRunner(),
		});

		const t0 = 9_000_000;
		sweep.tick({ now: t0 });
		const { flagged } = sweep.tick({ now: t0 + NO_PIECES_GRACE_MS * 3 });
		expect(flagged).not.toContain('p1');
		expect(world.players.p1.eliminated).toBeFalsy();
	});

	test('reapImmediately spares battle seats and stamped real players on boot', () => {
		const world = seed({ playerCount: 3 });
		world.players.p1.activeBattleId = 'ABC123';   // real player in a battle
		world.players.p2.battleId = 'ABC123';         // a battle seat record
		// p3 is a genuine ghost (0 pieces, no battle involvement).

		const lifecycle = makeLifecycle();
		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: lifecycle,
			aiRunner: makeAiRunner(),
		});

		const result = sweep.reapImmediately();
		expect(result.removed).toEqual(['p3']);
		expect(world.players.p1).toBeDefined();
		expect(world.players.p2).toBeDefined();
	});

	test('reapImmediately spares a real player a seat record names, even without the stamp', () => {
		// A snapshot saved before `activeBattleId` was persisted: the guest
		// mid-battle has no stamp and no world pieces. Reaping them at boot
		// gave them a new identity on reconnect and the battle vanished
		// from their screen (deploy restart, 2026-12-09).
		const world = seed({ playerCount: 3 });
		world.players.p2.battleId = 'ABC123';
		world.players.p2.controlledBy = 'p1';         // p1 plays seat p2
		// p3 is a genuine ghost.

		const lifecycle = makeLifecycle();
		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: lifecycle,
			aiRunner: makeAiRunner(),
		});
		const result = sweep.reapImmediately();
		expect(result.removed).toEqual(['p3']);
		expect(world.players.p1).toBeDefined();
		expect(world.players.p1.eliminated).toBeFalsy();

		// …and the live sweep leaves them be too.
		const t0 = 9_000_000;
		sweep.tick({ now: t0 });
		sweep.tick({ now: t0 + NO_PIECES_GRACE_MS + REMOVAL_GRACE_MS + 2 });
		expect(world.players.p1).toBeDefined();
	});

	test('stowed (dormant) kingdoms are never reaped, live or at boot', () => {
		// Stowing lifts every piece off the board, so "0 pieces" is the
		// expected state — not a ghost.
		const world = seed({ playerCount: 2 });
		world.players.p2.stowedKingdom = { stowedAt: 1, cells: [], pieces: [] };

		const lifecycle = makeLifecycle();
		const sweep = createGhostPlayerSweepService({
			broadcaster: makeBroadcaster(),
			persistence: makePersistence(),
			lifecycleService: lifecycle,
			aiRunner: makeAiRunner(),
		});
		const t0 = 9_000_000;
		sweep.tick({ now: t0 });
		sweep.tick({ now: t0 + NO_PIECES_GRACE_MS + 1 });
		sweep.tick({ now: t0 + NO_PIECES_GRACE_MS + REMOVAL_GRACE_MS + 2 });
		expect(world.players.p2).toBeDefined();
		expect(world.players.p2.eliminated).toBeFalsy();

		sweep.reapImmediately();
		expect(world.players.p2).toBeDefined();
		expect(lifecycle.removed).not.toContain('p2');
	});
});
