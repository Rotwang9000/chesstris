/**
 * Graceful shutdown as a freeze (world/freeze.js): on SIGINT / SIGTERM
 *
 *   1. freeze at once — every loop and timer that moves play stops, and
 *      game actions are refused (`{success:false, error:'frozen'}`);
 *   2. let a line-clear cascade in flight finish (its flash cut short),
 *      so the save never holds lines flashed but not cleared;
 *   3. tell every page (`server_freeze`) so it turns to ice instead of
 *      reporting a lost connection, and give that a moment to flush;
 *   4. save the world with `frozenAt` (boot moves every play clock on
 *      by the time it was down: world/worldClock.js), then exit.
 *
 * The whole of it fits well inside PM2's kill_timeout (ecosystem.config.cjs):
 * at most CASCADE_CAP_MS + FLUSH_MS + the save, and a watchdog exits
 * regardless after HARD_EXIT_MS.
 */

'use strict';

const freeze = require('./freeze');
const { thawWorld, THAW_HOLD_MS } = require('./worldClock');

const FLUSH_MS = 300;
const CASCADE_CAP_MS = 1500;
/** Whatever happens, be gone by then (PM2 kill_timeout is 8000). */
const HARD_EXIT_MS = 6000;

/**
 * @param {Object} deps
 * @param {Object} deps.io                 socket.io server
 * @param {Array}  deps.timers             service interval handles
 * @param {Object} deps.services           createServices() result
 * @param {Object} deps.persistence
 * @param {Object} [deps.boatManager]
 * @param {Object} [deps.Sessions]
 * @param {Object} [deps.Disconnects]
 * @param {Object} [deps.World]
 * @param {Function} [deps.exit]          process.exit
 * @param {Function} [deps.now]
 * @param {Function} [deps.log]
 * @param {number} [deps.flushMs]
 * @param {number} [deps.cascadeCapMs]
 * @param {number} [deps.hardExitMs]
 * @returns {(signal: string) => Promise<void>}
 */
function createFreezeShutdown(deps) {
	const {
		io, timers = [], services = {}, persistence, boatManager = null,
		Sessions = null, Disconnects = null, World = null,
		exit = (code) => process.exit(code),
		now = () => Date.now(),
		log = (...args) => console.log(...args),
		flushMs = FLUSH_MS, cascadeCapMs = CASCADE_CAP_MS, hardExitMs = HARD_EXIT_MS,
	} = deps;

	let running = null;

	const quietly = (label, fn) => {
		try { fn(); } catch (err) { log(`[Shutdown] ${label} failed: ${err && err.message}`); }
	};

	/** Stop everything that advances play. Synchronous: nothing runs in between. */
	function stopTheClocks() {
		for (const t of timers) clearInterval(t);
		const s = services;
		quietly('AI', () => s.aiRunner && s.aiRunner.stopAll());
		quietly('autosave', () => persistence.stopAutoSave());
		// Check deadlines: boot re-arms them (checkService.rehydrate).
		quietly('checks', () => s.checkService && s.checkService.reset && s.checkService.reset());
		quietly('pause timers', () => s.pauseService && s.pauseService.shutdown());
		quietly('disconnect grace', () => Disconnects && Disconnects.clearAll());
		quietly('duels', () => s.kingDuelService && s.kingDuelService.reset());
		quietly('home zones', () => s.homeZoneDegradation && s.homeZoneDegradation.reset());
		quietly('lone kings', () => s.loneKingSweep && s.loneKingSweep.reset());
		quietly('ghost sweep', () => s.ghostPlayerSweep && s.ghostPlayerSweep.reset());
		// (Not powerUpManager.reset(): that empties world.powerUps, and the
		// save below would then lose every orb. Its tick is in `timers`.)
		quietly('suicidal pawns', () => s.gameManager && s.gameManager.chessManager
			&& typeof s.gameManager.chessManager.dispose === 'function' && s.gameManager.chessManager.dispose());
		quietly('boats', () => boatManager && boatManager.stop());
	}

	/**
	 * Everyone connected at the freeze was, as far as the world's clocks
	 * go, here until then: their disconnect is the freeze (so the thaw
	 * doesn't hand them a "back after a long absence" shelter, and the
	 * dormancy / ghost clocks start from now, not from their last visit).
	 */
	function stampOnlinePlayers(at) {
		if (!Sessions || !World || typeof Sessions.listOnlinePlayerIds !== 'function') return;
		for (const id of Sessions.listOnlinePlayerIds()) {
			const record = World.getPlayer(id);
			if (record) record.lastDisconnectAt = at;
		}
	}

	async function run(signal) {
		const t = now();
		// Signalled during the hold after a thaw: the world's clocks
		// already stand at the hold's end (the thaw moved them by it), so
		// that is the moment they froze — the next boot must not move them
		// by the rest of the hold a second time.
		const frozenAt = Math.max(t, freeze.holdResumeAt());
		log(`\n[Shutdown] Received ${signal}: freezing the realm…`);
		const watchdog = setTimeout(() => {
			log('[Shutdown] freeze took too long; exiting now.');
			exit(0);
		}, hardExitMs);
		if (watchdog && typeof watchdog.unref === 'function') watchdog.unref();

		const payload = freeze.enter({ reason: 'restart', now: t });
		stopTheClocks();

		const lineClears = services.lineClearService;
		if (lineClears && typeof lineClears.settleNow === 'function') {
			try {
				const settled = await lineClears.settleNow({ capMs: cascadeCapMs });
				if (!settled) log('[Shutdown] a line-clear cascade did not settle in time; saving as it stands.');
			} catch (err) {
				log(`[Shutdown] line-clear settle failed: ${err && err.message}`);
			}
		}

		quietly('stamp online players', () => stampOnlinePlayers(frozenAt));
		quietly('server_freeze broadcast', () => io && io.emit('server_freeze', payload));
		await new Promise(resolve => setTimeout(resolve, flushMs));

		const saved = persistence.saveWorldSync({ frozenAt });
		log(`[Shutdown] ${saved ? 'World saved frozen' : 'Save FAILED'}; exiting.`);
		quietly('sessions', () => Sessions && Sessions.clearAll && Sessions.clearAll());
		clearTimeout(watchdog);
		exit(0);
	}

	return function shutdown(signal) {
		// PM2 (or an impatient Ctrl-C) may signal twice: one freeze only.
		if (running) {
			log(`[Shutdown] ${signal} again: already freezing.`);
			return running;
		}
		running = run(signal);
		return running;
	};
}

/**
 * Boot after a frozen save: thaw the world (worldClock.thawWorld), then
 * settle every pause that was running at the freeze. Whatever the thaw
 * did, no pause is left on without its auto-resume (a paused owner's
 * pieces cannot be captured and their kingdom never goes dormant, so a
 * pause stuck on is an invulnerable kingdom):
 *
 *   • thawed (or nothing to move: the clock did not advance) — each
 *     pause runs on for what is left of it;
 *   • over the cap, or the thaw failed — the world "simply resumes",
 *     so each pause ends now, charged only the time it ran before the
 *     freeze (the downtime is not the player's).
 *
 * @param {Object} deps
 * @param {Object} deps.snapshot          the loaded save
 * @param {Object} deps.World
 * @param {Object} deps.pauseService
 * @param {Object} [deps.persistence]
 * @param {number} [deps.now]
 * @param {Function} [deps.log]
 * @param {Function} [deps.warn]
 * @param {Function} [deps.thaw]         thawWorld (tests)
 * @param {number} [deps.holdMs]        the hold after the thaw (worldClock.THAW_HOLD_MS)
 * @returns {{ thaw: Object|null, pausesKept: string[], pausesEnded: string[] } | null}
 *   null when the save was not a freeze
 */
function thawAfterRestart({
	snapshot, World, pauseService, persistence = null,
	now = Date.now(),
	holdMs = THAW_HOLD_MS,
	log = (...args) => console.log(...args),
	warn = (...args) => console.warn(...args),
	thaw = thawWorld,
} = {}) {
	const frozenAt = Number(snapshot && snapshot.frozenAt);
	if (!(frozenAt > 0)) return null;

	let result = null;
	try {
		result = thaw(World.getWorld(), frozenAt, { now, holdMs, log: (line) => log(line) });
	} catch (err) {
		warn('[Freeze] thaw failed; the world resumes as saved:', err && err.message);
	}
	// Write the thawed world out at the next autosave, so a later
	// restart never thaws the same freeze twice.
	try { if (persistence) persistence.markDirty(); } catch (_e) { /* next save */ }

	const out = { thaw: result, pausesKept: [], pausesEnded: [] };
	if (!pauseService || typeof pauseService.rehydrate !== 'function') return out;
	const resumesInPlace = !!(result && !result.overCap);
	try {
		const settled = pauseService.rehydrate(resumesInPlace ? {} : { endAt: frozenAt });
		out.pausesKept = settled.kept || [];
		out.pausesEnded = settled.ended || [];
	} catch (err) {
		warn('[Freeze] pause rehydrate failed:', err && err.message);
	}
	if (out.pausesKept.length > 0) log(`[Freeze] ${out.pausesKept.length} pause(s) carried through the restart.`);
	if (out.pausesEnded.length > 0) log(`[Freeze] ${out.pausesEnded.length} pause(s) ended at boot.`);
	return out;
}

/**
 * The hold after a thaw (worldClock.THAW_HOLD_MS): the realm stays
 * frozen a few seconds after boot, so pages reconnect (or reload into
 * the new build) and re-sync before anything moves, and the players see
 * it coming (the page counts down). The thaw already moved every play
 * clock by the hold as well, so at the resume all stands as it did at
 * the freeze.
 *
 * Frozen meanwhile (world/freeze.js): play actions are refused (re-joins
 * are let in) and the AI idles. `startPlay` (the service timers) runs
 * only at the resume. Then every page is told `server_resume`.
 *
 * No hold (not a freeze, over the cap, the thaw failed): `startPlay`
 * runs at once.
 *
 * @param {Object} deps
 * @param {Object|null} deps.thaw      worldClock.thawWorld result (thawAfterRestart().thaw)
 * @param {Function} deps.startPlay
 * @param {Object} [deps.io]           socket.io server
 * @param {number} [deps.now]
 * @param {Function} [deps.setTimer]   setTimeout
 * @param {Function} [deps.log]
 * @returns {{ resumeAt: number, holdMs: number } | null} null when there is no hold
 */
function holdAfterThaw({
	thaw, startPlay, io = null,
	now = Date.now(),
	setTimer = (fn, ms) => setTimeout(fn, ms),
	log = (...args) => console.log(...args),
} = {}) {
	const start = () => {
		try { startPlay(); } catch (err) { log(`[Freeze] starting play failed: ${err && err.message}`); }
	};
	const holdMs = Number(thaw && thaw.holdMs);
	if (!(holdMs > 0)) {
		start();
		return null;
	}
	const resumeAt = Number(thaw.resumeAt) > 0 ? Number(thaw.resumeAt) : now + holdMs;
	freeze.enter({ reason: 'thawing', now, resumeAt });
	setTimer(() => {
		// (a restart froze it again meanwhile: that one is in charge)
		if (!freeze.leaveHold()) return;
		start();
		try { if (io) io.emit('server_resume', { at: Date.now() }); } catch (_e) { /* no pages */ }
		log('[Freeze] the hold is over; play resumes.');
	}, Math.max(0, resumeAt - now));
	return { resumeAt, holdMs };
}

module.exports = {
	createFreezeShutdown,
	thawAfterRestart,
	holdAfterThaw,
	FLUSH_MS,
	CASCADE_CAP_MS,
	HARD_EXIT_MS,
};
