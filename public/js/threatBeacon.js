/**
 * A war banner over the enemy piece that just took one of yours.
 *
 * Reported 2026-11-26: a raiding knight took a player's pieces one after
 * another, and at times they couldn't see where it stood among their own
 * pieces to take it back. The piece that captured yours now flies a
 * banner (Viking: a crimson raven banner on a spear-tipped pole; the
 * standard game: a red pennant with crossed swords) until THREAT_MS
 * after its last capture of yours, or until it is gone.
 *
 * It used to be a 7-unit red column with a ring at the piece's foot.
 * Reported 2026-12-09 ("the red beam on removing sometimes appears under
 * the cells and is an odd line"): updateChessPieces resets every Mesh
 * under a piece to `transparent = false, opacity = 1` (and makes it cast
 * shadows), so once the board refreshed the column became solid, opaque
 * red, drawn in the opaque pass: the sea, the arena's sea block and
 * ring, and anything else see-through was then drawn over it, so it
 * vanished in pieces wherever water lay behind it. And as a Group with
 * renderOrder 0 it ranked below those groups (renderOrder 901-903) even
 * while it was still see-through.
 *
 * The banner is a single Sprite: not a Mesh, so that reset passes it by;
 * the beacon group's renderOrder (which three uses as the group order of
 * everything inside it) puts it after every other group; no depth test,
 * so it stays in front of the cells and the sea it flies over. It is
 * sized to the piece and grows a little with the camera's distance, so
 * it still reads from the overview. Its texture and material are shared
 * by every banner and made once; a frame changes numbers, never makes
 * objects.
 *
 * A world raider often captures from its longship and steps straight
 * back aboard, so the square it took is empty a moment later and the
 * piece is a small figure on a deck offshore. The banner rides along,
 * and the first time a marked piece goes aboard the viewer is told
 * where it went (it can still be taken there).
 *
 * markThreat(pieceId) on a capture of the viewer's piece;
 * updateThreatBeacons(group, now) once a frame (gameLoop).
 */

import { getTHREE, getGameState, getCamera } from './gameContext.js';
import { showToastMessage } from './showToastMessage.js';
import { isViking } from './edition.js';

export const THREAT_MS = 30000;

/** The banner's size in world units at close range (width × height). */
export const BANNER_W = 0.95;
export const BANNER_H = 1.4;
/** Gap between the top of the piece and the foot of the pole. */
const BANNER_GAP = 0.12;
/** Camera distance up to which the banner keeps its size; beyond, it grows… */
const NEAR_DISTANCE = 16;
/** …up to this many times its size. */
const MAX_GROW = 2.4;
/** The pole stands at this fraction of the texture's width. */
const POLE_U = 22 / 128;
/** Parts of a piece that aren't the piece (for its height). */
const NOT_THE_PIECE = /threat-beacon|hitbox|halo|highlight|indicator|vk-outline|nameplate/i;

/** pieceId → expiry (ms). */
const threats = new Map();
/** pieceId → the banner it wears. */
const worn = new Map();
/** Marked pieces already announced as gone aboard (pieceId → shipId). */
const announcedAboard = new Map();
/** Piece ids met this frame (reused: a frame makes no objects). */
const seenThisFrame = new Set();
/** Shared parts, one set per look ('raven' | 'swords'). */
const partsByLook = new Map();
let scratchVec = null;

/** The enemy piece `pieceId` just took one of the viewer's: mark it. */
export function markThreat(pieceId, now = Date.now()) {
	if (pieceId == null) return;
	threats.set(String(pieceId), now + THREAT_MS);
}

function pruneThreats(now) {
	for (const [id, until] of threats) if (!(until > now)) threats.delete(id);
}

/** Pieces still marked (exported for tests). */
export function activeThreats(now = Date.now()) {
	pruneThreats(now);
	return [...threats.keys()];
}

/** Forget every mark, take every banner down and free the shared parts. */
export function clearThreats() {
	threats.clear();
	announcedAboard.clear();
	for (const beacon of worn.values()) if (beacon.parent) beacon.parent.remove(beacon);
	worn.clear();
	for (const p of partsByLook.values()) {
		try { p.material.dispose(); } catch (_e) { /* best-effort */ }
		try { if (p.texture) p.texture.dispose(); } catch (_e) { /* best-effort */ }
	}
	partsByLook.clear();
}

/** Which banner this page flies: the raven (Viking) or crossed swords. */
export function bannerLook() {
	return isViking() ? 'raven' : 'swords';
}

/** What the viewer is told when the piece that took theirs goes aboard. */
export function aboardMessage(pieceType, look = bannerLook()) {
	const name = String(pieceType || '').toLowerCase() || 'piece';
	const banner = look === 'raven' ? 'raven banner' : 'red pennant';
	return `Their ${name} has stepped back aboard its longship: look for the ${banner}. You can still take it there.`;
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

// ── The banner's picture ────────────────────────────────────────────────────

/** A point on the quadratic curve p0 → (c) → p1 at t. */
function quad(t, x0, y0, cx, cy, x1, y1) {
	const u = 1 - t;
	return [u * u * x0 + 2 * u * t * cx + t * t * x1, u * u * y0 + 2 * u * t * cy + t * t * y1];
}

function drawRaven(g) {
	// A black raven, wings raised, as on the banners of the sagas.
	g.fillStyle = '#14100c';
	g.beginPath();
	g.moveTo(70, 48);                        // head
	g.lineTo(82, 51);                        // beak
	g.lineTo(71, 55);
	g.lineTo(68, 64);                        // breast
	g.quadraticCurveTo(66, 80, 56, 88);      // belly
	g.lineTo(48, 100);                       // tail
	g.lineTo(46, 90);
	g.lineTo(40, 96);
	g.lineTo(44, 84);
	g.quadraticCurveTo(46, 74, 54, 66);      // back
	g.lineTo(34, 40);                        // far wing, raised
	g.lineTo(46, 46);
	g.lineTo(40, 34);
	g.lineTo(54, 44);
	g.lineTo(52, 30);
	g.lineTo(62, 50);
	g.quadraticCurveTo(64, 46, 70, 48);
	g.closePath();
	g.fill();
	g.fillStyle = '#f2c862';                 // eye
	g.beginPath();
	g.arc(72, 51, 1.6, 0, Math.PI * 2);
	g.fill();
}

function drawSwords(g) {
	// Two crossed swords, silver with gold hilts.
	for (const dir of [1, -1]) {
		g.save();
		g.translate(62, 66);
		g.rotate(dir * Math.PI / 4);
		g.fillStyle = '#eef1f4';
		g.strokeStyle = '#3a2a20';
		g.lineWidth = 1.5;
		g.beginPath();                       // blade
		g.moveTo(-3, 16);
		g.lineTo(-3, -24);
		g.lineTo(0, -31);
		g.lineTo(3, -24);
		g.lineTo(3, 16);
		g.closePath();
		g.fill();
		g.stroke();
		g.fillStyle = '#e3b046';
		g.fillRect(-10, 16, 20, 4);          // guard
		g.fillRect(-2, 20, 4, 9);            // grip
		g.beginPath();
		g.arc(0, 31, 3.2, 0, Math.PI * 2);   // pommel
		g.fill();
		g.restore();
	}
}

/**
 * The banner on a 128×192 canvas: a spear-tipped wooden pole on the left
 * with a crimson cloth flying from it (rounded fly edge, gold border and
 * fringe), and the emblem. Null when there's no 2D canvas.
 */
function drawBanner(look) {
	if (typeof document === 'undefined') return null;
	const c = document.createElement('canvas');
	c.width = 128;
	c.height = 192;
	const g = c.getContext && c.getContext('2d');
	if (!g) return null;
	try {
		g.clearRect(0, 0, 128, 192);
		g.lineJoin = 'round';
		g.lineCap = 'round';
		// Pole: dark wood, outlined so it reads against sea or stone.
		g.fillStyle = '#20140b';
		g.fillRect(18, 12, 9, 180);
		g.fillStyle = '#7a5129';
		g.fillRect(20, 14, 5, 178);
		g.fillStyle = '#a7743d';
		g.fillRect(21, 14, 1.5, 178);
		// Spear tip: gold.
		g.fillStyle = '#e3b046';
		g.strokeStyle = '#4a3010';
		g.lineWidth = 2;
		g.beginPath();
		g.moveTo(22.5, 1);
		g.lineTo(30, 16);
		g.lineTo(15, 16);
		g.closePath();
		g.fill();
		g.stroke();
		// Cloth: crimson, a rounded fly edge.
		const x0 = 26; const y0 = 20; const cx = 140; const cy = 54; const x1 = 26; const y1 = 124;
		g.save();
		g.shadowColor = 'rgba(0, 0, 0, 0.45)';
		g.shadowBlur = 4;
		g.fillStyle = '#9e1418';
		g.beginPath();
		g.moveTo(x0, y0);
		g.quadraticCurveTo(cx, cy, x1, y1);
		g.closePath();
		g.fill();
		g.restore();
		g.fillStyle = 'rgba(255, 120, 90, 0.18)';  // a fold of light near the pole
		g.beginPath();
		g.moveTo(x0, y0);
		g.quadraticCurveTo(70, 40, 40, 118);
		g.lineTo(x1, y1);
		g.closePath();
		g.fill();
		// Fringe: gold tassels along the fly edge.
		g.fillStyle = '#e3b046';
		for (let i = 1; i < 12; i++) {
			const [px, py] = quad(i / 12, x0, y0, cx, cy, x1, y1);
			g.beginPath();
			g.arc(px, py, 2.6, 0, Math.PI * 2);
			g.fill();
		}
		// Border: gold.
		g.strokeStyle = '#e3b046';
		g.lineWidth = 3.5;
		g.beginPath();
		g.moveTo(x0, y0);
		g.quadraticCurveTo(cx, cy, x1, y1);
		g.stroke();
		if (look === 'raven') drawRaven(g); else drawSwords(g);
	} catch (_e) { /* a partial canvas (tests): whatever got drawn */ }
	return c;
}

function sharedParts(THREE, look) {
	let p = partsByLook.get(look);
	if (p) return p;
	const canvas = drawBanner(look);
	const texture = canvas && THREE.CanvasTexture ? new THREE.CanvasTexture(canvas) : null;
	const material = new THREE.SpriteMaterial({
		map: texture,
		// (no picture: a plain crimson flag rather than nothing)
		color: texture ? 0xffffff : 0xb3171c,
		transparent: true,
		depthTest: false,
		depthWrite: false,
	});
	p = { texture, material };
	partsByLook.set(look, p);
	return p;
}

/** Height of `piece` above its own origin, in world units (once, at hoisting). */
function pieceHeight(THREE, piece) {
	try {
		if (!THREE.Box3 || !THREE.Vector3) return 1;
		piece.updateWorldMatrix(true, true);
		const box = new THREE.Box3();
		piece.traverse((o) => {
			if (o === piece && !o.geometry) return;
			if (!(o.isMesh || o.isSprite) || !o.geometry || o.visible === false) return;
			for (let p = o; p && p !== piece; p = p.parent) if (NOT_THE_PIECE.test(p.name || '')) return;
			if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
			const b = o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld);
			box.union(b);
		});
		if (box.isEmpty()) return 1;
		const origin = new THREE.Vector3();
		piece.getWorldPosition(origin);
		const h = box.max.y - origin.y;
		return Number.isFinite(h) ? Math.min(2.5, Math.max(0.4, h)) : 1;
	} catch (_e) {
		return 1;
	}
}

function buildBeacon(THREE, piece, look) {
	const p = sharedParts(THREE, look);
	const beacon = new THREE.Group();
	beacon.name = 'threat-beacon';
	// (three ranks everything in a group by the group's renderOrder before
	// its own: this puts the banner after the sea's groups, 901-903)
	beacon.renderOrder = 1000;
	const banner = new THREE.Sprite(p.material);
	banner.name = 'threat-banner';
	banner.center.set(POLE_U, 0);            // the foot of the pole
	banner.renderOrder = 1000;
	banner.frustumCulled = false;            // (the anchor is off-centre)
	beacon.add(banner);
	beacon.userData.banner = banner;
	beacon.userData.lift = pieceHeight(THREE, piece) + BANNER_GAP;
	// (raycasts pass through it: it must not steal a tap on the piece)
	beacon.traverse(o => { o.raycast = () => {}; });
	return beacon;
}

/** How much bigger the banner flies at `distance` from the camera. */
export function bannerGrowth(distance) {
	if (!Number.isFinite(distance) || distance <= NEAR_DISTANCE) return 1;
	return Math.min(MAX_GROW, distance / NEAR_DISTANCE);
}

function placeBeacon(THREE, beacon, piece, camera, bob) {
	const sc = piece.scale;
	const sx = (sc && sc.x) || 1;
	const sy = (sc && sc.y) || 1;
	const sz = (sc && sc.z) || 1;
	let grow = 1;
	if (camera && camera.position && typeof piece.getWorldPosition === 'function' && THREE.Vector3) {
		if (!scratchVec) scratchVec = new THREE.Vector3();
		piece.getWorldPosition(scratchVec);
		grow = bannerGrowth(camera.position.distanceTo(scratchVec));
	}
	// (undo the piece's own scale: the banner keeps its size)
	beacon.scale.set(1 / sx, 1 / sy, 1 / sz);
	beacon.position.set(0, (beacon.userData.lift + bob) / sy, 0);
	const banner = beacon.userData.banner;
	if (banner) banner.scale.set(BANNER_W * grow, BANNER_H * grow, 1);
}

/**
 * Once a frame: hoist a banner over each marked piece in `group`, let it
 * stir, and take banners off pieces no longer marked.
 *
 * @param {Object} group the chess pieces' group
 * @param {number} [now]
 * @param {Object} [opts] { toast, gameState, camera } (for tests)
 */
export function updateThreatBeacons(group, now = Date.now(), opts) {
	if (!group || !Array.isArray(group.children)) return;
	pruneThreats(now);
	// Nothing marked and nothing wearing a banner: nothing to do this frame.
	if (threats.size === 0 && worn.size === 0) return;
	const THREE = getTHREE();
	if (!THREE) return;
	const toast = (opts && opts.toast) || showToastMessage;
	const gameState = opts && 'gameState' in opts ? opts.gameState : getGameState();
	const camera = opts && 'camera' in opts ? opts.camera : getCamera();
	const look = bannerLook();
	// The cloth stirs (one shared material: every banner sways together)
	// and the banner rides a little swell.
	const shared = threats.size > 0 ? sharedParts(THREE, look) : null;
	if (shared) shared.material.rotation = 0.07 * Math.sin(now / 520);
	const bob = 0.06 * Math.sin(now / 340);
	seenThisFrame.clear();
	for (const piece of group.children) {
		const rawId = piece && piece.userData ? piece.userData.id : null;
		if (rawId == null) continue;
		const id = String(rawId);
		seenThisFrame.add(id);
		let beacon = worn.get(id) || null;
		// (a rebuilt mesh, or a banner of the other look: start afresh)
		if (beacon && (beacon.parent !== piece || (shared && beacon.userData.banner.material !== shared.material))) {
			if (beacon.parent) beacon.parent.remove(beacon);
			worn.delete(id);
			beacon = null;
		}
		if (threats.has(id)) {
			if (!beacon) {
				beacon = buildBeacon(THREE, piece, look);
				piece.add(beacon);
				worn.set(id, beacon);
			}
			placeBeacon(THREE, beacon, piece, camera, bob);
			noteAboard(piece, id, toast, gameState);
		} else if (beacon) {
			piece.remove(beacon);
			worn.delete(id);
			announcedAboard.delete(id);
		}
	}
	// A piece that wore one and has left the board (captured, sunk).
	for (const [id, beacon] of worn) {
		if (seenThisFrame.has(id)) continue;
		if (beacon.parent) beacon.parent.remove(beacon);
		worn.delete(id);
		announcedAboard.delete(id);
	}
	for (const id of announcedAboard.keys()) if (!seenThisFrame.has(id)) announcedAboard.delete(id);
}
