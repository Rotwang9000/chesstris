/**
 * The battle sea, as the player sees it.
 *
 * Quick (and v1) battles:
 * • The sea blocks: blocks of water gliding cell by cell round each band
 *   and inward — one per front (Quick: one behind each army, all moving
 *   together; a v1 battle has a single spiral). They wait at their
 *   starting cells during the calm. Every cell a block reaches dissolves
 *   (the server sinks it), with a splash where there was ground.
 * • A countdown label: "The sea starts rising in 23s", then how long
 *   until the arena is gone.
 * • Flashing tiles on the ground the blocks will reach in the next few
 *   seconds, brighter the closer they are.
 * • A bright line on the water marking the sea's edge: everything
 *   outside it is gone. It steps in by one cell where each block is.
 *
 * The server sinks the cells and its board updates remove them, but the
 * blocks keep the server's time on our clock (battleRules.js learns the
 * clock offset from every server-stamped update), so the cells they
 * reach go at once here too: waiting for the update showed the block
 * gliding on while the ground it had passed stayed up, for seconds on a
 * busy device (`sinkReachedCells`). Sink times are a pure function of
 * the battle (see battleRules.js / server/battle/sea.js), so the
 * server's update then agrees.
 *
 * Tide battles: no block. The band due to flood shimmers for its last
 * warning window and flashes for the last few seconds; a faint stone
 * outline marks the band about to become sea wall; braces show on wall
 * cells that rowers are shoring up (`sea.shorers`); the countdown reads
 * "Next tide in 0:48 · arena gone in ~14:30" and jumps (with an amber
 * "+0:15") when a flood is held. The client NEVER sinks Tide cells
 * itself: a held flood must not sink and then pop back, so it waits for
 * the server's board updates.
 */

import { getScene, getTHREE, getGameState } from '../gameContext.js';
import { translatePosition } from '../centreBoardMarker.js';
import {
	cellsSinkingBetween, serverNow, seaBlocksAt, seaSpiral, noteServerClock,
	clientSeaPlan, seaHolds, seaKindOf, tideNextFlood, tideFloodsDone, tideWallBandFor, bandOffsets, seaPlan,
} from './battleRules.js';
import { SEA_SURFACE_Y } from '../seaLevel.js';
import { suddenDeathHudText, suddenDeathRunning, seaDrawTime } from './suddenDeathView.js';

const HUD_ID = 'tetches-sea-hud';
const SLOW_FRAME_MS = 120;   // HUD, warnings and edge; the block moves every frame
const TILE_Y = 0.5;          // just above a cell's top face (cells are 0.94 high, centred on 0)
const TILE_COLOUR = 0x2f9bff;
/** Sudden death: the ground the sea takes next, marked steadily (no
 * countdown flash — the sea holds still; under the 0.2 warning floor). */
export const HELD_TILE_OPACITY = 0.16;
const EDGE_Y = SEA_SURFACE_Y + 0.1;
const EDGE_WIDTH = 0.14;
const EDGE_COLOUR = 0xe8f6ff;
const BLOCK_SIZE = 0.98;
const BLOCK_TOP = 0.7;       // stands a little proud of the ground it eats
const BLOCK_HEIGHT = BLOCK_TOP - SEA_SURFACE_Y; // and reaches down into the sea
const BLOCK_COLOUR = 0x0b4fb3;
const FOAM_COLOUR = 0xffffff;
const SPLASH_MS = 650;
/** A cell the block reached waits this long for the server's own update
 * (which redraws the board anyway) before we redraw it ourselves. */
const LOCAL_SINK_REDRAW_MS = 150;
/** Server updates re-check this much of the block's recent path, in
 * case a late update put back a cell the sea has already taken. */
const RESINK_WINDOW_MS = 5000;
// Tide visuals.
const TIDE_SPLASH_MAX = 24;           // splashes per flood (or per held wave)
const WALL_HINT_MS = 30 * 1000;       // stone outline before the wall moves in
const WALL_HINT_COLOUR = 0xb4b4c2;
const BRACE_COLOUR = 0x8b5a2b;
const BRACE_Y = 0.56;
const AMBER = '#ffbf5a';
const HOLD_NOTE_MS = 2000;

let rafId = null;
let lastSlowFrame = 0;
let group = null;
let tileGeometry = null;
const tiles = new Map();     // "x,z" → mesh
let edge = null;             // { group, key, material }
let blocks = [];             // [{ group, lastIndex, foam }]
const splashes = [];         // { mesh, born }
let sunkThrough = { battleId: null, index: -1 }; // path steps already sunk here
let redrawTimer = null;
// Tide: what we last saw, to spot floods and held waves.
let tideSeen = { battleId: null, floods: null, held: null };
let holdNote = { text: '', until: 0 };
let wallHint = null;         // { group, key, material }
let braces = null;           // { group, key }
let frozenAt = null;         // { battleId, at }: the sea clock held while offline

function formatClock(ms) {
	const s = Math.max(0, Math.ceil(ms / 1000));
	const m = Math.floor(s / 60);
	return m > 0 ? `${m}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
}

/** Always minutes and seconds: "0:48", "14:30". */
function formatMinSec(ms) {
	const s = Math.max(0, Math.ceil(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Label text for the sea at server time `now`, or '' when it's done. */
export function seaHudText(sea, now) {
	if (!sea) return '';
	// Sudden death: the sea holds still; the clock is the decider's (short
	// on narrow screens, where the banner is capped: landscape phones too).
	const compact = typeof window !== 'undefined' && (window.innerWidth < 900 || window.innerHeight <= 500);
	const sudden = suddenDeathHudText(sea, now, { compact });
	if (sudden) return sudden;
	const plan = clientSeaPlan(sea);
	if (plan && plan.kind === seaPlan.KINDS.TIDE) {
		const holds = seaHolds(sea);
		const first = seaPlan.floodAt(plan, holds, 0);
		const end = seaPlan.tideEnd(plan, holds);
		if (now < first) return `🌊 The tide turns in ${formatMinSec(first - now)}`;
		const next = seaPlan.nextFlood(plan, holds, now);
		if (!next) return '';
		return `🌊 Next tide in ${formatMinSec(next.t - now)} · arena gone in ~${formatMinSec(end - now)}`;
	}
	if (now < sea.startsAt) return `🌊 The sea starts rising in ${formatClock(sea.startsAt - now)}`;
	if (now < sea.endsAt) return `🌊 The sea is rising — arena gone in ${formatClock(sea.endsAt - now)}`;
	return '';
}

function ensureHud() {
	let hud = document.getElementById(HUD_ID);
	if (hud) return hud;
	hud = document.createElement('div');
	hud.id = HUD_ID;
	// Phones stack the HUD buttons and the next-piece panel at the top,
	// so the label goes below them there.
	const narrow = window.innerWidth < 600;
	Object.assign(hud.style, {
		position: 'fixed',
		top: narrow ? '124px' : '58px',
		left: '50%',
		transform: 'translateX(-50%)',
		padding: '6px 14px',
		borderRadius: '16px',
		background: 'rgba(8, 30, 60, 0.82)',
		border: '1px solid rgba(80, 170, 255, 0.7)',
		color: '#cfe8ff',
		fontSize: narrow ? '12px' : '14px',
		fontFamily: 'inherit',
		whiteSpace: 'nowrap',
		zIndex: '9000',
		pointerEvents: 'none',
		maxWidth: 'calc(100vw - 32px)',
		overflow: 'hidden',
		textOverflow: 'ellipsis',
	});
	document.body.appendChild(hud);
	return hud;
}

/** The HUD's text, with the faint amber "+0:15" after a held wave. */
function setHudText(hud, text, wallNow) {
	const note = holdNote.text && wallNow < holdNote.until ? holdNote.text : '';
	const key = `${text}|${note}`;
	if (hud.dataset.key === key) return;
	hud.dataset.key = key;
	hud.textContent = text;
	if (note) {
		const span = document.createElement('span');
		span.className = 'tx-sea-hold';
		span.textContent = ` ${note}`;
		Object.assign(span.style, { color: AMBER, opacity: '0.8', marginLeft: '4px' });
		hud.appendChild(span);
	}
}

/**
 * Viking battles: on a phone the Longship button (first in the turn
 * action stack, top right) sits where the centred banner goes, and the
 * banner would hide its rowing ring. Drop the banner under the stack
 * when they overlap; put it back when they don't.
 */
function keepClearOfActionStack(hud) {
	const stack = document.getElementById('turn-action-stack');
	const home = window.innerWidth < 600 ? 124 : 58;
	const visible = (el) => el && el.offsetParent !== null && el.getBoundingClientRect().height > 0;
	const shown = stack ? [...stack.children].filter(visible) : [];
	if (shown.length === 0) {
		hud.style.top = `${home}px`;
		return;
	}
	hud.style.top = `${home}px`;
	const h = hud.getBoundingClientRect();
	let bottom = 0;
	for (const el of shown) {
		const r = el.getBoundingClientRect();
		if (h.left < r.right && h.right > r.left && h.top < r.bottom && h.bottom > r.top) bottom = Math.max(bottom, r.bottom);
	}
	if (bottom > 0) {
		const stackBottom = Math.max(...shown.map(el => el.getBoundingClientRect().bottom));
		hud.style.top = `${Math.round(Math.max(bottom, stackBottom) + 8)}px`;
	}
}

function removeHud() {
	document.getElementById(HUD_ID)?.remove();
}

function ensureGroup(THREE, scene) {
	if (group && group.parent === scene) return group;
	group = new THREE.Group();
	group.name = 'seaWarningTiles';
	scene.add(group);
	tileGeometry = tileGeometry || new THREE.PlaneGeometry(0.94, 0.94);
	return group;
}

function clearTiles() {
	for (const mesh of tiles.values()) {
		group?.remove(mesh);
		mesh.material?.dispose?.();
	}
	tiles.clear();
}

function hasGround(gameState, x, z) {
	const cell = gameState.board?.cells?.[`${x},${z}`];
	return Array.isArray(cell) ? cell.length > 0 : !!cell;
}

/**
 * Flash the ground the sea will reach in the next few seconds. Tide:
 * the whole band shimmers through its warning window and flashes in
 * the last `flashMs`.
 */
/**
 * @param {boolean} [held] a sudden death holds the sea: the ground it
 *   takes next is marked steadily, not flashed as about to go.
 */
function drawTiles(battle, now, held = false) {
	const THREE = getTHREE();
	const scene = getScene();
	const gameState = getGameState();
	if (!THREE || !scene || !gameState) return;
	ensureGroup(THREE, scene);

	const warningMs = battle.sea.warningMs || 5000;
	const tide = seaKindOf(battle.sea) === 'tide';
	const flashMs = Number(battle.sea.flashMs) || 5000;
	const wanted = new Set();
	const clock = Date.now();
	const pulse = 0.65 + 0.35 * Math.sin(clock / 90);
	for (const { x, z, t } of cellsSinkingBetween(battle, now, now + warningMs)) {
		if (!hasGround(gameState, x, z)) continue;
		const key = `${x},${z}`;
		wanted.add(key);
		let mesh = tiles.get(key);
		if (!mesh) {
			mesh = new THREE.Mesh(tileGeometry, new THREE.MeshBasicMaterial({
				color: TILE_COLOUR, transparent: true, opacity: 0,
				side: THREE.DoubleSide, depthWrite: false,
			}));
			mesh.rotation.x = -Math.PI / 2;
			const abs = translatePosition({ x, z }, gameState, true);
			mesh.position.set(abs.x, TILE_Y, abs.z);
			mesh.renderOrder = 900;
			group.add(mesh);
			tiles.set(key, mesh);
		}
		if (held) {
			mesh.material.opacity = HELD_TILE_OPACITY;
			continue;
		}
		if (tide) {
			// A slow shimmer travelling round the band, then a flash.
			const left = t - now;
			if (left <= flashMs) {
				mesh.material.opacity = 0.85 * pulse;
			} else {
				const wave = 0.5 + 0.5 * Math.sin(clock / 420 + (x * 0.7 + z * 0.4));
				mesh.material.opacity = 0.12 + 0.18 * wave;
			}
		} else {
			const urgency = 1 - Math.min(1, Math.max(0, (t - now) / warningMs));
			mesh.material.opacity = (0.2 + 0.7 * urgency) * pulse;
		}
	}
	for (const [key, mesh] of tiles) {
		if (wanted.has(key)) continue;
		group.remove(mesh);
		mesh.material?.dispose?.();
		tiles.delete(key);
	}
}

// ── The sea blocks ──────────────────────────────────────────────────────────

function makeBlock(THREE, scene) {
	const blockGroup = new THREE.Group();
	blockGroup.name = 'seaBlock';
	const Material = THREE.MeshPhongMaterial || THREE.MeshBasicMaterial;
	const water = new THREE.Mesh(
		new THREE.BoxGeometry(BLOCK_SIZE, BLOCK_HEIGHT, BLOCK_SIZE),
		new Material({ color: BLOCK_COLOUR, transparent: true, opacity: 0.95, shininess: 110, emissive: 0x06265c }),
	);
	const foam = new THREE.Mesh(
		new THREE.PlaneGeometry(BLOCK_SIZE * 0.98, BLOCK_SIZE * 0.98),
		new THREE.MeshBasicMaterial({ color: FOAM_COLOUR, transparent: true, opacity: 0.9, depthWrite: false }),
	);
	foam.rotation.x = -Math.PI / 2;
	foam.position.y = BLOCK_HEIGHT / 2 + 0.01;
	blockGroup.add(water);
	blockGroup.add(foam);
	blockGroup.renderOrder = 902;
	scene.add(blockGroup);
	return { group: blockGroup, lastIndex: -1, foam };
}

function ensureBlocks(THREE, scene, count) {
	blocks = blocks.filter((b) => {
		if (b.group.parent === scene) return true;
		disposeBlock(b);
		return false;
	});
	while (blocks.length > count) disposeBlock(blocks.pop());
	while (blocks.length < count) blocks.push(makeBlock(THREE, scene));
	return blocks;
}

function disposeBlock(b) {
	b.group.parent?.remove(b.group);
	b.group.traverse((o) => {
		o.geometry?.dispose?.();
		o.material?.dispose?.();
	});
}

function removeBlocks() {
	for (const b of blocks) disposeBlock(b);
	blocks = [];
}

function splashAt(THREE, scene, gameState, x, z) {
	const abs = translatePosition({ x, z }, gameState, true);
	const mesh = new THREE.Mesh(
		new THREE.RingGeometry(0.3, 0.5, 24),
		new THREE.MeshBasicMaterial({ color: FOAM_COLOUR, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }),
	);
	mesh.rotation.x = -Math.PI / 2;
	mesh.position.set(abs.x, 0.52, abs.z);
	mesh.renderOrder = 903;
	scene.add(mesh);
	splashes.push({ mesh, born: performance.now() });
}

function animateSplashes() {
	const now = performance.now();
	for (let i = splashes.length - 1; i >= 0; i--) {
		const { mesh, born } = splashes[i];
		const k = (now - born) / SPLASH_MS;
		if (k >= 1) {
			mesh.parent?.remove(mesh);
			mesh.geometry.dispose();
			mesh.material.dispose();
			splashes.splice(i, 1);
			continue;
		}
		const scale = 1 + 2.2 * k;
		mesh.scale.set(scale, scale, scale);
		mesh.material.opacity = 0.9 * (1 - k);
	}
}

function clearSplashes() {
	for (const { mesh } of splashes) {
		mesh.parent?.remove(mesh);
		mesh.geometry.dispose();
		mesh.material.dispose();
	}
	splashes.length = 0;
}

const ease = (t) => t * t * (3 - 2 * t);

/** Where the blocks wait during the calm: each front's first cell. */
function startCells(battle) {
	const plan = clientSeaPlan(battle.sea);
	if (plan) {
		const first = seaPlan.frontSlots(plan.outerBand, plan.fronts).slots[0];
		return first.map(c => ({ x: battle.centre.x + c.dx, z: battle.centre.z + c.dz }));
	}
	const first = seaSpiral(battle.sea.outerBand).cells[0];
	return [{ x: battle.centre.x + first.dx, z: battle.centre.z + first.dz }];
}

/** Put the blocks where the sea is now: waiting at the start, gliding, or gone. */
function drawBlocks(battle, now) {
	const THREE = getTHREE();
	const scene = getScene();
	const gameState = getGameState();
	if (!THREE || !scene || !gameState || !battle.centre) return;
	const sea = battle.sea;
	if (seaKindOf(sea) === 'tide' || now >= sea.endsAt) {
		removeBlocks();
		return;
	}
	let spots;
	if (now < sea.startsAt) {
		// The calm: each block waits at its front's start on the ring wall.
		spots = startCells(battle).map(c => ({ x: c.x, z: c.z, index: -1 }));
	} else {
		const at = seaBlocksAt(battle, now);
		if (at.length === 0) return;
		spots = at.map((b) => {
			const g = ease(b.glide);
			return { x: b.x + (b.nextX - b.x) * g, z: b.z + (b.nextZ - b.z) * g, index: b.index, cellX: b.x, cellZ: b.z };
		});
	}
	const list = ensureBlocks(THREE, scene, spots.length);
	const bob = 0.06 * Math.sin(performance.now() / 260);
	spots.forEach((spot, i) => {
		const b = list[i];
		// Each cell it reaches dissolves: splash where there was ground.
		if (spot.index >= 0 && spot.index !== b.lastIndex) {
			if (b.lastIndex >= 0 && hasGround(gameState, spot.cellX, spot.cellZ)) {
				splashAt(THREE, scene, gameState, spot.cellX, spot.cellZ);
			}
			b.lastIndex = spot.index;
		}
		const abs = translatePosition({ x: spot.x, z: spot.z }, gameState, true);
		// Base just under the water line, crest above the ground's top.
		b.group.position.set(abs.x, SEA_SURFACE_Y + BLOCK_HEIGHT / 2 + bob, abs.z);
		b.foam.material.opacity = 0.75 + 0.2 * Math.sin(performance.now() / 180);
	});
}

// ── The sea's edge ──────────────────────────────────────────────────────────

/** An arc of the edge line between sweep fractions a..b at `radius`. */
function edgeArc(THREE, material, radius, a, b) {
	if (b - a <= 0 || radius <= 0) return null;
	const segments = Math.max(4, Math.ceil(96 * (b - a)));
	// Sweep fraction f (north = 0, clockwise) sits at θ = π/2 − 2πf once
	// the ring is laid flat; RingGeometry runs counter-clockwise.
	const geometry = new THREE.RingGeometry(
		Math.max(0, radius - EDGE_WIDTH / 2), radius + EDGE_WIDTH / 2,
		segments, 1, Math.PI / 2 - 2 * Math.PI * b, 2 * Math.PI * (b - a));
	const mesh = new THREE.Mesh(geometry, material);
	mesh.rotation.x = -Math.PI / 2;
	return mesh;
}

/**
 * Where the sea's edge is now: `band` and how far round it each front
 * has got (`f`, the first front's sweep fraction; the others are its
 * rotated copies), or a full circle (Tide).
 */
function edgeState(battle, now) {
	const sea = battle.sea;
	const plan = clientSeaPlan(sea);
	if (plan && plan.kind === seaPlan.KINDS.TIDE) {
		const done = tideFloodsDone(battle, now);
		if (done >= plan.outerBand + 1) return null;
		return { band: plan.outerBand - done, f: 0, fronts: 1, step: false };
	}
	const fronts = plan ? plan.fronts : 1;
	if (now < sea.startsAt) return { band: sea.outerBand, f: 0, fronts, step: false };
	const at = seaBlocksAt(battle, now)[0];
	if (!at) return null;
	return { band: at.band, f: at.turn, fronts, step: true };
}

/**
 * The sea's edge right now: each front is working round band `b`, so
 * the part it has passed sits half a cell inside the band and the rest
 * half a cell outside, joined by a short step at the block.
 */
function drawEdge(battle, now) {
	const THREE = getTHREE();
	const scene = getScene();
	const gameState = getGameState();
	if (!THREE || !scene || !gameState || !battle.centre) return;
	const state = edgeState(battle, now);
	if (!state) {
		clearEdge();
		return;
	}
	const { band, f, fronts, step } = state;
	// Redraw only when the edge has visibly moved.
	const key = `${band}:${Math.round(f * 240)}:${fronts}`;
	if (edge?.key === key && edge.group.parent === scene) return;
	clearEdge();

	const material = new THREE.MeshBasicMaterial({
		color: EDGE_COLOUR, transparent: true, opacity: 0.85,
		side: THREE.DoubleSide, depthWrite: false,
	});
	const edgeGroup = new THREE.Group();
	edgeGroup.name = 'seaEdge';
	const abs = translatePosition({ x: battle.centre.x, z: battle.centre.z }, gameState, true);
	edgeGroup.position.set(abs.x, EDGE_Y, abs.z);
	for (let j = 0; j < fronts; j++) {
		const a = j / fronts;
		const at = a + f;
		for (const mesh of [
			edgeArc(THREE, material, band - 0.5, a, at),
			edgeArc(THREE, material, band + 0.5, at, (j + 1) / fronts),
		]) {
			if (mesh) edgeGroup.add(mesh);
		}
		if (step && band > 0) {
			const piece = new THREE.Mesh(new THREE.PlaneGeometry(EDGE_WIDTH, 1 + EDGE_WIDTH), material);
			piece.rotation.x = -Math.PI / 2;
			piece.rotation.z = -2 * Math.PI * at;
			piece.position.set(Math.sin(2 * Math.PI * at) * band, 0, -Math.cos(2 * Math.PI * at) * band);
			edgeGroup.add(piece);
		}
	}
	edgeGroup.renderOrder = 901;
	scene.add(edgeGroup);
	edge = { group: edgeGroup, key, material };
}

function clearEdge() {
	if (!edge) return;
	edge.group.parent?.remove(edge.group);
	edge.group.traverse(o => { if (o.geometry) o.geometry.dispose(); });
	edge.material?.dispose?.();
	edge = null;
}

// ── Tide: the wall moving in, braces, floods and held waves ─────────────────

/** A faint stone outline round the band about to become sea wall. */
function drawWallHint(battle, now) {
	const THREE = getTHREE();
	const scene = getScene();
	const gameState = getGameState();
	if (!THREE || !scene || !gameState || !battle.centre) return;
	const next = tideNextFlood(battle, now);
	const band = next ? tideWallBandFor(battle, next.k) : null;
	const hintMs = Math.min(WALL_HINT_MS, (Number(battle.sea.stepMs) || WALL_HINT_MS) / 2);
	if (band === null || next.t - now > hintMs) {
		clearWallHint();
		return;
	}
	const key = `${band}`;
	if (wallHint?.key === key && wallHint.group.parent === scene) {
		wallHint.material.opacity = 0.25 + 0.15 * Math.sin(Date.now() / 300);
		return;
	}
	clearWallHint();
	const material = new THREE.MeshBasicMaterial({
		color: WALL_HINT_COLOUR, transparent: true, opacity: 0.3,
		side: THREE.DoubleSide, depthWrite: false,
	});
	const hint = new THREE.Group();
	hint.name = 'seaWallHint';
	const abs = translatePosition({ x: battle.centre.x, z: battle.centre.z }, gameState, true);
	hint.position.set(abs.x, TILE_Y + 0.02, abs.z);
	for (const radius of [band - 0.5, band + 0.5]) {
		const mesh = edgeArc(THREE, material, radius, 0, 1);
		if (mesh) hint.add(mesh);
	}
	hint.renderOrder = 901;
	scene.add(hint);
	wallHint = { group: hint, key, material };
}

function clearWallHint() {
	if (!wallHint) return;
	wallHint.group.parent?.remove(wallHint.group);
	wallHint.group.traverse(o => { if (o.geometry) o.geometry.dispose(); });
	wallHint.material?.dispose?.();
	wallHint = null;
}

/** The wall cells rowers are shoring now (until their band floods). */
export function activeShorers(battle, now) {
	const sea = battle?.sea;
	const plan = clientSeaPlan(sea);
	if (!plan || plan.kind !== seaPlan.KINDS.TIDE || !Array.isArray(sea.shorers)) return [];
	const done = tideFloodsDone(battle, now);
	const highestDry = plan.outerBand - done;
	return sea.shorers.filter(c => Number.isFinite(c.x) && Number.isFinite(c.z) && c.band <= highestDry);
}

/** Brown plank braces (two crossed planks) on every shored wall cell. */
function drawBraces(battle, now) {
	const THREE = getTHREE();
	const scene = getScene();
	const gameState = getGameState();
	if (!THREE || !scene || !gameState) return;
	const cells = activeShorers(battle, now);
	const key = cells.map(c => `${c.x},${c.z}`).sort().join(';');
	if (braces?.key === key && braces.group.parent === scene) return;
	clearBraces();
	if (cells.length === 0) return;
	const Material = THREE.MeshLambertMaterial || THREE.MeshBasicMaterial;
	const material = new Material({ color: BRACE_COLOUR });
	const geometry = new THREE.BoxGeometry(1.0, 0.07, 0.13);
	const bracesGroup = new THREE.Group();
	bracesGroup.name = 'seaWallBraces';
	for (const c of cells) {
		const abs = translatePosition({ x: c.x, z: c.z }, gameState, true);
		for (const angle of [Math.PI / 4, -Math.PI / 4]) {
			const plank = new THREE.Mesh(geometry, material);
			plank.rotation.y = angle;
			plank.position.set(abs.x, BRACE_Y, abs.z);
			bracesGroup.add(plank);
		}
	}
	bracesGroup.renderOrder = 904;
	scene.add(bracesGroup);
	braces = { group: bracesGroup, key, material, geometry };
}

function clearBraces() {
	if (!braces) return;
	braces.group.parent?.remove(braces.group);
	braces.geometry?.dispose?.();
	braces.material?.dispose?.();
	braces = null;
}

function totalHeld(sea) {
	return seaHolds(sea).reduce((sum, h) => sum + (Number(h) > 0 ? Number(h) : 0), 0);
}

/**
 * Tide: a flood came (splash on the band that went), or a wave was held
 * back (the countdown jumps: an amber "+0:15", and a splash on the wall
 * where the rowers are).
 */
function noteTide(battle, now, wallNow) {
	const THREE = getTHREE();
	const scene = getScene();
	const gameState = getGameState();
	const battleId = battle.id ?? battle.code ?? null;
	const floods = tideFloodsDone(battle, now);
	const held = totalHeld(battle.sea);
	if (tideSeen.battleId !== battleId) {
		tideSeen = { battleId, floods, held };
		return;
	}
	if (held > tideSeen.held) {
		holdNote = { text: `+${formatMinSec(held - tideSeen.held)}`, until: wallNow + HOLD_NOTE_MS };
		if (THREE && scene && gameState) {
			for (const c of activeShorers(battle, now).slice(0, TIDE_SPLASH_MAX)) splashAt(THREE, scene, gameState, c.x, c.z);
		}
	}
	if (floods > tideSeen.floods && THREE && scene && gameState && battle.centre) {
		const plan = clientSeaPlan(battle.sea);
		const band = plan.outerBand - (floods - 1);
		let n = 0;
		for (const { dx, dz } of bandOffsets(plan.outerBand, band)) {
			if (n >= TIDE_SPLASH_MAX) break;
			const x = battle.centre.x + dx;
			const z = battle.centre.z + dz;
			if (!hasGround(gameState, x, z)) continue;
			splashAt(THREE, scene, gameState, x, z);
			n++;
		}
	}
	tideSeen.floods = floods;
	tideSeen.held = held;
}

// ── Sinking the cells the blocks reach ──────────────────────────────────────

function isShipItem(item) {
	return !!item && typeof item === 'object' && item.type === 'ship';
}

/** A longship's square: its sinking (and its crew's) is the server's. */
function holdsShip(cell) {
	if (Array.isArray(cell)) return cell.some(isShipItem);
	if (cell && Array.isArray(cell.contents)) return cell.contents.some(isShipItem);
	return isShipItem(cell);
}

/**
 * The sea's path as steps of cells (v1: one cell per step; Quick: K
 * cells per step), the last step reached at server time `now`, and the
 * step length. Tide: null (never sunk locally).
 */
function pathAt(battle, now) {
	const sea = battle.sea;
	const plan = clientSeaPlan(sea);
	if (plan) {
		if (plan.kind !== seaPlan.KINDS.FRONTS) return null;
		return {
			steps: seaPlan.frontSlots(plan.outerBand, plan.fronts).slots,
			reached: seaPlan.frontsStepAt(plan, now),
			stepMs: plan.stepMs,
		};
	}
	if (!(sea.cellMs > 0)) return null;
	const cells = seaSpiral(sea.outerBand).cells;
	return {
		steps: cells.map(c => [c]),
		reached: Math.min(cells.length - 1, Math.floor((now - sea.startsAt) / sea.cellMs)),
		stepMs: sea.cellMs,
	};
}

/**
 * Take the cells the blocks have reached (path step ≤ the blocks' at
 * server time `now`) off `board`, as the server does at the same moment.
 * Each cell goes once per battle; `rescanFrom` re-checks steps from that
 * index on (an update may have put one back). Ship squares are left to
 * the server, and Tide cells are never sunk here. Pure apart from
 * `board` and the progress marker.
 * @returns {string[]} keys removed
 */
export function sinkReachedCells(board, battle, now, { rescanFrom = null, pieces = null, piecesGone = null } = {}) {
	const sea = battle?.sea;
	const cells = board?.cells;
	if (!sea || !battle.centre || !cells || !Number.isFinite(now)) return [];
	const path = pathAt(battle, now);
	if (!path) return [];
	const { steps, reached } = path;
	const battleId = battle.id ?? battle.code ?? null;
	if (sunkThrough.battleId !== battleId) sunkThrough = { battleId, index: -1 };
	const from = rescanFrom === null || !Number.isFinite(rescanFrom)
		? sunkThrough.index + 1
		: Math.max(0, Math.min(sunkThrough.index + 1, rescanFrom));
	const gone = [];
	// Pieces standing there go under too, as on the server: waiting for
	// its update left whole armies standing on open water on a busy
	// device. (A ship's square keeps its crew: the server sinks ships.)
	const drowned = Array.isArray(pieces) && pieces.length > 0 ? new Set() : null;
	for (let i = from; i <= reached; i++) {
		for (const c of steps[i]) {
			const key = `${battle.centre.x + c.dx},${battle.centre.z + c.dz}`;
			const cell = cells[key];
			if (cell !== undefined && holdsShip(cell)) continue;
			if (drowned) drowned.add(key);
			if (cell === undefined) continue;
			delete cells[key];
			gone.push(key);
		}
	}
	if (drowned && drowned.size > 0) {
		for (let i = pieces.length - 1; i >= 0; i--) {
			const pos = pieces[i]?.position || pieces[i];
			if (!pos || !drowned.has(`${pos.x},${pos.z}`)) continue;
			const [piece] = pieces.splice(i, 1);
			if (Array.isArray(piecesGone)) piecesGone.push(piece);
		}
	}
	if (reached > sunkThrough.index) sunkThrough.index = reached;
	return gone;
}

/** Redraw the board soon, unless a server update gets there first. */
function scheduleBoardRedraw() {
	if (redrawTimer) return;
	redrawTimer = setTimeout(() => {
		redrawTimer = null;
		try {
			if (typeof window !== 'undefined' && typeof window.updateBoardVisuals === 'function') window.updateBoardVisuals();
		} catch (_e) { /* the next update redraws */ }
	}, LOCAL_SINK_REDRAW_MS);
}

function cancelBoardRedraw() {
	if (!redrawTimer) return;
	clearTimeout(redrawTimer);
	redrawTimer = null;
}

/**
 * The server time the sea is drawn (and sunk) at. While the connection
 * is down (`battle.seaHeld`, set by battleMode until the server has
 * told us its sea again) the sea stands still at the moment the drop
 * was noticed: a restarting server pauses its sea for the downtime, so
 * running on here would sink ground (and pieces) the server still has.
 * Exported for tests.
 */
export function seaClockNow(battle, nowArg) {
	const live = serverNow(battle, nowArg);
	const id = battle?.id ?? battle?.code ?? null;
	if (!battle?.seaHeld) {
		if (frozenAt && frozenAt.battleId === id) frozenAt = null;
		return live;
	}
	if (!frozenAt || frozenAt.battleId !== id) frozenAt = { battleId: id, at: live };
	return Math.min(live, frozenAt.at);
}

/**
 * Every server-stamped update: learn the server's clock from it, and
 * before it is drawn, keep the sea's cells sunk (the update redraws the
 * board, so ours can wait). Runs ahead of the game's own handler
 * (capture phase).
 */
export function onServerUpdate(event) {
	const detail = event?.detail;
	if (!detail || typeof detail !== 'object') return;
	const gameState = getGameState();
	const battle = gameState?.activeBattle;
	if (detail.timestamp != null) {
		const best = noteServerClock(detail.timestamp);
		if (battle?.sea && best !== null) battle.sea.clockOffset = best;
	}
	if (!detail.board) return;
	cancelBoardRedraw();
	if (!battle?.sea || (battle.id ?? battle.code ?? null) !== sunkThrough.battleId) return;
	// (the drawn sea time, as the frame loop: held at the halt in a
	// sudden death, so the rescan window lines up with what has sunk)
	const now = seaDrawTime(battle.sea, seaClockNow(battle));
	const path = pathAt(battle, now);
	if (!path) return;
	const back = Math.ceil(RESINK_WINDOW_MS / path.stepMs);
	sinkReachedCells(detail.board, battle, now, {
		rescanFrom: sunkThrough.index - back,
		pieces: Array.isArray(detail.chessPieces) ? detail.chessPieces : null,
	});
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
	window.addEventListener('gameupdate', onServerUpdate, true);
}

// ── Frame loop ──────────────────────────────────────────────────────────────

function frame() {
	rafId = null;
	const gameState = getGameState();
	const battle = gameState?.activeBattle;
	if (!battle?.sea) {
		stopSeaOverlay();
		return;
	}
	// Frozen for a server restart (js/ice/): the sea, its block and its
	// clock hold still; the server pauses the sea itself (sea.pauseSea)
	// and the thaw's snapshot carries on from there.
	if (gameState.frozen) {
		rafId = requestAnimationFrame(frame);
		return;
	}
	const now = seaClockNow(battle);
	// (sudden death: the sea drawn where it halted; the HUD counts on)
	const seaNow = seaDrawTime(battle.sea, now);
	const tide = seaKindOf(battle.sea) === 'tide';
	const wall = performance.now();
	// Each part on its own: one failing (rendering not ready yet) must
	// not freeze the others.
	try {
		drawBlocks(battle, seaNow);
		animateSplashes();
	} catch (_e) { /* rendering not ready yet */ }
	// The ground the blocks have reached goes now (after drawBlocks, which
	// splashes where there was ground). Never in Tide: the server decides.
	if (!tide) {
		try {
			const piecesGone = [];
			const cellsGone = sinkReachedCells(gameState.board, battle, seaNow, {
				pieces: Array.isArray(gameState.chessPieces) ? gameState.chessPieces : null,
				piecesGone,
			});
			if (cellsGone.length > 0 || piecesGone.length > 0) scheduleBoardRedraw();
		} catch (_e) { /* the server's update removes them */ }
	}
	if (wall - lastSlowFrame >= SLOW_FRAME_MS) {
		lastSlowFrame = wall;
		if (tide) {
			try { noteTide(battle, seaNow, wall); } catch (_e) { /* rendering not ready yet */ }
		}
		try {
			const shown = seaHudText(battle.sea, now);
			// Offline: the sea waits (seaClockNow), and says so.
			const text = shown && battle.seaHeld ? `${shown} · ❄ paused` : shown;
			if (text) {
				const hud = ensureHud();
				setHudText(hud, text, wall);
				// (red while sudden death runs: index.html #tetches-sea-hud[data-sudden])
				const sudden = String(suddenDeathRunning(battle.sea, now));
				if (hud.dataset.sudden !== sudden) hud.dataset.sudden = sudden;
				if (battle.edition === 'viking') keepClearOfActionStack(hud);
			} else removeHud();
		} catch (_e) { /* no document yet */ }
		try { drawTiles(battle, seaNow, suddenDeathRunning(battle.sea, now)); } catch (_e) { /* rendering not ready yet */ }
		try { drawEdge(battle, seaNow); } catch (_e) { /* rendering not ready yet */ }
		if (tide) {
			try { drawWallHint(battle, seaNow); } catch (_e) { /* rendering not ready yet */ }
			try { drawBraces(battle, seaNow); } catch (_e) { /* rendering not ready yet */ }
		}
	}
	rafId = requestAnimationFrame(frame);
}

/** Start the sea visuals for the battle now in view (idempotent). */
export function startSeaOverlay() {
	if (rafId) return;
	lastSlowFrame = 0;
	rafId = requestAnimationFrame(frame);
}

/** Remove the sea visuals (leaving or switching battles). */
export function stopSeaOverlay() {
	if (rafId) {
		cancelAnimationFrame(rafId);
		rafId = null;
	}
	clearTiles();
	clearEdge();
	clearWallHint();
	clearBraces();
	removeBlocks();
	clearSplashes();
	cancelBoardRedraw();
	sunkThrough = { battleId: null, index: -1 };
	tideSeen = { battleId: null, floods: null, held: null };
	holdNote = { text: '', until: 0 };
	frozenAt = null;
	if (group?.parent) group.parent.remove(group);
	group = null;
	removeHud();
}
