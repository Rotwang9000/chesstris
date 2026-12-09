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
		quietly('power-ups', () => s.powerUpManager && s.powerUpManager.reset());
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
		const frozenAt = now();
		log(`\n[Shutdown] Received ${signal}: freezing the realm…`);
		const watchdog = setTimeout(() => {
			log('[Shutdown] freeze took too long; exiting now.');
			exit(0);
		}, hardExitMs);
		if (watchdog && typeof watchdog.unref === 'function') watchdog.unref();

		const payload = freeze.enter({ reason: 'restart', now: frozenAt });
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

module.exports = {
	createFreezeShutdown,
	FLUSH_MS,
	CASCADE_CAP_MS,
	HARD_EXIT_MS,
};
