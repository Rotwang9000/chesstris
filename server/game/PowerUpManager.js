/**
 * Power-up orbs.
 *
 * Implements the user's "Cells that appear randomly which have an orb
 * above them" feature request. An orb floats above an empty board cell
 * and contains a chess piece type. The first player to extend their
 * tetromino territory to cover that cell wins the orb: the cell becomes
 * theirs and the contained chess piece materialises on it.
 *
 * Spawn rules:
 *   • Every `SPAWN_TICK_MS` we may spawn one orb (probabilistic, capped
 *     at `MAX_ACTIVE_ORBS_PER_PLAYER * livingPlayerCount`).
 *   • Location is biased toward **struggling** players (fewer chess
 *     pieces → higher weight) so power-ups help the player who needs
 *     them most.
 *   • Distance from the target player's home zone is randomised between
 *     `MIN_SPAWN_DISTANCE` and `MAX_SPAWN_DISTANCE`, picking the first
 *     empty cell we find in that band.
 *
 * Piece-type distribution (weights, sum doesn't have to be 100):
 *     PAWN   65  — common, fuels the pawn-promotion → basket loop
 *     KNIGHT 12
 *     BISHOP 10
 *     ROOK    8
 *     QUEEN   5  — rare jackpot
 *
 * Lifecycle:
 *   • Orbs expire after `ORB_LIFETIME_MS` if nobody claims them, so the
 *     board doesn't fill up with stale glowing balls.
 *   • Persisted in `world.powerUps`; lost on a fresh world but will
 *     regenerate within `SPAWN_TICK_MS` of the first tick.
 *
 * Claim flow:
 *   `claimAcrossPlacement` runs after each tetromino lands. An orb is
 *   claimed when the placement **covers** the orb cell or sits on an
 *   **orthogonally adjacent** cell (players naturally bridge onto the
 *   glowing slot). The piece spawns on the orb's coordinates.
 *
 * Why this lives in `server/game/` rather than `server/world/`:
 *   It mutates `world.chessPieces` and the board, so it's logically a
 *   game-rules service sitting next to `BoardManager` and
 *   `TetrominoManager`, not a generic world bookkeeping helper.
 */

const { randomUUID: uuidv4 } = require('crypto');

const World = require('../world/World');
const pieces = require('./pieces');
const cells = require('./cells');
const territory = require('./territory');
const { cellHasShip } = require('../battle/shipRules');
const worldShips = require('../world/worldShips');

const SPAWN_TICK_MS = 45 * 1000;
const ORB_LIFETIME_MS = 4 * 60 * 1000;

const MAX_ACTIVE_ORBS_PER_PLAYER = 1;
const MIN_TOTAL_ORBS = 0;
const MAX_TOTAL_ORBS = 4;
const SPAWN_PROBABILITY_PER_TICK = 0.35;

// Orbs deliberately spawn in empty sky to create "bridge to me" goals.
// Distance is from the target player's home zone, randomised so the
// orbs spread across the world rather than clumping next to one base.
const MIN_SPAWN_DISTANCE = 4;
const MAX_SPAWN_DISTANCE = 14;
const MAX_SPAWN_ATTEMPTS = 40;

const PIECE_TYPE_WEIGHTS = Object.freeze({
	PAWN: 65,
	KNIGHT: 12,
	BISHOP: 10,
	ROOK: 8,
	QUEEN: 5,
});

// World longships (worldShips.enabled): a rare orb holds a longship,
// launched on the nearest open water when claimed.
const SHIP_ORB_WEIGHT = 6;

// Soft caps so long-running AI bots don't vacuum every pawn orb into
// a 100-piece army. Humans are uncapped — power-ups are their reward
// loop. AI Expert had accumulated 96 pawns + 57 other pieces after
// weeks of continuous claiming with no ceiling.
const AI_MAX_TOTAL_PIECES = 32;
const AI_MAX_PAWNS = 16;

function countPlayerPieces(world, playerId) {
	const counts = { total: 0, pawns: 0 };
	if (!Array.isArray(world?.chessPieces)) return counts;
	const pid = String(playerId);
	for (const piece of world.chessPieces) {
		if (!piece || String(piece.player) !== pid) continue;
		counts.total += 1;
		if (String(piece.type || '').toUpperCase() === 'PAWN') counts.pawns += 1;
	}
	return counts;
}

/** True when an AI claimant should leave this orb for someone else. */
function aiShouldSkipOrb(world, playerId, pieceType) {
	const player = world?.players?.[playerId];
	if (!player || !player.isComputer) return false;
	const counts = countPlayerPieces(world, playerId);
	if (counts.total >= AI_MAX_TOTAL_PIECES) return true;
	if (String(pieceType || '').toUpperCase() === 'PAWN' && counts.pawns >= AI_MAX_PAWNS) {
		return true;
	}
	return false;
}

function createPowerUpManager({
	io,
	broadcaster,
	persistence,
	activityLog = null,
} = {}) {
	if (!io) throw new Error('createPowerUpManager: io required');
	if (!broadcaster) throw new Error('createPowerUpManager: broadcaster required');
	if (!persistence) throw new Error('createPowerUpManager: persistence required');

	function ensurePowerUps(world) {
		if (!world) return null;
		if (!Array.isArray(world.powerUps)) world.powerUps = [];
		return world.powerUps;
	}

	function getEligiblePlayers(world) {
		const out = [];
		const players = world && world.players ? world.players : {};
		for (const pid of Object.keys(players)) {
			const player = players[pid];
			if (!player || player.eliminated) continue;
			const zone = world.homeZones ? world.homeZones[pid] : null;
			if (!zone) continue;
			out.push({ id: pid, player, zone });
		}
		return out;
	}

	function countPiecesByPlayer(world) {
		const counts = new Map();
		for (const piece of (world.chessPieces || [])) {
			if (!piece || !piece.player) continue;
			const k = String(piece.player);
			counts.set(k, (counts.get(k) || 0) + 1);
		}
		return counts;
	}

	function pickWeighted(weightedItems) {
		const total = weightedItems.reduce((sum, item) => sum + Math.max(0, item.weight), 0);
		if (total <= 0) return null;
		let r = Math.random() * total;
		for (const item of weightedItems) {
			r -= Math.max(0, item.weight);
			if (r <= 0) return item;
		}
		return weightedItems[weightedItems.length - 1];
	}

	function pickPieceType(world = null, targetPlayerId = null) {
		const items = Object.entries(PIECE_TYPE_WEIGHTS)
			.map(([type, weight]) => ({ type, weight }));
		if (world && targetPlayerId != null && worldShips.appliesTo(world, targetPlayerId)) {
			items.push({ type: 'SHIP', weight: SHIP_ORB_WEIGHT });
		}
		return pickWeighted(items).type;
	}

	function homeZoneCentre(zone) {
		return {
			x: (zone.x || 0) + (zone.width || 8) / 2,
			z: (zone.z || 0) + (zone.height || 2) / 2,
		};
	}

	function pickTargetPlayer(world) {
		const eligible = getEligiblePlayers(world);
		if (eligible.length === 0) return null;
		const counts = countPiecesByPlayer(world);
		const weighted = eligible.map(entry => ({
			...entry,
			weight: 1 / (1 + (counts.get(String(entry.id)) || 0)),
		}));
		return pickWeighted(weighted);
	}

	const ORTHO_DIRS = Object.freeze([
		[0, 1], [0, -1], [1, 0], [-1, 0],
	]);

	function normalizeCoord(value) {
		const n = Number(value);
		return Number.isFinite(n) ? Math.round(n) : NaN;
	}

	function isInsideAnyHomeZone(world, x, z) {
		const homeZones = world?.homeZones;
		if (!homeZones || typeof homeZones !== 'object') return false;
		for (const zone of Object.values(homeZones)) {
			if (!zone) continue;
			const minX = Number(zone.x);
			const minZ = Number(zone.z);
			const width = Number(zone.width || 8);
			const height = Number(zone.height || 2);
			if (!Number.isFinite(minX) || !Number.isFinite(minZ)) continue;
			if (x >= minX && x < minX + width && z >= minZ && z < minZ + height) {
				return true;
			}
		}
		return false;
	}

	function isCellAvailableForOrb(world, x, z) {
		const key = `${x},${z}`;
		const cellContents = world.board?.cells?.[key];
		// Empty host cell — first tetromino to bridge wins.
		if (Array.isArray(cellContents) && cellContents.length > 0) return false;
		// Refuse cells that fall inside ANY player's home-zone rectangle.
		// Even when those cells happen to be empty (decayed / cleared),
		// the user reads them as "their home" and the orb appearing
		// there looks invasive. The user reported: "A bonus orb appeared
		// for a while inside someone's home cells."
		if (isInsideAnyHomeZone(world, x, z)) return false;
		const orbs = world.powerUps || [];
		for (const orb of orbs) {
			if (orb && normalizeCoord(orb.x) === x && normalizeCoord(orb.z) === z) return false;
		}
		return true;
	}

	function findSpawnLocation(world, target) {
		if (!target || !target.zone) return null;
		const centre = homeZoneCentre(target.zone);
		for (let attempt = 0; attempt < MAX_SPAWN_ATTEMPTS; attempt++) {
			const angle = Math.random() * Math.PI * 2;
			const distance = MIN_SPAWN_DISTANCE
				+ Math.random() * (MAX_SPAWN_DISTANCE - MIN_SPAWN_DISTANCE);
			const x = Math.round(centre.x + Math.cos(angle) * distance);
			const z = Math.round(centre.z + Math.sin(angle) * distance);
			if (isCellAvailableForOrb(world, x, z)) {
				return { x, z };
			}
		}
		return null;
	}

	function maxActiveOrbs(world) {
		const livingCount = getEligiblePlayers(world).length;
		const computed = Math.max(MIN_TOTAL_ORBS, livingCount * MAX_ACTIVE_ORBS_PER_PLAYER);
		return Math.min(MAX_TOTAL_ORBS, computed);
	}

	function pruneExpired(world, now = Date.now()) {
		const orbs = ensurePowerUps(world);
		if (orbs.length === 0) return [];
		const expired = [];
		const kept = [];
		for (const orb of orbs) {
			if (!orb) continue;
			const spawnedAt = Number(orb.spawnedAt) || now;
			if (now - spawnedAt >= ORB_LIFETIME_MS) {
				expired.push(orb);
			} else {
				kept.push(orb);
			}
		}
		world.powerUps = kept;
		if (expired.length === 0) return [];

		for (const orb of expired) {
			try {
				io.to(World.getWorldId()).emit('powerup_expired', { orbId: orb.id });
				if (activityLog && typeof activityLog.recordPowerupExpired === 'function') {
					activityLog.recordPowerupExpired({
						orbId: orb.id, x: orb.x, z: orb.z, pieceType: orb.pieceType,
					});
				}
			} catch (err) {
				console.warn('[PowerUp] expiry emit failed:', err.message);
			}
		}
		persistence.markDirty();
		return expired;
	}

	function trySpawnOne(world, now = Date.now()) {
		const orbs = ensurePowerUps(world);
		if (orbs.length >= maxActiveOrbs(world)) return null;
		if (Math.random() > SPAWN_PROBABILITY_PER_TICK) return null;

		const target = pickTargetPlayer(world);
		if (!target) return null;

		const location = findSpawnLocation(world, target);
		if (!location) return null;

		const orb = {
			id: `orb-${uuidv4().substring(0, 8)}`,
			x: location.x,
			z: location.z,
			pieceType: pickPieceType(world, target.id),
			spawnedAt: now,
			expiresAt: now + ORB_LIFETIME_MS,
			// Recorded so the client can highlight orbs that lean
			// toward the local player (UX nicety — "this one's for you").
			targetPlayerId: target.id,
		};
		orbs.push(orb);

		try {
			io.to(World.getWorldId()).emit('powerup_spawned', orb);
			if (activityLog && typeof activityLog.recordPowerupSpawned === 'function') {
				activityLog.recordPowerupSpawned({
					orbId: orb.id, x: orb.x, z: orb.z,
					pieceType: orb.pieceType,
					targetPlayerId: target.id,
					targetPlayerName: target.player.username
						|| target.player.name
						|| target.id,
				});
			}
		} catch (err) {
			console.warn('[PowerUp] spawn emit failed:', err.message);
		}

		persistence.markDirty();
		console.log(
			`[PowerUp] Spawned ${orb.pieceType} orb (${orb.id}) at (${orb.x}, ${orb.z}) `
			+ `near ${target.player.name || target.id}`
		);
		return orb;
	}

	function tick({ now = Date.now() } = {}) {
		const world = World.getWorld();
		if (!world) return { spawned: null, expired: [] };
		const expired = pruneExpired(world, now);
		const spawned = trySpawnOne(world, now);
		return { spawned, expired };
	}

	/**
	 * Claim a power-up if `(x, z)` matches one. Spawns the contained
	 * chess piece for `playerId` and removes the orb. Returns the
	 * claim outcome (or null if no orb at that cell).
	 *
	 * Caller is responsible for ensuring the player has actually
	 * placed a tetromino covering the cell — we don't double-check
	 * here so AI and human flows can use a single helper.
	 */
	/**
	 * @param {{ x: number, z: number }} [spawnAt] where the piece appears
	 *   (default: the orb's own square)
	 */
	function tryClaimAtCell(world, playerId, x, z, spawnAt = null) {
		if (!world || !playerId) return null;
		const cellX = normalizeCoord(x);
		const cellZ = normalizeCoord(z);
		if (!Number.isFinite(cellX) || !Number.isFinite(cellZ)) return null;
		const orbs = ensurePowerUps(world);
		const idx = orbs.findIndex(o => o
			&& normalizeCoord(o.x) === cellX
			&& normalizeCoord(o.z) === cellZ);
		if (idx < 0) return null;
		const orb = orbs[idx];

		// Viking longships: orbs spawn on empty water, and a ship may
		// since have sailed onto that square. Spawning the piece there
		// would put it aboard — a pawn on a ship, or a second passenger.
		// Leave the orb where it is until the ship moves on.
		if (cellHasShip(world.board?.cells?.[`${cellX},${cellZ}`])) return null;

		// AI soft-cap: consume the orb without awarding so it doesn't
		// linger under AI territory, and so a mega-army stops vacuuming
		// every spawn. Humans remain uncapped.
		if (aiShouldSkipOrb(world, playerId, orb.pieceType)) {
			orbs.splice(idx, 1);
			persistence.markDirty();
			return { orb, piece: null, skipped: true };
		}

		orbs.splice(idx, 1);

		if (String(orb.pieceType).toUpperCase() === 'SHIP') {
			return claimShipOrb(world, playerId, orb, idx, cellX, cellZ);
		}

		const piece = pieces.addPiece(world, {
			type: orb.pieceType,
			player: playerId,
			x: spawnAt ? spawnAt.x : cellX,
			z: spawnAt ? spawnAt.z : cellZ,
			reason: 'powerup',
			activityLog,
		});
		if (!piece) {
			console.warn(`[PowerUp] tryClaimAtCell: pieces.addPiece failed for orb ${orb.id}`);
			orbs.splice(idx, 0, orb);
			return null;
		}

		try {
			const player = world.players ? world.players[playerId] : null;
			const playerName = (player && (player.username || player.name)) || playerId;
			io.to(World.getWorldId()).emit('powerup_claimed', {
				orbId: orb.id,
				playerId,
				playerName,
				pieceType: orb.pieceType,
				pieceId: piece.id,
				x, z,
			});
			if (activityLog && typeof activityLog.recordPowerupClaimed === 'function') {
				activityLog.recordPowerupClaimed({
					playerId,
					playerName,
					orbId: orb.id,
					pieceType: orb.pieceType,
					pieceId: piece.id,
					x, z,
				});
			}
		} catch (err) {
			console.warn('[PowerUp] claim emit failed:', err.message);
		}

		persistence.markDirty();
		return { orb, piece };
	}

	/**
	 * A ship orb: launch a longship for the claimant on the nearest open
	 * water. With the fleet full (or no water near), the orb gives a
	 * knight instead, so a claim is never wasted.
	 */
	function claimShipOrb(world, playerId, orb, idx, cellX, cellZ) {
		const launched = worldShips.launchShipNear(world, playerId, { x: cellX, z: cellZ }, { radius: 3 });
		if (!launched || launched.refused) {
			const piece = pieces.addPiece(world, {
				type: 'KNIGHT', player: playerId, x: cellX, z: cellZ, reason: 'powerup', activityLog,
			});
			if (!piece) {
				ensurePowerUps(world).splice(idx, 0, orb);
				return null;
			}
			emitClaim(world, playerId, orb, { pieceType: 'KNIGHT', pieceId: piece.id, x: cellX, z: cellZ });
			persistence.markDirty();
			return { orb, piece };
		}
		emitClaim(world, playerId, orb, {
			pieceType: 'SHIP', shipId: launched.shipId, x: cellX, z: cellZ, shipAt: { x: launched.x, z: launched.z },
		});
		try {
			io.to(World.getWorldId()).emit('ship_launched', {
				playerId, shipId: launched.shipId, x: launched.x, z: launched.z, from: { x: cellX, z: cellZ }, orb: true, world: true,
			});
		} catch (_e) { /* best-effort */ }
		persistence.markDirty();
		return { orb, piece: null, ship: launched };
	}

	/**
	 * A longship sails over orbs: its oarsmen haul them aboard (owner,
	 * 2026-11-16). Every orb on the squares the ship crossed, its
	 * destination included, is claimed. The ship can't carry a new
	 * warrior home, so the piece lands on the claimant's nearest free
	 * square to their king (as a promotion credit would deploy); a ship
	 * orb launches a ship near where it was hauled in. Bots follow the
	 * same soft cap as on land.
	 *
	 * @param {Object} world
	 * @param {string} playerId
	 * @param {{x:number,z:number}} from  the square the ship left
	 * @param {{x:number,z:number}} to    the square it reached
	 * @returns {Array} claim outcomes
	 */
	function claimBySail(world, playerId, from, to) {
		if (!world || !playerId || !from || !to) return [];
		const fx = normalizeCoord(from.x), fz = normalizeCoord(from.z);
		const tx = normalizeCoord(to.x), tz = normalizeCoord(to.z);
		if (![fx, fz, tx, tz].every(Number.isFinite)) return [];
		if (fx !== tx && fz !== tz) return [];
		const path = new Set();
		const steps = Math.max(Math.abs(tx - fx), Math.abs(tz - fz));
		const sx = Math.sign(tx - fx), sz = Math.sign(tz - fz);
		for (let i = 1; i <= steps; i++) path.add(`${fx + sx * i},${fz + sz * i}`);
		const orbs = ensurePowerUps(world);
		const hit = orbs.filter(o => o && path.has(`${normalizeCoord(o.x)},${normalizeCoord(o.z)}`));
		const out = [];
		for (const orb of hit) {
			const idx = orbs.indexOf(orb);
			if (idx < 0) continue;
			const ox = normalizeCoord(orb.x), oz = normalizeCoord(orb.z);
			if (aiShouldSkipOrb(world, playerId, orb.pieceType)) {
				orbs.splice(idx, 1);
				out.push({ orb, piece: null, skipped: true });
				continue;
			}
			if (String(orb.pieceType).toUpperCase() === 'SHIP') {
				orbs.splice(idx, 1);
				const r = claimShipOrb(world, playerId, orb, idx, ox, oz);
				if (r) out.push({ ...r, bySea: true });
				continue;
			}
			const spot = territory.findNearestOwnedCell(world, playerId, {
				skip: (x, z) => territory.cellHasChessPiece(world, x, z) || cellHasShip(world.board?.cells?.[`${x},${z}`]),
			});
			if (!spot) continue;   // nowhere to put it: leave the orb floating
			orbs.splice(idx, 1);
			const piece = pieces.addPiece(world, {
				type: orb.pieceType,
				player: playerId,
				x: spot.x,
				z: spot.z,
				orientation: world.homeZones?.[playerId]?.orientation || 0,
				reason: 'powerup',
				activityLog,
			});
			if (!piece) { orbs.splice(idx, 0, orb); continue; }
			emitClaim(world, playerId, orb, {
				pieceType: orb.pieceType, pieceId: piece.id, x: spot.x, z: spot.z,
				bySea: true, orbAt: { x: ox, z: oz },
			});
			out.push({ orb, piece, bySea: true });
		}
		if (out.length) persistence.markDirty();
		return out;
	}

	function emitClaim(world, playerId, orb, extra) {
		try {
			const player = world.players ? world.players[playerId] : null;
			const playerName = (player && (player.username || player.name)) || playerId;
			io.to(World.getWorldId()).emit('powerup_claimed', { orbId: orb.id, playerId, playerName, ...extra });
			if (activityLog && typeof activityLog.recordPowerupClaimed === 'function') {
				activityLog.recordPowerupClaimed({ playerId, playerName, orbId: orb.id, ...extra });
			}
		} catch (err) {
			console.warn('[PowerUp] claim emit failed:', err.message);
		}
	}

	/**
	 * Claim orbs covered by the placement or orthogonally adjacent to
	 * any placed cell (one-step bridge onto the glowing host slot).
	 */
	function claimAcrossPlacement(world, playerId, placedCells) {
		if (!Array.isArray(placedCells) || placedCells.length === 0) return [];
		const touchKeys = new Set();
		for (const cell of placedCells) {
			if (!cell) continue;
			const x = normalizeCoord(cell.x);
			const z = normalizeCoord(cell.z);
			if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
			touchKeys.add(`${x},${z}`);
			for (const [dx, dz] of ORTHO_DIRS) {
				touchKeys.add(`${x + dx},${z + dz}`);
			}
		}
		if (touchKeys.size === 0) return [];

		const orbs = ensurePowerUps(world);
		const candidates = orbs.filter((orb) => {
			if (!orb || !orb.id) return false;
			const ox = normalizeCoord(orb.x);
			const oz = normalizeCoord(orb.z);
			return touchKeys.has(`${ox},${oz}`);
		});
		// The piece appears on the orb's square when there is ground
		// there (the drop covered it); an orb only touched from the side
		// sits on open water, so its piece steps onto the touching square
		// of the drop instead (it used to float on the water, where
		// nothing ever cleared it up — 2026-12-03 soak).
		const cellsMap = (world.board && world.board.cells) || {};
		const hasGround = (key) => Array.isArray(cellsMap[key]) && cellsMap[key].some(i => cells.isStandableItem(i));
		const hasPiece = (key) => Array.isArray(cellsMap[key]) && cellsMap[key].some(i => i && i.type === 'chess');
		const placedKeys = placedCells.filter(Boolean)
			.map(c => ({ x: normalizeCoord(c.x), z: normalizeCoord(c.z) }))
			.filter(c => Number.isFinite(c.x) && Number.isFinite(c.z));
		const claimed = [];
		for (const orb of candidates) {
			const ox = normalizeCoord(orb.x);
			const oz = normalizeCoord(orb.z);
			let spawnAt = null;
			// (a longship orb is meant to be claimed on the water)
			if (String(orb.pieceType).toUpperCase() !== 'SHIP' && !hasGround(`${ox},${oz}`)) {
				spawnAt = placedKeys.find(c => Math.abs(c.x - ox) + Math.abs(c.z - oz) === 1
					&& hasGround(`${c.x},${c.z}`) && !hasPiece(`${c.x},${c.z}`)) || null;
				if (!spawnAt) continue;   // (nowhere to stand: the orb waits)
			}
			const outcome = tryClaimAtCell(world, playerId, orb.x, orb.z, spawnAt);
			if (outcome && outcome.piece) claimed.push(outcome);
		}
		return claimed;
	}

	function reset() {
		const world = World.getWorld();
		if (!world) return;
		world.powerUps = [];
		persistence.markDirty();
	}

	function listOrbs() {
		const world = World.getWorld();
		return Array.isArray(world?.powerUps) ? world.powerUps.slice() : [];
	}

	return {
		tick,
		tryClaimAtCell,
		claimAcrossPlacement,
		claimBySail,
		listOrbs,
		reset,
		// Exposed for tests / inspection.
		PIECE_TYPE_WEIGHTS,
		ORB_LIFETIME_MS,
		SPAWN_TICK_MS,
		MIN_SPAWN_DISTANCE,
		MAX_SPAWN_DISTANCE,
		MAX_TOTAL_ORBS,
		MAX_ACTIVE_ORBS_PER_PLAYER,
		AI_MAX_TOTAL_PIECES,
		AI_MAX_PAWNS,
		// Helpers usable from tests; not part of the public lifecycle.
		_internals: {
			pickTargetPlayer,
			findSpawnLocation,
			isCellAvailableForOrb,
			normalizeCoord,
			maxActiveOrbs,
			pruneExpired,
			trySpawnOne,
			countPiecesByPlayer,
			aiShouldSkipOrb,
			countPlayerPieces,
		},
	};
}

module.exports = {
	createPowerUpManager,
	PIECE_TYPE_WEIGHTS,
	ORB_LIFETIME_MS,
	SPAWN_TICK_MS,
	MIN_SPAWN_DISTANCE,
	MAX_SPAWN_DISTANCE,
	AI_MAX_TOTAL_PIECES,
	AI_MAX_PAWNS,
};
