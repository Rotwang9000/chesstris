/**
 * Line-clear orchestration.
 *
 * The bible's row-clear rules are now multi-stage and animated:
 *
 *   1.  After a tetromino placement, scan for clearable lines.
 *   2.  If any are found, **flash** the affected cells for
 *       `FLASH_DURATION_MS` so the player can see *what* is about
 *       to disappear before it disappears.
 *   3.  Apply the clear + gravity, broadcast the new world state,
 *       emit `row_cleared` for the toast.
 *   4.  Gravity may have created **new** clearable lines (a cascade).
 *       Loop back to step 2, capped by `MAX_CASCADE_ITERATIONS`.
 *
 * The cascade runs asynchronously after the tetromino socket handler
 * has already sent its placement-callback so the player isn't kept
 * waiting on the network round-trip. Other socket handlers continue
 * to run normally during the flash window (JavaScript is
 * single-threaded; only the flash pause yields).
 */

const World = require('../world/World');

const FLASH_DURATION_MS = 700;
// 8 is enough to handle even the wildest legitimate chain — beyond
// that we're almost certainly in a feedback loop and should just
// stop instead of continuing to spam clears at every connected
// client. (Was 16; AI bots were hitting the cap every ~10 s and
// flooding the activity log + sound channels.)
const MAX_CASCADE_ITERATIONS = 8;
// Throttle the "hit cap" warning to once per player per minute so a
// chronically over-active bot doesn't paper the server log.
const CAP_LOG_COOLDOWN_MS = 60 * 1000;
const _lastCapLogAt = new Map();

function createLineClearService({ io, gameManager, broadcaster, integrityService, persistence, activityLog = null }) {
	if (!io) throw new Error('createLineClearService: io required');
	if (!gameManager) throw new Error('createLineClearService: gameManager required');
	if (!broadcaster) throw new Error('createLineClearService: broadcaster required');
	if (!integrityService) throw new Error('createLineClearService: integrityService required');
	if (!persistence) throw new Error('createLineClearService: persistence required');

	const boardManager = gameManager.boardManager;

	// A server freeze (world/freeze.js) cuts every flash short: the
	// cascade in flight finishes at once, so the save never holds lines
	// that were flashed but not yet cleared.
	const hurrying = { on: false, wake: new Set() };
	function flashPause(ms) {
		if (hurrying.on) return Promise.resolve();
		return new Promise((resolve) => {
			let timer = null;
			const done = () => { clearTimeout(timer); hurrying.wake.delete(done); resolve(); };
			timer = setTimeout(done, ms);
			hurrying.wake.add(done);
		});
	}

	function recordRowsCleared(world, playerId, applied) {
		if (!activityLog) return;
		try {
			const player = world && world.players ? world.players[playerId] : null;
			activityLog.recordRowsCleared({
				playerId,
				playerName: (player && (player.username || player.name)) || playerId,
				rows: applied.rows || [],
				cols: applied.cols || [],
				cellCount: applied.totalCellsCleared || 0,
			});
		} catch (err) {
			console.warn('[LineClear] activity log failed:', err.message);
		}
	}

	/**
	 * Run a single, *synchronous* check-clear-cascade. Used by paths that
	 * cannot await (legacy tests, server-restore replay). Skips the flash
	 * animation entirely.
	 *
	 * @returns {{ rows: number[], cols: number[], iterations: number, settleOutcomes: Array }}
	 */
	function runImmediate(world, options = {}) {
		const triggeredBy = options.triggeredBy || null;
		const allRows = [];
		const allCols = [];
		const allSettleOutcomes = [];
		let iterations = 0;
		while (iterations < MAX_CASCADE_ITERATIONS) {
			const { rows, cols, rowRuns, colRuns } = boardManager.findClearableLines(world);
			if (rows.length === 0 && cols.length === 0) break;
			const applied = boardManager.applyClearedLines(world, rows, cols, { rowRuns, colRuns });
			if (applied.rows.length === 0 && applied.cols.length === 0) break;
			const settleOutcomes = boardManager.settleAirbornePieces(
				world,
				applied.airbornePieces || [],
				{ activityLog }
			);
			allRows.push(...applied.rows);
			allCols.push(...applied.cols);
			allSettleOutcomes.push(...settleOutcomes);
			if (triggeredBy) recordRowsCleared(world, triggeredBy, applied);
			iterations++;
		}
		return { rows: allRows, cols: allCols, iterations, settleOutcomes: allSettleOutcomes };
	}

	/**
	 * Async cascade with flash. The caller MUST be in a context that can
	 * `.catch` rejections (we don't block the calling socket on the cascade
	 * completing). Returns a Promise that resolves to the totals when the
	 * whole cascade is done.
	 *
	 * @param {{ world: Object, playerId: string, animate?: boolean }} opts
	 * @returns {Promise<{ rows: number[], cols: number[], iterations: number }>}
	 */
	// One cascade at a time per world: two running at once (a second
	// drop during the first's 700 ms flash) flashed the same lines
	// twice, and the second cleared what the first had flashed, under
	// the wrong player's name (2026-12-03 soak). A later cascade waits
	// for the one before it.
	const cascadeTails = new Map();   // worldId -> Promise

	function runCascade(opts) {
		const world = opts && opts.world;
		const worldId = world && world.id ? world.id : World.getWorldId();
		const before = cascadeTails.get(worldId);
		// (nothing running: start at once, as before — only a cascade
		// that would overlap waits its turn)
		const run = before ? before.then(() => runCascadeNow(opts)) : runCascadeNow(opts);
		const tail = run.catch(() => {});
		cascadeTails.set(worldId, tail);
		tail.then(() => { if (cascadeTails.get(worldId) === tail) cascadeTails.delete(worldId); });
		return run;
	}

	async function runCascadeNow({ world, playerId, animate = true }) {
		const allRows = [];
		const allCols = [];
		const allSettleOutcomes = [];
		const worldId = world && world.id ? world.id : World.getWorldId();
		let iterations = 0;

		while (iterations < MAX_CASCADE_ITERATIONS) {
			const { rows, cols, cells, rowRuns, colRuns } = boardManager.findClearableLines(world);
			if (rows.length === 0 && cols.length === 0) break;
			if (cells.length === 0) break;

			// Identify the chess pieces that are about to grow wings so
			// the client can flap them in sync with the flash.  This
			// uses the same cell list the server is about to strip and
			// only includes pieces actually on those squares.
			const airbornePieceIds = [];
			if (Array.isArray(world.chessPieces)) {
				const cellKeys = new Set(cells.map(c => `${c.x},${c.z}`));
				for (const piece of world.chessPieces) {
					if (!piece || !piece.position) continue;
					if (cellKeys.has(`${piece.position.x},${piece.position.z}`)) {
						airbornePieceIds.push(String(piece.id));
					}
				}
			}

			let applyRows = rows;
			let applyCols = cols;
			let applyRowRuns = rowRuns;
			let applyColRuns = colRuns;

			if (animate) {
				io.to(worldId).emit('cells_clearing', {
					playerId,
					rows,
					cols,
					cells,
					airbornePieceIds,
					durationMs: FLASH_DURATION_MS,
					iteration: iterations,
				});
				await flashPause(FLASH_DURATION_MS);

				// The board can change during the flash window (another
				// player's move, or someone pausing mid-flash). Re-scan
				// and only clear lines that are STILL clearable, using
				// the FRESH run bounds — so we never strip a cell that
				// became protected during the flash, and never clear more
				// than we flashed (we intersect with the original set).
				// (LC-C2)
				const fresh = boardManager.findClearableLines(world);
				const freshRowSet = new Set(fresh.rows);
				const freshColSet = new Set(fresh.cols);
				applyRows = rows.filter(r => freshRowSet.has(r));
				applyCols = cols.filter(c => freshColSet.has(c));
				applyRowRuns = fresh.rowRuns;
				applyColRuns = fresh.colRuns;
				if (applyRows.length === 0 && applyCols.length === 0) break;
			}

			const applied = boardManager.applyClearedLines(world, applyRows, applyCols, { rowRuns: applyRowRuns, colRuns: applyColRuns });

			// Bail if the apply step (somehow) did nothing — this can
			// happen if another action modified the board during the
			// flash window, leaving no work for us. Prevents a tight
			// loop and bogus toast.
			if (applied.rows.length === 0 && applied.cols.length === 0) break;

			// Resolve airborne pieces: land safely, get knocked off, or
			// fall into the water depending on what's under them after
			// gravity moved cells back.
			const settleOutcomes = boardManager.settleAirbornePieces(
				world,
				applied.airbornePieces || [],
				{ activityLog }
			);
			allSettleOutcomes.push(...settleOutcomes);

			allRows.push(...applied.rows);
			allCols.push(...applied.cols);

			World.markDirty();
			persistence.markDirty();

			// Integrity used to run per-iteration here, but the user
			// reported pieces being stripped from a cell that was
			// about to reconnect on the NEXT iteration. We now only
			// run it once after the whole cascade settles (see below).

			broadcaster.broadcastGameUpdate();
			io.to(worldId).emit('row_cleared', {
				rows: applied.rows,
				cols: applied.cols,
				cellsCleared: applied.totalCellsCleared,
				airbornePieceIds,
				settleOutcomes,
				playerId,
				iteration: iterations,
			});

			// Record each cascade iteration as its own activity-log
			// row so the user can replay multi-step clears. Previously
			// this was completely silent — pieces would vanish through
			// gravity / orphaning during a cascade with no entry in the
			// activity panel, which is the user's chief complaint.
			recordRowsCleared(world, playerId, applied);

			iterations++;
		}

		// After a cascade that cleared lines, run the integrity pass —
		// only AFTER gravity has had a chance to put cells back. This is
		// the order the user asked for: "the clearing due to not
		// connected needs to happen after the clearing due to 8
		// together". With nothing cleared, a placement (validated as
		// connected to its king) can't have orphaned anything; the rare
		// edge case is picked up by the 10 s world maintenance pass.
		// Running it after every placement was ~17% of server CPU under
		// a 40-player load test.
		if (iterations > 0) {
			try {
				integrityService.runIslandIntegrityPass({ emitAnimation: true });
			} catch (integrityErr) {
				console.warn('[LineClear] final integrity pass failed:', integrityErr.message);
			}
		}

		if (iterations >= MAX_CASCADE_ITERATIONS) {
			const last = _lastCapLogAt.get(playerId) || 0;
			const now = Date.now();
			if (now - last >= CAP_LOG_COOLDOWN_MS) {
				_lastCapLogAt.set(playerId, now);
				// One key per player id ever seen (AI ids churn): drop
				// entries whose cooldown has long lapsed.
				if (_lastCapLogAt.size > 200) {
					for (const [id, at] of _lastCapLogAt) {
						if (now - at >= CAP_LOG_COOLDOWN_MS) _lastCapLogAt.delete(id);
					}
				}
				console.warn(
					`[LineClear] Cascade hit hard cap (${MAX_CASCADE_ITERATIONS}) for ${playerId}; ` +
					`further hits within ${Math.round(CAP_LOG_COOLDOWN_MS / 1000)}s will be silent.`
				);
			}
		}

		return { rows: allRows, cols: allCols, iterations, settleOutcomes: allSettleOutcomes };
	}

	/**
	 * Server freeze: finish every cascade in flight now (no more flash
	 * pauses) and resolve when they have all settled, or after `capMs`.
	 * @returns {Promise<boolean>} true if everything settled in time
	 */
	function settleNow({ capMs = 1500 } = {}) {
		hurrying.on = true;
		for (const wake of [...hurrying.wake]) wake();
		const tails = [...cascadeTails.values()];
		if (tails.length === 0) return Promise.resolve(true);
		let timer = null;
		const cap = new Promise(resolve => { timer = setTimeout(() => resolve(false), capMs); });
		return Promise.race([Promise.all(tails).then(() => true), cap])
			.finally(() => clearTimeout(timer));
	}

	return {
		runCascade,
		runImmediate,
		settleNow,
		FLASH_DURATION_MS,
		MAX_CASCADE_ITERATIONS,
	};
}

module.exports = {
	createLineClearService,
	FLASH_DURATION_MS,
	MAX_CASCADE_ITERATIONS,
};
