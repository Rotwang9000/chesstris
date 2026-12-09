/**
 * Battle army layouts (server/battle/army.js): a battle may deal a
 * smaller army than the world's 16 pieces. Each layout must put every
 * piece on its own home ground, keep the king in the middle of the back
 * row with the pawns in front of it, fit the arena for 2–4 seats, and
 * still give each Viking seat a longship behind its queen.
 */

'use strict';

const World = require('../../server/world/World');
const BoardManager = require('../../server/game/BoardManager');
const IslandManager = require('../../server/game/IslandManager');
const ChessManager = require('../../server/game/ChessManager');
const { ARMIES, LAYOUTS, normaliseArmy, armyLayout, armySize } = require('../../server/battle/army');
const {
	seatHomeZones, zoneCells, isInsidePlayArea, playRadiusForSeats, cellDistance, quarterTurns,
} = require('../../server/battle/geometry');
const ships = require('../../server/battle/ships');

beforeAll(() => { jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterAll(() => { jest.restoreAllMocks(); });

const CENTRE = Object.freeze({ x: 2000, z: 2000 });
/** Toward the arena centre, per orientation (moveValidation's pawn-forward). */
const FORWARD = { 0: { dx: 0, dz: 1 }, 1: { dx: 1, dz: 0 }, 2: { dx: 0, dz: -1 }, 3: { dx: -1, dz: 0 } };

function managers() {
	const boardManager = new BoardManager();
	const chessManager = new ChessManager(boardManager, new IslandManager());
	return { boardManager, chessManager };
}

/** A fresh world with an active battle of `seatCount` seats dealt `army`. */
function dealBattle(army, seatCount, { edition = 'viking' } = {}) {
	World.resetWorld();
	const world = World.getWorld();
	const { chessManager } = managers();
	const battle = {
		id: 'barmy', code: 'ARMY', status: 'active', mode: 'quick', edition, army,
		slot: 0, centre: { ...CENTRE }, playRadius: playRadiusForSeats(seatCount), seatCount,
		startedAt: 1_000_000, createdAt: 1_000_000, hostId: 'h0',
		seats: Array.from({ length: seatCount }, (_, index) => ({
			seatId: `s${index}`, index, controlledBy: null, isAi: true, name: `Bot ${index}`,
		})),
	};
	world.battles[battle.id] = battle;
	const layout = armyLayout(army);
	const zones = seatHomeZones(CENTRE, seatCount, { longSide: layout.width });
	const bySeat = {};
	for (const seat of battle.seats) {
		world.players[seat.seatId] = { id: seat.seatId, name: seat.name, battleId: battle.id, color: '#888888' };
		world.homeZones[seat.seatId] = zones[seat.index];
		const pieces = chessManager.initializeChessPieces(world, seat.seatId, zones[seat.index], layout, { rotational: true });
		world.chessPieces.push(...pieces);
		bySeat[seat.seatId] = pieces;
	}
	chessManager.dispose();
	return { world, battle, zones, bySeat };
}

const count = (pieces, type) => pieces.filter(p => p.type === type).length;

describe('army names', () => {
	test('unknown or missing → full; known names kept', () => {
		expect(normaliseArmy(undefined)).toBe(ARMIES.FULL);
		expect(normaliseArmy('huge')).toBe(ARMIES.FULL);
		expect(normaliseArmy(' HALF ')).toBe(ARMIES.HALF);
		expect(normaliseArmy('five')).toBe(ARMIES.FIVE);
		expect(normaliseArmy('constructor')).toBe(ARMIES.FULL);
	});

	test('sizes: full 16, half 8, five 10', () => {
		expect(armySize(ARMIES.FULL)).toBe(16);
		expect(armySize(ARMIES.HALF)).toBe(8);
		expect(armySize(ARMIES.FIVE)).toBe(10);
	});

	test('every layout fits its width, one king, one queen', () => {
		for (const layout of Object.values(LAYOUTS)) {
			expect(layout.backRow).toHaveLength(layout.width);
			expect(layout.pawnColumns.every(c => c >= 0 && c < layout.width)).toBe(true);
			expect(layout.backRow.filter(t => t === 'KING')).toHaveLength(1);
			expect(layout.backRow.filter(t => t === 'QUEEN')).toHaveLength(1);
		}
	});
});

describe('the full army is dealt exactly as before', () => {
	test('no layout given = the full layout, same squares', () => {
		const a = managers();
		const b = managers();
		const zone = seatHomeZones(CENTRE, 2)[1];
		const worldFor = () => ({ board: a.boardManager.createEmptyBoard(), players: { p: { color: 1 } }, chessPieces: [] });
		const plain = a.chessManager.initializeChessPieces(worldFor(), 'p', zone);
		const full = b.chessManager.initializeChessPieces(worldFor(), 'p', zone, armyLayout(ARMIES.FULL));
		const squares = ps => ps.map(p => `${p.type}@${p.position.x},${p.position.z}`);
		expect(squares(full)).toEqual(squares(plain));
		expect(plain).toHaveLength(16);
		a.chessManager.dispose();
		b.chessManager.dispose();
	});

	test('the default zones are the old 8-wide ones', () => {
		const zones = seatHomeZones(CENTRE, 4);
		expect(zones.map(z => Math.max(z.width, z.height))).toEqual([8, 8, 8, 8]);
		expect(seatHomeZones(CENTRE, 2, { longSide: 8 })).toEqual(seatHomeZones(CENTRE, 2));
	});
});

describe.each([ARMIES.FULL, ARMIES.HALF, ARMIES.FIVE])('%s army', (army) => {
	const layout = armyLayout(army);

	test.each([2, 3, 4])('%i seats: the right pieces, all on their own home ground', (seatCount) => {
		const { world, battle, zones, bySeat } = dealBattle(army, seatCount);
		for (const seat of battle.seats) {
			const pieces = bySeat[seat.seatId];
			expect(pieces).toHaveLength(armySize(army));
			expect(count(pieces, 'PAWN')).toBe(layout.pawnColumns.length);
			for (const type of ['KING', 'QUEEN', 'ROOK', 'KNIGHT', 'BISHOP']) {
				expect(count(pieces, type)).toBe(layout.backRow.filter(t => t === type).length);
			}
			// Every zone cell is home ground for this seat, every piece on one.
			const zone = zones[seat.index];
			const homeKeys = new Set(zoneCells(zone).map(c => `${c.x},${c.z}`));
			expect(homeKeys.size).toBe(layout.width * 2);
			for (const key of homeKeys) {
				expect(world.board.cells[key].some(it => it.type === 'home' && it.player === seat.seatId)).toBe(true);
			}
			for (const p of pieces) expect(homeKeys.has(`${p.position.x},${p.position.z}`)).toBe(true);
			// All inside the play area.
			for (const c of zoneCells(zone)) expect(isInsidePlayArea(CENTRE, c.x, c.z, battle.playRadius)).toBe(true);
		}
		// No two seats share a square.
		const all = Object.values(bySeat).flat().map(p => `${p.position.x},${p.position.z}`);
		expect(new Set(all).size).toBe(all.length);
	});

	test.each([0, 1, 2, 3])('orientation of seat %i: pawns in front of the back row, king central', (seatIndex) => {
		const { bySeat, zones } = dealBattle(army, 4);
		const pieces = bySeat[`s${seatIndex}`];
		const fwd = FORWARD[zones[seatIndex].orientation];
		const depth = p => p.position.x * fwd.dx + p.position.z * fwd.dz;
		const back = Math.min(...pieces.map(depth));
		for (const p of pieces) expect(depth(p)).toBe(p.type === 'PAWN' ? back + 1 : back);
		// The king stands behind a pawn.
		const king = pieces.find(p => p.type === 'KING');
		expect(pieces.some(p => p.type === 'PAWN'
			&& p.position.x === king.position.x + fwd.dx && p.position.z === king.position.z + fwd.dz)).toBe(true);
	});

	test.each([2, 3, 4])('%i seats: every army is the exact turn of the first about the centre', (seatCount) => {
		// A fair arena (the sea fronts are turned copies too): turning
		// seat 0's army by each seat's quarter turns gives that seat's
		// army, piece for piece — not a mirror image.
		const { bySeat, zones } = dealBattle(army, seatCount);
		const squares = (pieces, turns) => pieces.map(p => {
			const t = quarterTurns(p.position.x - CENTRE.x, p.position.z - CENTRE.z, turns);
			return `${p.type}@${t.dx},${t.dz}`;
		}).sort();
		const north = bySeat.s0;
		for (let k = 1; k < seatCount; k++) {
			const turns = zones[k].orientation;   // quarter turns from north
			expect(squares(bySeat[`s${k}`], 0)).toEqual(squares(north, turns));
		}
	});

	test('two seats face each other straight across the centre', () => {
		const { bySeat } = dealBattle(army, 2);
		const kingN = bySeat.s0.find(p => p.type === 'KING').position;
		const kingS = bySeat.s1.find(p => p.type === 'KING').position;
		// Pawn rows still 8 apart (the 2-seat gap) for every layout.
		const pawnZ = seat => bySeat[seat].find(p => p.type === 'PAWN').position.z;
		expect(Math.abs(pawnZ('s1') - pawnZ('s0'))).toBe(8);
		if (layout.width % 2 === 1) {
			// Odd widths centre exactly: the kings share a file.
			expect(kingN.x).toBe(kingS.x);
			expect(kingN.x).toBe(CENTRE.x);
		}
		expect(cellDistance(CENTRE, kingN.x, kingN.z)).toBeCloseTo(cellDistance(CENTRE, kingS.x, kingS.z), 0);
	});

	test.each([2, 3, 4])('%i seats (Viking): a longship moors behind every queen', (seatCount) => {
		const { world, battle, bySeat } = dealBattle(army, seatCount);
		const spawned = ships.spawnFleet(world, battle, { now: battle.startedAt });
		expect(spawned).toHaveLength(seatCount);
		for (const s of spawned) {
			const queen = bySeat[s.seatId].find(p => p.type === 'QUEEN').position;
			expect(Math.abs(queen.x - s.x) + Math.abs(queen.z - s.z)).toBe(1);
			expect(world.homeZones[s.seatId]).toBeTruthy();
		}
	});
});

describe('a battle carries its army from creation to the arena', () => {
	const Sessions = require('../../server/world/Sessions');
	const { createBattleManager } = require('../../server/battle/BattleManager');
	const fx = require('./shipFixtures');

	function manager() {
		World.resetWorld();
		Sessions.clearAll();
		jest.spyOn(Sessions, 'isOnline').mockReturnValue(true);
		jest.spyOn(Sessions, 'emitToPlayerSockets').mockReturnValue(1);
		World.getWorld().players.host1 = { id: 'host1', name: 'host1' };
		return createBattleManager({
			gameManager: fx.managers(),
			aiRunner: { startAiPlayer: () => {}, stopAiPlayer: () => {} },
			broadcaster: { broadcastGameUpdate: () => {} },
			persistence: { markDirty: () => {} },
			lifecycleService: { removePlayerCompletely: id => World.removePlayer(id) },
			io: { to: () => ({ emit: () => {} }) },
		});
	}

	test('new battles deal the mode\'s army: Quick five (10), Tide full (16)', () => {
		const m = manager();
		const quick = m.createBattle({ hostId: 'host1', hostName: 'H', mode: 'quick' }).battle;
		expect(quick).toMatchObject({ army: 'five', armySize: 10, armyChosen: false });
		const tide = m.createBattle({ hostId: 'host1', hostName: 'H', mode: 'tide' }).battle;
		expect(tide).toMatchObject({ army: 'full', armySize: 16, armyChosen: false });
	});

	test('a chosen army wins over the mode and is marked chosen; junk is ignored', () => {
		const m = manager();
		const half = m.createBattle({ hostId: 'host1', hostName: 'H', mode: 'tide', army: 'HALF' }).battle;
		expect(half).toMatchObject({ army: 'half', armySize: 8, armyChosen: true });
		const junk = m.createBattle({ hostId: 'host1', hostName: 'H', mode: 'quick', army: 'huge' }).battle;
		expect(junk).toMatchObject({ army: 'five', armyChosen: false });
	});

	test('a battle saved before armies existed deals the full army', () => {
		const m = manager();
		const created = m.createBattle({ hostId: 'host1', hostName: 'H', mode: 'quick' });
		const battle = m.getBattle(created.battle.id);
		delete battle.army;
		delete battle.armyChosen;
		expect(m.publicState(battle)).toMatchObject({ army: 'full', armySize: 16, armyChosen: false });
		m.startBattle({ battleId: battle.id, playerId: 'host1' });
		expect(World.getWorld().chessPieces.filter(p => p.player === battle.seats[0].seatId)).toHaveLength(16);
	});

	test('quick match deals the Quick army', () => {
		const m = manager();
		const matched = m.quickMatch({ playerId: 'host1', playerName: 'H', edition: 'standard' });
		expect(matched.success).toBe(true);
		expect(matched.battle).toMatchObject({ mode: 'quick', army: 'five', armyChosen: false });
	});

	test.each([[ARMIES.FULL, 16], [ARMIES.HALF, 8], [ARMIES.FIVE, 10]])('%s: each seat is dealt %i pieces, Viking ships moored', (army, size) => {
		const m = manager();
		const created = m.createBattle({ hostId: 'host1', hostName: 'H', seatCount: 3, army, edition: 'viking' });
		expect(m.startBattle({ battleId: created.battle.id, playerId: 'host1' }).success).toBe(true);
		const battle = m.getBattle(created.battle.id);
		const world = World.getWorld();
		for (const seat of battle.seats) {
			expect(world.chessPieces.filter(p => p.player === seat.seatId)).toHaveLength(size);
			expect(Math.max(world.homeZones[seat.seatId].width, world.homeZones[seat.seatId].height))
				.toBe(armyLayout(army).width);
		}
		expect(Object.keys(battle.fleet.known)).toHaveLength(3);
	});
});

describe('bots play their opening with every army', () => {
	const Sessions = require('../../server/world/Sessions');
	const { createBattleManager } = require('../../server/battle/BattleManager');
	const { createAiActions } = require('../../server/ai/actions');
	const fx = require('./shipFixtures');

	test.each([ARMIES.FULL, ARMIES.FIVE, ARMIES.HALF])('%s: a bot builds ground, then moves its pieces', (army) => {
		World.resetWorld();
		Sessions.clearAll();
		jest.spyOn(Sessions, 'isOnline').mockReturnValue(true);
		jest.spyOn(Sessions, 'emitToPlayerSockets').mockReturnValue(1);
		World.getWorld().players.host1 = { id: 'host1', name: 'host1' };
		const gameManager = { ...fx.managers(), activityLog: null };
		const quiet = { broadcastGameUpdate: () => {} };
		const m = createBattleManager({
			gameManager,
			aiRunner: { startAiPlayer: () => {}, stopAiPlayer: () => {} },
			broadcaster: quiet,
			persistence: { markDirty: () => {} },
			lifecycleService: { removePlayerCompletely: id => World.removePlayer(id) },
			io: { to: () => ({ emit: () => {} }) },
		});
		const ai = createAiActions({
			io: { to: () => ({ emit: () => {} }) },
			gameManager,
			broadcaster: quiet,
			integrityService: { runIslandIntegrityPass: () => {} },
			spectatorRegistry: null,
			lineClearService: { runCascade: () => Promise.resolve() },
		});
		const created = m.createBattle({ hostId: 'host1', hostName: 'H', army });
		const battle = m.startBattle({ battleId: created.battle.id, playerId: 'host1' }).battle;
		const bot = battle.seats.find(s => s.isAi).seatId;
		const squares = () => World.getWorld().chessPieces
			.filter(p => p.player === bot).map(p => `${p.position.x},${p.position.z}`).sort().join(' ');
		const before = squares();

		let placed = 0;
		let moved = 0;
		for (let turn = 0; turn < 8; turn++) {
			if (ai.performStrategicTetrominoPlacement(bot)) placed++;
			if (ai.performStrategicChessMove(bot, null, null)) moved++;
		}
		expect(placed).toBeGreaterThanOrEqual(2);
		expect(moved).toBeGreaterThanOrEqual(1);
		expect(squares()).not.toBe(before);
		expect(World.getWorld().chessPieces.filter(p => p.player === bot)).toHaveLength(armySize(army));
	});
});
