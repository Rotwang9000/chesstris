/**
 * Dormant-kingdom stow / restore.
 *
 * Home-zone degradation only strips home *markers* after a few minutes of
 * idle; it deliberately leaves pieces and terrain in place so a returning
 * player isn't wiped. That means abandoned kingdoms can linger for weeks
 * unless something stronger runs.
 *
 * After `DORMANT_IDLE_MS` with no gameplay actions (placements or chess
 * moves — *not* mere socket connects), an offline human's entire footprint
 * is lifted off the board into `player.stowedKingdom`. On the next
 * `join_game` they choose:
 *
 *   • **relocate** — paste cells + pieces near a fresh home zone slot
 *   • **fresh**   — discard the stash and spawn a brand-new kingdom
 *
 * AI seats, paused players and anyone in a battle are exempt.
 */

const World = require('./World');
const Sessions = require('./Sessions');
const { getLatestPlayerActionAt } = require('../utils/cooldowns');
const { findHomeZonePosition } = require('../game/GameUtilities');
const pieces = require('../game/pieces');
const captureShield = require('./captureShield');
const freeze = require('./freeze');
const { KING_INITIAL_LIVES } = require('../king/kingLives');

/** One day without a placement or chess move → stow. */
const DORMANT_IDLE_MS = 24 * 60 * 60 * 1000;

function deepClone(value) {
	return JSON.parse(JSON.stringify(value));
}

function homeZoneCentre(zone) {
	if (!zone) return null;
	const w = zone.width || 8;
	const h = zone.height || 2;
	return { x: zone.x + w / 2, z: zone.z + h / 2 };
}

function collectTerritory(world, playerId) {
	const pid = String(playerId);
	const cells = {};
	for (const [key, contents] of Object.entries(world.board?.cells || {})) {
		if (!Array.isArray(contents) || contents.length === 0) continue;
		// Longships aren't stowed: they sink with the stow and the
		// kingdom's ship is rebuilt at its new mooring (worldShips.js).
		const owned = contents.filter(item => item && String(item.player) === pid && item.type !== 'ship');
		if (owned.length > 0) cells[key] = deepClone(owned);
	}
	const chessPieces = (world.chessPieces || [])
		.filter(p => p && String(p.player) === pid)
		.map(deepClone);
	const homeZone = world.homeZones?.[playerId]
		? deepClone(world.homeZones[playerId])
		: null;
	return { cells, chessPieces, homeZone, stowedAt: Date.now() };
}

function stripTerritory(world, playerId) {
	const pid = String(playerId);
	delete world.homeZones[playerId];
	delete world.currentTurns[playerId];
	world.chessPieces = (world.chessPieces || []).filter(
		p => p && String(p.player) !== pid
	);
	for (const key of Object.keys(world.board?.cells || {})) {
		const cell = world.board.cells[key];
		if (!Array.isArray(cell)) {
			delete world.board.cells[key];
			continue;
		}
		const filtered = cell.filter(item => !item || String(item.player) !== pid);
		if (filtered.length === 0) delete world.board.cells[key];
		else world.board.cells[key] = filtered;
	}
}

function cellIsEmptyOrOwned(world, x, z, playerId) {
	const key = `${x},${z}`;
	const cell = world.board?.cells?.[key];
	if (!Array.isArray(cell) || cell.length === 0) return true;
	return cell.every(item => !item || String(item.player) === String(playerId));
}

/**
 * Shift every stowed cell + piece from the old home centre to `newHome`.
 * Cells that would collide with foreign terrain are skipped.
 *
 * @returns {{ placedCells: number, placedPieces: number, skippedCells: number }}
 */
function transplantStowed(world, playerId, stowed, newHome) {
	const pid = String(playerId);
	const oldCentre = homeZoneCentre(stowed.homeZone) || { x: 0, z: 0 };
	const newCentre = homeZoneCentre(newHome);
	const dx = Math.round(newCentre.x - oldCentre.x);
	const dz = Math.round(newCentre.z - oldCentre.z);

	let placedCells = 0;
	let skippedCells = 0;
	// Destinations that ended up ours — the only cells a piece may land on.
	const ownedDest = new Set();
	for (const [key, items] of Object.entries(stowed.cells || {})) {
		const [xs, zs] = key.split(',');
		const x = Number(xs) + dx;
		const z = Number(zs) + dz;
		if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
		if (!cellIsEmptyOrOwned(world, x, z, pid)) {
			skippedCells++;
			continue;
		}
		const destKey = `${x},${z}`;
		const terrainOnly = deepClone(items).filter(item => item && item.type !== 'chess');
		if (terrainOnly.length === 0) continue;
		const existing = world.board.cells[destKey] || [];
		world.board.cells[destKey] = existing.concat(terrainOnly);
		ownedDest.add(destKey);
		placedCells++;
	}
	const occupied = new Set((world.chessPieces || [])
		.filter(p => p && p.position)
		.map(p => `${p.position.x},${p.position.z}`));

	// A piece that was aboard its own longship when the kingdom was
	// stowed has no stowed ground under it (ships aren't stowed), so its
	// shifted square never joins `ownedDest` and it used to be silently
	// lost on relocate. Such passengers go ashore instead: onto the
	// nearest free square of the kingdom's own relocated land, after
	// everyone else has landed so they never take a piece's own square.
	const stowedHasGround = (piece) => {
		const pos = piece.position || { x: piece.x, z: piece.z };
		const items = stowed.cells?.[`${pos.x},${pos.z}`];
		return Array.isArray(items) && items.some(item => item && item.type !== 'chess');
	};
	const nearestFreeOwned = (x, z) => {
		let best = null;
		let bestDist = Infinity;
		for (const key of ownedDest) {
			if (occupied.has(key)) continue;
			const [kx, kz] = key.split(',').map(Number);
			const dist = Math.abs(kx - x) + Math.abs(kz - z);
			// Ties broken by key so the landing square is deterministic.
			if (dist < bestDist || (dist === bestDist && key < best.key)) {
				best = { key, x: kx, z: kz };
				bestDist = dist;
			}
		}
		return best;
	};

	const stowedPieces = stowed.chessPieces || [];
	const passengers = stowedPieces.filter(piece => !stowedHasGround(piece));
	const landed = stowedPieces.filter(piece => stowedHasGround(piece));

	let placedPieces = 0;
	for (const piece of [...landed, ...passengers]) {
		const pos = piece.position || { x: piece.x, z: piece.z };
		if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) continue;
		let nx = pos.x + dx;
		let nz = pos.z + dz;
		let destKey = `${nx},${nz}`;
		if (passengers.includes(piece) && (!ownedDest.has(destKey) || occupied.has(destKey))) {
			const ashore = nearestFreeOwned(nx, nz);
			if (!ashore) {
				console.log(`[Dormant] ${pid}'s ${piece.type} ${piece.id} was aboard ship when stowed and has no free square ashore — not placed.`);
				continue;
			}
			console.log(`[Dormant] ${pid}'s ${piece.type} ${piece.id} was aboard ship when stowed — landed ashore at ${ashore.key}.`);
			nx = ashore.x;
			nz = ashore.z;
			destKey = ashore.key;
		}
		// Only onto ground we just laid (never foreign terrain), and never
		// onto another piece — this used to stack a piece on an enemy's.
		if (!ownedDest.has(destKey) || occupied.has(destKey)) continue;
		const added = pieces.addPiece(world, {
			id: piece.id,
			type: piece.type,
			player: playerId,
			x: nx,
			z: nz,
			color: piece.color,
			orientation: piece.orientation,
		});
		if (added) {
			// addPiece starts every piece fresh; keep its history so a
			// moved king/rook can't castle again and pawns keep their
			// double-step / promotion progress.
			for (const field of ['hasMoved', 'moveCount', 'forwardDistance', 'awaitingPromotion']) {
				if (piece[field] !== undefined) added[field] = piece[field];
			}
			occupied.add(destKey);
			placedPieces++;
		}
	}

	// The transplanted layout keeps its old orientation, so the zone
	// record must too: shift the old zone by the same offset rather than
	// adopting the new slot's (possibly rotated) shape.
	const old = stowed.homeZone;
	if (old && Number.isFinite(old.x) && Number.isFinite(old.z)) {
		const zone = { ...deepClone(old), x: old.x + dx, z: old.z + dz, isDegraded: false };
		// Stashes saved before vertical zones were fixed say 8×2.
		if ((zone.orientation === 1 || zone.orientation === 3) && zone.width > zone.height) {
			[zone.width, zone.height] = [zone.height, zone.width];
		}
		world.homeZones[playerId] = zone;
	} else {
		world.homeZones[playerId] = deepClone(newHome);
	}
	return { placedCells, placedPieces, skippedCells };
}

function createDormantKingdomService({ gameManager, broadcaster, persistence, integrityService }) {
	if (!gameManager) throw new Error('createDormantKingdomService: gameManager required');
	if (!broadcaster) throw new Error('createDormantKingdomService: broadcaster required');
	if (!persistence) throw new Error('createDormantKingdomService: persistence required');

	function shouldStowPlayer(player, playerId, now) {
		if (!player || player.isComputer || player.eliminated) return false;
		if (player.paused === true) return false;
		if (player.battleId || player.activeBattleId) return false;
		if (player.stowedKingdom) return false;
		if (Sessions.isOnline(playerId)) return false;

		const world = World.getWorld();
		const hasHome = !!(world?.homeZones?.[playerId]);
		const hasPieces = (world?.chessPieces || []).some(
			p => p && String(p.player) === String(playerId)
		);
		if (!hasHome && !hasPieces) return false;

		const lastAction = getLatestPlayerActionAt(player);
		const idleAnchor = Math.max(
			lastAction || 0,
			Number(player.lastDisconnectAt) || 0,
			Number(player.lastActiveAt) || 0,
			Number(player.joinedAt) || 0,
		);
		if (!idleAnchor) return false;
		return now - idleAnchor >= DORMANT_IDLE_MS;
	}

	function stowPlayer(playerId) {
		const world = World.getWorld();
		const player = world?.players?.[playerId];
		if (!player || player.stowedKingdom) return false;

		const snapshot = collectTerritory(world, playerId);
		if (!snapshot.homeZone && snapshot.chessPieces.length === 0) return false;

		player.stowedKingdom = snapshot;
		player.dormantSince = snapshot.stowedAt;
		stripTerritory(world, playerId);
		gameManager.boardManager.recalculateBoardBoundaries(world.board);
		World.markDirty();
		persistence.markDirty();
		console.log(
			`[Dormant] Stowed ${playerId}'s kingdom `
			+ `(${Object.keys(snapshot.cells).length} cells, ${snapshot.chessPieces.length} pieces).`
		);
		return true;
	}

	/**
	 * Bring a stowed player back, relocated or fresh. Either way the
	 * kingdom appears at a spot the server picked, among strangers, with
	 * its ruler only just back: it gets a new kingdom's shelter
	 * (world/captureShield.js), as join_game gives a first entry.
	 *
	 * @param {'relocate'|'fresh'} mode
	 */
	function restorePlayer(playerId, mode, playerName) {
		const result = restoreKingdom(playerId, mode, playerName);
		if (result && result.success) {
			// (during the hold after a restart, from when play resumes)
			const playAt = freeze.playNow();
			const until = captureShield.shelter(World.getWorld(), playerId, captureShield.SHIELD.NEW_KINGDOM_MS, playAt);
			// (a kingdom started afresh is a young one; a relocated army is not)
			if (mode === 'fresh' || result.relocateFallback) startAfresh(World.getWorld(), playerId, playAt);
			result.shelteredMs = until ? Math.max(0, until - playAt) : 0;
		}
		return result;
	}

	/**
	 * A brand-new kingdom for a returning ruler: young, with a full set
	 * of king lives, and owed every check warning afresh (the old
	 * record kept the lives it had left, and attackers that had spent
	 * their warnings on the old king took the new one unwarned).
	 */
	function startAfresh(world, playerId, now = Date.now()) {
		captureShield.founded(world, playerId, now);
		const record = world && world.players ? world.players[playerId] : null;
		if (record) record.kingLives = KING_INITIAL_LIVES;
		for (const piece of (world && world.chessPieces) || []) {
			const counts = piece && piece.checkAttempts;
			if (counts && typeof counts === 'object') delete counts[String(playerId)];
		}
	}

	function restoreKingdom(playerId, mode, playerName) {
		const world = World.getWorld();
		const player = world?.players?.[playerId];
		if (!player?.stowedKingdom) {
			return { success: false, error: 'no_stowed_kingdom' };
		}

		const stowed = player.stowedKingdom;
		delete player.stowedKingdom;
		delete player.dormantSince;

		if (mode === 'fresh') {
			const registration = gameManager.registerPlayer(
				World.getWorldId(), playerId, playerName || player.name, false
			);
			World.markDirty();
			persistence.markDirty();
			return registration;
		}

		if (mode !== 'relocate') {
			return { success: false, error: 'invalid_mode' };
		}

		const newHome = findHomeZonePosition(world);
		if (!newHome) {
			player.stowedKingdom = stowed;
			return { success: false, error: 'no_home_slot' };
		}

		const stats = transplantStowed(world, playerId, stowed, newHome);
		if (stats.placedPieces === 0) {
			// Couldn't land anything — fall back to a fresh kingdom rather
			// than strand the player with an empty stash.
			const registration = gameManager.registerPlayer(
				World.getWorldId(), playerId, playerName || player.name, false
			);
			World.markDirty();
			persistence.markDirty();
			return {
				...registration,
				relocateFallback: true,
				skippedCells: stats.skippedCells,
			};
		}

		if (integrityService) {
			try { integrityService.runIslandIntegrityPass({ emitAnimation: false }); }
			catch (_e) { /* best-effort */ }
		}
		gameManager.boardManager.recalculateBoardBoundaries(world.board);
		World.markDirty();
		persistence.markDirty();
		return {
			success: true,
			homeZone: newHome,
			relocated: stats,
		};
	}

	function tick({ now = Date.now() } = {}) {
		const world = World.getWorld();
		if (!world?.players) return { stowed: [] };

		const stowed = [];
		for (const playerId of Object.keys(world.players)) {
			const player = world.players[playerId];
			if (!shouldStowPlayer(player, playerId, now)) continue;
			if (stowPlayer(playerId)) stowed.push(String(playerId));
		}

		if (stowed.length > 0) {
			try {
				broadcaster.broadcastGameUpdate({ forceFullUpdate: true });
			} catch (err) {
				console.warn('[Dormant] broadcast failed:', err.message);
			}
		}
		return { stowed };
	}

	/** Boot-time pass: stow anyone who should already be dormant. */
	function stowImmediately() {
		return tick({ now: Date.now() });
	}

	function stowedSummary(player) {
		const stash = player?.stowedKingdom;
		if (!stash) return null;
		return {
			stowedAt: stash.stowedAt || player.dormantSince || null,
			cellCount: Object.keys(stash.cells || {}).length,
			pieceCount: (stash.chessPieces || []).length,
			hadHomeZone: !!stash.homeZone,
		};
	}

	return {
		tick,
		stowImmediately,
		stowPlayer,
		restorePlayer,
		shouldStowPlayer,
		stowedSummary,
		DORMANT_IDLE_MS,
		collectTerritory,
		transplantStowed,
	};
}

module.exports = {
	createDormantKingdomService,
	DORMANT_IDLE_MS,
	homeZoneCentre,
	collectTerritory,
	transplantStowed,
};
