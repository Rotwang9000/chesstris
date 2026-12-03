/**
 * Fixes from the 2026-12-03 review of the fair-play rules
 * (server/world/captureShield.js):
 *   • the return shelter is offered once per coming online, from the
 *     saved disconnect time (it could be renewed forever by re-sending
 *     join_game or opening a second tab);
 *   • striking ends your own shelter even when the victim's record is
 *     gone;
 *   • a pending reply doesn't stop a piece from attacking a square
 *     (checks must not lift);
 *   • shelter and replies owed survive a restart.
 */

const World = require('../../server/world/World');
const Sessions = require('../../server/world/Sessions');
const { buildSnapshot } = require('../../server/persistence');
const shield = require('../../server/world/captureShield');
const moveValidation = require('../../server/game/chess/moveValidation');

describe('the return shelter, once per coming online', () => {
	afterEach(() => Sessions.clearAll());

	test('first socket: offered once; a repeat or a second tab: not again', () => {
		Sessions.bind({ id: 's1' }, 'p1');
		expect(Sessions.takeCameOnline('p1')).toBe(true);
		expect(Sessions.takeCameOnline('p1')).toBe(false);
		Sessions.bind({ id: 's2' }, 'p1');
		expect(Sessions.takeCameOnline('p1')).toBe(false);
	});

	test('gone offline and back: offered again', () => {
		Sessions.bind({ id: 's1' }, 'p1');
		Sessions.takeCameOnline('p1');
		Sessions.unbind('s1');
		Sessions.bind({ id: 's3' }, 'p1');
		expect(Sessions.takeCameOnline('p1')).toBe(true);
	});

	test('an offline player leaves nothing behind', () => {
		Sessions.bind({ id: 's1' }, 'p1');
		Sessions.unbind('s1');
		expect(Sessions.takeCameOnline('p1')).toBe(false);
	});

	test('away long enough, from the saved disconnect time', () => {
		const now = 10_000_000;
		expect(shield.awayLongEnough({ lastDisconnectAt: now - shield.SHIELD.RETURN_AWAY_MIN_MS }, now)).toBe(true);
		expect(shield.awayLongEnough({ lastDisconnectAt: now - 30_000 }, now)).toBe(false);
		// never seen to leave (or no record): no
		expect(shield.awayLongEnough({}, now)).toBe(false);
		expect(shield.awayLongEnough(null, now)).toBe(false);
	});
});

describe('striking ends your shelter', () => {
	test('even when the victim has no world record', () => {
		const w = { players: { me: { id: 'me', shelteredUntil: 5000 } } };
		shield.noteCapture(w, 'me', 'ghost', 1000);
		expect(w.players.me.shelteredUntil).toBe(0);
	});

	test('struck() on its own (a check)', () => {
		const w = { players: { me: { id: 'me', shelteredUntil: 5000 } } };
		shield.struck(w, 'me', 1000);
		expect(w.players.me.shelteredUntil).toBe(0);
		shield.struck(w, 'nobody', 1000); // no record: no throw
	});
});

describe('an attack is an attack, whatever the capture rules of the moment', () => {
	function setup() {
		const knight = { id: 'n', player: 'A', type: 'KNIGHT', position: { x: 0, z: 0 } };
		const king = { id: 'k', player: 'B', type: 'KING', position: { x: 1, z: 2 } };
		const cells = {
			'0,0': [{ type: 'tetromino', player: 'A' }, { type: 'chess', player: 'A', pieceId: 'n' }],
			'1,2': [{ type: 'tetromino', player: 'B' }, { type: 'chess', player: 'B', pieceId: 'k' }],
		};
		const game = {
			board: { cells },
			chessPieces: [knight, king],
			players: { A: { id: 'A' }, B: { id: 'B', answerDue: { A: Date.now() }, lastChessMoveAt: 0 } },
		};
		const ctx = {
			boardManager: { getCell: (_b, x, z) => cells[`${x},${z}`] || null },
			buildPieceLocator: g => (x, z) => g.chessPieces.find(p => p.position.x === x && p.position.z === z) || null,
		};
		return { ctx, game, knight };
	}

	test('the capture waits for the reply; the attack on the king stands', () => {
		const { ctx, game, knight } = setup();
		expect(moveValidation.isValidChessMove(ctx, game, knight, 1, 2)).toBe(false);
		expect(moveValidation.isValidChessMove(ctx, game, knight, 1, 2, { threatOnly: true })).toBe(true);
	});
});

describe('shelter and replies owed survive a restart', () => {
	test('round-trip', () => {
		World.resetWorld();
		const p = World.upsertPlayer('alice', { name: 'Alice' });
		p.shelteredUntil = 123456;
		p.answerDue = { raider: 120000 };
		const snapshot = JSON.parse(JSON.stringify(buildSnapshot()));
		World.resetWorld();
		World.restoreWorldFromSnapshot(snapshot.world);
		const back = World.getPlayer('alice');
		expect(back.shelteredUntil).toBe(123456);
		expect(back.answerDue).toEqual({ raider: 120000 });
	});
});
