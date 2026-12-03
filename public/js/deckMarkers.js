/**
 * The longship's second square, marked while a piece is selected.
 *
 * A hull lies over two squares, its own and the open water its prow
 * points at, and pieces step on and off from either (shipRules rule 8).
 * The model reads as one boat, so a knight jumping off from the far
 * square looked like it broke the knight's move (reported 2026-11-26).
 * When any offered move goes through that square (`move.viaDeck`, from
 * longships/shipEnv addDeckMoves), a gold square outline marks it at
 * deck height, and the first time in a session a short tip says why.
 */

import { showToastMessage } from './showToastMessage.js';

export const DECK_TIP = 'A longship covers two squares, and pieces step on or off from either. The gold outline marks the second one.';

let tipShown = false;
let parts = null;

/** The distinct deck squares the offered moves go through. */
export function deckSquaresOf(moves) {
	const out = [];
	const seen = new Set();
	for (const m of Array.isArray(moves) ? moves : []) {
		const d = m && m.viaDeck;
		if (!d || !Number.isFinite(Number(d.x)) || !Number.isFinite(Number(d.z))) continue;
		const key = `${d.x},${d.z}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ x: Number(d.x), z: Number(d.z) });
	}
	return out;
}

function sharedParts(THREE) {
	if (parts) return parts;
	parts = {
		// four segments, turned 45°: a square outline
		geo: new THREE.RingGeometry(0.5, 0.62, 4, 1),
		mat: new THREE.MeshBasicMaterial({
			color: 0xffd76a, transparent: true, opacity: 0.95,
			side: THREE.DoubleSide, depthTest: false, depthWrite: false,
		}),
	};
	return parts;
}

/**
 * Add a marker to `group` for each deck square `moves` go through.
 * `toWorld({x,z})` gives the square's world {x,z}; `deckY(x, z)` the
 * deck height there. Returns the squares marked.
 */
export function addDeckMarkers(group, moves, { THREE, toWorld, deckY, toast = showToastMessage } = {}) {
	if (!group || !THREE || typeof toWorld !== 'function') return [];
	const squares = deckSquaresOf(moves);
	if (squares.length === 0) return squares;
	const p = sharedParts(THREE);
	for (const sq of squares) {
		const w = toWorld(sq);
		if (!w) continue;
		const marker = new THREE.Mesh(p.geo, p.mat);
		marker.name = 'deckSquareMarker';
		marker.renderOrder = 998;
		marker.rotation.x = -Math.PI / 2;
		marker.rotation.z = Math.PI / 4;
		const y = typeof deckY === 'function' ? Number(deckY(sq.x, sq.z)) : NaN;
		marker.position.set(w.x, Number.isFinite(y) ? y : 0.46, w.z);
		marker.userData = { deckSquare: true, x: sq.x, z: sq.z };
		// (taps pass through: it marks a square, it isn't a target)
		marker.raycast = () => {};
		group.add(marker);
	}
	if (!tipShown) {
		tipShown = true;
		try { toast(DECK_TIP, { duration: 5000 }); } catch (_e) { /* best-effort */ }
	}
	return squares;
}

/** Tests: show the tip again. */
export function resetDeckTip() {
	tipShown = false;
}
