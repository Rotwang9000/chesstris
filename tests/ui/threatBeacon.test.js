/**
 * @jest-environment jsdom
 *
 * The war banner over the enemy piece that just took one of yours
 * (2026-11-26: a raiding knight couldn't be found among the player's
 * own pieces to take it back). It was a red column until 2026-12-09,
 * when it was seen drawn under the cells and the sea.
 */

import * as THREE from 'three';
import { setTHREE } from '../../public/js/gameContext.js';
import {
	markThreat, updateThreatBeacons, activeThreats, clearThreats, THREAT_MS,
	aboardMessage, bannerGrowth, BANNER_W, BANNER_H,
} from '../../public/js/threatBeacon.js';

beforeAll(() => setTHREE(THREE));
afterEach(() => clearThreats());

function groupWith(...ids) {
	const group = new THREE.Group();
	for (const id of ids) {
		const piece = new THREE.Group();
		piece.userData = { id, type: 'chessPiece' };
		piece.scale.set(0.5, 0.5, 0.5);
		group.add(piece);
	}
	return group;
}

afterEach(() => { delete document.documentElement.dataset.edition; });

test('the marked piece flies a banner, drawn over everything, at its own size', () => {
	const group = groupWith('k1', 'p2');
	markThreat('k1', 0);
	updateThreatBeacons(group, 10, { camera: null });
	const beacon = group.children[0].getObjectByName('threat-beacon');
	expect(beacon).toBeTruthy();
	expect(beacon.scale.x).toBeCloseTo(2);
	const banner = beacon.getObjectByName('threat-banner');
	expect(banner.isSprite).toBe(true);
	expect(banner.scale.x).toBeCloseTo(BANNER_W);
	expect(banner.scale.y).toBeCloseTo(BANNER_H);
	beacon.traverse(o => { if (o.material) expect(o.material.depthTest).toBe(false); });
	expect(group.children[1].getObjectByName('threat-beacon')).toBeUndefined();
});

// Seen 2026-12-09: a solid red column, hidden wherever the sea lay behind it.
test('it is never drawn under the cells or the sea', () => {
	const group = groupWith('k1');
	markThreat('k1', 0);
	updateThreatBeacons(group, 10, { camera: null });
	const beacon = group.children[0].getObjectByName('threat-beacon');
	// three ranks a group's contents by the group's renderOrder first:
	// above the battle sea's groups (901-903).
	expect(beacon.isGroup).toBe(true);
	expect(beacon.renderOrder).toBeGreaterThan(903);
	// Nothing in it is a Mesh: updateChessPieces turns every Mesh under a
	// piece opaque (transparent = false, opacity = 1, casting shadows),
	// which put the old column in the opaque pass, under the see-through sea.
	beacon.traverse(o => { expect(o.isMesh).toBeFalsy(); });
	const banner = beacon.getObjectByName('threat-banner');
	expect(banner.material.transparent).toBe(true);
	expect(banner.material.depthWrite).toBe(false);
});

test('it flies above the top of the piece, not through it', () => {
	const group = new THREE.Group();
	const piece = new THREE.Group();
	piece.userData = { id: 'q1', type: 'chessPiece' };
	const body = new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.2, 0.5), new THREE.MeshBasicMaterial());
	body.position.y = 0.6;                          // 0 → 1.2 above the origin
	piece.add(body);
	group.add(piece);
	markThreat('q1', 0);
	updateThreatBeacons(group, 0, { camera: null });
	const beacon = piece.getObjectByName('threat-beacon');
	expect(beacon.position.y).toBeGreaterThan(1.2);
	expect(beacon.position.y).toBeLessThan(1.6);
});

test('it grows with the camera\'s distance, within bounds, and makes no objects once hoisted', () => {
	expect(bannerGrowth(5)).toBe(1);
	expect(bannerGrowth(32)).toBeCloseTo(2);
	expect(bannerGrowth(5000)).toBeLessThanOrEqual(2.5);
	const group = groupWith('k1');
	const camera = new THREE.PerspectiveCamera();
	camera.position.set(0, 0, 32);
	markThreat('k1', 0);
	updateThreatBeacons(group, 10, { camera });
	const beacon = group.children[0].getObjectByName('threat-beacon');
	const banner = beacon.getObjectByName('threat-banner');
	expect(banner.scale.y).toBeCloseTo(BANNER_H * 2);
	// Later frames move what's there: the same banner, the same material.
	const material = banner.material;
	updateThreatBeacons(group, 500, { camera });
	updateThreatBeacons(group, 900, { camera });
	expect(group.children[0].getObjectByName('threat-beacon')).toBe(beacon);
	expect(beacon.children).toHaveLength(1);
	expect(banner.material).toBe(material);
});

test('every banner shares one material; clearing takes them down and frees it', () => {
	const group = groupWith('k1', 'p2');
	markThreat('k1', 0);
	markThreat('p2', 0);
	updateThreatBeacons(group, 10, { camera: null });
	const a = group.children[0].getObjectByName('threat-banner');
	const b = group.children[1].getObjectByName('threat-banner');
	expect(a.material).toBe(b.material);
	const dispose = jest.spyOn(a.material, 'dispose');
	clearThreats();
	expect(dispose).toHaveBeenCalled();
	expect(group.children[0].getObjectByName('threat-beacon')).toBeUndefined();
	expect(group.children[1].getObjectByName('threat-beacon')).toBeUndefined();
});

test('a piece that leaves the board takes its banner with it', () => {
	const group = groupWith('k1');
	const piece = group.children[0];
	markThreat('k1', 0);
	updateThreatBeacons(group, 10, { camera: null });
	expect(piece.getObjectByName('threat-beacon')).toBeTruthy();
	group.remove(piece);
	updateThreatBeacons(group, 20, { camera: null });
	expect(piece.getObjectByName('threat-beacon')).toBeUndefined();
});

test('the aboard message names the banner the page flies', () => {
	expect(aboardMessage('KNIGHT', 'raven')).toMatch(/knight .* look for the raven banner/);
	expect(aboardMessage('ROOK', 'swords')).toMatch(/rook .* look for the red pennant/);
	document.documentElement.dataset.edition = 'viking';
	expect(aboardMessage('PAWN')).toMatch(/raven banner/);
});

test('it never takes a tap meant for the piece', () => {
	const group = groupWith('k1');
	markThreat('k1', 0);
	updateThreatBeacons(group, 10);
	const hits = [];
	group.children[0].getObjectByName('threat-beacon').traverse(o => o.raycast(new THREE.Raycaster(), hits));
	expect(hits).toHaveLength(0);
});

test('it goes when the mark runs out; a new capture renews it', () => {
	const group = groupWith('k1');
	markThreat('k1', 0);
	updateThreatBeacons(group, 10);
	markThreat('k1', 20000);
	updateThreatBeacons(group, THREAT_MS + 1);
	expect(group.children[0].getObjectByName('threat-beacon')).toBeTruthy();
	updateThreatBeacons(group, 20000 + THREAT_MS + 1);
	expect(group.children[0].getObjectByName('threat-beacon')).toBeUndefined();
	expect(activeThreats(20000 + THREAT_MS + 1)).toEqual([]);
});

// The board as the server sent it: n1 stands at `at`; ships on two squares.
function boardWith(at) {
	return {
		chessPieces: [{ id: 'n1', type: 'KNIGHT', position: { ...at } }],
		board: { cells: {
			'5,5': [{ type: 'ship', shipId: 'ship-1' }, { type: 'chess', pieceId: 'n1' }],
			'9,9': [{ type: 'ship', shipId: 'ship-2' }],
			'5,7': [{ type: 'home' }],
		} },
	};
}

test('when the piece that took yours steps back aboard, you are told once per boarding', () => {
	const group = groupWith('n1');
	const piece = group.children[0];
	piece.userData.pieceType = 'KNIGHT';
	const toast = jest.fn();
	const gs = boardWith({ x: 5, z: 7 });
	const step = (x, z, t) => { gs.chessPieces[0].position = { x, z }; updateThreatBeacons(group, t, { toast, gameState: gs }); };
	markThreat('n1', 0);
	step(5, 7, 10);
	expect(toast).not.toHaveBeenCalled();
	step(5, 5, 20);
	step(5, 5, 30);
	expect(toast).toHaveBeenCalledTimes(1);
	expect(toast.mock.calls[0][0]).toMatch(/knight has stepped back aboard its longship/);
	// ashore and back aboard the same ship: not told twice; a different ship: told
	step(5, 7, 40);
	step(5, 5, 50);
	expect(toast).toHaveBeenCalledTimes(1);
	step(9, 9, 60);
	expect(toast).toHaveBeenCalledTimes(2);
});

test('a raider that has just landed is not said to be aboard, whatever its mesh still says', () => {
	// The renderer's onShip outlives a landing (live raid, 2026-12-03).
	const group = groupWith('n1');
	const piece = group.children[0];
	piece.userData.pieceType = 'KNIGHT';
	piece.userData.onShip = 'ship-1';
	const toast = jest.fn();
	const gs = boardWith({ x: 5, z: 7 });
	markThreat('n1', 0);
	updateThreatBeacons(group, 10, { toast, gameState: gs });
	expect(toast).not.toHaveBeenCalled();
	// ...and when it really goes back aboard that same ship, it is told.
	gs.chessPieces[0].position = { x: 5, z: 5 };
	updateThreatBeacons(group, 20, { toast, gameState: gs });
	expect(toast).toHaveBeenCalledTimes(1);
});
