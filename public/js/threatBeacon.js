/**
 * A red beacon over the enemy piece that just took one of yours.
 *
 * Reported 2026-11-26: a raiding knight took a player's pieces one after
 * another, and at times they couldn't see where it stood among their own
 * pieces to take it back. The piece that captured yours now carries a
 * red column of light and a pulsing ring, drawn through everything
 * (no depth test), until THREAT_MS after its last capture of yours, or
 * until it is gone.
 *
 * A world raider often captures from its longship and steps straight
 * back aboard, so the square it took is empty a moment later and the
 * piece is a small figure on a deck offshore. The beacon rides along,
 * and the first time a marked piece goes aboard the viewer is told
 * where it went (it can still be taken there).
 *
 * markThreat(pieceId) on a capture of the viewer's piece;
 * updateThreatBeacons(group, now) once a frame (gameLoop).
 */

import { getTHREE, getGameState } from './gameContext.js';
import { showToastMessage } from './showToastMessage.js';

export const THREAT_MS = 30000;

/** pieceId → expiry (ms). */
const threats = new Map();
/** Pieces currently wearing a beacon (so an idle frame can skip the walk). */
const wearing = new Set();
/** Marked pieces already announced as gone aboard (pieceId → shipId). */
const announcedAboard = new Map();
let parts = null;

/** The enemy piece `pieceId` just took one of the viewer's: mark it. */
export function markThreat(pieceId, now = Date.now()) {
	if (pieceId == null) return;
	threats.set(String(pieceId), now + THREAT_MS);
}

/** Pieces still marked (exported for tests). */
export function activeThreats(now = Date.now()) {
	const out = [];
	for (const [id, until] of threats) {
		if (until > now) out.push(id);
		else threats.delete(id);
	}
	return out;
}

export function clearThreats() {
	threats.clear();
	announcedAboard.clear();
	wearing.clear();
}

/** What the viewer is told when the piece that took theirs goes aboard. */
export function aboardMessage(pieceType) {
	const name = String(pieceType || '').toLowerCase() || 'piece';
	return `Their ${name} has stepped back aboard its longship: look for the red beacon. You can still take it there.`;
}

/**
 * The ship `pieceId` stands aboard, read from the board the server sent
 * (a passenger's position is its ship's square), or null when ashore.
 * Not from the mesh: the renderer's `userData.onShip` outlives a landing
 * (seen 2026-12-03: a knight that had just raided ashore still carried
 * it, so "stepped back aboard" was said at the capture, and the real
 * return aboard, to the same ship, was never announced).
 */
function shipUnder(pieceId, gameState) {
	const pieces = gameState && gameState.chessPieces;
	const cells = gameState && gameState.board && gameState.board.cells;
	if (!Array.isArray(pieces) || !cells) return null;
	const record = pieces.find(p => p && String(p.id) === String(pieceId));
	const pos = record && record.position;
	if (!pos) return null;
	const cell = cells[`${pos.x},${pos.z}`];
	const items = Array.isArray(cell) ? cell : (cell ? [cell] : []);
	const ship = items.find(i => i && typeof i === 'object' && i.type === 'ship');
	return ship ? String(ship.shipId || `${pos.x},${pos.z}`) : null;
}

function noteAboard(piece, id, toast, gameState) {
	const shipId = shipUnder(id, gameState);
	if (!shipId) return;
	if (announcedAboard.get(id) === shipId) return;
	announcedAboard.set(id, shipId);
	try { toast(aboardMessage(piece.userData.pieceType), { duration: 4500, variant: 'alert' }); }
	catch (_e) { /* best-effort */ }
}

function sharedParts(THREE) {
	if (parts) return parts;
	const beamMat = new THREE.MeshBasicMaterial({
		color: 0xff3020, transparent: true, opacity: 0.35, depthTest: false, depthWrite: false,
	});
	const ringMat = new THREE.MeshBasicMaterial({
		color: 0xff3020, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
	});
	parts = {
		beamGeo: new THREE.CylinderGeometry(0.12, 0.22, 7, 10, 1, true),
		ringGeo: new THREE.RingGeometry(0.42, 0.56, 32),
		beamMat,
		ringMat,
	};
	return parts;
}

function buildBeacon(THREE) {
	const p = sharedParts(THREE);
	const beacon = new THREE.Group();
	beacon.name = 'threat-beacon';
	const beam = new THREE.Mesh(p.beamGeo, p.beamMat);
	beam.position.y = 3.6;
	beam.renderOrder = 1000;
	const ring = new THREE.Mesh(p.ringGeo, p.ringMat);
	ring.rotation.x = -Math.PI / 2;
	ring.position.y = 0.05;
	ring.renderOrder = 1000;
	ring.name = 'threat-ring';
	beacon.add(beam);
	beacon.add(ring);
	// (raycasts pass through it: it must not steal a tap on the piece)
	beacon.traverse(o => { o.raycast = () => {}; });
	return beacon;
}

/**
 * Once a frame: give each marked piece in `group` its beacon, pulse the
 * rings, and take beacons off pieces no longer marked.
 */
export function updateThreatBeacons(group, now = Date.now(), { toast = showToastMessage, gameState = getGameState() } = {}) {
	if (!group || !Array.isArray(group.children)) return;
	const live = new Set(activeThreats(now));
	// Nothing marked and nothing wearing a beacon: nothing to do this frame.
	if (live.size === 0 && wearing.size === 0) return;
	const THREE = getTHREE();
	if (!THREE) return;
	const pulse = 1 + 0.18 * Math.sin(now / 180);
	const seen = new Set();
	for (const piece of group.children) {
		const id = piece?.userData?.id;
		if (id == null) continue;
		seen.add(String(id));
		// (the beacon is a direct child: no deep search)
		let beacon = Array.isArray(piece.children)
			? piece.children.find(c => c && c.name === 'threat-beacon') || null
			: null;
		if (live.has(String(id))) {
			if (!beacon) {
				beacon = buildBeacon(THREE);
				piece.add(beacon);
			}
			wearing.add(String(id));
			// (undo the piece's own scale: the beacon keeps its size)
			const sc = piece.scale || { x: 1, y: 1, z: 1 };
			beacon.scale.set(1 / (sc.x || 1), 1 / (sc.y || 1), 1 / (sc.z || 1));
			const ring = beacon.getObjectByName('threat-ring');
			if (ring) ring.scale.set(pulse, pulse, 1);
			noteAboard(piece, String(id), toast, gameState);
		} else if (beacon) {
			piece.remove(beacon);
			announcedAboard.delete(String(id));
			wearing.delete(String(id));
		}
	}
	// A piece that wore one and has left the board (captured, sunk).
	for (const id of wearing) if (!seen.has(id)) { wearing.delete(id); announcedAboard.delete(id); }
	for (const id of announcedAboard.keys()) if (!seen.has(id)) announcedAboard.delete(id);
}
