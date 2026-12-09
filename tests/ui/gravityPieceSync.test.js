/**
 * @jest-environment jsdom
 *
 * Line-clear gravity carries pieces along with their cells ("the knight
 * ended up floating when some cells moved after a row clear", playtest
 * 2026-12-09). The piece meshes go with the very update that moves the
 * cells — wings or not — and a piece that took off for a line the server
 * then did not clear (the board changed during the flash) comes straight
 * back down instead of hovering on its wings until the watchdog.
 */

import * as THREE from 'three';
import { setTHREE } from '../../public/js/gameContext.js';
import { updateChessPieces } from '../../public/js/updateChessPieces.js';
import { outcomesWithUnclaimedLanded } from '../../public/js/wingAnimations.js';

beforeAll(() => {
	setTHREE(THREE);
	global.requestAnimationFrame = () => 0;
});

describe('wing outcomes', () => {
	test('a piece lifted for a line the server then did not clear comes back down', () => {
		const out = outcomesWithUnclaimedLanded(
			[{ pieceId: 'a', outcome: 'fell' }],
			['a', 'b'],
		);
		expect(out).toEqual([
			{ pieceId: 'a', outcome: 'fell' },
			{ pieceId: 'b', outcome: 'landed' },
		]);
	});

	test('no lifted list: the server outcomes as they are', () => {
		expect(outcomesWithUnclaimedLanded([{ pieceId: 'a', outcome: 'landed' }], undefined))
			.toEqual([{ pieceId: 'a', outcome: 'landed' }]);
		expect(outcomesWithUnclaimedLanded(undefined, [])).toEqual([]);
	});

	test('ids compare as strings; each lifted piece lands once', () => {
		expect(outcomesWithUnclaimedLanded([{ pieceId: '7', outcome: 'landed' }], [7, 8, 8]))
			.toEqual([{ pieceId: '7', outcome: 'landed' }, { pieceId: '8', outcome: 'landed' }]);
	});
});

describe('a piece carried by gravity is drawn on its new square at once', () => {
	let now;
	beforeEach(() => {
		now = 1_000_000;
		jest.spyOn(Date, 'now').mockImplementation(() => now);
		jest.spyOn(console, 'log').mockImplementation(() => {});
		jest.spyOn(console, 'warn').mockImplementation(() => {});
	});
	afterEach(() => jest.restoreAllMocks());

	function setup() {
		const group = new THREE.Group();
		const camera = new THREE.PerspectiveCamera();
		const gameState = {
			localPlayerId: 'p1',
			board: { cells: {} },
			chessPieces: [{ id: 'k1', type: 'KNIGHT', player: 'p1', position: { x: 4, z: 6 } }],
		};
		updateChessPieces(group, camera, { ...gameState, _forceUpdate: true });
		const mesh = group.children.find(c => c.userData?.id === 'k1');
		return { group, camera, gameState, mesh };
	}

	test('on its cell, one row toward its king', () => {
		const { group, camera, gameState, mesh } = setup();
		const { x: startX, z: startZ } = mesh.position;
		gameState.chessPieces = [{ ...gameState.chessPieces[0], position: { x: 4, z: 5 } }];
		now += 300;
		updateChessPieces(group, camera, gameState);
		expect(mesh.position.x).toBe(startX);
		expect(mesh.position.z).toBe(startZ - 1);
		expect(mesh.position.y).toBe(0.5);
	});

	test('even while it is up on its wings over the clear', () => {
		const { group, camera, gameState, mesh } = setup();
		const startZ = mesh.position.z;
		mesh.userData.airborne = true;
		gameState.chessPieces = [{ ...gameState.chessPieces[0], position: { x: 4, z: 5 } }];
		now += 300;
		updateChessPieces(group, camera, { ...gameState, _forceUpdate: true });
		expect(mesh.position.z).toBe(startZ - 1);
	});
});
