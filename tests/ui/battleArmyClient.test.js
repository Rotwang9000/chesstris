/**
 * @jest-environment jsdom
 *
 * The client's army numbers (public/js/battle/armyClient.js) mirror the
 * server's (server/battle/army.js): what the picker and the lobby say is
 * what the arena deals.
 */

import {
	ARMY_PIECES, DEFAULT_ARMY_BY_MODE, piecesForMode, battlePieces, piecesLabel,
} from '../../public/js/battle/armyClient.js';

const server = require('../../server/battle/army');

test('pieces per army match the server layouts', () => {
	expect(Object.keys(ARMY_PIECES).sort()).toEqual(Object.keys(server.LAYOUTS).sort());
	for (const army of Object.keys(server.LAYOUTS)) expect(ARMY_PIECES[army]).toBe(server.armySize(army));
});

test('each mode\'s default army matches the server', () => {
	expect(DEFAULT_ARMY_BY_MODE).toEqual(server.DEFAULT_ARMY_BY_MODE);
	expect(piecesForMode('quick')).toBe(10);
	expect(piecesForMode('tide')).toBe(16);
	expect(piecesForMode('classic')).toBe(16);
	for (const mode of ['quick', 'tide', 'classic']) {
		expect(piecesForMode(mode)).toBe(server.armySize(server.defaultArmyForMode(mode)));
	}
});

test('a battle\'s pieces: its published size, else its army, else the full army', () => {
	expect(battlePieces({ armySize: 10, army: 'full' })).toBe(10);
	expect(battlePieces({ army: 'half' })).toBe(8);
	expect(battlePieces({ mode: 'quick' })).toBe(16);
	expect(battlePieces(null)).toBe(16);
	expect(piecesLabel(10)).toBe('10 pieces');
});
