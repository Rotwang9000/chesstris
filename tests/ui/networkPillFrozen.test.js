/**
 * @jest-environment jsdom
 *
 * Frozen for a server restart (js/ice/): the ice banner is the only
 * notice; the network pill must not add "Network: error" beside it.
 */

jest.mock('../../public/js/enhanced-gameCore.js', () => ({}));
jest.mock('../../public/js/scene', () => ({}));
jest.mock('../../public/js/auth/auth0Client.js', () => ({}));
jest.mock('../../public/js/auth/loginDialog.js', () => ({}));
jest.mock('../../public/js/auth/kingdomKey.js', () => ({}));
jest.mock('../../public/js/battle/battleMode.js', () => ({}));
jest.mock('../../public/js/offline/offlineMode.js', () => ({ isOffline: () => false }));
jest.mock('../../public/js/edition.js', () => ({ isViking: () => false }));
jest.mock('../../public/js/offline/appShell.js', () => ({}));
jest.mock('../../public/js/utils/networkManager.js', () => ({ getSocket: () => null }));

describe('network pill while the realm is frozen', () => {
	afterEach(() => { document.body.innerHTML = ''; });

	test('no error/disconnected pill under the ice; it shows again once thawed', () => {
		const { updateNetworkStatus } = require('../../public/js/createLoadingIndicator.js');
		const gameState = require('../../public/js/utils/gameState.js').default;
		document.body.innerHTML = '<div id="network-status" style="display:none"></div>';
		const pill = document.getElementById('network-status');
		gameState.frozen = true;
		try {
			updateNetworkStatus('error');
			expect(pill.style.display).toBe('none');
			updateNetworkStatus('disconnected');
			expect(pill.style.display).toBe('none');
			// Back in the hold after the restart: still under the ice.
			updateNetworkStatus('connected');
			expect(pill.style.display).toBe('none');
			gameState.frozen = false;
			updateNetworkStatus('disconnected');
			expect(pill.style.display).toBe('block');
			expect(pill.textContent).toBe('Network: Disconnected');
		} finally {
			gameState.frozen = false;
		}
	});
});
