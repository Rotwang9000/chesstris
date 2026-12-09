/**
 * BattleManager — lifecycle for private 2-4 player battle arenas.
 *
 * Arenas are remote regions of the single global world (see
 * `docs/battle-mode-design.md`): a neutral ring of shared cells forms a
 * circular wall (diameter 32), and each participant plays a dedicated
 * **seat** — a fresh player record (`battle-<id>-s<n>`) with a home
 * zone at a fixed position facing the arena centre. A human's main-world
 * kingdom is untouched while they battle; gameplay handlers resolve
 * their acting id through `effectivePlayerId()`.
 *
 * Registry shape (persisted at `world.battles[battleId]`):
 *   {
 *     id, code,           // id: internal, public (seat ids, ring cells,
 *                         //   players list). code: the 6-char invite
 *                         //   secret — only ever sent to seated players.
 *                         //   (Battles created before this split have
 *                         //   id === code and keep working.)
 *     status,             // 'lobby' | 'active' | 'finished'
 *     slot, centre,       // arena grid slot + centre cell
 *     seatCount,          // requested seats (2-4)
 *     mode,               // 'quick' (the sea fronts sweep in, ~6-8 min)
 *                         //   | 'tide' (the tide rises band by band,
 *                         //   ~20 min, at most 25) | 'classic' (no sea:
 *                         //   saved battles only, no longer offered)
 *     seaPlan,            // quick/tide: the sea's frozen plan (seaPlan.js);
 *                         //   a quick battle without one runs the v1 spiral
 *     seaRev,             // bumped when the plan's times move (holds, pauses)
 *     tide,               // tide: holds, floods applied, shoring (tide.js)
 *     edition,            // 'standard' | 'viking' (longships; see shipRules.js)
 *     fleet,              // viking only: ship bookkeeping (see ships.js)
 *     isPublic,           // a Quick-match lobby anyone looking can join
 *     autoStartAt,        // quick match: bots fill the seats at this time
 *     seaSunkUntil,       // sea: sink times up to here are applied (and
 *                         //   the sea clock's last tick: a restart pauses
 *                         //   a v2 sea by the downtime, see init())
 *     hostId,             // real player id of the creator
 *     createdAt, startedAt, finishedAt,
 *     winnerSeatId,
 *     seats: [{ seatId, index, controlledBy, isAi, name,
 *               outAt, forfeited, drowned, leftBy, offlineSince }],
 *   }
 */

'use strict';

const crypto = require('crypto');

const World = require('../world/World');
const Sessions = require('../world/Sessions');
const { generateGameKey } = require('../auth/gameKey');
const { normaliseArmy, armyLayout, armySize, armyForNewBattle } = require('./army');
const {
	BATTLE,
	arenaCentreForSlot,
	ringCells,
	seatHomeZones,
	playRadiusForSeats,
	radialBand,
} = require('./geometry');
const {
	COMPUTER_DIFFICULTY,
	MIN_COMPUTER_MOVE_INTERVAL_MS,
	generateComputerStrategy,
} = require('../ai/strategy');
const {
	BOT_PACE,
	normaliseBotDifficulty,
	pushPaceSample,
	adaptiveBotIntervalMs,
} = require('./pacing');
const {
	BATTLE_MODES,
	SEA,
	normaliseBattleMode,
	hasSea,
	seaStartMs,
	seaEndMs,
	cellsSinkingBetween,
	cellsSunkBy,
	publicSea,
	planOf,
	planForBattle,
	newTideState,
	isTide,
	pauseSea,
	sinkAtMs,
	seaClock,
} = require('./sea');
const seaPlan = require('./seaPlan');
const suddenDeath = require('./suddenDeath');
const tide = require('./tide');
const pieces = require('../game/pieces');
const { EDITIONS, normaliseEdition, battleEdition, isVikingBattle } = require('./edition');
const ships = require('./ships');
const shipRules = require('./shipRules');
const freeze = require('../world/freeze');

const LOBBY_TIMEOUT_MS = 15 * 60 * 1000;   // Unstarted battles evaporate.
const ACTIVE_TIMEOUT_MS = 2 * 60 * 60 * 1000; // Hard cap on battle length.
const FINISHED_LINGER_MS = 60 * 1000;      // Leave the result on show, then clean.
const SWEEP_INTERVAL_MS = 5 * 1000;        // Elimination poll + timeouts.
const OFFLINE_HANDOVER_MS = 60 * 1000;     // Gone this long → a bot takes the seat.
// A player who was offline when their battle ended can still ask for
// its result this long after (the battle itself is cleaned up sooner).
const OUTCOME_KEEP_MS = 30 * 60 * 1000;
const OUTCOME_KEEP_MAX = 500;
const QUICKMATCH_WAIT_MS = 20 * 1000;      // Nobody turns up in this long → a bot.
const QUICKMATCH_SEATS = 2;
// Safety net: the sea takes every cell, but a king's final detonation
// is animated, so allow it to land before forcing a result.
const SEA_END_GRACE_MS = 30 * 1000;
// A restart longer than this pauses a v2 sea by the downtime.
const SEA_PAUSE_MIN_GAP_MS = 2000;

const RING_COLOR = tide.WALL_COLOR;
// High-contrast fixed seat colours (N, S, W, E).
const SEAT_COLORS = ['#e6e6e6', '#454545', '#4488dd', '#dd8844'];
const BOT_DIFFICULTY = COMPUTER_DIFFICULTY.MEDIUM;

function seatIdFor(battleId, index) {
	return `battle-${String(battleId).toLowerCase()}-s${index}`;
}

// The id leaks to everyone (every seat's pieces carry it), so it must
// not be the invite code or any spectator could join a private battle.
function newBattleId() {
	return `b${crypto.randomBytes(5).toString('hex')}`;
}

function createBattleManager({ gameManager, aiRunner, broadcaster, persistence, lifecycleService, io }) {
	if (!gameManager) throw new Error('createBattleManager: gameManager required');
	if (!aiRunner) throw new Error('createBattleManager: aiRunner required');
	if (!broadcaster) throw new Error('createBattleManager: broadcaster required');
	if (!persistence) throw new Error('createBattleManager: persistence required');
	if (!lifecycleService) throw new Error('createBattleManager: lifecycleService required');
	if (!io) throw new Error('createBattleManager: io required');

	// battleId → { payload, players, at }: the `battle_finished` message,
	// kept for players who were offline when it went out (see
	// resumeBattle). In memory only: after a restart they get "ended".
	const recentOutcomes = new Map();

	function battles() {
		const world = World.getWorld();
		if (!world.battles || typeof world.battles !== 'object') world.battles = {};
		return world.battles;
	}

	function getBattle(battleId) {
		return battleId ? battles()[String(battleId)] || null : null;
	}

	// Sudden death: the first capture wins, so it is noted the moment it
	// is recorded (game/pieces.js), in order; the next sea tick settles it.
	pieces.setCaptureHook((_world, { captorId, victim } = {}) => {
		const record = World.getPlayer(captorId);
		const battle = record && record.battleId ? getBattle(record.battleId) : null;
		if (!battle || battle.status !== 'active') return;
		// (a piece of a seat that has left or is out is no rival; its king
		// may be the piece being taken, so not seatIsAlive)
		const victimRecord = victim ? World.getPlayer(victim.player) : null;
		if (!victimRecord || victimRecord.eliminated) return;
		if (suddenDeath.noteCapture(battle, captorId, victim && victim.player, Date.now())) {
			console.log(`[Battle] ${battle.code} sudden death: first capture by ${captorId}`);
			World.markDirty();
			persistence.markDirty();
		}
	});

	function battleByCode(code) {
		const wanted = String(code || '').trim().toUpperCase();
		if (!wanted) return null;
		for (const battle of Object.values(battles())) {
			if (battle && String(battle.code).toUpperCase() === wanted) return battle;
		}
		return null;
	}

	/** Every unfinished battle this REAL player controls a seat in. */
	function battlesForPlayer(realPlayerId) {
		const rid = String(realPlayerId);
		const out = [];
		for (const battle of Object.values(battles())) {
			if (!battle || battle.status === 'finished') continue;
			if (battle.seats.some(s => !s.isAi && String(s.controlledBy) === rid)) out.push(battle);
		}
		return out;
	}

	/** The first unfinished battle this REAL player is seated in, if any. */
	function battleForPlayer(realPlayerId) {
		return battlesForPlayer(realPlayerId)[0] || null;
	}

	function seatFor(battle, realPlayerId) {
		if (!battle) return null;
		const rid = String(realPlayerId);
		return battle.seats.find(s => !s.isAi && String(s.controlledBy) === rid) || null;
	}

	/**
	 * The id gameplay handlers should act as for this socket's player.
	 *
	 * A player may hold seats in several battles at once, so each
	 * socket carries a FOCUS (set by the client via `battle_focus`):
	 *   • focusBattleId undefined — legacy: first active battle seat,
	 *     else the real id (old clients never emit a focus).
	 *   • focusBattleId null — the world view: always the real id.
	 *   • focusBattleId set — that battle's seat while it's active.
	 */
	function effectivePlayerId(realPlayerId, { focusBattleId } = {}) {
		if (focusBattleId === null) return realPlayerId;
		if (focusBattleId !== undefined) {
			const battle = getBattle(focusBattleId);
			if (!battle || battle.status !== 'active') return realPlayerId;
			const seat = seatFor(battle, realPlayerId);
			return seat ? seat.seatId : realPlayerId;
		}
		for (const battle of battlesForPlayer(realPlayerId)) {
			if (battle.status !== 'active') continue;
			const seat = seatFor(battle, realPlayerId);
			if (seat) return seat.seatId;
		}
		return realPlayerId;
	}

	function allocateSlot() {
		const used = new Set();
		for (const battle of Object.values(battles())) {
			// FINISHED battles keep their slot until cleanup removes them
			// from the registry — during the linger window their ring,
			// zones and pieces still occupy the arena, and a new battle
			// building there would overwrite the ring tags (breaking the
			// old battle's cleanup) and leave stale enemy pieces inside
			// the fresh arena.
			if (battle && Number.isInteger(battle.slot)) {
				used.add(battle.slot);
			}
		}
		for (let slot = 0; slot < BATTLE.MAX_ARENAS; slot++) {
			if (!used.has(slot)) return slot;
		}
		return null;
	}

	function publicState(battle) {
		if (!battle) return null;
		return {
			id: battle.id,
			code: battle.code,
			status: battle.status,
			centre: battle.centre,
			// Clients mirror the arena-bounds and view-isolation rules,
			// so they need the actual radius (3-4 seat arenas are larger).
			playRadius: battle.playRadius || playRadiusForSeats(battle.seatCount || 2),
			seatCount: battle.seatCount,
			botDifficulty: battle.botDifficulty || 'auto',
			mode: battle.mode || BATTLE_MODES.CLASSIC,
			// Clients adopt the battle's edition (never their own URL) on
			// join, bot takeover and reconnect.
			edition: battleEdition(battle),
			army: normaliseArmy(battle.army),
			armyChosen: !!battle.armyChosen,
			armySize: armySize(battle.army),
			sea: publicSea(battle),
			isPublic: !!battle.isPublic,
			startsInMs: battle.isPublic && battle.status === 'lobby'
				? Math.max(0, (battle.autoStartAt || 0) - Date.now())
				: null,
			hostId: battle.hostId,
			createdAt: battle.createdAt,
			startedAt: battle.startedAt || null,
			finishedAt: battle.finishedAt || null,
			winnerSeatId: battle.winnerSeatId || null,
			seats: battle.seats.map(s => ({
				seatId: s.seatId,
				index: s.index,
				isAi: !!s.isAi,
				name: s.name,
				controlledBy: s.controlledBy || null,
				// The player whose army a bot took over when they dropped
				// out (their client still knows the seat as theirs).
				leftBy: s.isAi && s.leftBy ? s.leftBy : null,
				eliminated: !!World.getPlayer(s.seatId)?.eliminated,
			})),
		};
	}

	function emitToSeatHumans(battle, event, payload, { except = null } = {}) {
		for (const seat of battle.seats) {
			if (seat.isAi || !seat.controlledBy) continue;
			if (except && String(seat.controlledBy) === String(except)) continue;
			// Every tab the player has open must hear battle events —
			// emitting to a single "current" socket meant a host with a
			// second tab open never saw joins or the battle starting.
			Sessions.emitToPlayerSockets(seat.controlledBy, event, payload);
		}
	}

	/**
	 * Stamp / clear `activeBattleId` on a REAL player's record.
	 *
	 * Battle-only players (who never joined the shared world) own no
	 * chess pieces under their real id, so the ghost-player sweep would
	 * flag them "eliminated" after a minute — and an eliminated cookie
	 * id is reissued on reconnect, silently costing them their seat.
	 * The stamp lets the sweep recognise and skip them. Clearing
	 * `eliminated` here covers players the sweep flagged BEFORE they
	 * entered the lobby (they're clearly alive — they're clicking).
	 */
	function stampRealPlayer(playerId, battleId) {
		const record = World.getPlayer(playerId);
		if (!record) return;
		// Multi-battle: "clearing" one battle's stamp falls back to any
		// OTHER battle the player still holds a seat in, so the ghost
		// sweep keeps protecting them until they're out of all of them.
		const effective = battleId || (battlesForPlayer(playerId)[0]?.id ?? null);
		if (effective) {
			record.activeBattleId = String(effective);
			if (record.eliminated) {
				record.eliminated = false;
				delete record.eliminatedAt;
			}
		} else {
			delete record.activeBattleId;
		}
		World.markDirty();
	}

	function clearAllSeatStamps(battle) {
		for (const seat of battle.seats) {
			if (!seat.isAi && seat.controlledBy) stampRealPlayer(seat.controlledBy, null);
		}
	}

	// ── Lifecycle ────────────────────────────────────────────────────────

	/**
	 * Create a battle lobby. The host takes seat 0.
	 * @returns {{success: boolean, error?: string, battle?: Object}}
	 */
	function createBattle({
		hostId, hostName, seatCount = 2, botDifficulty = 'auto', mode = BATTLE_MODES.QUICK,
		edition = EDITIONS.STANDARD, army = null,
	}) {
		const seats = Number(seatCount);
		if (!Number.isInteger(seats) || seats < BATTLE.MIN_SEATS || seats > BATTLE.MAX_SEATS) {
			return { success: false, error: `Seat count must be ${BATTLE.MIN_SEATS}-${BATTLE.MAX_SEATS}` };
		}
		// A player may hold seats in several battles (and the world) at
		// once and switch views between them — but hosting an unlimited
		// pile of lobbies would leak arena slots.
		const hosting = battlesForPlayer(hostId).filter(b => String(b.hostId) === String(hostId) && b.status === 'lobby');
		if (hosting.length >= 2) {
			return { success: false, error: 'You already have two open lobbies — start or cancel one first' };
		}
		if (allocateSlot() === null) {
			return { success: false, error: 'All arenas are busy — try again later' };
		}

		// Codes collide vanishingly rarely, but the registry is tiny so
		// re-rolling until unique costs nothing.
		let code = generateGameKey();
		let guard = 0;
		while (battleByCode(code) && guard++ < 20) code = generateGameKey();
		const id = newBattleId();
		const dealt = armyForNewBattle(normaliseBattleMode(mode), army);

		const battle = {
			id,
			code,
			status: 'lobby',
			slot: null,
			centre: null,
			seatCount: seats,
			botDifficulty: normaliseBotDifficulty(botDifficulty),
			mode: normaliseBattleMode(mode),
			edition: normaliseEdition(edition),
			// How many pieces each seat starts with (server/battle/army.js):
			// the one asked for, else the mode's default. `armyChosen` lets
			// a rematch keep a chosen army and otherwise follow the mode.
			army: dealt.army,
			armyChosen: dealt.chosen,
			hostId: String(hostId),
			createdAt: Date.now(),
			startedAt: null,
			finishedAt: null,
			winnerSeatId: null,
			seats: [{
				seatId: seatIdFor(id, 0),
				index: 0,
				controlledBy: String(hostId),
				isAi: false,
				name: hostName || 'Player 1',
			}],
		};
		battles()[id] = battle;
		stampRealPlayer(hostId, battle.id);
		World.markDirty();
		persistence.markDirty();

		console.log(`[Battle] ${hostId} created battle ${code} (${seats} seats, ${battle.mode}, ${battle.edition})`);
		return { success: true, battle: publicState(battle) };
	}

	/**
	 * Join a battle by code.
	 *
	 * • Lobby: take a free seat.
	 * • Active: take over a live BOT seat, keeping its pieces — this is
	 *   how a friend can rescue you mid-battle or claim the bot from an
	 *   invite link after the host started without them.
	 *
	 * A player may hold seats in several battles at once (and keep
	 * their world kingdom); the client switches views between them via
	 * `battle_focus`.
	 */
	function joinBattle({ code, playerId, playerName }) {
		const battle = battleByCode(code);
		if (!battle) return { success: false, error: 'Battle not found' };
		if (battle.status === 'finished') return { success: false, error: 'Battle already finished' };

		const existing = seatFor(battle, playerId);
		if (existing) {
			return { success: true, battle: publicState(battle), seatId: existing.seatId };
		}

		if (battle.status === 'active') {
			return takeOverBotSeat({ battle, playerId, playerName });
		}

		if (battle.seats.length >= battle.seatCount) {
			return { success: false, error: 'Battle is full' };
		}

		const index = battle.seats.length;
		const seat = {
			seatId: seatIdFor(battle.id, index),
			index,
			controlledBy: String(playerId),
			isAi: false,
			name: playerName || `Player ${index + 1}`,
		};
		battle.seats.push(seat);
		stampRealPlayer(playerId, battle.id);
		World.markDirty();
		persistence.markDirty();

		emitToSeatHumans(battle, 'battle_lobby_update', { battle: publicState(battle) });
		console.log(`[Battle] ${playerId} joined battle ${battle.code} (seat ${index})`);
		return { success: true, battle: publicState(battle), seatId: seat.seatId };
	}

	/**
	 * Mid-battle join: hand a live bot seat (pieces and all) to a human.
	 */
	function takeOverBotSeat({ battle, playerId, playerName, ownSeatOnly = false }) {
		const liveBots = battle.seats.filter(s => {
			if (!s.isAi) return false;
			const record = World.getPlayer(s.seatId);
			return record && !record.eliminated;
		});
		// Back after a dropped connection: reclaim your own army first.
		const own = liveBots.find(s => String(s.leftBy || '') === String(playerId));
		const seat = own || (ownSeatOnly ? null : liveBots[0]);
		if (!seat) {
			return { success: false, error: 'No bot seat left to take over — battle is all humans' };
		}

		aiRunner.stopAiPlayer(seat.seatId);
		seat.isAi = false;
		seat.controlledBy = String(playerId);
		delete seat.leftBy;
		delete seat.offlineSince;
		if (playerName) seat.name = playerName;

		const record = World.getPlayer(seat.seatId);
		if (record) {
			record.isComputer = false;
			record.controlledBy = String(playerId);
			record.connected = true;
			if (playerName) record.name = `⚔ ${playerName}`;
			delete record.strategy;
			// (taken back during the hold after a restart: as of the resume)
			record.lastActiveAt = freeze.playNow();
		}
		Sessions.setAlias(seat.seatId, String(playerId));
		stampRealPlayer(playerId, battle.id);
		World.markDirty();
		persistence.markDirty();

		const payload = { battle: publicState(battle) };
		emitToSeatHumans(battle, 'battle_lobby_update', payload, { except: playerId });
		// The joiner's client adopts the seat off `battle_started`,
		// exactly as if they had been in the lobby at start time.
		Sessions.emitToPlayerSockets(playerId, 'battle_started', payload);
		emitToSeatHumans(battle, 'server_toast', {
			message: `⚔ ${seat.name} took over a bot in battle ${battle.code}!`,
			tone: 'info',
		}, { except: playerId });

		console.log(`[Battle] ${playerId} took over bot seat ${seat.seatId} in ${battle.code}`);
		return { success: true, battle: publicState(battle), seatId: seat.seatId, tookOverBot: true };
	}

	// ── Quick match ──────────────────────────────────────────────────────

	/**
	 * Find this player a game now: join the oldest open public lobby
	 * (starting it the moment it's full), or open one that bots fill
	 * after QUICKMATCH_WAIT_MS if nobody else turns up.
	 */
	function quickMatch({ playerId, playerName, edition = EDITIONS.STANDARD }) {
		// Viking and standard players are never paired: the edition is a
		// property of the lobby, and a lobby only matches its own.
		const wanted = normaliseEdition(edition);
		for (const battle of battlesForPlayer(playerId)) {
			if (battle.isPublic && battle.status === 'lobby') {
				return { success: true, battle: publicState(battle), seatId: seatFor(battle, playerId).seatId };
			}
		}

		const open = Object.values(battles())
			.filter(b => b && b.isPublic && b.status === 'lobby' && b.seats.length < b.seatCount
				&& battleEdition(b) === wanted
				&& !seatFor(b, playerId))
			.sort((a, b) => a.createdAt - b.createdAt)[0];
		if (open) {
			const joined = joinBattle({ code: open.code, playerId, playerName });
			if (!joined.success) return joined;
			if (open.seats.length >= open.seatCount) {
				const started = startBattle({ battleId: open.id, playerId: open.hostId });
				if (!started.success) return started;
				return { ...joined, battle: started.battle };
			}
			return { ...joined, battle: publicState(open) };
		}

		const created = createBattle({
			hostId: playerId, hostName: playerName, seatCount: QUICKMATCH_SEATS,
			botDifficulty: BOT_PACE.AUTO, mode: BATTLE_MODES.QUICK, edition: wanted,
		});
		if (!created.success) return created;
		const battle = getBattle(created.battle.id);
		battle.isPublic = true;
		battle.autoStartAt = Date.now() + QUICKMATCH_WAIT_MS;
		World.markDirty();
		persistence.markDirty();
		console.log(`[Battle] ${playerId} is looking for a quick match (${battle.code})`);
		return { success: true, battle: publicState(battle), seatId: battle.seats[0].seatId };
	}

	/** How busy Quick match is, for the battle menu. */
	function quickMatchInfo() {
		let looking = 0;
		let playing = 0;
		for (const battle of Object.values(battles())) {
			if (!battle) continue;
			const humans = battle.seats.filter(s => !s.isAi && s.controlledBy && Sessions.isOnline(s.controlledBy)).length;
			if (battle.isPublic && battle.status === 'lobby') looking += humans;
			else if (battle.status === 'active') playing += humans;
		}
		return { looking, playing, waitMs: QUICKMATCH_WAIT_MS };
	}

	/** A public lobby whose wait is over: start it with bots, or drop it if nobody's there. */
	function settleQuickMatchLobby(battle, now) {
		if (!battle.isPublic || now < (battle.autoStartAt || Infinity)) return;
		const anyoneHere = battle.seats.some(s => !s.isAi && s.controlledBy && Sessions.isOnline(s.controlledBy));
		if (!anyoneHere) {
			delete battles()[battle.id];
			clearAllSeatStamps(battle);
			World.markDirty();
			persistence.markDirty();
			console.log(`[Battle] quick match ${battle.code} dropped (nobody waiting)`);
			return;
		}
		const started = startBattle({ battleId: battle.id, playerId: battle.hostId });
		if (!started.success) console.warn(`[Battle] quick match ${battle.code} failed to start: ${started.error}`);
	}

	/**
	 * Start the battle: fill empty seats with bots, build the arena
	 * (ring + seat home zones + pieces), arm AI tickers and aliases.
	 * Only the host may start.
	 */
	function startBattle({ battleId, playerId }) {
		const battle = getBattle(battleId) || battleByCode(battleId);
		if (!battle) return { success: false, error: 'Battle not found' };
		if (battle.status !== 'lobby') return { success: false, error: 'Battle already started' };
		if (String(battle.hostId) !== String(playerId)) {
			return { success: false, error: 'Only the host can start the battle' };
		}

		const slot = allocateSlot();
		if (slot === null) return { success: false, error: 'All arenas are busy — try again later' };

		// Fill the remaining seats with bots.
		while (battle.seats.length < battle.seatCount) {
			const index = battle.seats.length;
			battle.seats.push({
				seatId: seatIdFor(battle.id, index),
				index,
				controlledBy: null,
				isAi: true,
				name: `Bot ${index + 1}`,
			});
		}

		battle.slot = slot;
		battle.centre = arenaCentreForSlot(slot);
		battle.playRadius = playRadiusForSeats(battle.seats.length);
		buildArena(battle);
		battle.status = 'active';
		battle.startedAt = Date.now();
		// The sea's plan is frozen now (time scale included): a restart or
		// a changed env never moves the sea of a running battle.
		if (battle.mode === BATTLE_MODES.QUICK || battle.mode === BATTLE_MODES.TIDE) {
			battle.seaPlan = planForBattle(battle);
			battle.seaRev = 0;
			if (battle.mode === BATTLE_MODES.TIDE) battle.tide = newTideState();
		}
		// Sinking covers (since, now], so start just before the first cell.
		if (hasSea(battle)) battle.seaSunkUntil = seaStartMs(battle) - 1;

		World.markDirty();
		persistence.markDirty();
		broadcaster.broadcastGameUpdate({ forceFullUpdate: true });

		const payload = { battle: publicState(battle) };
		emitToSeatHumans(battle, 'battle_started', payload);
		console.log(
			`[Battle] ${battle.code} started at (${battle.centre.x}, ${battle.centre.z}) `
			+ `with ${battle.seats.filter(s => !s.isAi).length} human(s), `
			+ `${battle.seats.filter(s => s.isAi).length} bot(s), ${battle.mode}`
		);
		return { success: true, battle: publicState(battle) };
	}

	function buildArena(battle) {
		const world = World.getWorld();

		// Neutral ring wall. Overwrite whatever might linger from a
		// badly-cleaned previous battle on this slot.
		for (const { x, z } of ringCells(battle.centre, battle.playRadius)) {
			world.board.cells[`${x},${z}`] = [{
				type: 'tetromino',
				player: null,
				battleRing: battle.id,
				color: RING_COLOR,
			}];
		}

		// Fixed difficulties map straight onto the shared AI profiles;
		// 'auto' starts bots at a relaxed default and the sweep retunes
		// their cadence to the humans' measured tempo as the battle runs.
		const chosen = normaliseBotDifficulty(battle.botDifficulty);
		const isAuto = chosen === BOT_PACE.AUTO;
		const botProfile = isAuto ? BOT_DIFFICULTY : chosen;
		const botInterval = isAuto
			? BOT_PACE.DEFAULT_INTERVAL_MS
			: (MIN_COMPUTER_MOVE_INTERVAL_MS[botProfile] || 10000);

		// Battles saved before armies existed have none: the full army.
		const layout = armyLayout(battle.army);
		const zones = seatHomeZones(battle.centre, battle.seats.length, { longSide: layout.width });
		for (const seat of battle.seats) {
			const zone = zones[seat.index];
			const record = World.upsertPlayer(seat.seatId, {
				name: `⚔ ${seat.name}`,
				color: SEAT_COLORS[seat.index % SEAT_COLORS.length],
				battleId: battle.id,
				controlledBy: seat.controlledBy || null,
				isComputer: !!seat.isAi,
				eliminated: false,
				connected: !seat.isAi,
				lastActiveAt: Date.now(),
				...(seat.isAi ? {
					difficulty: botProfile,
					minMoveInterval: botInterval,
					strategy: generateComputerStrategy(botProfile),
					lastMoveTime: 0,
				} : {}),
			});

			world.homeZones[seat.seatId] = zone;
			const pieces = gameManager.chessManager.initializeChessPieces(world, seat.seatId, zone, layout, { rotational: true });
			if (Array.isArray(pieces) && pieces.length > 0) {
				world.chessPieces.push(...pieces);
			}
			record.availableTetrominos = gameManager.tetrominoManager.generateTetrominos(world, seat.seatId);

			if (seat.isAi) {
				aiRunner.startAiPlayer(seat.seatId);
			} else {
				Sessions.setAlias(seat.seatId, seat.controlledBy);
			}
		}

		// Viking: one longship moored behind each queen. After every seat
		// is built, so a mooring can never be overwritten by a zone.
		if (isVikingBattle(battle)) ships.spawnFleet(world, battle);

		gameManager.boardManager.recalculateBoardBoundaries(world.board);
	}

	/**
	 * Leave a battle. In the lobby, the host leaving cancels it and any
	 * other player just frees their seat. Mid-battle, leaving forfeits:
	 * the seat is eliminated and the sweep settles the outcome.
	 *
	 * `battleId` picks WHICH battle to leave when the player holds
	 * several seats; omitted, it falls back to their first battle
	 * (legacy single-battle clients).
	 */
	function leaveBattle({ playerId, battleId = null }) {
		const battle = battleId
			? (getBattle(battleId) || battleByCode(battleId))
			: battleForPlayer(playerId);
		if (!battle || !seatFor(battle, playerId)) {
			return { success: false, error: 'You are not in that battle' };
		}
		const seat = seatFor(battle, playerId);

		if (battle.status === 'lobby') {
			if (String(battle.hostId) === String(playerId)) {
				emitToSeatHumans(battle, 'battle_cancelled', { battleId: battle.id });
				// Delete BEFORE clearing stamps: the stamp fallback scans
				// remaining battles and must not see the one being binned.
				delete battles()[battle.id];
				clearAllSeatStamps(battle);
				console.log(`[Battle] ${battle.code} cancelled by host`);
			} else {
				battle.seats = battle.seats.filter(s => s !== seat);
				battle.seats.forEach((s, i) => { s.index = i; s.seatId = seatIdFor(battle.id, i); });
				stampRealPlayer(playerId, null);
				emitToSeatHumans(battle, 'battle_lobby_update', { battle: publicState(battle) });
				console.log(`[Battle] ${playerId} left lobby ${battle.code}`);
			}
			World.markDirty();
			persistence.markDirty();
			return { success: true };
		}

		if (battle.status === 'active' && seat) {
			const record = World.getPlayer(seat.seatId);
			if (record && !record.eliminated) {
				record.eliminated = true;
				record.eliminatedAt = Date.now();
				seat.forfeited = true;
				World.markDirty();
				console.log(`[Battle] ${playerId} forfeited seat ${seat.seatId} in ${battle.code}`);
			}
			// The elimination poll picks the forfeit up on the next sweep.
			return { success: true, forfeited: true };
		}

		return { success: true };
	}

	// ── Sweep: eliminations, timeouts, cleanup ───────────────────────────

	/**
	 * 'Auto' bot pacing: sample the humans' cumulative committed-move
	 * count (tetromino placements + chess moves both bump `moveCount`)
	 * on a rolling window and retune every living bot's move interval
	 * to match their tempo. Runs from the 5s sweep — cheap, and the
	 * cadence only needs coarse adjustment.
	 */
	function retuneAutoBots(battle, now) {
		if (normaliseBotDifficulty(battle.botDifficulty) !== BOT_PACE.AUTO) return;
		const botSeats = battle.seats.filter(s => s.isAi);
		if (botSeats.length === 0) return;

		let humanMoves = 0;
		for (const seat of battle.seats) {
			if (seat.isAi) continue;
			const record = World.getPlayer(seat.seatId);
			humanMoves += Number(record?.moveCount) || 0;
		}

		battle.paceSamples = pushPaceSample(battle.paceSamples, { t: now, moves: humanMoves });
		const interval = adaptiveBotIntervalMs(battle.paceSamples);

		for (const seat of botSeats) {
			const record = World.getPlayer(seat.seatId);
			if (!record || record.eliminated) continue;
			if (record.minMoveInterval !== interval) {
				record.minMoveInterval = interval;
			}
		}
	}

	// ── The rising sea (Quick battles) ───────────────────────────────────

	/**
	 * Sink one arena cell: everything standing on it goes into the water
	 * and the cell is deleted. A king caught by the sea is out for good —
	 * no spare lives — and goes off in the usual final detonation.
	 */
	function sinkCell(battle, x, z, sinkAt) {
		const world = World.getWorld();
		const key = `${x},${z}`;
		const kingLifeService = gameManager.kingLifeService || null;
		// A longship on this square goes down with whoever is aboard —
		// note the passenger before the sea removes them.
		const sunkShip = ships.noteSinking(world, battle, x, z);
		const standing = (world.chessPieces || []).filter(p =>
			p && p.position && p.position.x === x && p.position.z === z);
		for (const piece of standing) {
			const isKing = String(piece.type || '').toUpperCase() === 'KING';
			const record = World.getPlayer(piece.player);
			if (isKing && record && !record.eliminated) {
				record.kingLives = 1;
				const seat = battle.seats.find(st => String(st.seatId) === String(piece.player));
				if (seat) {
					seat.drowned = true;
					// The exact moment it went under — the last king to sink
					// wins even if several go within one sweep.
					if (!seat.outAt) seat.outAt = Math.round(sinkAt);
				}
				emitToSeatHumans(battle, 'server_toast', {
					message: `🌊 The sea took ${seat ? `${seat.name}'s` : 'a'} king!`,
					tone: 'info',
				});
			}
			pieces.removePiece(world, piece, {
				reason: pieces.REMOVAL_REASONS.FELL_TO_WATER,
				kingLifeService,
				note: 'the sea rose',
			});
		}
		if (sunkShip) emitToSeatHumans(battle, 'ship_sunk', sunkShip);
		if (world.board.cells[key]) {
			delete world.board.cells[key];
			return true;
		}
		return standing.length > 0;
	}

	/**
	 * Sink every cell whose time has come since the last pass. Sink times
	 * are a pure function of the clock, so a pass after a restart (or a
	 * stalled timer) simply catches up.
	 */
	function seaTick({ now = Date.now() } = {}) {
		let changed = false;
		for (const battle of Object.values(battles())) {
			// Quick-match lobbies start on the second, not the 5 s sweep.
			if (battle && battle.status === 'lobby' && battle.isPublic) {
				settleQuickMatchLobby(battle, now);
				continue;
			}
			if (!battle || battle.status !== 'active' || !hasSea(battle)) continue;
			// When the sea last ran (a restart pauses it by the time since;
			// `seaSunkUntil` can't say while a sudden death holds it ahead).
			battle.seaSeenAt = now;
			// A sudden death that is decided or out of time settles first,
			// on the board as it stood (the sea resumes after it, if level).
			if (settleSuddenDeath(battle, now)) changed = true;
			if (battle.status !== 'active') continue;
			if (isTide(battle) ? tideTick(battle, now) : frontsTick(battle, now)) changed = true;
			// After the sinking: what was due by now has gone before a
			// sudden death halts the rest.
			if (battle.status === 'active' && startSuddenDeath(battle, now)) changed = true;
		}
		if (changed) {
			World.markDirty();
			persistence.markDirty();
			broadcaster.broadcastGameUpdate();
		}
		return changed;
	}

	/**
	 * Ground that reappeared on drowned squares (line-clear gravity can
	 * drop a block there) goes straight back under. Ships are left alone:
	 * they can't sail onto sunk water, and the sinking pass already sank
	 * any that were caught.
	 */
	function resinkDrowned(battle, until) {
		let changed = false;
		const cells = World.getWorld().board?.cells || {};
		for (const { x, z, t } of cellsSunkBy(battle, until)) {
			const cell = cells[`${x},${z}`];
			if (!cell || (Array.isArray(cell) && (cell.length === 0 || shipRules.cellHasShip(cell)))) continue;
			if (sinkCell(battle, x, z, t)) changed = true;
		}
		return changed;
	}

	/** Quick fronts (or a v1 spiral): sink every cell that is due. */
	function frontsTick(battle, now) {
		let changed = false;
		const since = Number.isFinite(battle.seaSunkUntil) ? battle.seaSunkUntil : seaStartMs(battle) - 1;
		if (now <= since) {
			// v2: the clock mark stays fresh through the calm too, so a
			// restart then pauses the sea by the downtime.
			if (planOf(battle) && now < seaStartMs(battle)) battle.seaSunkUntil = now;
			// Sudden death holds the sea (seaSunkUntil sits at its end, and
			// the paused plan is read at the sea's own clock): ground that
			// reappears on drowned squares still goes back under meanwhile.
			return suddenDeath.isActive(battle)
				? resinkDrowned(battle, Math.min(since, seaClock(battle, now)))
				: false;
		}
		for (const { x, z, t } of cellsSinkingBetween(battle, since, now)) {
			if (sinkCell(battle, x, z, t)) changed = true;
		}
		if (resinkDrowned(battle, Math.min(now, since))) changed = true;
		battle.seaSunkUntil = now;
		return changed;
	}

	/** Every seat still standing, with its king (null if it has none on the board). */
	function standingKings(battle) {
		const all = World.getWorld().chessPieces || [];
		return battle.seats.filter(seatIsAlive).map(seat => ({
			seatId: String(seat.seatId),
			king: all.find(p => p && p.position && String(p.player) === String(seat.seatId)
				&& String(p.type || '').toUpperCase() === 'KING') || null,
		}));
	}

	function announceSea(battle, now) {
		emitToSeatHumans(battle, 'battle_sea', { battleId: battle.id, sea: publicSea(battle, now) });
		World.markDirty();
		persistence.markDirty();
	}

	/**
	 * Sudden death (battle/suddenDeath.js): start it when the sea is about
	 * to take every standing king at once. Runs after the sinking, so what
	 * was due by now has gone before the halt.
	 * @returns {boolean} the battle changed
	 */
	/**
	 * Tide: a flood's hold (rowers shoring the wall) is decided only when
	 * the flood comes, so until then the kings' shared sink time leaves it
	 * out. If a seat would shore the kings' flood, wait for that decision:
	 * the flood may well come later, and sudden death must not end a
	 * battle the shored tide would have let go on. (Ships are judged at
	 * the flood's time, as the decision will be.)
	 */
	function tideHoldPending(battle, standing, shared) {
		if (!isTide(battle) || !battle.centre) return false;
		const plan = planOf(battle);
		const king = standing[0] && standing[0].king && standing[0].king.position;
		if (!plan || !king) return false;
		const band = radialBand(battle.centre, king.x, king.z);
		const k = plan.outerBand - band;
		const state = battle.tide || {};
		const decided = Number.isInteger(state.decided) ? state.decided : -1;
		if (!(k >= 0) || k <= decided) return false;
		const found = ships.shoringSeats(World.getWorld(), battle, shared, { floodingBand: band, isAlive: seatIsAlive }) || {};
		const seats = Object.keys(found).filter(id => Array.isArray(found[id]) && found[id].length > 0);
		if (seats.length === 0) return false;
		// (a hold the per-battle cap leaves no room for changes nothing)
		return seaPlan.clipHold(plan, state.holds || [], k, seats.length * plan.holdPerSeatMs) > 0;
	}

	function startSuddenDeath(battle, now) {
		// (a v1 spiral sea cannot be halted: those battles keep their draw)
		if (!planOf(battle) || battle.suddenDeath) return false;
		const standing = standingKings(battle);
		const shared = suddenDeath.dueToStart(battle, standing, (x, z) => sinkAtMs(battle, x, z), now);
		if (shared === null) return false;
		if (tideHoldPending(battle, standing, shared)) return false;
		const sd = suddenDeath.begin(battle, standing.map(s => s.seatId), now);
		// The sea halts: every later sink time moves by the duration (and
		// sea.seaClock reads it at the halt meanwhile).
		pauseSea(battle, sd.endsAt - sd.startedAt);
		announceSea(battle, now);
		console.log(`[Battle] ${battle.code} sudden death (${Math.round((sd.endsAt - now) / 1000)}s): ${sd.seats.join(', ')}`);
		return true;
	}

	/** Each seat's material, captures made and moves made, for the on-time decider. */
	function onTimeScores(seatIds) {
		const captures = {};
		const moves = {};
		for (const id of seatIds) {
			const record = World.getPlayer(id);
			captures[id] = Number(record?.captureCount) || 0;
			moves[id] = Number(record?.moveCount) || 0;
		}
		return { material: suddenDeath.materialBySeat(World.getWorld().chessPieces, seatIds), captures, moves };
	}

	/**
	 * Settle a running sudden death that is decided (a first capture) or
	 * out of time. Runs BEFORE the sea tick: the decider sees the board as
	 * it stood when the clock ran out, not after the resumed sea moved on.
	 * @returns {boolean} the battle changed
	 */
	function settleSuddenDeath(battle, now) {
		if (!suddenDeath.isActive(battle)) return false;
		const sd = battle.suddenDeath;
		if (sd.winnerSeatId) {
			sd.outcome = suddenDeath.OUTCOMES.FIRST_CAPTURE;
			finishBattle(battle, { reason: 'sudden_death', winnerSeatId: sd.winnerSeatId, tiebreak: sd.outcome });
			return true;
		}
		if (now < sd.endsAt) return false;
		const stillIn = sd.seats.filter(id => {
			const seat = battle.seats.find(st => String(st.seatId) === id);
			return seat && seatIsAlive(seat);
		});
		// (one left: the ordinary sweep finishes it, and finishBattle
		// closes the sudden death)
		if (stillIn.length < 2) return false;
		sd.scores = onTimeScores(stillIn);
		sd.material = sd.scores.material;
		const decided = suddenDeath.decideOnTime(sd.scores);
		if (decided) {
			sd.outcome = decided.by;
			finishBattle(battle, { reason: 'sudden_death', winnerSeatId: decided.winnerSeatId, tiebreak: decided.by });
			return true;
		}
		// Level on all three: the sea picks up where it halted.
		sd.outcome = suddenDeath.OUTCOMES.LEVEL;
		battle.seaRev = (Number(battle.seaRev) || 0) + 1;
		announceSea(battle, now);
		console.log(`[Battle] ${battle.code} sudden death level (material, captures, moves); the sea resumes`);
		return true;
	}

	/**
	 * Tide: apply the floods that are due (each deciding its hold first:
	 * rowers shoring the wall), raise the wall, and put drowned ground
	 * that came back straight under again.
	 */
	function tideTick(battle, now) {
		const world = World.getWorld();
		const result = tide.applyDueFloods(world, battle, now, {
			sinkCell: (x, z, t) => sinkCell(battle, x, z, t),
			shoringSeats: band => ships.shoringSeats(world, battle, now, { floodingBand: band, isAlive: seatIsAlive }),
		});
		let changed = result.changed;
		const state = battle.tide;
		for (const { k, hold, seats } of result.shored) {
			console.log(`[Battle] ${battle.code} rowers shored the wall (+${Math.round(hold / 1000)}s, flood ${k}, seats ${seats.join(', ')})`);
			for (const seatId of seats) {
				const seat = battle.seats.find(st => String(st.seatId) === String(seatId));
				if (!seat || seat.isAi || !seat.controlledBy || state.revealed[seatId]) continue;
				state.revealed[seatId] = true;
				Sessions.emitToPlayerSockets(seat.controlledBy, 'server_toast', {
					message: '⚓ Your rowers shore up the sea wall… the tide slows.',
					tone: 'info',
				});
			}
		}
		// Ground that reappeared on flooded bands (line-clear gravity can
		// drop a block there) goes straight back under.
		const cells = world.board?.cells || {};
		for (const { x, z, t } of tide.floodedCells(battle)) {
			const cell = cells[`${x},${z}`];
			if (!cell || (Array.isArray(cell) && (cell.length === 0 || shipRules.cellHasShip(cell)))) continue;
			if (sinkCell(battle, x, z, t)) changed = true;
		}
		battle.seaSunkUntil = now;
		if (result.seaChanged) {
			battle.seaRev = (Number(battle.seaRev) || 0) + 1;
			emitToSeatHumans(battle, 'battle_sea', { battleId: battle.id, sea: publicSea(battle, now) });
			World.markDirty();
			persistence.markDirty();
		}
		return changed;
	}

	// ── Dropped connections ──────────────────────────────────────────────

	/**
	 * A human gone too long hands their army to a bot so the battle goes
	 * on. Coming back with the code reclaims the same seat.
	 */
	function handSeatToBot(battle, seat) {
		const realId = seat.controlledBy;
		const record = World.getPlayer(seat.seatId);
		const chosen = normaliseBotDifficulty(battle.botDifficulty);
		const profile = chosen === BOT_PACE.AUTO ? BOT_DIFFICULTY : chosen;
		seat.isAi = true;
		seat.leftBy = realId;
		seat.controlledBy = null;
		delete seat.offlineSince;
		Sessions.clearAlias(seat.seatId);
		if (record) {
			record.isComputer = true;
			record.controlledBy = null;
			record.connected = false;
			record.difficulty = profile;
			record.minMoveInterval = chosen === BOT_PACE.AUTO
				? BOT_PACE.DEFAULT_INTERVAL_MS
				: (MIN_COMPUTER_MOVE_INTERVAL_MS[profile] || 10000);
			record.strategy = generateComputerStrategy(profile);
			record.lastMoveTime = 0;
		}
		aiRunner.startAiPlayer(seat.seatId);
		if (realId) stampRealPlayer(realId, null);
		emitToSeatHumans(battle, 'server_toast', {
			message: `📡 ${seat.name} lost connection — a bot has taken over their army`,
			tone: 'info',
		});
		World.markDirty();
		persistence.markDirty();
		console.log(`[Battle] ${realId} offline — bot took over ${seat.seatId} in ${battle.code}`);
	}

	/** Watch living human seats for dropped connections. */
	function checkConnections(battle, now) {
		for (const seat of battle.seats) {
			if (seat.isAi || !seat.controlledBy || !seatIsAlive(seat)) continue;
			if (Sessions.isOnline(seat.controlledBy)) {
				delete seat.offlineSince;
				continue;
			}
			if (!seat.offlineSince) {
				seat.offlineSince = now;
			} else if (now - seat.offlineSince > OFFLINE_HANDOVER_MS) {
				handSeatToBot(battle, seat);
			}
		}
	}

	/**
	 * Nobody left to play or watch: every human seat is a bot now, or
	 * its player is offline (a living seat gets the handover minute).
	 */
	function isAbandoned(battle, now) {
		return !battle.seats.some(seat => !seat.isAi && seat.controlledBy && (
			Sessions.isOnline(seat.controlledBy)
			|| (seat.offlineSince && now - seat.offlineSince <= OFFLINE_HANDOVER_MS)));
	}

	function seatIsAlive(seat) {
		const world = World.getWorld();
		const record = World.getPlayer(seat.seatId);
		if (!record || record.eliminated) return false;
		// A seat with no king left is dead even if the elimination flag
		// hasn't landed yet (e.g. king detonation edge cases).
		return (world.chessPieces || []).some(p =>
			p
			&& String(p.player) === String(seat.seatId)
			&& String(p.type || '').toUpperCase() === 'KING'
		);
	}

	/**
	 * Stamp `outAt` on every seat that has just died, so the standings
	 * can rank seats by how long they lasted. Returns the newly-out seats.
	 */
	function stampKnockouts(battle, now) {
		const out = [];
		for (const seat of battle.seats) {
			if (seat.outAt || seatIsAlive(seat)) continue;
			const record = World.getPlayer(seat.seatId);
			seat.outAt = Number(record?.eliminatedAt) || now;
			out.push(seat);
		}
		return out;
	}

	/** Name of whoever captured this seat's king, if anyone did. */
	function knockedOutBy(battle, seat) {
		const prison = World.getWorld().kingPrison;
		if (!Array.isArray(prison)) return null;
		const entry = prison.slice().reverse()
			.find(e => e && String(e.originalOwner) === String(seat.seatId));
		if (!entry) return null;
		const captor = battle.seats.find(st => String(st.seatId) === String(entry.capturedBy));
		return captor ? captor.name : (World.getPlayer(entry.capturedBy)?.name || null);
	}

	/**
	 * Standings for the end-of-battle scene: survivors first (most pieces
	 * left), then the knocked-out seats, latest out first.
	 */
	function battleResults(battle, now = Date.now()) {
		const world = World.getWorld();
		const piecesLeft = {};
		for (const p of world.chessPieces || []) {
			if (p) piecesLeft[p.player] = (piecesLeft[p.player] || 0) + 1;
		}
		const rows = battle.seats.map(seat => {
			const record = World.getPlayer(seat.seatId);
			const alive = !seat.outAt && seatIsAlive(seat);
			return {
				seatId: seat.seatId,
				name: seat.name,
				isAi: !!seat.isAi,
				controlledBy: seat.isAi ? null : (seat.controlledBy || null),
				alive,
				outAt: seat.outAt || null,
				forfeited: !!seat.forfeited,
				knockedOutBy: alive || seat.forfeited ? null
					: (seat.drowned ? 'the sea' : knockedOutBy(battle, seat)),
				moves: Number(record?.moveCount) || 0,
				captures: Number(record?.captureCount) || 0,
				piecesLeft: piecesLeft[seat.seatId] || 0,
				// Tide: how long this seat's rowers held the sea back.
				shoredMs: Number(battle.tide?.shoredMs?.[seat.seatId]) || 0,
			};
		});
		// Decided on time in sudden death: the seats still standing rank by
		// the same scores that decided it (material, captures, moves).
		const sd = battle.suddenDeath;
		const onTime = sd && sd.scores && suddenDeath.ON_TIME_ORDER.includes(sd.outcome) ? sd.scores : null;
		rows.sort((a, b) => {
			if (a.seatId === battle.winnerSeatId) return -1;
			if (b.seatId === battle.winnerSeatId) return 1;
			if (a.alive !== b.alive) return a.alive ? -1 : 1;
			if (a.alive && onTime) {
				const byScores = suddenDeath.compareOnTime(onTime, a.seatId, b.seatId);
				if (byScores) return byScores;
			}
			if (a.alive) return b.piecesLeft - a.piecesLeft;
			return (b.outAt || 0) - (a.outAt || 0);
		});
		// Kings the sea took at the same scheduled moment share a place
		// ("=1st"); everyone else is ranked by time. Only drownings tie:
		// capture knockouts are stamped from the wall clock, so two in the
		// same millisecond are a coincidence, not a shared fate.
		const drowned = new Set(battle.seats.filter(seat => seat.drowned).map(seat => seat.seatId));
		rows.forEach((row, i) => {
			const prev = rows[i - 1];
			const sameMoment = prev && !row.alive && !prev.alive && row.outAt && prev.outAt === row.outAt
				&& drowned.has(row.seatId) && drowned.has(prev.seatId)
				&& row.seatId !== battle.winnerSeatId && prev.seatId !== battle.winnerSeatId;
			if (sameMoment) {
				row.place = prev.place;
				row.tied = true;
				prev.tied = true;
			} else {
				row.place = i + 1;
			}
		});
		const startedAt = battle.startedAt || battle.createdAt;
		return {
			durationMs: Math.max(0, (battle.finishedAt || now) - startedAt),
			standings: rows,
		};
	}

	/**
	 * The sweep runs every few seconds, so the last kings can drown
	 * within one pass. The one that went under last still wins — unless
	 * they truly went together.
	 */
	function lastKingAboveWater(battle, alive) {
		if (alive.length > 0) return null;
		const byLastOut = battle.seats.filter(seat => seat.outAt)
			.sort((a, b) => b.outAt - a.outAt);
		const [last, next] = byLastOut;
		if (!last || !last.drowned) return null;
		return !next || last.outAt > next.outAt ? last.seatId : null;
	}

	/** Did the last kings all go under at the same scheduled moment? */
	function drownedTogether(battle, alive) {
		if (alive.length > 0) return false;
		const byLastOut = battle.seats.filter(seat => seat.outAt).sort((a, b) => b.outAt - a.outAt);
		if (byLastOut.length < 2) return false;
		const last = byLastOut.filter(seat => seat.outAt === byLastOut[0].outAt);
		return last.length > 1 && last.every(seat => seat.drowned);
	}

	/** What the results say about a sudden death, if the battle had one. */
	function suddenDeathResults(battle) {
		const sd = battle.suddenDeath;
		if (!sd) return {};
		const out = { suddenDeath: { outcome: sd.outcome || null } };
		if (sd.scores) {
			out.suddenDeath.scores = JSON.parse(JSON.stringify(sd.scores));
			out.material = { ...sd.scores.material };
		}
		return out;
	}

	/** The parts of `results` that are not the standings (kept on the record). */
	function outcomeFields(results) {
		const out = { reason: results.reason };
		for (const key of ['tiebreak', 'material', 'suddenDeath']) {
			if (results[key] !== undefined) out[key] = results[key];
		}
		return out;
	}

	/**
	 * `winnerSeatId` / `tiebreak`: a winner decided another way (sudden
	 * death), with the seats it beat still standing.
	 */
	function finishBattle(battle, { reason, winnerSeatId = null, tiebreak: decidedBy = null }) {
		const now = Date.now();
		// A sudden death still running when the battle ends another way: a
		// first capture already decided it (the 5 s sweep can beat the sea
		// tick to a king capture); otherwise it closes with this ending.
		if (suddenDeath.isActive(battle)) {
			const sd = battle.suddenDeath;
			if (sd.winnerSeatId && !decidedBy) {
				reason = 'sudden_death';
				winnerSeatId = sd.winnerSeatId;
				decidedBy = suddenDeath.OUTCOMES.FIRST_CAPTURE;
			}
			sd.outcome = decidedBy || reason;
		}
		stampKnockouts(battle, now);
		const alive = battle.seats.filter(seatIsAlive);
		battle.status = 'finished';
		battle.finishedAt = now;
		battle.winnerSeatId = winnerSeatId
			|| (alive.length === 1 ? alive[0].seatId : lastKingAboveWater(battle, alive));
		const tiebreak = decidedBy
			|| (!battle.winnerSeatId && drownedTogether(battle, alive) ? 'drowned_together' : null);

		const results = { ...battleResults(battle, now), reason };
		if (tiebreak) results.tiebreak = tiebreak;
		Object.assign(results, suddenDeathResults(battle));
		// Kept on the record (saved with world.battles): a page asking after a
		// restart still gets how it ended, not just the standings.
		battle.outcome = outcomeFields(results);
		const payload = { battle: publicState(battle), reason, results };
		emitToSeatHumans(battle, 'battle_finished', payload);
		// A player whose army a bot took over still sees this battle as
		// theirs: they get its end too (if they are back online by now).
		const humans = new Set(battle.seats
			.filter(s => !s.isAi && s.controlledBy).map(s => String(s.controlledBy)));
		for (const seat of battle.seats) {
			if (!seat.isAi || !seat.leftBy || humans.has(String(seat.leftBy))) continue;
			Sessions.emitToPlayerSockets(seat.leftBy, 'battle_finished', payload);
		}
		rememberOutcome(battle, payload, now);
		clearAllSeatStamps(battle);

		// Winner toast for the whole world — battles are a spectacle.
		const winnerSeat = battle.seats.find(s => s.seatId === battle.winnerSeatId);
		if (winnerSeat) {
			try {
				io.to(World.getWorldId()).emit('server_toast', {
					// World-wide toast: never include the invite code.
					message: `⚔ ${winnerSeat.name} won a battle!`,
					tone: 'success',
					// Lets the battle's own players skip it (they have the results card).
					battleId: battle.id,
				});
			} catch (_e) { /* best-effort */ }
		}

		World.markDirty();
		persistence.markDirty();
		console.log(`[Battle] ${battle.code} finished (${reason}); winner: ${battle.winnerSeatId || 'none'}`);
	}

	function battlePlayers(battle) {
		const ids = new Set();
		for (const seat of battle.seats) {
			if (!seat.isAi && seat.controlledBy) ids.add(String(seat.controlledBy));
			if (seat.leftBy) ids.add(String(seat.leftBy));
		}
		return ids;
	}

	function rememberOutcome(battle, payload, now) {
		for (const [id, entry] of recentOutcomes) {
			if (now - entry.at > OUTCOME_KEEP_MS || recentOutcomes.size >= OUTCOME_KEEP_MAX) recentOutcomes.delete(id);
		}
		recentOutcomes.set(battle.id, { payload, players: battlePlayers(battle), at: now });
	}

	/**
	 * A client that was offline asks what became of the battle it was
	 * playing (it may have missed `battle_finished`, or a bot may hold
	 * its army now). Answers with a `status`:
	 *   'active'    — still your seat, play on;
	 *   'reclaimed' — a bot held your army: it is yours again
	 *                 (`battle_started` follows, as for any takeover);
	 *   'lost'      — the battle goes on, but your army fell meanwhile;
	 *   'finished'  — it ended: `battle` + `results`, as `battle_finished`;
	 *   'gone'      — no record left (cleaned up, or never yours).
	 */
	function resumeBattle({ battleId, playerId, playerName, now = Date.now() }) {
		const pid = String(playerId || '');
		const battle = getBattle(battleId);
		if (battle && battle.status !== 'finished') {
			if (seatFor(battle, pid)) {
				return { success: true, status: battle.status, battle: publicState(battle), seatId: seatFor(battle, pid).seatId };
			}
			if (battle.status === 'active' && battle.seats.some(s => s.isAi && String(s.leftBy || '') === pid)) {
				const back = takeOverBotSeat({ battle, playerId: pid, playerName, ownSeatOnly: true });
				if (back.success) return { ...back, status: 'reclaimed' };
				return { success: true, status: 'lost', battle: publicState(battle) };
			}
			return { success: true, status: 'gone' };
		}
		const kept = recentOutcomes.get(String(battleId));
		if (kept && now - kept.at <= OUTCOME_KEEP_MS && kept.players.has(pid)) {
			return { success: true, status: 'finished', battle: kept.payload.battle, results: kept.payload.results, reason: kept.payload.reason };
		}
		if (battle && battlePlayers(battle).has(pid)) {
			return {
				success: true,
				status: 'finished',
				battle: publicState(battle),
				// (after a restart: how it ended comes from the record)
				results: { ...battleResults(battle, battle.finishedAt || now), ...(battle.outcome || {}) },
				...(battle.outcome && battle.outcome.reason ? { reason: battle.outcome.reason } : {}),
			};
		}
		return { success: true, status: 'gone' };
	}

	/** Remove every trace of a battle from the world. */
	function cleanupBattle(battle) {
		const world = World.getWorld();
		clearAllSeatStamps(battle);

		for (const seat of battle.seats) {
			Sessions.clearAlias(seat.seatId);
			try { aiRunner.stopAiPlayer(seat.seatId); } catch (_e) { /* not armed */ }
			if (World.getPlayer(seat.seatId)) {
				try { lifecycleService.removePlayerCompletely(seat.seatId); }
				catch (err) { console.warn(`[Battle] seat cleanup failed for ${seat.seatId}:`, err.message); }
			}
		}

		// Strip the ring.
		let ringRemoved = 0;
		for (const [key, contents] of Object.entries(world.board.cells)) {
			if (!Array.isArray(contents)) continue;
			const filtered = contents.filter(item => !item || String(item.battleRing || '') !== String(battle.id));
			if (filtered.length === contents.length) continue;
			if (filtered.length > 0) world.board.cells[key] = filtered;
			else delete world.board.cells[key];
			ringRemoved++;
		}
		// Longships carry the battle id, not a ring tag; a reused slot
		// must never inherit the last battle's fleet.
		ships.stripBattleShips(world, battle.id);

		delete battles()[battle.id];
		gameManager.boardManager.recalculateBoardBoundaries(world.board);
		World.markDirty();
		persistence.markDirty();
		broadcaster.broadcastGameUpdate({ forceFullUpdate: true });
		console.log(`[Battle] ${battle.code} cleaned up (${ringRemoved} ring cells removed)`);
	}

	function tick({ now = Date.now() } = {}) {
		for (const battle of Object.values(battles())) {
			if (!battle) continue;

			if (battle.status === 'lobby') {
				if (battle.isPublic) {
					settleQuickMatchLobby(battle, now);
					continue;
				}
				if (now - battle.createdAt > LOBBY_TIMEOUT_MS) {
					emitToSeatHumans(battle, 'battle_cancelled', { battleId: battle.id, reason: 'timeout' });
					// Delete before clearing stamps (stamp fallback scans
					// remaining battles).
					delete battles()[battle.id];
					clearAllSeatStamps(battle);
					World.markDirty();
					persistence.markDirty();
					console.log(`[Battle] ${battle.code} lobby timed out`);
				}
				continue;
			}

			if (battle.status === 'active') {
				checkConnections(battle, now);
				const alive = battle.seats.filter(seatIsAlive);
				if (alive.length > 1) {
					// Knocked out while the fight goes on (3-4 seat
					// battles): tell that human where they placed.
					for (const seat of stampKnockouts(battle, now)) {
						if (seat.isAi || seat.forfeited || !seat.controlledBy) continue;
						Sessions.emitToPlayerSockets(seat.controlledBy, 'battle_seat_out', {
							battle: publicState(battle),
							results: battleResults(battle, now),
						});
					}
				}
				if (alive.length <= 1) {
					finishBattle(battle, { reason: 'elimination' });
				} else if (isAbandoned(battle, now)) {
					finishBattle(battle, { reason: 'abandoned' });
				} else if (hasSea(battle) && now > seaEndMs(battle) + SEA_END_GRACE_MS) {
					finishBattle(battle, { reason: 'sea' });
				} else if (now - (battle.startedAt || battle.createdAt) > ACTIVE_TIMEOUT_MS) {
					finishBattle(battle, { reason: 'timeout' });
				} else {
					retuneAutoBots(battle, now);
					// Viking: spot lost ships and rebuild at the moorings.
					const removePiece = (piece, why) => pieces.removePiece(World.getWorld(), piece, {
						reason: why === 'ship_trapped' ? pieces.REMOVAL_REASONS.SHIP_TRAPPED : pieces.REMOVAL_REASONS.FELL_TO_WATER,
					});
					if (ships.reconcileShips(World.getWorld(), battle, { now, seatIsAlive, removePiece })) {
						World.markDirty();
						persistence.markDirty();
						broadcaster.broadcastGameUpdate();
					}
				}
				continue;
			}

			if (battle.status === 'finished'
				&& now - (battle.finishedAt || 0) > FINISHED_LINGER_MS) {
				cleanupBattle(battle);
			}
		}

		// Orphan GC: seat records whose battle vanished (bad shutdown,
		// manual registry edits) would otherwise linger forever because
		// every other sweep skips `battleId` players.
		for (const player of World.listPlayers()) {
			if (!player) continue;
			// Stale real-player stamps (battle gone) must not keep their
			// owner permanently exempt from the ghost sweep.
			if (player.activeBattleId && !getBattle(player.activeBattleId)) {
				delete player.activeBattleId;
				World.markDirty();
			}
			if (!player.battleId) continue;
			if (getBattle(player.battleId)) continue;
			console.warn(`[Battle] GC: orphaned seat ${player.id} (battle ${player.battleId} gone)`);
			Sessions.clearAlias(player.id);
			try { aiRunner.stopAiPlayer(player.id); } catch (_e) { /* not armed */ }
			try { lifecycleService.removePlayerCompletely(player.id); }
			catch (err) { console.warn(`[Battle] GC failed for ${player.id}:`, err.message); }
		}
	}

	/**
	 * Boot-time restore: re-arm AI tickers and socket aliases for
	 * battles restored from the world snapshot, and pause each v2 sea by
	 * the downtime (`pauseSea`): without it the sea would catch up all at
	 * once after a restart. v1 spiral battles keep their old behaviour.
	 *
	 * `maxPauseMs`: after a thaw, the most the sea may wait — the world's
	 * own clock shift (downtime + hold) and a sea tick, so the sea never
	 * waits less than the world's clocks moved (sea.PAUSE_MAX_MS otherwise).
	 */
	function init({ now = Date.now(), maxPauseMs = undefined } = {}) {
		for (const battle of Object.values(battles())) {
			if (!battle || battle.status !== 'active') continue;
			const seenAt = Number.isFinite(battle.seaSeenAt) ? battle.seaSeenAt : battle.seaSunkUntil;
			if (hasSea(battle) && planOf(battle) && Number.isFinite(seenAt)) {
				const gap = now - seenAt;
				if (gap > SEA_PAUSE_MIN_GAP_MS) {
					const paused = pauseSea(battle, gap, { maxMs: maxPauseMs });
					// Sudden death's clock waits with the sea.
					if (paused > 0) suddenDeath.shiftClock(battle, paused);
					if (paused > 0) {
						World.markDirty();
						persistence.markDirty();
						console.log(`[Battle] ${battle.code}: the sea waited out ${Math.round(paused / 1000)}s of downtime`);
					}
				}
				// The sea's clock lines up with `now` again: a second boot
				// before any sea tick measures only its own downtime.
				battle.seaSeenAt = now;
			}
			for (const seat of battle.seats) {
				const record = World.getPlayer(seat.seatId);
				if (!record) continue;
				if (seat.isAi) {
					if (!record.strategy) record.strategy = generateComputerStrategy(record.difficulty || BOT_DIFFICULTY);
					aiRunner.startAiPlayer(seat.seatId);
				} else if (seat.controlledBy) {
					Sessions.setAlias(seat.seatId, seat.controlledBy);
				}
			}
			console.log(`[Battle] Restored active battle ${battle.code}`);
		}
	}

	return {
		createBattle,
		joinBattle,
		resumeBattle,
		quickMatch,
		quickMatchInfo,
		startBattle,
		leaveBattle,
		effectivePlayerId,
		battleForPlayer,
		battlesForPlayer,
		battleByCode,
		getBattle,
		publicState,
		tick,
		seaTick,
		init,
		SWEEP_INTERVAL_MS,
		SEA_TICK_MS: SEA.TICK_MS,
	};
}

module.exports = { createBattleManager };
