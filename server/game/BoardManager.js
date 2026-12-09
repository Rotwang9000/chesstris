/**
 * BoardManager.js - Handles board creation, expansion, and cell operations
 * This module contains functionality related to the game board
 */

const { BOARD_SETTINGS, GAME_RULES } = require('./Constants');
const { validateCoordinates, log } = require('./GameUtilities');
const cells = require('./cells');
const moveAudit = require('./moveAudit');
const pieceLifecycle = require('./pieces');
const { shelterRefuge } = require('../world/shelterRefuge');

/**
 * How far (Chebyshev squares) an airborne piece left over open water by
 * a line clear may flutter back towards its king onto free ground
 * before it falls in (see `BoardManager._airborneHopSquare`).
 */
const AIRBORNE_HOP_RADIUS = 2;

class BoardManager {
	/**
	 * Create an empty board
	 * @returns {Object} The empty board structure with a sparse cell representation
	 */
	createEmptyBoard() {
		// Use a sparse structure with occupied cells - no predefined boundaries
		return {
			cells: {},  // Map of "x,z" coordinates to cell data
			// Track the actual boundaries based on cells that exist
			minX: Infinity,
			maxX: -Infinity,
			minZ: Infinity,
			maxZ: -Infinity
		};
	}
	
	/**
	 * Get a cell at specific coordinates
	 * @param {Object} board - The board object
	 * @param {number} x - X coordinate
	 * @param {number} z - Z coordinate
	 * @returns {Array|null} The cell array or null if empty
	 */
	getCell(board, x, z) {
		const key = `${x},${z}`;
		// Return the array of objects in the cell, or null if empty
		return board.cells[key] || null;
	}
	
	/**
	 * Set a cell at specific coordinates
	 * @param {Object} board - The board object
	 * @param {number} x - X coordinate
	 * @param {number} z - Z coordinate
	 * @param {Object|Array} cell - Cell data to set (object or array of objects)
	 */
	setCell(board, x, z, cell) {
		const key = `${x},${z}`;
		
		// Update board boundaries if necessary
		if (cell !== null) {
			if (x < board.minX) board.minX = x;
			if (x > board.maxX) board.maxX = x;
			if (z < board.minZ) board.minZ = z;
			if (z > board.maxZ) board.maxZ = z;
		}
		
		// Ensure we're setting an array of objects
		if (Array.isArray(cell)) {
			board.cells[key] = cell;
		} else if (cell === null) {
			// If explicitly setting to null, clear the cell
			delete board.cells[key];
			
			// Recalculate board boundaries after deletion
			this.recalculateBoardBoundaries(board);
		} else {
			// Convert single object to array
			board.cells[key] = [cell];
		}
	}
	
	/**
	 * Recalculate board boundaries based on existing cells
	 * @param {Object} board - The board object
	 */
	recalculateBoardBoundaries(board) {
		// Reset boundaries
		board.minX = Infinity;
		board.maxX = -Infinity;
		board.minZ = Infinity;
		board.maxZ = -Infinity;
		
		// Iterate through all cells to find boundaries
		for (const key in board.cells) {
			if (!board.cells[key] || board.cells[key].length === 0) continue;
			
			const [x, z] = key.split(',').map(Number);
			if (x < board.minX) board.minX = x;
			if (x > board.maxX) board.maxX = x;
			if (z < board.minZ) board.minZ = z;
			if (z > board.maxZ) board.maxZ = z;
		}
		
		// If no cells, set default boundaries
		if (board.minX === Infinity) {
			board.minX = 0;
			board.maxX = 0;
			board.minZ = 0;
			board.maxZ = 0;
		}
	}
	
	/**
	 * Add an object to a cell at specific coordinates
	 * @param {Object} board - The board object
	 * @param {number} x - X coordinate
	 * @param {number} z - Z coordinate
	 * @param {Object} cellObject - Cell object to add
	 */
	addToCellContents(board, x, z, cellObject) {
		const key = `${x},${z}`;

		if (x < board.minX) board.minX = x;
		if (x > board.maxX) board.maxX = x;
		if (z < board.minZ) board.minZ = z;
		if (z > board.maxZ) board.maxZ = z;

		board.width = board.maxX - board.minX + 1;
		board.height = board.maxZ - board.minZ + 1;

		// Legacy save snapshots sometimes wrote single objects (not arrays)
		// for the centre marker cell. Make sure we always end up with an
		// array so the rest of the codebase can rely on `Array.isArray`.
		const existing = board.cells[key];
		if (!existing) {
			board.cells[key] = [cellObject];
			return;
		}
		if (Array.isArray(existing)) {
			existing.push(cellObject);
			return;
		}
		board.cells[key] = [existing, cellObject];
	}
	
	/**
	 * Remove an object from a cell based on a filter function
	 * @param {Object} board - The board object
	 * @param {number} x - X coordinate
	 * @param {number} z - Z coordinate
	 * @param {Function} filterFn - Function that returns true for items to keep
	 * @returns {Object|null} The removed object or null if none found
	 */
	removeFromCellContents(board, x, z, filterFn) {
		const key = `${x},${z}`;
		const cell = board.cells[key];
		
		if (!cell || !Array.isArray(cell) || cell.length === 0) {
			return null;
		}
		
		// Find the index of the first item that should be removed
		const indexToRemove = cell.findIndex(item => !filterFn(item));
		
		if (indexToRemove !== -1) {
			// Remove the item
			const removedItem = cell.splice(indexToRemove, 1)[0];
			
			// If the cell is now empty, remove it
			if (cell.length === 0) {
				delete board.cells[key];
			}
			
			return removedItem;
		}
		
		return null;
	}
	
	/**
	 * Get a 2D array representation of the board for a specific region
	 * This is useful for algorithms that expect a 2D array
	 * @param {Object} board - The board object
	 * @param {number} minX - Minimum X coordinate
	 * @param {number} maxX - Maximum X coordinate
	 * @param {number} minZ - Minimum Z coordinate
	 * @param {number} maxZ - Maximum Z coordinate
	 * @returns {Array} 2D array representation of the board region
	 */
	getBoardRegion(board, minX, maxX, minZ, maxZ) {
		const width = maxX - minX + 1;
		const height = maxZ - minZ + 1;
		
		const region = new Array(height);
		for (let z = 0; z < height; z++) {
			region[z] = new Array(width).fill(null);
			for (let x = 0; x < width; x++) {
				const realX = minX + x;
				const realZ = minZ + z;
				region[z][x] = this.getCell(board, realX, realZ);
			}
		}
		
		return region;
	}
	
	/**
	 * Expand the board boundaries (for visualization purposes)
	 * Note: With the sparse approach, the board automatically expands when cells are set
	 * This function is kept for compatibility
	 * @param {Object} game - The game object
	 * @param {number} addWidth - Additional width to add
	 * @param {number} addHeight - Additional height to add
	 * @param {Object} direction - Direction to expand: {left: number, right: number, top: number, bottom: number}
	 */
	expandBoard(game, addWidth, addHeight, direction = { left: 0, right: 0, top: 0, bottom: 0 }) {
		// With the sparse approach, we don't need to physically expand the board
		// Just update the boundaries for visualization
		const oldWidth = game.board.width;
		const oldHeight = game.board.height;
		
		// Calculate expansion in each direction
		const expandLeft = direction.left || Math.floor(addWidth / 2);
		const expandRight = direction.right || (addWidth - expandLeft);
		const expandTop = direction.top || Math.floor(addHeight / 2);
		const expandBottom = direction.bottom || (addHeight - expandTop);
		
		// Update the board boundaries
		game.board.minX -= expandLeft;
		game.board.maxX += expandRight;
		game.board.minZ -= expandTop;
		game.board.maxZ += expandBottom;
		
		// Update width and height
		game.board.width = game.board.maxX - game.board.minX + 1;
		game.board.height = game.board.maxZ - game.board.minZ + 1;
		
		log(`Expanded board from ${oldWidth}x${oldHeight} to ${game.board.width}x${game.board.height} (Left: ${expandLeft}, Right: ${expandRight}, Top: ${expandTop}, Bottom: ${expandBottom})`);
	}
	
	/**
	 * Check if a cell is in a safe home zone (home zone with at least one piece)
	 * @param {Object} game - The game object
	 * @param {number} x - X coordinate
	 * @param {number} z - Z coordinate
	 * @returns {boolean} True if the cell is in a safe home zone
	 */
	isCellInSafeHomeZone(game, x, z) {
		if (!game || !game.homeZones) return false;

		// A home zone is only "safe" when it still backs at least one *live*
		// chess piece. We cross-reference against `game.chessPieces` rather
		// than trusting cell-level chess markers in isolation, because a
		// stale marker left behind by a partial clean-up would otherwise
		// keep the zone deceptively safe.
		const livePieceIds = new Set();
		if (Array.isArray(game.chessPieces)) {
			for (const piece of game.chessPieces) {
				if (piece && piece.id != null) livePieceIds.add(String(piece.id));
			}
		}
		const isLiveOwnedChessMarker = (item, playerId) => {
			if (!item || item.type !== 'chess') return false;
			if (String(item.player) !== String(playerId)) return false;
			if (item.pieceId == null) return true;
			return livePieceIds.has(String(item.pieceId));
		};

		for (const playerId in game.homeZones) {
			const homeZone = game.homeZones[playerId];
			if (!homeZone) continue;
			if (homeZone.isDegraded) continue;

			const homeX = homeZone.x;
			const homeZ = homeZone.z;
			const homeWidth = homeZone.width || 8;
			const homeHeight = homeZone.height || 2;

			const inBounds = x >= homeX && x < homeX + homeWidth
				&& z >= homeZ && z < homeZ + homeHeight;
			if (!inBounds) continue;

			const currentCellContents = this.getCell(game.board, x, z);
			const hasActiveHomeMarkerAtCell = Array.isArray(currentCellContents)
				&& currentCellContents.some(
					item => item && item.type === 'home' && String(item.player) === String(playerId)
				);
			if (!hasActiveHomeMarkerAtCell) continue;

			for (let hz = homeZ; hz < homeZ + homeHeight; hz++) {
				for (let hx = homeX; hx < homeX + homeWidth; hx++) {
					const cellContents = this.getCell(game.board, hx, hz);
					if (!Array.isArray(cellContents)) continue;
					for (const item of cellContents) {
						if (isLiveOwnedChessMarker(item, playerId)) return true;
					}
				}
			}
		}

		return false;
	}
	
	/**
	 * Check if a cell has another cell underneath it
	 * @param {Object} game - The game object
	 * @param {number} x - X coordinate
	 * @param {number} z - Z coordinate
	 * @returns {boolean} True if there's a cell underneath
	 */
	hasCellUnderneath(game, x, z) {
		// Check if there's a cell at this position (any content means it's occupied)
		const cellContents = this.getCell(game.board, x, z);
		return cellContents !== null && Array.isArray(cellContents) && cellContents.length > 0;
	}
	
	/**
	 * Check if a cell has a specific type of content
	 * @param {Object} game - The game object
	 * @param {number} x - X coordinate
	 * @param {number} z - Z coordinate
	 * @param {string} type - The type to look for (e.g., 'tetromino', 'chess', 'home')
	 * @returns {boolean} True if the cell has the specified type
	 */
	hasCellType(game, x, z, type) {
		const cellContents = this.getCell(game.board, x, z);
		if (!cellContents) return false;
		
		return cellContents.some(item => item && item.type === type);
	}
	
	/**
	 * Find all cell contents of a specific type
	 * @param {Object} game - The game object
	 * @param {number} x - X coordinate
	 * @param {number} z - Z coordinate
	 * @param {string} type - The type to look for
	 * @returns {Array} Array of matching cell contents
	 */
	getCellContentsByType(game, x, z, type) {
		const cellContents = this.getCell(game.board, x, z);
		if (!cellContents) return [];
		
		return cellContents.filter(item => item && item.type === type);
	}
	
	/**
	 * Does the cell at (x, z) contain a home marker? Per the bible's
	 * "home cells count as empty space" rule, any cell with a home marker
	 * acts as a gap during line-scan and is never touched by a clear,
	 * **regardless of whether the home zone is currently 'safe'**. A
	 * degraded home zone — which no longer has home markers, only
	 * `home_converted` tetromino terrain — is *not* protected by this
	 * rule; those cells clear like any other tetromino.
	 *
	 * @param {Object} board
	 * @param {number} x
	 * @param {number} z
	 * @returns {boolean}
	 */
	cellHasHomeMarker(board, x, z) {
		return cells.hasHome(this.getCell(board, x, z));
	}

	/**
	 * Does the cell at (x, z) contain a live chess piece? Chess cells are
	 * preserved through row clears so the player has a grace window to
	 * bridge back if the surrounding terrain disappears (bible §15.2).
	 */
	cellHasChessMarker(board, x, z) {
		return cells.hasChess(this.getCell(board, x, z));
	}

	/**
	 * Will a row/column clear actually take anything off this cell?
	 * Used to decide which cells should pre-flash and which would be a
	 * no-op (so we don't broadcast a "Line cleared!" toast for a run
	 * whose entire content was home / chess / specialMarkers).
	 */
	wouldClearAffectCell(board, x, z) {
		// New rule (bible §15.2): chess cells *are* affected by line
		// clears — the piece is lifted off rather than the cell being
		// shielded. The animation layer needs to know about these
		// cells so it can flash them and grow wings on the resident
		// piece, hence the switch to `isLineClearTarget`.
		return cells.isLineClearTarget(this.getCell(board, x, z));
	}

	/**
	 * The owner of this cell for gravity / decay purposes. Returns null
	 * for empty, multi-owner, or home-only cells. See {@link cells.getOwner}.
	 */
	getCellOwner(board, x, z) {
		return cells.getOwner(this.getCell(board, x, z));
	}

	/**
	 * Strip everything a line-clear would remove from this cell, keeping
	 * home / chess / centre / special markers in place.
	 */
	stripClearableFromCell(board, x, z) {
		const key = `${x},${z}`;
		const current = board.cells[key];
		if (!Array.isArray(current) || current.length === 0) return 0;
		if (!cells.isClearable(current)) return 0;
		const preserved = cells.stripClearable(current);
		if (preserved.length === current.length) return 0;
		if (preserved.length > 0) {
			board.cells[key] = preserved;
		} else {
			delete board.cells[key];
		}
		return 1;
	}

	/**
	 * Pure detector — does NOT mutate the board. Walks both axes, returns
	 * the cleared row/col indices and the de-duplicated list of cells
	 * that would actually lose content. Use this when you want to
	 * pre-flash the affected cells before the destructive
	 * `applyClearedLines` step.
	 *
	 * @param {Object} game
	 * @returns {{ rows: number[], cols: number[], cells: Array<{x:number,z:number}> }}
	 */
	findClearableLines(game) {
		const rowMatches = this._findClearableLines(game, 'z');
		const colMatches = this._findClearableLines(game, 'x');

		const cellsMap = new Map();
		const collectRuns = (axis, fixed, runs) => {
			for (const run of runs) {
				for (let scan = run.start; scan <= run.end; scan++) {
					const [x, z] = axis === 'z' ? [scan, fixed] : [fixed, scan];
					if (!this.wouldClearAffectCell(game.board, x, z)) continue;
					const key = `${x},${z}`;
					if (!cellsMap.has(key)) cellsMap.set(key, { x, z });
				}
			}
		};
		for (const { index, runs } of rowMatches) collectRuns('z', index, runs);
		for (const { index, runs } of colMatches) collectRuns('x', index, runs);

		// A run is only worth announcing / clearing if it actually
		// modifies at least one cell. A run entirely composed of
		// chess-only cells (no terrain to strip) would survive the
		// `_cellHasClearableContent` test that classed it as a run
		// but contribute nothing to `cellsMap`.
		const rowRuns = new Map();
		for (const { index, runs } of rowMatches) {
			const kept = runs.filter(r => {
				for (let scan = r.start; scan <= r.end; scan++) {
					if (cellsMap.has(`${scan},${index}`)) return true;
				}
				return false;
			});
			if (kept.length > 0) rowRuns.set(index, kept);
		}
		const colRuns = new Map();
		for (const { index, runs } of colMatches) {
			const kept = runs.filter(r => {
				for (let scan = r.start; scan <= r.end; scan++) {
					if (cellsMap.has(`${index},${scan}`)) return true;
				}
				return false;
			});
			if (kept.length > 0) colRuns.set(index, kept);
		}

		return {
			rows: [...rowRuns.keys()],
			cols: [...colRuns.keys()],
			rowRuns,
			colRuns,
			cells: [...cellsMap.values()],
		};
	}

	/**
	 * Mutating step that pairs with `findClearableLines`. Clears the
	 * given rows / cols, applies gravity, and recalculates bounds.
	 *
	 * @param {Object} game
	 * @param {number[]} rows
	 * @param {number[]} cols
	 * @returns {{ rows: number[], cols: number[], totalCellsCleared: number }}
	 */
	applyClearedLines(game, rows, cols, options = {}) {
		const clearedRows = [];
		const clearedCols = [];
		let totalCellsCleared = 0;
		const airbornePieces = [];
		const rowRuns = options.rowRuns instanceof Map ? options.rowRuns : null;
		const colRuns = options.colRuns instanceof Map ? options.colRuns : null;
		const clearedKeys = new Set();

		for (const z of rows || []) {
			const n = this._clearLine(game, 'z', z, airbornePieces, rowRuns?.get(z) || null, clearedKeys);
			if (n > 0) { clearedRows.push(z); totalCellsCleared += n; }
		}
		for (const x of cols || []) {
			const n = this._clearLine(game, 'x', x, airbornePieces, colRuns?.get(x) || null, clearedKeys);
			if (n > 0) { clearedCols.push(x); totalCellsCleared += n; }
		}
		this._liftPiecesStandingOnClearedCells(game, clearedKeys, airbornePieces);

		// Both axes shift together — moving a cell once with the
		// combined delta avoids overshoot when a clear happens on a row
		// AND a column the same tick.
		if (clearedRows.length > 0 || clearedCols.length > 0) {
			this._applyGravityTowardsKing(game, clearedRows, clearedCols);
			// Which cleared line(s) each airborne piece was lifted off, so
			// one left over water can drop straight back along it.
			const rowSet = new Set(clearedRows);
			const colSet = new Set(clearedCols);
			for (const airborne of airbornePieces) {
				airborne.axes = [];
				if (rowSet.has(airborne.z)) airborne.axes.push('z');
				if (colSet.has(airborne.x)) airborne.axes.push('x');
			}
			this.recalculateBoardBoundaries(game.board);
		}

		return {
			rows: clearedRows,
			cols: clearedCols,
			totalCellsCleared,
			airbornePieces,
		};
	}

	/**
	 * Scan the board for clearable lines along **both** axes and clear any
	 * that qualify. Returns a structured report so the caller can broadcast
	 * the right thing to clients.
	 *
	 * A line clears when it contains `GAME_RULES.REQUIRED_CELLS_FOR_ROW_CLEARING`
	 * consecutive filled, non-home cells. Safe home-zone cells break the
	 * count (cells on either side count separately).
	 *
	 * After all lines are removed, cells gravitate towards each owner's king
	 * along the axis of the cleared line.
	 *
	 * @param {Object} game
	 * @returns {{ rows: number[], cols: number[] }} Cleared z-rows and x-cols
	 */
	checkAndClearLines(game) {
		const { rows, cols, rowRuns, colRuns } = this.findClearableLines(game);
		const applied = this.applyClearedLines(game, rows, cols, { rowRuns, colRuns });
		// Resolve airborne pieces synchronously so legacy / test paths
		// that bypass `LineClearService` still see settled state at the
		// end of the call. Without this the cell-stripped pieces would
		// linger in `game.chessPieces` with no board marker, which the
		// integrity sweep would then misclassify as a no-supporting-cell
		// drop instead of an honest "fell into water".
		const settleOutcomes = this.settleAirbornePieces(
			game,
			applied.airbornePieces || [],
		);
		return { rows: applied.rows, cols: applied.cols, settleOutcomes };
	}

	/**
	 * Backwards-compatible wrapper that returns the cleared z-row indices,
	 * because most existing call sites only consider z-rows. New callers
	 * should prefer `checkAndClearLines` so they can react to both axes.
	 *
	 * @param {Object} game
	 * @returns {number[]} z-row indices that were cleared
	 */
	checkAndClearRows(game) {
		return this.checkAndClearLines(game).rows;
	}

	/**
	 * Find all indices along `axis` that have at least
	 * `REQUIRED_CELLS_FOR_ROW_CLEARING` consecutive filled non-home cells.
	 *
	 * Implementation note: this walks **occupied cells only** (bucketed
	 * per line, sorted along the scan axis) rather than the board's
	 * bounding box. With battle arenas parked thousands of cells from
	 * the organic cluster, a bounding-box walk would probe millions of
	 * empty keys per placement; the sparse walk stays proportional to
	 * the number of real cells. Any gap in the occupancy sequence is by
	 * definition empty space, which breaks the consecutive run exactly
	 * as the old dense scan did.
	 *
	 * @param {Object} game
	 * @param {'x'|'z'} axis  The fixed axis (i.e. 'z' = z-rows, scan along x)
	 * @returns {Array<{index: number, runs: Array<{start:number,end:number}>}>}
	 * @private
	 */
	_findClearableLines(game, axis) {
		const threshold = GAME_RULES.REQUIRED_CELLS_FOR_ROW_CLEARING;
		const matches = [];

		// Bucket occupied scan-coordinates by their fixed coordinate.
		const lines = new Map();
		for (const key of Object.keys(game.board.cells)) {
			const comma = key.indexOf(',');
			const x = Number(key.slice(0, comma));
			const z = Number(key.slice(comma + 1));
			if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
			const fixed = axis === 'z' ? z : x;
			const scan = axis === 'z' ? x : z;
			let bucket = lines.get(fixed);
			if (!bucket) { bucket = []; lines.set(fixed, bucket); }
			bucket.push(scan);
		}

		for (const [fixed, bucket] of lines) {
			bucket.sort((a, b) => a - b);

			const runs = [];
			let consecutive = 0;
			let runStart = null;
			let prevScan = null;

			const closeRun = (lastScan) => {
				if (consecutive >= threshold && runStart !== null) {
					runs.push({ start: runStart, end: lastScan });
				}
				consecutive = 0;
				runStart = null;
			};

			for (const scan of bucket) {
				// A jump in the occupancy sequence means the cells in
				// between are empty — the run breaks there.
				if (prevScan !== null && scan !== prevScan + 1) {
					closeRun(prevScan);
				}
				prevScan = scan;

				const [x, z] = axis === 'z' ? [scan, fixed] : [fixed, scan];

				// Per the bible, home cells, degraded-home remnants, battle
				// ring cells, and any cell owned by a paused player are
				// treated as empty space for clear purposes: they break the
				// run AND bound the cells that get cleared. This is why we
				// track run RANGES (not just indices) — without it the
				// engine would clear cells on the far side of a home marker
				// when the run on the near side hit the threshold, and
				// players reported losing pieces "across the gap".
				if (this.cellHasHomeMarker(game.board, x, z)
					|| this._cellIsDegradedHomeOnly(game.board, x, z)
					|| this._cellIsOwnedByPausedPlayer(game, x, z)
					|| cells.hasBattleRing(this.getCell(game.board, x, z))
					|| cells.hasAwaitingPromotion(this.getCell(game.board, x, z))) {
					closeRun(scan - 1);
					continue;
				}

				if (this._cellHasClearableContent(game.board, x, z)) {
					if (consecutive === 0) runStart = scan;
					consecutive++;
				} else {
					closeRun(scan - 1);
				}
			}
			closeRun(prevScan);

			if (runs.length > 0) {
				matches.push({ index: fixed, runs });
				// Deliberately not logged: the cascade re-scans after every
				// clear+gravity iteration, so this fired 2-3 times per
				// actual clear and was the single largest source of log
				// volume in production (~54k lines / 8 days). The
				// "Cleared <axis>-line" log downstream records the event.
			}
		}

		// Keep the old dense-scan ordering (ascending line index) so
		// downstream consumers and tests see identical output.
		matches.sort((a, b) => a.index - b.index);
		return matches;
	}

	/**
	 * A cell counts as "filled" for line-clearing purposes only when it has
	 * content that the clear would actually remove. Bare home markers (in
	 * degraded / unsafe home zones), board-centre markers, and other special
	 * markers don't count, because preserving them through `_clearLine`
	 * would leave the cell visibly unchanged. Without this filter the server
	 * would emit "Line cleared!" toasts for runs that have no clearable
	 * content, which players reported as confusing phantom clears.
	 *
	 * @param {Object} board
	 * @param {number} x
	 * @param {number} z
	 * @returns {boolean}
	 * @private
	 */
	_cellHasClearableContent(board, x, z) {
		const cellContents = this.getCell(board, x, z);
		if (!Array.isArray(cellContents) || cellContents.length === 0) return false;
		// Only live tetromino terrain extends a line-clear run. Chess
		// markers alone must not count — otherwise a row of pieces
		// sitting on ex-home (`fromHomeZone`) blocks would qualify,
		// every piece would lift off, and the cyan terrain would stay
		// put (players reported "4 rows cleared" with nothing vanishing).
		return cellContents.some(item => {
			if (!item) return false;
			if (item.type !== 'tetromino') return false;
			if (item.fromHomeZone === true) return false;
			if (cells.isBattleRingItem(item)) return false;
			return true;
		});
	}

	/**
	 * Does the cell at (x, z) hold *only* a degraded-home remnant —
	 * the leftover terrain produced when an idle home zone loses its
	 * `home` marker? Used by the line-clear scan to treat such cells
	 * as gaps so returning players aren't wiped by a single placement.
	 */
	_cellIsDegradedHomeOnly(board, x, z) {
		return cells.onlyDegradedOrMarkers(this.getCell(board, x, z));
	}

	/**
	 * Cells whose owner is currently paused (see `pauseService`) are
	 * inert for the duration of the pause — the line-clear scan
	 * treats them as gaps so an opponent can't wipe a paused player
	 * out before they resume.
	 *
	 * The ground decides, not the cell's single owner: a visitor's
	 * chess piece standing on a paused player's terrain leaves the cell
	 * mixed (`transferOwnership` skips paused owners), and `getOwner`
	 * returns null for mixed cells — so the line used to clear straight
	 * through the paused player's land under the visitor.
	 */
	_cellIsOwnedByPausedPlayer(game, x, z) {
		if (!game || !game.players) return false;
		const contents = this.getCell(game.board, x, z);
		// A single-owner cell (e.g. a paused player's piece on their own
		// ground) is frozen as before.
		const owner = cells.getOwner(contents);
		if (owner && cells.isPausedOwner(game.players, owner)) return true;
		if (!Array.isArray(contents)) return false;
		// Any ground item (terrain, ship deck — not a chess marker, home
		// overlay, centre / special marker or the neutral battle ring)
		// that belongs to a paused player protects the cell.
		return contents.some(item => item
			&& item.player != null
			&& item.type !== cells.HOME_TYPE
			&& cells.isStandableItem(item)
			&& !cells.isBattleRingItem(item)
			&& cells.isPausedOwner(game.players, item.player));
	}

	/**
	 * Strip removable terrain from every cell along the given line and
	 * lift any chess pieces off cleared cells.
	 *
	 * Per the bible's revised §15.2 (the "wings" rule):
	 *   • Safe home-zone cells: untouched (home overlay still anchors
	 *     whatever sits on it).
	 *   • Cells with a chess marker but no home: chess marker stripped
	 *     so the piece becomes "airborne". The piece's lifecycle entry
	 *     stays put on `game.chessPieces`; it will be re-anchored,
	 *     bumped, or removed by `_settleAirbornePieces` after gravity.
	 *   • Otherwise: strip everything except home / specialMarker /
	 *     boardCentre items.
	 *
	 * @param {Object} game
	 * @param {'x'|'z'} axis
	 * @param {number} index
	 * @param {Array} [airbornePieces]  Out-parameter; pushes a
	 *   `{ pieceId, x, z, player }` record for each chess marker
	 *   stripped, so the caller can settle them after gravity.
	 * @returns {number} number of cells actually modified
	 * @private
	 */
	_clearLine(game, axis, index, airbornePieces, runs = null, clearedKeys = null) {
		// Iterate the qualifying run ranges directly when we have them
		// (the normal path via `findClearableLines`); fall back to the
		// board bounding box for legacy callers that pass no runs. The
		// bounding box can span thousands of cells once battle arenas
		// exist, so the run-bounded walk keeps this proportional to the
		// actual clear.
		const spans = (Array.isArray(runs) && runs.length > 0)
			? runs
			: [{
				start: axis === 'z' ? game.board.minX : game.board.minZ,
				end:   axis === 'z' ? game.board.maxX : game.board.maxZ,
			}];

		let modified = 0;

		// The span bounds the clear to the qualifying run(s). A home /
		// degraded-home / paused / ring cell that broke the run during
		// the scan therefore also bounds the destruction here — cells
		// on the far side of the gap are left alone.
		const clearAt = (scan) => {
			const [x, z] = axis === 'z' ? [scan, index] : [index, scan];
			const key = `${x},${z}`;
			const cellContents = game.board.cells[key];
			if (!Array.isArray(cellContents) || cellContents.length === 0) return;

			// Home cells are still gaps — the home overlay protects
			// everything sat on it, including any king sitting there.
			if (cells.hasHome(cellContents)) return;
			if (!cells.isLineClearTarget(cellContents)) return;

			const { preserved, lifted } = cells.stripForLineClear(cellContents);
			if (preserved.length === cellContents.length && !lifted) return;

			modified++;
			if (clearedKeys) clearedKeys.add(key);

			if (lifted && Array.isArray(airbornePieces)) {
				const pieceId = lifted.pieceId != null
					? lifted.pieceId
					: (lifted.chessPiece && lifted.chessPiece.id != null
						? lifted.chessPiece.id
						: null);
				if (pieceId != null) {
					airbornePieces.push({
						pieceId: String(pieceId),
						x,
						z,
						player: lifted.player != null ? String(lifted.player) : null,
					});
				}
			}

			if (preserved.length > 0) {
				game.board.cells[key] = preserved;
			} else {
				delete game.board.cells[key];
			}
		};

		for (const span of spans) {
			for (let scan = span.start; scan <= span.end; scan++) {
				clearAt(scan);
			}
		}

		if (modified > 0) {
			log(`Cleared ${axis}-line at ${axis}=${index} (${modified} cell${modified === 1 ? '' : 's'} modified)`);
		}

		return modified;
	}

	/**
	 * A piece stands on the square named by its record, so when that
	 * square is cleared the piece has to take off, whether or not its
	 * board marker was on it. `_clearLine` only lifts pieces through the
	 * marker it strips; a piece whose record and marker had drifted
	 * apart (or whose marker was missing) was left behind with nothing
	 * under it, hovering over the water until the integrity sweep's
	 * grace ran out. Lift those too, and drop the stray marker so it
	 * can't later pass for a piece on the wrong square.
	 *
	 * @param {Object} game
	 * @param {Set<string>} clearedKeys  "x,z" of every cell the clear modified.
	 * @param {Array} airbornePieces  Out-parameter shared with `_clearLine`.
	 * @private
	 */
	_liftPiecesStandingOnClearedCells(game, clearedKeys, airbornePieces) {
		if (!clearedKeys || clearedKeys.size === 0) return;
		if (!Array.isArray(game.chessPieces) || !Array.isArray(airbornePieces)) return;
		const alreadyAirborne = new Set(airbornePieces.map(a => String(a.pieceId)));
		for (const piece of game.chessPieces) {
			if (!piece || !piece.position || piece.id == null) continue;
			const id = String(piece.id);
			if (alreadyAirborne.has(id)) continue;
			const { x, z } = piece.position;
			if (!clearedKeys.has(`${x},${z}`)) continue;
			this._stripStrayChessMarkers(game, id);
			airbornePieces.push({
				pieceId: id,
				x,
				z,
				player: piece.player != null ? String(piece.player) : null,
			});
			alreadyAirborne.add(id);
		}
	}

	/**
	 * Remove every board marker that names `pieceId`. Used only on the
	 * rare desync path above, so the full-board walk is acceptable.
	 * @private
	 */
	_stripStrayChessMarkers(game, pieceId) {
		for (const [key, contents] of Object.entries(game.board.cells)) {
			if (!Array.isArray(contents)) continue;
			const kept = contents.filter(item => !(item
				&& item.type === cells.CHESS_TYPE
				&& cells.markerPieceId(item) === pieceId));
			if (kept.length === contents.length) continue;
			if (kept.length > 0) game.board.cells[key] = kept;
			else delete game.board.cells[key];
		}
	}

	/**
	 * Resolve the fate of each airborne piece after gravity has
	 * shifted cells around. The rules (per user spec):
	 *
	 *   • If no cell exists at the piece's `(x, z)` → the piece
	 *     flutters back towards its own king onto free ground up to two
	 *     squares away (`hopped: true`); with no such square it falls into
	 *     the water (removed, reason `fell_to_water`). See
	 *     `_resolveUnsupportedPiece`.
	 *   • If a cell exists and is empty of other chess pieces →
	 *     piece lands safely; we re-add its chess marker.
	 *   • If a cell exists with another chess piece on it → the
	 *     landing piece bumps the existing one off (existing piece
	 *     removed with reason `knocked_off`); the new piece lands.
	 *
	 * Returns an outcomes array so the caller can stream the result
	 * to the client for the wing-and-land animation, in the form:
	 *   `{ pieceId, x, z, outcome: 'landed' | 'fell' | 'bumped',
	 *      bumpedPieceId?: string }`.
	 *
	 * @param {Object} game
	 * @param {Array} airbornePieces  `{ pieceId, x, z, player }` list
	 *   produced by `_clearLine`.
	 * @param {Object} [options]
	 * @param {Object} [options.activityLog]  Optional activity log to
	 *   record fall/bump events against.
	 * @returns {Array<Object>}  Outcomes (see above).
	 */
	settleAirbornePieces(game, airbornePieces, options = {}) {
		if (!Array.isArray(airbornePieces) || airbornePieces.length === 0) return [];
		if (!game || !Array.isArray(game.chessPieces)) return [];

		const { activityLog = null } = options;
		// One slot per airborne record, so the outcomes keep the input
		// order even though the pieces with nothing under them are
		// resolved in a second pass (see below).
		const slots = new Array(airbornePieces.length).fill(null);
		const unsupported = [];

		airbornePieces.forEach((airborne, index) => {
			const piece = game.chessPieces.find(
				p => p && String(p.id) === String(airborne.pieceId)
			);
			if (!piece) {
				// Piece was already removed by some other system
				// (rare, but possible during heavy cascades).
				slots[index] = {
					pieceId: airborne.pieceId,
					pieceOwner: airborne.pieceOwner || null,
					x: airborne.x,
					z: airborne.z,
					outcome: 'gone',
				};
				return;
			}

			// The piece's position is the canonical destination; gravity
			// never moves a piece on a cleared line (it's airborne) so
			// this should still be `airborne.{x,z}` — guard anyway.
			const targetX = Number.isFinite(piece.position?.x) ? piece.position.x : airborne.x;
			const targetZ = Number.isFinite(piece.position?.z) ? piece.position.z : airborne.z;
			const cellContents = game.board.cells[`${targetX},${targetZ}`];

			// Only real ground counts: a square holding nothing but chess
			// / centre / special markers is open water to the player (the
			// client draws no tile for it), and "landing" there left the
			// piece hovering.
			if (!Array.isArray(cellContents) || !cellContents.some(cells.isStandableItem)) {
				unsupported.push({ index, airborne, piece, targetX, targetZ });
				return;
			}
			slots[index] = this._landAirbornePiece(game, airborne, piece, targetX, targetZ, activityLog);
		});

		// Second pass: the pieces with no ground under them. They go
		// after every piece that lands in place, so a hop can never pick
		// a square another airborne piece is about to land on (and be
		// knocked off it a moment later).
		if (unsupported.length > 0) {
			const kings = this._collectPlayerKingCoords(game);
			for (const { index, airborne, piece, targetX, targetZ } of unsupported) {
				slots[index] = this._resolveUnsupportedPiece(
					game, airborne, piece, targetX, targetZ, kings, activityLog
				);
			}
		}

		return slots.filter(Boolean);
	}

	/**
	 * An airborne piece with ground under it lands there, knocking off
	 * any other piece really standing on that square.
	 * @private
	 */
	_landAirbornePiece(game, airborne, piece, targetX, targetZ, activityLog) {
		const pieceOwner = piece.player != null ? String(piece.player) : null;
		const key = `${targetX},${targetZ}`;
		const cellContents = game.board.cells[key];

		// Look for an existing chess marker that ISN'T us. If
		// found, that piece is knocked off — but only if the piece
		// really stands here. A marker whose piece is recorded on
		// another square is a leftover; knocking "it" off would
		// delete a piece somewhere else on the board. Drop the
		// leftover marker instead.
		let bumpedPieceId = null;
		for (const blockerMarker of cellContents.slice()) {
			if (!blockerMarker || blockerMarker.type !== cells.CHESS_TYPE) continue;
			const blockerId = cells.markerPieceId(blockerMarker);
			if (blockerId === String(piece.id)) continue;
			const blockerPiece = blockerId
				? game.chessPieces.find(p => p && String(p.id) === blockerId)
				: null;
			const blockerIsHere = !!(blockerPiece && blockerPiece.position
				&& blockerPiece.position.x === targetX
				&& blockerPiece.position.z === targetZ);
			const blockerRefuge = blockerIsHere ? shelterRefuge(game, blockerPiece) : null;
			if (blockerRefuge) {
				// (a sheltered kingdom's piece makes room rather than going over the side)
				moveAudit.gravity(blockerPiece, { x: targetX, z: targetZ }, blockerRefuge, { note: `sheltered: made room for ${piece.id}` });
				pieceLifecycle.relocatePiece(game, blockerPiece, blockerRefuge);
			} else if (blockerIsHere) {
				pieceLifecycle.removePiece(game, blockerPiece, {
					reason: pieceLifecycle.REMOVAL_REASONS.KNOCKED_OFF,
					activityLog,
					kingLifeService: this.kingLifeService || null,
					note: `knocked off by ${piece.id}`,
				});
				bumpedPieceId = blockerId;
			} else if (blockerId) {
				const live = game.board.cells[key];
				if (Array.isArray(live)) game.board.cells[key] = live.filter(item => item !== blockerMarker);
			}
		}

		// Re-add (or refresh) our chess marker on the cell. Strip
		// any stale marker for our own id first so we end up with
		// at most one chess entry.
		pieceLifecycle.relocatePiece(game, piece, { x: targetX, z: targetZ });

		return {
			pieceId: airborne.pieceId,
			pieceOwner,
			x: targetX,
			z: targetZ,
			outcome: 'landed',
			...(bumpedPieceId ? { bumpedPieceId } : {}),
		};
	}

	/**
	 * An airborne piece whose own square is open water after gravity.
	 * In order:
	 *
	 *   1. It flutters back towards its own king onto the nearest free
	 *      ground, at most `AIRBORNE_HOP_RADIUS` (2) squares away — see
	 *      `_airborneHopSquare`. Gravity only ever slides land TOWARDS
	 *      its owner's king, so nothing closes the gap when the cleared
	 *      line was the edge of the owner's land (nothing of theirs
	 *      beyond it — the usual case: you build forward and stand on
	 *      your newest row) or lay between two kingdoms (each side's
	 *      land is already on its own king's side). The piece used to
	 *      drown with its own ground right behind it: battle 6S8A52
	 *      (2026-12-09) lost a pawn and a knight from the row just in
	 *      front of their own pawn line, then another pawn the same
	 *      way a minute later.
	 *   2. A sheltered kingdom's piece steps to its own ground further
	 *      afield (world/shelterRefuge.js).
	 *   3. Otherwise it falls into the water. Kings get a chance to
	 *      spend a life and respawn at home first.
	 * @private
	 */
	_resolveUnsupportedPiece(game, airborne, piece, targetX, targetZ, kings, activityLog) {
		const pieceOwner = piece.player != null ? String(piece.player) : null;
		const from = { x: targetX, z: targetZ };

		const hop = this._airborneHopSquare(game, piece, from, kings, airborne.axes);
		if (hop) {
			moveAudit.gravity(piece, from, hop, { note: 'airborne: fluttered onto the ground beside it' });
			pieceLifecycle.relocatePiece(game, piece, hop);
			return {
				pieceId: airborne.pieceId,
				pieceOwner,
				x: hop.x,
				z: hop.z,
				outcome: 'landed',
				hopped: true,
			};
		}

		// A sheltered kingdom's piece steps to its own ground instead.
		const refuge = shelterRefuge(game, piece);
		if (refuge) {
			moveAudit.gravity(piece, from, refuge, { note: 'sheltered: kept out of the water' });
			pieceLifecycle.relocatePiece(game, piece, refuge);
			return {
				pieceId: airborne.pieceId,
				pieceOwner,
				x: refuge.x,
				z: refuge.z,
				outcome: 'landed',
				sheltered: true,
			};
		}

		pieceLifecycle.removePiece(game, piece, {
			reason: pieceLifecycle.REMOVAL_REASONS.FELL_TO_WATER,
			activityLog,
			kingLifeService: this.kingLifeService || null,
		});
		return {
			pieceId: airborne.pieceId,
			pieceOwner,
			x: targetX,
			z: targetZ,
			outcome: 'fell',
		};
	}

	/**
	 * The square an unsupported airborne piece flutters to: a square
	 * within `AIRBORNE_HOP_RADIUS` that is nearer the piece's own king
	 * (its home zone, for a king), is real ground (not a longship deck)
	 * and has no piece on it. The adjacent ring is tried before the one
	 * two squares out; within a ring, the square straight back along the
	 * cleared line's axis (the way clearing gravity runs) first, then
	 * nearest the king, straight before diagonal. Two squares, not one, because the ground right
	 * behind a piece on the row in front of its own pawns is usually
	 * its own pawns: the 6S8A52 knight on (2003,1997) had pawns on
	 * (2002,1996) and (2003,1996), and its own empty starting square
	 * (2002,1995) two squares back. Never onto another piece (a rescue
	 * must not knock anything off) and never outwards, so a clear still
	 * drowns a raider whose way home is water. Null when there's no
	 * such square (the piece falls).
	 * @private
	 */
	_airborneHopSquare(game, piece, from, kings, axes = []) {
		const owner = piece.player != null ? String(piece.player) : null;
		const isKing = String(piece.type || '').toUpperCase() === 'KING';
		// A king steers by its home zone; anything else by its king.
		let anchor = null;
		if (!isKing && owner && kings[owner]) {
			anchor = kings[owner];
		} else if (owner && game.homeZones && game.homeZones[owner]) {
			const zone = game.homeZones[owner];
			anchor = {
				x: zone.x + ((zone.width || 8) - 1) / 2,
				z: zone.z + ((zone.height || 2) - 1) / 2,
			};
		}

		// No king and no home to fall back towards: no direction to
		// flutter in, so the old rule stands.
		if (!anchor) return null;
		const distSq = (x, z) => (x - anchor.x) ** 2 + (z - anchor.z) ** 2;
		const startDist = distSq(from.x, from.z);
		// Straight back along a cleared row (z) / column (x): towards the
		// king on that axis, no sideways drift.
		const backZ = Array.isArray(axes) && axes.includes('z') ? Math.sign(anchor.z - from.z) : 0;
		const backX = Array.isArray(axes) && axes.includes('x') ? Math.sign(anchor.x - from.x) : 0;
		const isStraightBack = (dx, dz) => (backZ !== 0 && dx === 0 && Math.sign(dz) === backZ)
			|| (backX !== 0 && dz === 0 && Math.sign(dx) === backX);

		const occupied = new Set();
		for (const other of game.chessPieces) {
			if (!other || other === piece || !other.position) continue;
			occupied.add(`${other.position.x},${other.position.z}`);
		}

		const candidates = [];
		const r = AIRBORNE_HOP_RADIUS;
		for (let dz = -r; dz <= r; dz++) {
			for (let dx = -r; dx <= r; dx++) {
				if (dx === 0 && dz === 0) continue;
				const x = from.x + dx;
				const z = from.z + dz;
				const key = `${x},${z}`;
				if (occupied.has(key)) continue;
				const items = game.board.cells[key];
				if (!Array.isArray(items) || !items.some(cells.isStandableItem)) continue;
				if (cells.hasChess(items) || cells.hasShip(items)) continue;
				const kingDist = distSq(x, z);
				if (kingDist >= startDist) continue;   // never outwards
				const ring = Math.max(Math.abs(dx), Math.abs(dz));
				const diagonal = dx !== 0 && dz !== 0 ? 1 : 0;
				const back = isStraightBack(dx, dz) ? 0 : 1;
				candidates.push({ x, z, ring, back, kingDist, diagonal });
			}
		}
		if (candidates.length === 0) return null;
		candidates.sort((a, b) => (a.ring - b.ring)
			|| (a.back - b.back)
			|| (a.kingDist - b.kingDist)
			|| (a.diagonal - b.diagonal)
			|| (a.z - b.z)
			|| (a.x - b.x));
		return { x: candidates[0].x, z: candidates[0].z };
	}

	/**
	 * Tetris-style gravity: every cell that the engine considers part of
	 * a *single* player's territory drifts one step closer to that
	 * player's king for each cleared line that sat between them.
	 *
	 * Bible rules in force here (§8):
	 *   • Only **single-owner** cells move. A cell with mixed owners
	 *     (multiple players' tetromino content) stays put — the engine
	 *     refuses to guess which way it should go.
	 *   • A cell carrying a **chess piece** only moves if it's either
	 *     directly adjacent to a cleared line OR linked to one by an
	 *     unbroken 4-connected chain of single-owner cells of the same
	 *     player. Pieces stranded by mixed-owner gaps or floating
	 *     beyond a broken chain stay where they are.
	 *   • Bare home cells don't move — the home overlay is anchored
	 *     to its spawn coordinates.
	 *   • Both axes shift simultaneously so a corner clear (one row
	 *     **and** one column at the same tick) doesn't double-process
	 *     a cell.
	 *
	 * @param {Object} game
	 * @param {number[]} clearedRows  z-row indices that were cleared.
	 * @param {number[]} clearedCols  x-col indices that were cleared.
	 * @private
	 */
	_applyGravityTowardsKing(game, clearedRows, clearedCols) {
		const rowSet = new Set(clearedRows || []);
		const colSet = new Set(clearedCols || []);
		const playerKing = this._collectPlayerKingCoords(game);

		const computeShift = (kingCoord, here, clearedIndices) => {
			if (kingCoord === undefined || kingCoord === here) return 0;
			if (kingCoord < here) {
				let shift = 0;
				for (const ci of clearedIndices) {
					if (ci > kingCoord && ci < here) shift++;
				}
				return -shift;
			}
			let shift = 0;
			for (const ci of clearedIndices) {
				if (ci < kingCoord && ci > here) shift++;
			}
			return shift;
		};

		// Build the per-player view of movable cells (single-owner) so
		// the connectivity BFS below has the right substrate. Chess
		// cells get a separate set: they need the connectivity check.
		const moveableSoleByPlayer = new Map();
		const moveableChessByPlayer = new Map();
		for (const [key, contents] of Object.entries(game.board.cells)) {
			if (!Array.isArray(contents) || contents.length === 0) continue;
			const anchor = cells.gravityAnchor(contents);
			if (!anchor.movable) continue;
			if (cells.hasChess(contents)) {
				const set = moveableChessByPlayer.get(anchor.owner) || new Set();
				set.add(key);
				moveableChessByPlayer.set(anchor.owner, set);
			} else {
				const set = moveableSoleByPlayer.get(anchor.owner) || new Set();
				set.add(key);
				moveableSoleByPlayer.set(anchor.owner, set);
			}
		}

		// Bible §8 / §15.2 — a cell carrying a chess piece only travels
		// with gravity when it is **directly adjacent** to a cleared
		// line or **linked** to one through an unbroken 4-connected
		// chain of single-owner cells of the same player. The BFS
		// expands only through the player's sole-ownership cells and
		// stops at chess cells (marking them but not propagating
		// through them — the link itself has to be made of terrain).
		const eligibleChess = new Set();
		for (const [playerId, chessSet] of moveableChessByPlayer) {
			const soleSet = moveableSoleByPlayer.get(playerId) || new Set();

			const queue = [];
			const visited = new Set();
			const seed = (key) => {
				if (visited.has(key)) return;
				visited.add(key);
				queue.push(key);
			};

			// Seed: every sole or chess cell of this player whose
			// orthogonal neighbour was on a cleared line. The cleared
			// line's coordinates themselves are virtual sources — the
			// cell at z=N+1 is "directly next to" the clear at z=N.
			for (const key of [...soleSet, ...chessSet]) {
				const [x, z] = key.split(',').map(Number);
				if (rowSet.has(z - 1) || rowSet.has(z + 1)
					|| colSet.has(x - 1) || colSet.has(x + 1)) {
					seed(key);
				}
			}

			while (queue.length > 0) {
				const key = queue.shift();
				if (chessSet.has(key)) {
					eligibleChess.add(key);
					// Chess cells are sinks — the linking chain must be
					// made of single-owner cells, so don't propagate
					// through chess.
					continue;
				}
				const [x, z] = key.split(',').map(Number);
				for (const [nx, nz] of [[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]]) {
					const nkey = `${nx},${nz}`;
					if (visited.has(nkey)) continue;
					if (soleSet.has(nkey) || chessSet.has(nkey)) {
						seed(nkey);
					}
				}
			}
		}

		const moves = [];

		for (const [key, contents] of Object.entries(game.board.cells)) {
			if (!Array.isArray(contents) || contents.length === 0) continue;
			const [xStr, zStr] = key.split(',');
			const x = Number(xStr);
			const z = Number(zStr);

			// Cells that sat *on* a cleared line have either gone away
			// or been preserved (home / chess). Either way, leave them.
			if (rowSet.has(z) || colSet.has(x)) continue;

			const anchor = cells.gravityAnchor(contents);
			if (!anchor.movable) continue;
			const king = playerKing[anchor.owner];
			if (!king) continue;

			// Chess cell stranded from the cleared line → don't move.
			if (cells.hasChess(contents) && !eligibleChess.has(key)) continue;

			const dx = computeShift(king.x, x, clearedCols);
			const dz = computeShift(king.z, z, clearedRows);
			if (dx === 0 && dz === 0) continue;

			// Manhattan distance to the owner's king, for ordering below.
			const kingDist = Math.abs(king.x - x) + Math.abs(king.z - z);
			moves.push({ x, z, dx, dz, contents, owner: anchor.owner, kingDist });
		}

		// Process moves in dependency order so a cell never lands on top
		// of another not-yet-moved cell: nearest-to-the-owner's-king
		// first, so the cell in front of a train has already slid on by
		// the time the one behind it moves. A shift never overshoots the
		// king, so every destination is strictly nearer the king than
		// its source — whatever of the same player sits there now was
		// sorted earlier and has already moved (or been blocked).
		// Sorting only by shift size used to leave ties in insertion
		// order, so a vertical I placed beside a cleared row moved its
		// tail first, hit its own next cell, stayed put, and split the
		// land (column ended 1,2,3,5,6,7 instead of 2..7).
		moves.sort((a, b) => {
			if (a.kingDist !== b.kingDist) return a.kingDist - b.kingDist;
			const aKey = Math.abs(a.dx) + Math.abs(a.dz);
			const bKey = Math.abs(b.dx) + Math.abs(b.dz);
			return aKey - bKey;
		});

		// Track only the moves that actually happened. The old code
		// would shift every `eligibleChess` piece by its computed
		// (dx, dz) below — even when the cell move itself was skipped
		// here for collision. That left the chess piece's logical
		// position pointing at a square where its supporting cell
		// hadn't actually moved, so the next integrity sweep removed
		// the piece for `no_supporting_cell`. Player report:
		// "a pawn which was on one of the cells that moved back
		// towards the king found itself in a gap somehow… the cell
		// it was on just moved, not cleared, it should have been OK."
		const successfulMoves = new Map();

		// Where each piece stood BEFORE any cell slid. The loop below
		// updates `item.chessPiece.position` in place for markers that
		// carry a live reference to the piece (every marker written by
		// `relocatePiece` does), so by the time the mirror pass runs a
		// piece's position may already be its destination. Looking that
		// destination up in `successfulMoves` would find the cell that
		// slid OUT of it and move the piece a second square, leaving its
		// record a square away from its marker. Player report: "placed
		// my rook on some enemy's squares which disappeared as they
		// made a row. Rook was left hovering".
		const startKeyByPiece = new Map();
		if (Array.isArray(game.chessPieces)) {
			for (const piece of game.chessPieces) {
				if (!piece || !piece.position) continue;
				startKeyByPiece.set(piece, `${piece.position.x},${piece.position.z}`);
			}
		}

		for (const cell of moves) {
			const oldKey = `${cell.x},${cell.z}`;
			const newX = cell.x + cell.dx;
			const newZ = cell.z + cell.dz;
			const newKey = `${newX},${newZ}`;

			const occupant = game.board.cells[newKey];
			if (Array.isArray(occupant) && occupant.length > 0) {
				// Collision: leave this cell where it is rather than
				// destroy or merge. The integrity sweep will catch any
				// resulting island.
				continue;
			}

			game.board.cells[newKey] = cell.contents;
			delete game.board.cells[oldKey];
			successfulMoves.set(oldKey, { x: newX, z: newZ });

			for (const item of cell.contents) {
				if (!item) continue;
				if (item.position) {
					item.position.x = newX;
					item.position.z = newZ;
				}
				if (item.x !== undefined) item.x = newX;
				if (item.z !== undefined) item.z = newZ;
				// Some chess markers carry a direct reference to the
				// canonical piece (`item.chessPiece = piece`). The
				// post-loop below will catch these via the map lookup,
				// but mutating it here too keeps the cell-content view
				// in lock-step for any code that reads it before the
				// post-loop runs.
				if (item.chessPiece && item.chessPiece.position) {
					item.chessPiece.position.x = newX;
					item.chessPiece.position.z = newZ;
				}
			}
		}

		// Mirror the actually-applied moves onto the top-level
		// chessPieces array. We deliberately key off `successfulMoves`
		// (cells that really did slide) rather than `eligibleChess`
		// (cells that COULD have slid) — see the comment above
		// `successfulMoves`. Pieces in collision-skipped cells stay
		// put with their supporting terrain. Keyed by the square the
		// piece started on (see `startKeyByPiece`), so each piece moves
		// at most once.
		if (Array.isArray(game.chessPieces)) {
			for (const piece of game.chessPieces) {
				if (!piece || !piece.position) continue;
				const pieceKey = startKeyByPiece.get(piece);
				if (!pieceKey) continue;
				const dest = successfulMoves.get(pieceKey);
				if (!dest) continue;
				// (from the square it started on: a marker holding the
				// piece itself has already moved it in the loop above,
				// and the audit then saw no move at all)
				const [bx, bz] = pieceKey.split(',').map(Number);
				const before = { x: bx, z: bz };
				piece.position.x = dest.x;
				piece.position.z = dest.z;
				moveAudit.gravity(piece, before, dest);
			}
		}

		if (moves.length > 0) {
			log(
				`Applied gravity: ${successfulMoves.size}/${moves.length} cell${moves.length === 1 ? '' : 's'} ` +
				`moved towards kings (rows=[${clearedRows.join(',')}] cols=[${clearedCols.join(',')}])`
			);
		}
	}

	/**
	 * Map each player ID to `{ x, z }` of their king. Driven from
	 * `game.chessPieces` (the canonical record) with a board-cell
	 * fallback for engines that haven't fully populated `chessPieces`.
	 * @private
	 */
	_collectPlayerKingCoords(game) {
		const out = {};
		if (Array.isArray(game.chessPieces)) {
			for (const piece of game.chessPieces) {
				if (!piece) continue;
				if (String(piece.type || '').toUpperCase() !== 'KING') continue;
				const pos = piece.position;
				if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) continue;
				out[piece.player] = { x: pos.x, z: pos.z };
			}
		}
		if (Object.keys(out).length === 0) {
			for (const [key, contents] of Object.entries(game.board.cells)) {
				if (!Array.isArray(contents)) continue;
				for (const item of contents) {
					if (!item || item.type !== cells.CHESS_TYPE) continue;
					if (String(item.pieceType || '').toLowerCase() !== 'king') continue;
					const [xStr, zStr] = key.split(',');
					out[item.player] = { x: Number(xStr), z: Number(zStr) };
				}
			}
		}
		return out;
	}
}

module.exports = BoardManager; 