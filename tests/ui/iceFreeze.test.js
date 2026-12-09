/**
 * @jest-environment jsdom
 *
 * The realm turned to ice while the server restarts (js/ice/): the
 * page's freeze → thaw state machine, the scene's ice (colours put back
 * exactly), the frost overlay, and the hooks around it (urgent
 * reconnect, the toast gate, held countdowns).
 */

import * as THREE from 'three';
import {
	createIceController, FALLBACK_MS, VERSION_WAIT_MS, STATE_WAIT_MS, THAW_MS, QUIET_AFTER_THAW_MS, REICE_MS,
	RESUME_SLACK_MS,
} from '../../public/js/ice/iceFreeze.js';
import { createIceScene } from '../../public/js/ice/iceScene.js';
import { createIceOverlay, ICE_BANNER_TEXT, iceCountdownText, iceBannerTop } from '../../public/js/ice/iceOverlay.js';
import { onIceThaw, emitIceThaw } from '../../public/js/ice/iceEvents.js';
import { reloadForNewBuild } from '../../public/js/ice/index.js';
import {
	CONNECTION_LOST_TEXT, RECONNECTED_TEXT, createDeferredBackToast, BACK_TOAST_WAIT_MS,
} from '../../public/js/utils/reconnectRecovery.js';
import { showToastMessage, setToastFilter } from '../../public/js/showToastMessage.js';
import NetworkManager, { URGENT_RECONNECT_MS } from '../../public/js/utils/NetworkManagerClass.js';
import { startShelterClock, holdShelterClock, tickShelterClock, endShelterClock } from '../../public/js/shelterNotice.js';

function rig(overrides = {}) {
	const gameState = { currentTetromino: { lastFallTime: 1 } };
	const overlay = { show: jest.fn(), melt: jest.fn(), remove: jest.fn(), setCountdown: jest.fn() };
	const iceScene = { freeze: jest.fn(), setAmount: jest.fn(), restore: jest.fn() };
	const network = { connected: true, isConnected() { return this.connected; }, setUrgentReconnect: jest.fn() };
	const toast = jest.fn();
	const reloadForNewBuild = jest.fn(() => false);
	const keyTarget = new EventTarget();
	const ctl = createIceController({
		gameState, overlay, iceScene, network, toast, reloadForNewBuild, keyTarget,
		getScene: () => 'scene', raf: null, ...overrides,
	});
	return { ctl, gameState, overlay, iceScene, network, toast, reloadForNewBuild, keyTarget };
}

/** Freeze, lose the socket, get it back. */
function restart(r) {
	r.ctl.freeze({ reason: 'restart' });
	r.network.connected = false;
	r.ctl.noteDisconnect();
	r.network.connected = true;
	r.ctl.noteConnect();
}

beforeEach(() => {
	jest.useFakeTimers();
	jest.spyOn(console, 'log').mockImplementation(() => {});
	jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
	jest.useRealTimers();
	jest.restoreAllMocks();
	setToastFilter(null);
	document.body.innerHTML = '';
});

describe('freeze', () => {
	test('turns the page to ice: flag, overlay, scene, urgent reconnect', () => {
		const r = rig();
		expect(r.ctl.freeze({ reason: 'restart' })).toBe(true);
		expect(r.ctl.state()).toBe('frozen');
		expect(r.gameState.frozen).toBe(true);
		expect(r.overlay.show).toHaveBeenCalledTimes(1);
		expect(r.iceScene.freeze).toHaveBeenCalledWith('scene');
		expect(r.network.setUrgentReconnect).toHaveBeenCalledWith(true);
	});

	test('meshes arriving while frozen are iced too', () => {
		const r = rig();
		r.ctl.freeze();
		jest.advanceTimersByTime(REICE_MS * 2);
		expect(r.iceScene.freeze).toHaveBeenCalledTimes(3);
	});

	test('offline mode is never frozen', () => {
		const r = rig({ isOffline: () => true });
		expect(r.ctl.freeze()).toBe(false);
		expect(r.ctl.state()).toBe('live');
		expect(r.gameState.frozen).toBeUndefined();
		expect(r.overlay.show).not.toHaveBeenCalled();
	});

	test('keys are held back while frozen, not after', () => {
		const r = rig();
		const seen = jest.fn();
		r.keyTarget.addEventListener('keydown', seen);
		r.ctl.freeze();
		r.keyTarget.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true }));
		expect(seen).not.toHaveBeenCalled();
		restart(r);
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		r.keyTarget.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
		expect(seen).toHaveBeenCalledTimes(1);
	});

	test('the disconnect is expected: noteDisconnect says so', () => {
		const r = rig();
		expect(r.ctl.noteDisconnect()).toBe(false);       // live: a real outage
		r.ctl.freeze();
		expect(r.ctl.noteDisconnect()).toBe(true);
	});
});

describe('thaw', () => {
	test('back on the same build with a snapshot: cracks, melts, restores, carries on', () => {
		const r = rig();
		const thawed = jest.fn();
		r.ctl.onThaw(thawed);
		r.ctl.freeze({ reason: 'restart' });
		r.network.connected = false;
		r.ctl.noteDisconnect();
		jest.advanceTimersByTime(4000);                      // (the server is away)
		r.network.connected = true;
		r.ctl.noteConnect();
		expect(r.ctl.state()).toBe('frozen');                // connected, but not yet synced
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		expect(r.ctl.state()).toBe('thawing');
		expect(r.gameState.frozen).toBe(false);
		expect(r.overlay.melt).toHaveBeenCalledWith(THAW_MS);
		expect(r.network.setUrgentReconnect).toHaveBeenLastCalledWith(false);
		expect(thawed).toHaveBeenCalledWith(expect.any(Number), expect.any(Object));
		expect(thawed.mock.calls[0][0]).toBeGreaterThanOrEqual(4000);
		// (no word from the server on its gap: clocks move by the time frozen)
		expect(thawed.mock.calls[0][1].clockShiftMs).toBe(thawed.mock.calls[0][0]);
		expect(r.gameState.currentTetromino.lastFallTime).toBeGreaterThan(1);
		jest.advanceTimersByTime(THAW_MS);
		expect(r.ctl.state()).toBe('live');
		expect(r.iceScene.restore).toHaveBeenCalledTimes(1);
		expect(r.overlay.remove).toHaveBeenCalled();
		expect(r.toast).not.toHaveBeenCalled();
	});

	test("held clocks move by the server's own gap when it says it", () => {
		const r = rig();
		const thawed = jest.fn();
		r.ctl.onThaw(thawed);
		r.ctl.freeze({ reason: 'restart' });
		r.network.connected = false;
		r.ctl.noteDisconnect();
		jest.advanceTimersByTime(9000);
		r.network.connected = true;
		r.ctl.noteConnect();
		expect(r.ctl.noteServerThaw({ gapMs: 6500 })).toBe(true);
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		const [frozenFor, info] = thawed.mock.calls[0];
		expect(frozenFor).toBeGreaterThanOrEqual(9000);
		expect(info).toEqual({ frozenForMs: frozenFor, clockShiftMs: 6500 });
	});

	test('a world the server let simply resume (over the cap) moves nothing', () => {
		const r = rig();
		const thawed = jest.fn();
		r.ctl.onThaw(thawed);
		restart(r);
		r.ctl.noteServerThaw({ gapMs: 0 });
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		expect(thawed.mock.calls[0][1].clockShiftMs).toBe(0);
	});

	test('a server_thaw while live is ignored, and never leaks into the next freeze', () => {
		const r = rig();
		const thawed = jest.fn();
		r.ctl.onThaw(thawed);
		expect(r.ctl.noteServerThaw({ gapMs: 1234 })).toBe(false);
		restart(r);
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		expect(thawed.mock.calls[0][1].clockShiftMs).toBe(thawed.mock.calls[0][0]);
	});

	test('a snapshot before the socket came back does not thaw', () => {
		const r = rig();
		r.ctl.freeze();
		r.ctl.noteServerState();
		r.ctl.noteServerVersion('v1', 'v1');
		expect(r.ctl.state()).toBe('frozen');
	});

	test('no version from the server: thaws after waiting for it, then for a snapshot', () => {
		const r = rig();
		restart(r);
		jest.advanceTimersByTime(VERSION_WAIT_MS);
		expect(r.ctl.state()).toBe('frozen');
		jest.advanceTimersByTime(STATE_WAIT_MS);
		expect(r.ctl.state()).toBe('thawing');
	});

	test('a new build reloads the page, still frozen', () => {
		const r = rig({ reloadForNewBuild: jest.fn(() => true) });
		restart(r);
		expect(r.ctl.noteServerVersion('v2', 'v1')).toBe(true);
		expect(r.ctl.state()).toBe('frozen');
		r.ctl.noteServerState();
		expect(r.ctl.state()).toBe('frozen');
	});

	test('a new build it cannot reload into thaws and lets the banner speak', () => {
		const r = rig();
		restart(r);
		expect(r.ctl.noteServerVersion('v2', 'v1')).toBe(false);
		r.ctl.noteServerState();
		expect(r.ctl.state()).toBe('thawing');
	});

	test('not frozen: the version check is none of the ice\'s business', () => {
		const r = rig();
		expect(r.ctl.noteServerVersion('v2', 'v1')).toBe(false);
		expect(r.reloadForNewBuild).not.toHaveBeenCalled();
	});
});

// The user (2026-12-09): "have it lasting a bit longer so we know
// everything has caught up and people can react to it.. maybe 5s?" The
// server holds play a few seconds after it is back and says how long.
describe('the hold after the restart (a countdown, then the thaw)', () => {
	/** Back on the same build, synced, and told of a `ms` hold. */
	function backInHold(r, ms = 5000) {
		restart(r);
		r.ctl.noteServerThaw({ gapMs: 12000, resumeInMs: ms });
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
	}

	test('synced, but frozen until server_resume, counting down', () => {
		const r = rig();
		const thawed = jest.fn();
		r.ctl.onThaw(thawed);
		backInHold(r);
		expect(r.ctl.state()).toBe('frozen');
		expect(r.ctl.isHolding()).toBe(true);
		expect(r.overlay.setCountdown).toHaveBeenLastCalledWith(5);
		jest.advanceTimersByTime(1000);
		expect(r.overlay.setCountdown).toHaveBeenLastCalledWith(4);
		jest.advanceTimersByTime(2100);
		expect(r.overlay.setCountdown).toHaveBeenLastCalledWith(2);
		jest.advanceTimersByTime(1900);
		expect(r.overlay.setCountdown).toHaveBeenLastCalledWith(0);
		expect(r.ctl.state()).toBe('frozen');            // the server has not said yet
		expect(r.ctl.noteServerResume()).toBe(true);
		expect(r.ctl.state()).toBe('thawing');
		expect(r.gameState.frozen).toBe(false);
		// Held clocks move by the server's whole shift (downtime + hold).
		expect(thawed.mock.calls[0][1].clockShiftMs).toBe(12000);
		jest.advanceTimersByTime(THAW_MS);
		expect(r.ctl.state()).toBe('live');
	});

	test('keys stay held through the hold', () => {
		const r = rig();
		backInHold(r);
		const e = new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true });
		r.keyTarget.dispatchEvent(e);
		expect(e.defaultPrevented).toBe(true);
	});

	test('the resume lost on the way: thaws a little after the hold should have ended', () => {
		const r = rig();
		backInHold(r, 5000);
		jest.advanceTimersByTime(5000 + RESUME_SLACK_MS - 1);
		expect(r.ctl.state()).toBe('frozen');
		jest.advanceTimersByTime(1);
		expect(r.ctl.state()).toBe('thawing');
	});

	test('a page that loads during the hold (server_freeze with the time left) thaws on the resume', () => {
		const r = rig();
		r.ctl.freeze({ reason: 'thawing', resumeInMs: 3000 });
		r.ctl.noteServerThaw({ gapMs: 9000, resumeInMs: 3000 });
		expect(r.overlay.setCountdown).toHaveBeenLastCalledWith(3);
		// (it never saw a disconnect: the resume itself says it is back)
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerResume();
		expect(r.ctl.state()).toBe('frozen');            // waiting for its board…
		r.ctl.noteServerState();
		expect(r.ctl.state()).toBe('thawing');
	});

	test('…and if the resume never reaches it, the slack timer thaws it while connected', () => {
		const r = rig();
		r.ctl.freeze({ reason: 'thawing', resumeInMs: 2000 });
		jest.advanceTimersByTime(2000 + RESUME_SLACK_MS + VERSION_WAIT_MS + STATE_WAIT_MS);
		expect(r.ctl.state()).not.toBe('frozen');
	});

	test('gone again during the hold: the countdown stops until the server says afresh', () => {
		const r = rig();
		backInHold(r);
		r.network.connected = false;
		r.ctl.noteDisconnect();
		expect(r.ctl.isHolding()).toBe(false);
		expect(r.overlay.setCountdown).toHaveBeenLastCalledWith(null);
		jest.advanceTimersByTime(5000 + RESUME_SLACK_MS + 100);
		expect(r.ctl.state()).toBe('frozen');
	});

	test('a plain freeze during the hold (another restart) ends the countdown', () => {
		const r = rig();
		backInHold(r);
		r.ctl.freeze({ reason: 'restart' });
		expect(r.ctl.isHolding()).toBe(false);
		expect(r.ctl.state()).toBe('frozen');
	});

	test('an older server (no resumeInMs) thaws as soon as synced, as before', () => {
		const r = rig();
		restart(r);
		r.ctl.noteServerThaw({ gapMs: 6000 });
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		expect(r.ctl.state()).toBe('thawing');
		expect(r.overlay.setCountdown).not.toHaveBeenCalled();
	});

	test('server_resume while live is ignored', () => {
		const r = rig();
		expect(r.ctl.noteServerResume()).toBe(false);
		expect(r.ctl.state()).toBe('live');
	});

	test('the banner text', () => {
		expect(iceCountdownText(3)).toBe('❄ Thawing in 3…');
		expect(iceCountdownText(0.2)).toBe('❄ Thawing in 1…');
		expect(iceCountdownText(0)).toBe('❄ Thawing…');
		expect(iceCountdownText(null)).toBe(ICE_BANNER_TEXT);
		const overlay = createIceOverlay(document);
		overlay.show();
		overlay.setCountdown(4);
		expect(document.getElementById('ice-banner').textContent).toBe('❄ Thawing in 4…');
		overlay.setCountdown(null);
		expect(document.getElementById('ice-banner').textContent).toBe(ICE_BANNER_TEXT);
	});
});

describe('not back in time', () => {
	test('after FALLBACK_MS the ice lifts and "Connection lost" is said once', () => {
		const r = rig();
		r.ctl.freeze();
		r.network.connected = false;
		r.ctl.noteDisconnect();
		r.gameState.connectionLost = true;                  // (set quietly at the drop)
		jest.advanceTimersByTime(FALLBACK_MS - 1);
		expect(r.ctl.state()).toBe('frozen');
		jest.advanceTimersByTime(1);
		expect(r.gameState.frozen).toBe(false);
		jest.advanceTimersByTime(THAW_MS);
		expect(r.ctl.state()).toBe('live');
		expect(r.toast).toHaveBeenCalledTimes(1);
		expect(r.toast).toHaveBeenCalledWith(CONNECTION_LOST_TEXT, expect.anything());
		expect(r.gameState.connectionLost).toBe(true);
		expect(r.ctl.allowToast(RECONNECTED_TEXT)).toBe(true);   // the reconnect may say so
	});
});

describe('notices', () => {
	test('while iced no toast shows; just after the thaw only the reconnect chatter stays quiet', () => {
		const r = rig();
		r.ctl.freeze();
		expect(r.ctl.allowToast(CONNECTION_LOST_TEXT)).toBe(false);
		expect(r.ctl.allowToast('Make your chess move!')).toBe(false);
		restart(r);
		r.ctl.noteServerVersion('', '');
		r.ctl.noteServerState();
		expect(r.ctl.allowToast('anything')).toBe(false);          // melting
		jest.advanceTimersByTime(THAW_MS);
		expect(r.ctl.allowToast(RECONNECTED_TEXT)).toBe(false);
		expect(r.ctl.allowToast(CONNECTION_LOST_TEXT)).toBe(false);
		expect(r.ctl.allowToast('Make your chess move!')).toBe(true);
		jest.advanceTimersByTime(QUIET_AFTER_THAW_MS);
		expect(r.ctl.allowToast(RECONNECTED_TEXT)).toBe(true);
	});

	test('the toast gate drops a toast before it reaches the page', () => {
		setToastFilter(() => false);
		showToastMessage(CONNECTION_LOST_TEXT, 4000);
		jest.advanceTimersByTime(100);
		expect(document.body.textContent).not.toContain(CONNECTION_LOST_TEXT);
		setToastFilter(null);
	});
});

describe('animation clock', () => {
	test('held while frozen; the frozen stretch is skipped after', () => {
		let perf = 1000;
		const r = rig({ perfNow: () => perf });
		expect(r.ctl.animTime(1000)).toBe(1000);
		r.ctl.freeze();
		perf = 6000;
		expect(r.ctl.animTime(6000)).toBe(1000);
		restart(r);
		r.ctl.noteServerVersion('v', 'v');
		r.ctl.noteServerState();
		expect(r.ctl.animTime(6000)).toBe(1000);
		expect(r.ctl.animTime(6500)).toBe(1500);
	});
});

describe('scene ice', () => {
	function scene() {
		const s = new THREE.Scene();
		const cell = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x884422, emissive: 0x110000, roughness: 0.9 }));
		const water = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshLambertMaterial({ color: 0x1b64b0 }));
		water.name = 'tetches-water';
		const shared = new THREE.MeshBasicMaterial({ color: 0x00ff00 });
		const a = new THREE.Mesh(new THREE.BoxGeometry(), shared);
		const b = new THREE.Mesh(new THREE.BoxGeometry(), [shared, new THREE.MeshPhongMaterial({ color: 0x0000ff })]);
		s.add(cell, water, a, b);
		return { s, cell, water, shared };
	}

	test('tints toward ice (the sea whiter still) and restores every value exactly', () => {
		const { s, cell, water, shared } = scene();
		const before = {
			cell: cell.material.color.getHex(), emissive: cell.material.emissive.getHex(), rough: cell.material.roughness,
			water: water.material.color.getHex(), shared: shared.color.getHex(),
		};
		const ice = createIceScene(THREE);
		expect(ice.freeze(s)).toBe(4);                        // shared material counted once
		expect(cell.material.color.getHex()).not.toBe(before.cell);
		expect(cell.material.color.b).toBeGreaterThan(new THREE.Color(before.cell).b);
		expect(cell.material.roughness).toBeLessThan(before.rough);
		const waterHsl = water.material.color.getHSL({});
		expect(waterHsl.l).toBeGreaterThan(new THREE.Color(before.water).getHSL({}).l);
		ice.setAmount(0.5);
		ice.setAmount(1);
		ice.restore();
		expect(cell.material.color.getHex()).toBe(before.cell);
		expect(cell.material.emissive.getHex()).toBe(before.emissive);
		expect(cell.material.roughness).toBe(before.rough);
		expect(water.material.color.getHex()).toBe(before.water);
		expect(shared.color.getHex()).toBe(before.shared);
		expect(ice.size()).toBe(0);                           // nothing kept: no leak
	});

	test('a colour someone else set while frozen is kept on thaw', () => {
		const { s, cell } = scene();
		const ice = createIceScene(THREE);
		ice.freeze(s);
		cell.material.color.setHex(0xff00ff);                // a board update recoloured it
		ice.setAmount(0.4);
		ice.restore();
		expect(cell.material.color.getHex()).toBe(0xff00ff);
	});

	test('a mesh added while frozen is iced by the next pass, and restored', () => {
		const { s } = scene();
		const ice = createIceScene(THREE);
		ice.freeze(s);
		const late = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0x336633 }));
		s.add(late);
		expect(ice.freeze(s)).toBe(1);
		expect(late.material.color.getHex()).not.toBe(0x336633);
		ice.restore();
		expect(late.material.color.getHex()).toBe(0x336633);
	});

	test('materials marked noIce are left alone', () => {
		const s = new THREE.Scene();
		const m = new THREE.MeshBasicMaterial({ color: 0x123456 });
		m.userData.noIce = true;
		s.add(new THREE.Mesh(new THREE.BoxGeometry(), m));
		createIceScene(THREE).freeze(s);
		expect(m.color.getHex()).toBe(0x123456);
	});
});

describe('frost overlay', () => {
	test('shows the frost and the one banner, swallows clicks, melts away', () => {
		const overlay = createIceOverlay(document);
		overlay.show();
		const frost = document.getElementById('ice-frost');
		const banner = document.getElementById('ice-banner');
		expect(frost).not.toBeNull();
		expect(banner.textContent).toBe(ICE_BANNER_TEXT);
		expect(ICE_BANNER_TEXT).toBe('❄ The realm is frozen for a moment — back shortly');
		const below = jest.fn();
		document.body.addEventListener('click', below);
		frost.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
		expect(below).not.toHaveBeenCalled();
		overlay.melt(THAW_MS);
		expect(frost.classList.contains('ice-thawing')).toBe(true);
		expect(frost.querySelector('.ice-cracks')).not.toBeNull();
		jest.advanceTimersByTime(THAW_MS);
		expect(document.getElementById('ice-frost')).toBeNull();
		expect(document.getElementById('ice-banner')).toBeNull();
	});

	test('showing twice leaves one overlay', () => {
		const overlay = createIceOverlay(document);
		overlay.show();
		overlay.show();
		expect(document.querySelectorAll('#ice-frost')).toHaveLength(1);
	});
});

describe('held countdowns', () => {
	test('the shelter clock holds while frozen and ends that much later', () => {
		const state = { frozen: false };
		startShelterClock(60_000, { now: 0, getState: () => state });
		state.frozen = true;
		expect(tickShelterClock(59_000)).toBe(true);          // would have ended at 60 s
		state.frozen = false;
		holdShelterClock(30_000);
		expect(tickShelterClock(80_000)).toBe(true);
		expect(tickShelterClock(90_001)).toBe(false);
		endShelterClock();
	});

	test('thaw notices reach subscribers with the time frozen', () => {
		const fn = jest.fn();
		const off = onIceThaw(fn);
		emitIceThaw(4200);
		off();
		emitIceThaw(1);
		expect(fn).toHaveBeenCalledTimes(1);
		expect(fn).toHaveBeenCalledWith(4200);
	});
});

describe('urgent reconnect', () => {
	test('while the server restarts, a reconnect round comes every second', () => {
		const nm = new NetworkManager();
		nm.state.hasAutoInitialized = true;
		nm.ensureConnected = jest.fn(() => Promise.resolve(false));
		nm.scheduleReconnect();                              // a long backoff round waiting
		nm.scheduleReconnect = NetworkManager.prototype.scheduleReconnect.bind(nm);
		nm.setUrgentReconnect(true);
		jest.advanceTimersByTime(URGENT_RECONNECT_MS);
		expect(nm.ensureConnected).toHaveBeenCalledTimes(1);
		nm.setUrgentReconnect(false);
	});
});

describe('reload into a new build', () => {
	function env({ battle = null, entered = false } = {}) {
		const store = new Map();
		const win = {
			sessionStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) },
			localStorage: { getItem: () => 'Asa' },
			location: { href: 'https://tetches.com/?gameId=x', replace: jest.fn(), reload: jest.fn() },
			gameCore: { isWorldEntered: () => entered },
		};
		return { win, store, gameState: { activeBattle: battle } };
	}

	test('a battle reloads straight back into it', () => {
		const e = env({ battle: { id: 'b', code: 'ABC123' } });
		expect(reloadForNewBuild('v2', { window: e.win, gameState: e.gameState })).toBe(true);
		expect(e.win.location.replace).toHaveBeenCalledWith('https://tetches.com/?battle=ABC123');
	});

	test('a world player reloads into the world, past the welcome screen', () => {
		const e = env({ entered: true });
		expect(reloadForNewBuild('v2', { window: e.win, gameState: e.gameState, getGameId: () => 'global_game' })).toBe(true);
		expect(e.win.location.reload).toHaveBeenCalled();
		expect(JSON.parse(e.store.get('tetches_mode_switch_state'))).toMatchObject({ gameId: 'global_game', playerName: 'Asa' });
	});

	test('once per build: never a reload loop', () => {
		const e = env();
		expect(reloadForNewBuild('v2', { window: e.win, gameState: e.gameState })).toBe(true);
		expect(reloadForNewBuild('v2', { window: e.win, gameState: e.gameState })).toBe(false);
		expect(e.win.location.reload).toHaveBeenCalledTimes(1);
	});
});

describe('real browser timers', () => {
	// A browser's window.setTimeout / requestAnimationFrame throw "Illegal
	// invocation" when called as a method of another object; the first
	// build kept them in a `timers` object and stayed frozen in Chrome.
	test('the default timers and raf are called as plain functions', () => {
		const strict = (impl) => function strictTimer(...args) {
			if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
			return impl(...args);
		};
		const real = {
			setTimeout: global.setTimeout,
			setInterval: global.setInterval,
			clearTimeout: global.clearTimeout,
			clearInterval: global.clearInterval,
		};
		for (const k of Object.keys(real)) global[k] = strict(real[k]);
		global.requestAnimationFrame = strict(() => 1);
		try {
			const r = rig({ raf: undefined });
			const thawed = jest.fn();
			r.ctl.onThaw(thawed);
			expect(() => restart(r)).not.toThrow();
			expect(() => r.ctl.noteServerVersion('v1', 'v1')).not.toThrow();
			expect(() => r.ctl.noteServerState()).not.toThrow();
			expect(r.ctl.state()).toBe('thawing');
			expect(thawed).toHaveBeenCalled();
			jest.advanceTimersByTime(THAW_MS);
			expect(r.ctl.state()).toBe('live');
		} finally {
			for (const k of Object.keys(real)) global[k] = real[k];
			delete global.requestAnimationFrame;
		}
	});

	test('keys are held even if the overlay cannot be shown', () => {
		const r = rig({ overlay: { show() { throw new Error('no document'); }, melt: jest.fn(), remove: jest.fn() } });
		r.ctl.freeze({ reason: 'restart' });
		const e = new Event('keydown', { cancelable: true });
		e.key = 'ArrowLeft';
		r.keyTarget.dispatchEvent(e);
		expect(e.defaultPrevented).toBe(true);
	});
});

describe('a count heard late', () => {
	// (review 2026-12-09: correcting by the server's clock could end the
	// count up to 3 s before the server resumed)
	test("the count never ends before the server's own relative time", () => {
		const r = rig();
		restart(r);
		// Whatever the server's epoch says, the page counts its 5 s.
		r.ctl.noteServerThaw({ gapMs: 9000, resumeInMs: 5000, resumeAt: Date.now() + 2000 });
		expect(r.overlay.setCountdown).toHaveBeenLastCalledWith(5);
		jest.advanceTimersByTime(4100);
		expect(r.overlay.setCountdown).toHaveBeenLastCalledWith(1);
		expect(r.ctl.isHolding()).toBe(true);
	});
});

// Review 2026-12-09 of the hold.
describe('the hold: integrated review fixes', () => {
	test('reloading into a new build: no resume, version or board wait thaws the old build', () => {
		const r = rig({ reloadForNewBuild: jest.fn(() => true) });
		restart(r);
		r.ctl.noteServerThaw({ gapMs: 9000, resumeInMs: 3000 });
		expect(r.ctl.noteServerVersion('v2', 'v1')).toBe(true);
		r.ctl.noteServerState();
		jest.advanceTimersByTime(3000);
		r.ctl.noteServerResume();
		jest.advanceTimersByTime(VERSION_WAIT_MS + STATE_WAIT_MS + 100);
		expect(r.ctl.state()).toBe('frozen');
		// (a reload that never happens: the fallback still lifts it)
		jest.advanceTimersByTime(FALLBACK_MS);
		expect(r.ctl.state()).not.toBe('frozen');
	});

	test('the hold with 0 ms left (the resume on its way) is still the hold, not a new restart', () => {
		const r = rig();
		restart(r);
		r.ctl.noteServerThaw({ gapMs: 9000, resumeInMs: 2000 });
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		jest.advanceTimersByTime(2000);
		// A late server_freeze from the hold: resumeAt set, nothing left.
		r.ctl.freeze({ reason: 'thawing', resumeAt: 1_800_000_000_000, resumeInMs: 0 });
		r.ctl.noteServerResume();
		expect(r.ctl.state()).toBe('thawing');            // at once: nothing it knew was dropped
	});

	test('the countdown writes its banner only when the words change', () => {
		const overlay = createIceOverlay(document);
		overlay.show();
		const banner = document.getElementById('ice-banner');
		const writes = [];
		new MutationObserver(m => writes.push(...m)).observe(banner, { childList: true, characterData: true, subtree: true });
		overlay.setCountdown(4);
		overlay.setCountdown(4);
		overlay.setCountdown(3.6);   // (rounded by the caller: same words)
		return Promise.resolve().then(() => {
			const before = writes.length;
			overlay.setCountdown(4);
			return Promise.resolve().then(() => {
				expect(writes.length).toBe(before);
				expect(banner.textContent).toBe('❄ Thawing in 4…');
			});
		});
	});
});

describe('the hold: review fixes', () => {
	test('a page that loads during the hold: the board it got then counts, so it thaws on the resume', () => {
		const r = rig();
		r.ctl.freeze({ reason: 'thawing', resumeInMs: 3000 });
		r.ctl.noteServerThaw({ gapMs: 9000, resumeInMs: 3000 });
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();                          // its board, during the hold
		expect(r.ctl.state()).toBe('frozen');
		r.ctl.noteServerResume();
		expect(r.ctl.state()).toBe('thawing');            // at once, not STATE_WAIT_MS later
	});

	test('a board before any hold or reconnect still does not count', () => {
		const r = rig();
		r.ctl.freeze({ reason: 'restart' });
		r.ctl.noteServerState();
		r.ctl.noteServerResume();                         // (a stray resume)
		r.ctl.noteServerVersion('v1', 'v1');
		expect(r.ctl.state()).toBe('frozen');
		jest.advanceTimersByTime(STATE_WAIT_MS - 10);
		expect(r.ctl.state()).toBe('frozen');
	});

	test('the fallback never lifts the ice mid-hold, however long the restart took', () => {
		const r = rig();
		r.ctl.freeze({ reason: 'restart' });
		r.network.connected = false;
		r.ctl.noteDisconnect();
		jest.advanceTimersByTime(FALLBACK_MS - 2000);      // a slow restart
		r.network.connected = true;
		r.ctl.noteConnect();
		r.ctl.noteServerThaw({ gapMs: 50000, resumeInMs: 5000 });
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		jest.advanceTimersByTime(4900);                   // past the freeze's 45 s
		expect(r.ctl.state()).toBe('frozen');
		expect(r.ctl.isHolding()).toBe(true);
		r.ctl.noteServerResume();
		expect(r.ctl.state()).toBe('thawing');
		expect(r.toast).not.toHaveBeenCalled();
	});

	test('a long hold (the playtest override) is not cut short by the fallback either', () => {
		const r = rig();
		restart(r);
		r.ctl.noteServerThaw({ gapMs: 70000, resumeInMs: 60000 });
		r.ctl.noteServerVersion('v1', 'v1');
		r.ctl.noteServerState();
		jest.advanceTimersByTime(59000);
		expect(r.ctl.state()).toBe('frozen');
		r.ctl.noteServerResume();
		expect(r.ctl.state()).toBe('thawing');
	});

	test('…but the server gone again mid-hold: the full fallback is back', () => {
		const r = rig();
		restart(r);
		r.ctl.noteServerThaw({ gapMs: 9000, resumeInMs: 5000 });
		r.network.connected = false;
		r.ctl.noteDisconnect();
		jest.advanceTimersByTime(FALLBACK_MS - 100);
		expect(r.ctl.state()).toBe('frozen');
		jest.advanceTimersByTime(200);
		expect(r.ctl.state()).not.toBe('frozen');
	});

	test('a restart during the hold: what the old server said no longer thaws the page', () => {
		const r = rig();
		restart(r);
		r.ctl.noteServerThaw({ gapMs: 9000, resumeInMs: 5000 });
		r.ctl.noteServerState();
		// (its version timer is still pending)
		r.ctl.freeze({ reason: 'restart' });               // going down again
		expect(r.ctl.isHolding()).toBe(false);
		r.ctl.noteServerState();
		jest.advanceTimersByTime(VERSION_WAIT_MS + STATE_WAIT_MS + 5000 + 2000);
		expect(r.ctl.state()).toBe('frozen');
		// …and the fallback is the full one again, from the new freeze.
		jest.advanceTimersByTime(FALLBACK_MS);
		expect(r.ctl.state()).not.toBe('frozen');
	});

	test('the shelter clock started during the hold moves only by its own frozen part', () => {
		jest.setSystemTime(1_000_000);
		startShelterClock(60_000, { getState: () => ({ frozen: false }) });
		// Frozen 3 s of its life; the server shifted its clocks by 12 s.
		holdShelterClock(12_000, 1_000_000 + 3000);
		jest.setSystemTime(1_000_000 + 3000);
		expect(tickShelterClock(1_000_000 + 3000 + 59_999)).toBe(true);
		expect(tickShelterClock(1_000_000 + 3000 + 60_001)).toBe(false);
		endShelterClock();
	});
});

describe('"Reconnected!" waits for the server\'s greeting', () => {
	test('shown when player_id comes (and the page is not iced then)', () => {
		const shown = [];
		let iced = false;
		const t = createDeferredBackToast({ show: (m) => { if (!iced) shown.push(m); } });
		t.defer(RECONNECTED_TEXT, 2000);
		expect(shown).toEqual([]);
		t.flush();
		expect(shown).toEqual([RECONNECTED_TEXT]);
		// A server in its hold: server_freeze comes before player_id.
		t.defer(RECONNECTED_TEXT, 2000);
		iced = true;
		t.flush();
		expect(shown).toEqual([RECONNECTED_TEXT]);
	});

	test('no greeting (an old server): said after a short wait, once', () => {
		const show = jest.fn();
		const t = createDeferredBackToast({ show });
		t.defer(RECONNECTED_TEXT, 2000);
		jest.advanceTimersByTime(BACK_TOAST_WAIT_MS);
		expect(show).toHaveBeenCalledTimes(1);
		t.flush();
		expect(show).toHaveBeenCalledTimes(1);
	});

	test('the connection going again before the greeting: never said', () => {
		const show = jest.fn();
		const t = createDeferredBackToast({ show });
		t.defer(RECONNECTED_TEXT, 2000);
		t.cancel();
		jest.advanceTimersByTime(BACK_TOAST_WAIT_MS * 2);
		t.flush();
		expect(show).not.toHaveBeenCalled();
	});
});

describe('the banner keeps clear of the sea readout', () => {
	test('16% down, or just under the sea readout when that reaches lower', () => {
		Object.defineProperty(window, 'innerHeight', { configurable: true, value: 640 });
		expect(iceBannerTop(document)).toBe(Math.round(640 * 0.16));
		const hud = document.createElement('div');
		hud.id = 'tetches-sea-hud';
		hud.getBoundingClientRect = () => ({ top: 124, bottom: 160, height: 36, left: 0, right: 200 });
		document.body.appendChild(hud);
		expect(iceBannerTop(document)).toBe(170);
		const overlay = createIceOverlay(document);
		overlay.show();
		expect(document.getElementById('ice-banner').style.top).toBe('170px');
		hud.getBoundingClientRect = () => ({ top: 300, bottom: 336, height: 36, left: 0, right: 200 });
		overlay.setCountdown(3);
		expect(document.getElementById('ice-banner').style.top).toBe('346px');
	});

	test('the side HUD only where it reaches into the banner\'s column (a phone), never past half the screen', () => {
		Object.defineProperty(window, 'innerHeight', { configurable: true, value: 640 });
		Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
		const add = (id, rect) => {
			const el = document.createElement('div');
			el.id = id;
			el.getBoundingClientRect = () => ({ height: rect.bottom - rect.top, ...rect });
			document.body.appendChild(el);
			return el;
		};
		add('tetches-sea-hud', { top: 102, bottom: 144, left: 40, right: 218 });
		const ship = add('longship-button', { top: 172, bottom: 214, left: 214, right: 352 });
		const column = { left: 94, right: 266 };
		expect(iceBannerTop(document, column)).toBe(224);
		// Off to the side of the banner (a wide screen): ignored.
		expect(iceBannerTop(document, { left: 40, right: 200 })).toBe(154);
		// Reaching past half the screen: not chased down.
		ship.getBoundingClientRect = () => ({ top: 200, bottom: 400, height: 200, left: 214, right: 352 });
		expect(iceBannerTop(document, column)).toBe(154);
	});
});
