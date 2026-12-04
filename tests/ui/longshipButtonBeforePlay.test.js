/**
 * @jest-environment jsdom
 *
 * No Longship button before there is a kingdom (2026-12-04 client hunt):
 * on the welcome screen it read "No longship" above the modal and, on a
 * phone held sideways, sat on top of PLAY NOW, swallowing the tap.
 */

import { hasKingdom } from '../../public/js/longships/shipControls.js';

const king = (player) => ({ id: `${player}-K`, type: 'KING', player, position: { x: 0, z: 0 } });

test('a visitor with no king on the board has no kingdom', () => {
	expect(hasKingdom({ localPlayerId: 'me', worldShips: true, chessPieces: [] })).toBe(false);
	expect(hasKingdom({ localPlayerId: 'me', worldShips: true, chessPieces: [king('bot')] })).toBe(false);
	expect(hasKingdom({ worldShips: true, chessPieces: [king('bot')] })).toBe(false);
});

test('once their king is on the board, they do', () => {
	expect(hasKingdom({ localPlayerId: 'me', chessPieces: [king('bot'), king('me')] })).toBe(true);
	expect(hasKingdom({ currentPlayer: 'seat-2', chessPieces: [{ ...king('seat-2'), type: 'king' }] })).toBe(true);
});
