/**
 * Playtest report (2026-12-09, quick battle 6S8A52): "I lost my first
 * knight when a row disappeared but I am not convinced it should have
 * done."
 *
 * The log: 25 s into the battle (the sea was still calm) the row z=1997
 * — the row just in front of the player's own pawn line — cleared with
 * a pawn on (1998,1997) and a knight on (2003,1997). Gravity only ever
 * slides land TOWARDS its owner's king, i.e. the player's few cells on
 * the far side of the row (z >= 1998) slid in ("2/2 cells moved"), but
 * not under those two pieces; the home row behind them never moves (it
 * is already on the king's side, and home cells are anchored), and the
 * bot's land beyond doesn't move either (the cleared row isn't between
 * it and the bot's king). So the cleared row stayed open water under
 * both pieces and they drowned — with their own ground right behind
 * them. The same happens in the open world on the outer row of any
 * kingdom, and on a row between two kingdoms.
 *
 * The rule kept: a piece on a cleared line is airborne and lands if a
 * cell is under it after gravity. Added: with nothing under it, it
 * flutters back towards its own king onto the nearest free ground (up
 * to two squares), and only falls if there is none.
 */

const BoardManager = require('../../server/game/BoardManager');
const { seatHomeZones, ringCells, zoneCells } = require('../../server/battle/geometry');

const CENTRE = { x: 2000, z: 2000 };
const S0 = 'battle-test-s0';
const S1 = 'battle-test-s1';
const BACK_RANK = ['ROOK', 'KNIGHT', 'BISHOP', 'QUEEN', 'KING', 'BISHOP', 'KNIGHT', 'ROOK'];

function addPiece(game, boardManager, id, type, player, x, z) {
	const piece = { id, type, player, position: { x, z } };
	game.chessPieces.push(piece);
	const cell = boardManager.getCell(game.board, x, z) || [];
	cell.push({ type: 'chess', player, pieceId: id, pieceType: type.toLowerCase() });
	boardManager.setCell(game.board, x, z, cell);
	return piece;
}

/**
 * A 2-seat battle arena laid out by the real geometry: ring wall, s0's
 * home zone on z=1995..1996 (back rank on 1995, pawns on 1996, king on
 * (2000,1995)), the bot's on z=2004..2005 (king on (2000,2005)).
 */
function battleArena(boardManager) {
	const game = {
		id: 'battle-frontier-test',
		board: boardManager.createEmptyBoard(),
		players: {
			[S0]: { id: S0, battleId: 'B1' },
			[S1]: { id: S1, battleId: 'B1' },
		},
		homeZones: {},
		chessPieces: [],
	};
	for (const { x, z } of ringCells(CENTRE)) {
		boardManager.setCell(game.board, x, z, [{ type: 'tetromino', battleRing: 'B1', player: null }]);
	}
	const [zone0, zone1] = seatHomeZones(CENTRE, 2);
	for (const [player, zone] of [[S0, zone0], [S1, zone1]]) {
		game.homeZones[player] = zone;
		for (const { x, z } of zoneCells(zone)) {
			boardManager.setCell(game.board, x, z, [{ type: 'home', player }]);
		}
	}
	// orientation 0: pieces on zone.z, pawns on zone.z + 1;
	// orientation 2: pawns on zone.z, pieces on zone.z + 1.
	BACK_RANK.forEach((type, i) => {
		addPiece(game, boardManager, `${S0}-${type}-${i}`, type, S0, zone0.x + i, zone0.z);
		addPiece(game, boardManager, `${S0}-PAWN-${8 + i}`, 'PAWN', S0, zone0.x + i, zone0.z + 1);
		addPiece(game, boardManager, `${S1}-${type}-${i}`, type, S1, zone1.x + i, zone1.z + 1);
		addPiece(game, boardManager, `${S1}-PAWN-${8 + i}`, 'PAWN', S1, zone1.x + i, zone1.z);
	});
	return game;
}

function movePiece(game, boardManager, id, to) {
	const piece = game.chessPieces.find(p => p.id === id);
	const from = boardManager.getCell(game.board, piece.position.x, piece.position.z);
	const marker = from.find(i => i.type === 'chess' && i.pieceId === id);
	boardManager.setCell(game.board, piece.position.x, piece.position.z, from.filter(i => i !== marker));
	piece.position = { ...to };
	const dest = boardManager.getCell(game.board, to.x, to.z) || [];
	dest.push(marker);
	boardManager.setCell(game.board, to.x, to.z, dest);
}

function chessIdsAt(boardManager, game, x, z) {
	return (boardManager.getCell(game.board, x, z) || [])
		.filter(i => i && i.type === 'chess')
		.map(i => i.pieceId);
}

function pieceById(game, id) {
	return game.chessPieces.find(p => p.id === id);
}

describe('a line clear on the edge of a kingdom does not drown pieces with home ground right behind them', () => {
	let boardManager;
	beforeEach(() => { boardManager = new BoardManager(); });

	test('battle 6S8A52: the pawn and knight on the row in front of their own pawn line survive', () => {
		const game = battleArena(boardManager);
		const pawn = `${S0}-PAWN-10`;     // c-pawn, from (1998,1996)
		const knight = `${S0}-KNIGHT-6`;  // g-knight, from (2002,1995)

		// s0 builds the 8-cell row z=1997 in front of its pawns (plus two
		// cells beyond, at z=1998) and steps a pawn and a knight onto it.
		for (let x = 1996; x <= 2003; x++) {
			boardManager.setCell(game.board, x, 1997, [{ type: 'tetromino', player: S0 }]);
		}
		boardManager.setCell(game.board, 2000, 1998, [{ type: 'tetromino', player: S0 }]);
		boardManager.setCell(game.board, 2001, 1998, [{ type: 'tetromino', player: S0 }]);
		movePiece(game, boardManager, pawn, { x: 1998, z: 1997 });
		movePiece(game, boardManager, knight, { x: 2003, z: 1997 });

		const { rows, settleOutcomes } = boardManager.checkAndClearLines(game);

		// (1) An 8-run of tetromino terrain is a full line, arena or not.
		expect(rows).toEqual([1997]);
		// (2) Only s0's two cells beyond the row slid in, towards s0's
		// king — neither under the pawn nor under the knight.
		expect(boardManager.getCell(game.board, 2000, 1997)).toEqual([{ type: 'tetromino', player: S0 }]);
		expect(boardManager.getCell(game.board, 2001, 1997)).toEqual([{ type: 'tetromino', player: S0 }]);
		expect(boardManager.getCell(game.board, 1998, 1997)).toBeNull();
		expect(boardManager.getCell(game.board, 2003, 1997)).toBeNull();

		// Both used to fall into the water. Now the pawn drops back onto
		// the home square it came from, right behind it ...
		expect(settleOutcomes.find(o => o.pieceId === pawn))
			.toMatchObject({ outcome: 'landed', hopped: true, x: 1998, z: 1996 });
		expect(pieceById(game, pawn).position).toEqual({ x: 1998, z: 1996 });
		expect(chessIdsAt(boardManager, game, 1998, 1996)).toEqual([pawn]);

		// ... and the knight, whose squares behind it hold its own g- and
		// h-pawns, flutters past them onto its empty starting square.
		expect(settleOutcomes.find(o => o.pieceId === knight))
			.toMatchObject({ outcome: 'landed', hopped: true, x: 2002, z: 1995 });
		expect(pieceById(game, knight).position).toEqual({ x: 2002, z: 1995 });
		expect(chessIdsAt(boardManager, game, 2002, 1995)).toEqual([knight]);

		// Nothing was knocked off to make room, and every piece still
		// stands on exactly its own marker.
		expect(game.chessPieces).toHaveLength(32);
		for (const piece of game.chessPieces) {
			expect(chessIdsAt(boardManager, game, piece.position.x, piece.position.z)).toEqual([piece.id]);
		}
	});

	test('open world: a row between two neighbouring kingdoms sends each side\'s piece back to its own ground', () => {
		const game = {
			id: 'frontier-world',
			board: boardManager.createEmptyBoard(),
			players: { a: { id: 'a' }, b: { id: 'b' } },
			homeZones: {},
			chessPieces: [],
		};
		boardManager.setCell(game.board, 3, 0, [{ type: 'tetromino', player: 'a' }]);
		addPiece(game, boardManager, 'a-king', 'KING', 'a', 3, 0);
		boardManager.setCell(game.board, 4, 20, [{ type: 'tetromino', player: 'b' }]);
		addPiece(game, boardManager, 'b-king', 'KING', 'b', 4, 20);
		for (let x = 0; x < 8; x++) {
			// a's land up to z=9, b's from z=11 (7-cell rows, so only the
			// border row is a full line), and the border row z=10 built
			// by both.
			if (x < 7) boardManager.setCell(game.board, x, 9, [{ type: 'tetromino', player: 'a' }]);
			boardManager.setCell(game.board, x, 10, [{ type: 'tetromino', player: x < 4 ? 'a' : 'b' }]);
			if (x > 0) boardManager.setCell(game.board, x, 11, [{ type: 'tetromino', player: 'b' }]);
		}
		addPiece(game, boardManager, 'a-rook', 'ROOK', 'a', 2, 10);
		addPiece(game, boardManager, 'b-rook', 'ROOK', 'b', 6, 10);

		const { rows, settleOutcomes } = boardManager.checkAndClearLines(game);
		expect(rows).toEqual([10]);
		// Neither side's land closes the gap (each is already on its own
		// king's side of the row), so z=10 is open water ...
		for (let x = 0; x < 8; x++) expect(boardManager.getCell(game.board, x, 10)).toBeNull();
		// ... and each rook drops back onto its own side, towards its king.
		expect(settleOutcomes.find(o => o.pieceId === 'a-rook')).toMatchObject({ outcome: 'landed', x: 2, z: 9 });
		expect(settleOutcomes.find(o => o.pieceId === 'b-rook')).toMatchObject({ outcome: 'landed', x: 6, z: 11 });
	});

	test('a piece whose only ground is AWAY from its king still falls (a clear still drowns a stranded raider)', () => {
		const game = {
			id: 'raider-world',
			board: boardManager.createEmptyBoard(),
			players: { a: { id: 'a' }, b: { id: 'b' } },
			homeZones: {},
			chessPieces: [],
		};
		boardManager.setCell(game.board, 3, 0, [{ type: 'tetromino', player: 'a' }]);
		addPiece(game, boardManager, 'a-king', 'KING', 'a', 3, 0);
		boardManager.setCell(game.board, 4, 30, [{ type: 'tetromino', player: 'b' }]);
		addPiece(game, boardManager, 'b-king', 'KING', 'b', 4, 30);
		// b's land: rows z=20 (about to clear) and z=21..22 beyond it, on
		// b's side. a's raider stands on z=20, the sea between it and home.
		for (let x = 0; x < 8; x++) {
			boardManager.setCell(game.board, x, 20, [{ type: 'tetromino', player: 'b' }]);
			if (x < 7) {
				boardManager.setCell(game.board, x, 21, [{ type: 'tetromino', player: 'b' }]);
				boardManager.setCell(game.board, x, 22, [{ type: 'tetromino', player: 'b' }]);
			}
		}
		addPiece(game, boardManager, 'a-knight', 'KNIGHT', 'a', 5, 20);

		const { rows, settleOutcomes } = boardManager.checkAndClearLines(game);
		expect(rows).toEqual([20]);
		expect(settleOutcomes).toEqual([expect.objectContaining({ pieceId: 'a-knight', outcome: 'fell' })]);
		expect(pieceById(game, 'a-knight')).toBeUndefined();
	});

	test('the flutter never lands on, or knocks off, another piece', () => {
		const game = {
			id: 'crowded-world',
			board: boardManager.createEmptyBoard(),
			players: { a: { id: 'a' } },
			homeZones: {},
			chessPieces: [],
		};
		boardManager.setCell(game.board, 4, 0, [{ type: 'tetromino', player: 'a' }]);
		addPiece(game, boardManager, 'a-king', 'KING', 'a', 4, 0);
		for (let x = 0; x < 8; x++) boardManager.setCell(game.board, x, 5, [{ type: 'tetromino', player: 'a' }]);
		// Every ground square within two of (4,5) on the king's side is
		// taken by a piece.
		for (let x = 2; x <= 6; x++) {
			for (const z of [3, 4]) {
				boardManager.setCell(game.board, x, z, [{ type: 'tetromino', player: 'a' }]);
				addPiece(game, boardManager, `a-pawn-${x}-${z}`, 'PAWN', 'a', x, z);
			}
		}
		addPiece(game, boardManager, 'a-bishop', 'BISHOP', 'a', 4, 5);

		const { settleOutcomes } = boardManager.checkAndClearLines(game);
		expect(settleOutcomes).toEqual([expect.objectContaining({ pieceId: 'a-bishop', outcome: 'fell' })]);
		for (let x = 2; x <= 6; x++) {
			for (const z of [3, 4]) {
				expect(pieceById(game, `a-pawn-${x}-${z}`).position).toEqual({ x, z });
				expect(chessIdsAt(boardManager, game, x, z)).toEqual([`a-pawn-${x}-${z}`]);
			}
		}
	});

	test('pieces landing in place settle first, so a flutter never takes a square another piece then lands on', () => {
		const game = {
			id: 'order-world',
			board: boardManager.createEmptyBoard(),
			players: { a: { id: 'a' } },
			homeZones: {},
			chessPieces: [],
		};
		boardManager.setCell(game.board, 10, 0, [{ type: 'tetromino', player: 'a' }]);
		addPiece(game, boardManager, 'a-king', 'KING', 'a', 10, 0);
		for (let x = 0; x < 8; x++) boardManager.setCell(game.board, x, 10, [{ type: 'tetromino', player: 'a' }]);
		// Ground beyond (4,10) slides in under the rook; nothing beyond
		// (3,10), and the bishop's only ground towards the king is that
		// same square (4,10).
		boardManager.setCell(game.board, 4, 11, [{ type: 'tetromino', player: 'a' }]);
		addPiece(game, boardManager, 'a-bishop', 'BISHOP', 'a', 3, 10);
		addPiece(game, boardManager, 'a-rook', 'ROOK', 'a', 4, 10);

		const { settleOutcomes } = boardManager.checkAndClearLines(game);
		const rook = settleOutcomes.find(o => o.pieceId === 'a-rook');
		expect(rook).toMatchObject({ outcome: 'landed', x: 4, z: 10 });
		expect(rook.bumpedPieceId).toBeUndefined();
		expect(rook.hopped).toBeUndefined();
		expect(settleOutcomes.find(o => o.pieceId === 'a-bishop')).toMatchObject({ outcome: 'fell' });
		// Outcomes keep the order the pieces were lifted in.
		expect(settleOutcomes.map(o => o.pieceId)).toEqual(['a-bishop', 'a-rook']);
		expect(chessIdsAt(boardManager, game, 4, 10)).toEqual(['a-rook']);
	});
});
