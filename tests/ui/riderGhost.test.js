/**
 * @jest-environment jsdom
 *
 * Viking longships: a piece aboard must be easy to see. Reported
 * 2026-11-26 (an enemy knight raiding from its ship was lost behind the
 * sail; its square looked empty). A rider now stands bigger on the deck
 * and wears a "ghost": an owner-coloured copy of its meshes drawn only
 * where something (sail, hull, island) is in front of it. The ghost
 * must never take a tap, cast a shadow or survive the piece stepping
 * ashore, must share materials, and must not go down with a drowned
 * stand-in.
 */

import * as THREE from 'three';

jest.mock('../../public/js/viking/longship.js', () => ({
	buildLongship: jest.fn((T, opts) => {
		const g = new T.Group();
		const sailGeo = new T.PlaneGeometry(1, 1, 2, 2);
		const n = sailGeo.attributes.position.count;
		const col = new Float32Array(n * 3);
		const a = new T.Color(opts.sailColour);
		for (let i = 0; i < n; i++) col.set([a.r, a.g, a.b], i * 3);
		sailGeo.setAttribute('color', new T.BufferAttribute(col, 3));
		const sail = new T.Mesh(sailGeo, new T.MeshBasicMaterial({ vertexColors: true }));
		sail.name = 'sail';
		g.add(sail);
		const oars = new T.InstancedMesh(new T.BoxGeometry(1, 0.02, 0.02), new T.MeshBasicMaterial(), 2);
		oars.name = 'oars';
		g.add(oars);
		g.userData = { sail, oars, oarData: [{ pivot: [0.7, 0.3, 0], side: 1, yaw: 0.2, dip: 0.1 }, { pivot: [-0.7, 0.3, 0], side: -1, yaw: 0.2, dip: 0.1 }] };
		return g;
	}),
}));

beforeAll(() => {
	const ctx = new Proxy({}, {
		get: (_t, k) => (k === 'createRadialGradient' || k === 'createLinearGradient') ? () => ({ addColorStop() {} }) : () => {},
		set: () => true,
	});
	HTMLCanvasElement.prototype.getContext = function () { return ctx; };
	window.THREE = THREE;
});

const shipItem = (over = {}) => ({ type: 'ship', shipId: 's1', player: 'p1', battleId: 'b', homeSeatId: 'p1', readyAt: 0, ...over });

describe('a rider reads aboard its longship', () => {
	let R; let L; let ctx; let gameState; let boardGroup; let pieces;
	beforeEach(async () => {
		jest.resetModules();
		ctx = await import('../../public/js/gameContext.js');
		R = await import('../../public/js/viking/shipRenderer.js');
		L = await import('../../public/js/viking/shipLayout.js');
		boardGroup = new THREE.Group();
		pieces = new THREE.Group();
		ctx.setChessPiecesGroup(pieces);
		gameState = {
			localPlayerId: 'p1',
			activeBattle: { id: 'b1', edition: 'viking' },
			players: { p1: { battleId: 'b1', color: '#4488dd' }, p2: { battleId: 'b1', color: '#d03cc8' } },
			board: { cells: {} },
		};
	});

	const cellsWithShip = () => {
		const out = {};
		for (const [k, v] of Object.entries(gameState.board.cells)) if (v.some(i => i.type === 'ship')) out[k] = v;
		return out;
	};
	function pieceMesh(id, userData = {}) {
		const mesh = new THREE.Group();
		const body = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.6, 0.3), new THREE.MeshStandardMaterial({ color: 0xd03cc8 }));
		body.name = 'body';
		const hit = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.7, 0.7), new THREE.MeshBasicMaterial({ colorWrite: false }));
		hit.name = 'raycast-hitbox';
		mesh.add(body, hit);
		mesh.userData = { type: 'chessPiece', id, player: 'p2', position: { x: 0, z: -1 }, ...userData };
		return { mesh, body };
	}
	function board(id = 'n', userData) {
		gameState.board.cells = { '0,-1': [shipItem(), { type: 'chess', pieceId: id }] };
		R.syncShips(gameState, boardGroup, THREE, cellsWithShip());
		const { mesh, body } = pieceMesh(id, userData);
		pieces.add(mesh);
		R.animateShips(new THREE.Scene(), gameState, 16);
		return { mesh, body, e: R._shipRendererState().ships.get('s1') };
	}
	const ghostsOf = (root) => {
		const out = [];
		root.traverse(o => { if (o.userData && o.userData.vkRiderGhost) out.push(o); });
		return out;
	};

	test('passengers stand bigger than the old 0.56, and still under full size', () => {
		expect(L.PASSENGER_SCALE).toBeGreaterThanOrEqual(0.7);
		for (const s of L.SHIP_STYLES) {
			expect(L.shipFit(s).passengerScale).toBeGreaterThanOrEqual(0.7);
			expect(L.shipFit(s).passengerScale).toBeLessThan(0.8);
		}
	});

	test('a rider wears one ghost per mesh, in its own colour, seen only where it is hidden', () => {
		const { mesh, body } = board('n', { color: 0xd03cc8 });
		const ghosts = ghostsOf(mesh);
		expect(ghosts).toHaveLength(1);                     // the body, not the tap hitbox
		const g = ghosts[0];
		expect(g.parent).toBe(body);
		expect(g.geometry).toBe(body.geometry);             // shared, nothing new uploaded
		expect(g.material.depthFunc).toBe(THREE.GreaterDepth);
		expect(g.material.depthWrite).toBe(false);
		expect(g.material.transparent).toBe(true);
		expect(g.material.opacity).toBeCloseTo(R.RIDER_GHOST_OPACITY);
		expect(g.material.color.getHex()).toBe(R.riderGhostColour(0xd03cc8));
		expect(g.castShadow).toBe(false);
		// the piece's own look is the matte deck finish, untouched by the ghost
		expect(body.material.userData.vikingMatte).toBe(true);
	});

	test('the ghost never takes a tap meant for the piece or the ship', () => {
		const { mesh } = board();
		const g = ghostsOf(mesh)[0];
		const hits = [];
		g.raycast(new THREE.Raycaster(new THREE.Vector3(0, 5, 0), new THREE.Vector3(0, -1, 0)), hits);
		expect(hits).toHaveLength(0);
		mesh.updateMatrixWorld(true);
		const all = new THREE.Raycaster(new THREE.Vector3(mesh.position.x, 5, mesh.position.z), new THREE.Vector3(0, -1, 0))
			.intersectObject(mesh, true);
		expect(all.some(h => h.object.userData && h.object.userData.vkRiderGhost)).toBe(false);
	});

	test('riders of one colour share one ghost material; a carried rider is not re-ghosted each frame', () => {
		const a = board('a', { color: 0xd03cc8 });
		R.animateShips(new THREE.Scene(), gameState, 16);
		R.animateShips(new THREE.Scene(), gameState, 16);
		expect(ghostsOf(a.mesh)).toHaveLength(1);
		const b = pieceMesh('b', { color: 0xd03cc8 });
		gameState.board.cells['0,-1'].push({ type: 'chess', pieceId: 'b' });
		pieces.add(b.mesh);
		R.animateShips(new THREE.Scene(), gameState, 16);
		expect(ghostsOf(b.mesh)[0].material).toBe(ghostsOf(a.mesh)[0].material);
	});

	test('with no colour of its own the ghost takes the army seat colour (a dark army lifted)', () => {
		const { mesh } = board('n', { color: undefined });
		expect(ghostsOf(mesh)[0].material.color.getHex()).toBe(R.riderGhostColour(0xd03cc8));
		expect(R.riderGhostColour(0x101010)).not.toBe(0x101010);
		expect(R.riderGhostColour(0x4488dd)).toBe(R.haloColour(0x4488dd));
	});

	test('stepping ashore takes the ghost off with the rim', () => {
		const { mesh } = board();
		expect(ghostsOf(mesh)).toHaveLength(1);
		mesh.userData.position = { x: 3, z: 3 };
		gameState.board.cells['0,-1'] = [shipItem()];
		gameState.board.cells['3,3'] = [{ type: 'chess', pieceId: 'n' }];
		R.animateShips(new THREE.Scene(), gameState, 16);
		expect(ghostsOf(mesh)).toHaveLength(0);
		let rims = 0;
		mesh.traverse(o => { if (o.userData && o.userData.vkOutline) rims++; });
		expect(rims).toBe(0);
	});

	test("a retro piece's letter sprite gets a ghost letter too, once, and loses it ashore", () => {
		gameState.board.cells = { '0,-1': [shipItem(), { type: 'chess', pieceId: 'r' }] };
		R.syncShips(gameState, boardGroup, THREE, cellsWithShip());
		const { mesh } = pieceMesh('r', { color: 0xd03cc8 });
		const tex = new THREE.Texture();
		const letter = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
		letter.scale.set(0.75, 0.75, 1);
		mesh.add(letter);
		pieces.add(mesh);
		R.animateShips(new THREE.Scene(), gameState, 16);
		R.animateShips(new THREE.Scene(), gameState, 16);
		const sg = letter.children.filter(c => c.userData && c.userData.vkRiderGhost);
		expect(sg).toHaveLength(1);
		expect(sg[0].isSprite).toBe(true);
		expect(sg[0].material.map).toBe(tex);
		expect(sg[0].material.depthFunc).toBe(THREE.GreaterDepth);
		const hits = [];
		sg[0].raycast(new THREE.Raycaster(), hits);
		expect(hits).toHaveLength(0);
		mesh.userData.position = { x: 3, z: 3 };
		gameState.board.cells['0,-1'] = [shipItem()];
		gameState.board.cells['3,3'] = [{ type: 'chess', pieceId: 'r' }];
		R.animateShips(new THREE.Scene(), gameState, 16);
		expect(letter.children).toHaveLength(0);
		expect(letter.userData.vkGhosted).toBeUndefined();
	});

	test("the banner (and any old beacon parts) over a marked raider keep their own look: no matte, rim or ghost", () => {
		const { mesh } = pieceMesh('m', { color: 0xd03cc8 });
		const beacon = new THREE.Group();
		beacon.name = 'threat-beacon';
		const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 7, 8, 1, true), new THREE.MeshBasicMaterial({ color: 0xff2020 }));
		const ring = new THREE.Mesh(new THREE.RingGeometry(0.3, 0.4, 16), new THREE.MeshBasicMaterial({ color: 0xff2020 }));
		ring.name = 'threat-ring';
		const banner = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.Texture() }));
		banner.name = 'threat-banner';
		beacon.add(beam, ring, banner);
		mesh.add(beacon);
		gameState.board.cells = { '0,-1': [shipItem(), { type: 'chess', pieceId: 'm' }] };
		R.syncShips(gameState, boardGroup, THREE, cellsWithShip());
		pieces.add(mesh);
		R.animateShips(new THREE.Scene(), gameState, 16);
		R.animateShips(new THREE.Scene(), gameState, 16);
		for (const part of [beam, ring]) {
			expect(part.children).toHaveLength(0);
			expect(part.userData.vkOrigMat).toBeUndefined();
			expect(part.material.color.getHex()).toBe(0xff2020);
		}
		expect(banner.children).toHaveLength(0);
		expect(banner.userData.vkGhosted).toBeUndefined();
		expect(ghostsOf(mesh).length).toBeGreaterThan(0);              // the piece itself still has its ghost
	});

	test('a drowned stand-in goes under without its ghost', () => {
		const { e } = board('q');
		window.dispatchEvent(new CustomEvent('tetches:ship', { detail: { kind: 'sunk', shipId: 's1', passengerId: 'q' } }));
		const drowned = e.float.children.filter(c => c.userData?.type === 'drownedPassenger');
		expect(drowned).toHaveLength(1);
		expect(ghostsOf(drowned[0])).toHaveLength(0);
		let found = false;
		drowned[0].traverse(o => { if (o.name === 'vk-outline-ghost') found = true; });
		expect(found).toBe(false);
	});
});

describe('a sail wears its ruler\'s army colour', () => {
	test('in the shared world too, as the pieces aboard do', async () => {
		jest.resetModules();
		const R = await import('../../public/js/viking/shipRenderer.js');
		// (2026-12-03: a pink knight rode a green-sailed ship: world sails
		// took the hashed palette colour, pieces the ruler's own)
		const gs = { localPlayerId: 'me', players: { w1: { color: '#d03cc8' }, w2: { color: 0x22aa44 } } };
		expect(R.seatColour(gs, { player: 'w1' })).toBe(0xd03cc8);
		expect(R.seatColour(gs, { player: 'w2' })).toBe(0x22aa44);
		// no record colour: the palette as before
		expect(Number.isFinite(R.seatColour(gs, { player: 'nobody' }))).toBe(true);
	});
});
