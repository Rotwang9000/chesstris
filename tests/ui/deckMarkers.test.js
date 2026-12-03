/**
 * @jest-environment jsdom
 *
 * The longship's second square, marked while a piece is selected
 * (2026-11-26: a knight jumping off from it looked like it broke the
 * knight's move).
 */

import * as THREE from 'three';
import { deckSquaresOf, addDeckMarkers, resetDeckTip, DECK_TIP } from '../../public/js/deckMarkers.js';

afterEach(() => resetDeckTip());

const moves = [
	{ x: 5, z: 5 },
	{ x: 6, z: 7, viaDeck: { x: 4, z: 6 } },
	{ x: 2, z: 7, viaDeck: { x: 4, z: 6 } },
	{ x: 9, z: 9, ship: 'embark', viaDeck: { x: 8, z: 8 } },
];
const opts = toast => ({ THREE, toast, toWorld: sq => ({ x: sq.x * 10, z: sq.z * 10 }), deckY: () => 0.9 });

test('each deck square the moves go through, once', () => {
	expect(deckSquaresOf(moves)).toEqual([{ x: 4, z: 6 }, { x: 8, z: 8 }]);
	expect(deckSquaresOf([{ x: 1, z: 1 }])).toEqual([]);
	expect(deckSquaresOf(null)).toEqual([]);
});

test('a gold outline on each, at deck height, that never takes a tap', () => {
	const group = new THREE.Group();
	addDeckMarkers(group, moves, opts(jest.fn()));
	expect(group.children).toHaveLength(2);
	const [m] = group.children;
	expect(m.name).toBe('deckSquareMarker');
	expect(m.position.toArray()).toEqual([40, 0.9, 60]);
	expect(m.material.depthTest).toBe(false);
	const hits = [];
	m.raycast(new THREE.Raycaster(), hits);
	expect(hits).toHaveLength(0);
});

test('the tip comes once a session, and only when a square is marked', () => {
	const toast = jest.fn();
	addDeckMarkers(new THREE.Group(), [{ x: 1, z: 1 }], opts(toast));
	expect(toast).not.toHaveBeenCalled();
	addDeckMarkers(new THREE.Group(), moves, opts(toast));
	addDeckMarkers(new THREE.Group(), moves, opts(toast));
	expect(toast).toHaveBeenCalledTimes(1);
	expect(toast.mock.calls[0][0]).toBe(DECK_TIP);
});
