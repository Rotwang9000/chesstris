/**
 * @jest-environment jsdom
 *
 * A first-time visitor gets the sidebar footer (Change Name, Pause,
 * auto-pause, Exit Game) once they have a player id (2026-12-04 client
 * hunt). The bar is built at page load, before a new visitor has a name
 * or id, and was never rebuilt: their whole first session had no Pause
 * or Exit, and auto-pause never started.
 */

jest.mock('../../public/js/utils/networkManager.js', () => ({
	on: jest.fn(), emit: jest.fn(), getPlayerId: jest.fn(() => null), isConnected: jest.fn(() => false),
}));

import { createUnifiedPlayerBar, updateUnifiedPlayerBar } from '../../public/js/unifiedPlayerBar.js';

beforeEach(() => {
	document.body.innerHTML = '';
	localStorage.clear();
});

test('no footer before a player exists; it appears on the first update with an id', () => {
	createUnifiedPlayerBar({ players: {} });
	expect(document.getElementById('pause-player-btn')).toBeNull();

	updateUnifiedPlayerBar({ localPlayerId: 'p-new', players: { 'p-new': { name: 'Newcomer' } } });
	expect(document.getElementById('pause-player-btn')).not.toBeNull();
	expect(document.getElementById('exit-game-sidebar-btn')).not.toBeNull();
	expect(document.getElementById('change-player-name')).not.toBeNull();

	updateUnifiedPlayerBar({ localPlayerId: 'p-new', players: { 'p-new': { name: 'Newcomer' } } });
	expect(document.querySelectorAll('#unified-player-footer')).toHaveLength(1);
});

test('a returning player (name remembered) has the footer from the start', () => {
	localStorage.setItem('playerName', 'Returner');
	createUnifiedPlayerBar({ players: {} });
	expect(document.getElementById('pause-player-btn')).not.toBeNull();
	expect(document.querySelectorAll('#unified-player-footer')).toHaveLength(1);
});
