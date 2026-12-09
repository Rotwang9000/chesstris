/**
 * The realm turned to ice, in the scene: every mesh's material drifts
 * toward a pale icy blue with a cold sheen, and the sea goes whiter.
 * Thawing runs it back and then restores every value exactly as it was.
 *
 * Materials are changed in place (no clones, nothing new to dispose)
 * and remembered in one Map that is emptied on thaw, so a freeze leaves
 * nothing behind. A material someone else recoloured while frozen (a
 * board update, a highlight) keeps their colour: only values still
 * exactly as the ice left them are put back.
 *
 * `freeze` is called again every so often while frozen (iceFreeze.js),
 * so meshes that arrive during the freeze (a late board update) ice too.
 */

const ICE_COLOR = 0xdcefff;      // pale ice
const ICE_GLOW = 0x5d86a8;       // the cold sheen (emissive)
const SEA_ICE = 0xeef7ff;        // a frozen sea is nearly white
const TINT = 0.6;                // how far toward ice, at full freeze
const SEA_TINT = 0.78;
const GLOW = 0.32;
const ROUGHNESS = 0.22;          // ice is glossy
const WATER_NAMES = new Set(['tetches-water', 'tetches-water-glow']);

/**
 * @param {Object} THREE
 */
export function createIceScene(THREE) {
	/** material → { orig: {...}, applied: {...}, sea: boolean } */
	const iced = new Map();
	let amount = 0;
	const ice = THREE ? new THREE.Color(ICE_COLOR) : null;
	const seaIce = THREE ? new THREE.Color(SEA_ICE) : null;
	const glow = THREE ? new THREE.Color(ICE_GLOW) : null;

	function remember(material, sea) {
		if (!material || iced.has(material)) return null;
		if (material.userData && material.userData.noIce) return null;
		if (!material.color || typeof material.color.clone !== 'function') return null;
		const orig = {
			color: material.color.clone(),
			emissive: material.emissive && typeof material.emissive.clone === 'function' ? material.emissive.clone() : null,
			emissiveIntensity: material.emissiveIntensity,
			roughness: material.roughness,
		};
		const entry = { orig, applied: null, sea };
		iced.set(material, entry);
		return entry;
	}

	function untouched(material, entry) {
		const a = entry.applied;
		if (!a) return true;
		if (!material.color.equals(a.color)) return false;
		if (a.emissive && material.emissive && !material.emissive.equals(a.emissive)) return false;
		return true;
	}

	function paint(material, entry, t) {
		if (!untouched(material, entry)) return;   // someone else's colour now
		const { orig } = entry;
		material.color.copy(orig.color).lerp(entry.sea ? seaIce : ice, (entry.sea ? SEA_TINT : TINT) * t);
		if (orig.emissive && material.emissive) {
			material.emissive.copy(orig.emissive).lerp(glow, GLOW * t);
			if (typeof orig.emissiveIntensity === 'number') {
				material.emissiveIntensity = orig.emissiveIntensity + (Math.max(1, orig.emissiveIntensity) - orig.emissiveIntensity) * t;
			}
		}
		if (typeof orig.roughness === 'number') {
			material.roughness = orig.roughness + (Math.min(orig.roughness, ROUGHNESS) - orig.roughness) * t;
		}
		entry.applied = {
			color: material.color.clone(),
			emissive: material.emissive ? material.emissive.clone() : null,
		};
	}

	function restore(material, entry) {
		if (!untouched(material, entry)) return;
		const { orig } = entry;
		material.color.copy(orig.color);
		if (orig.emissive && material.emissive) material.emissive.copy(orig.emissive);
		if (typeof orig.emissiveIntensity === 'number') material.emissiveIntensity = orig.emissiveIntensity;
		if (typeof orig.roughness === 'number') material.roughness = orig.roughness;
	}

	function eachMaterial(scene, fn) {
		if (!scene || typeof scene.traverse !== 'function') return;
		scene.traverse((obj) => {
			if (!obj || !obj.isMesh || !obj.material) return;
			const sea = WATER_NAMES.has(obj.name) || !!(obj.userData && obj.userData.isWaterPlane);
			const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
			for (const m of mats) fn(m, sea);
		});
	}

	return {
		/** Ice everything in the scene (and anything new since the last call). */
		freeze(scene, t = 1) {
			if (!ice) return 0;
			amount = t;
			let added = 0;
			eachMaterial(scene, (m, sea) => {
				const entry = remember(m, sea);
				if (entry) { paint(m, entry, amount); added++; }
			});
			return added;
		},
		/** Set how frozen (0..1) everything already iced looks. */
		setAmount(t) {
			amount = Math.max(0, Math.min(1, t));
			for (const [m, entry] of iced) paint(m, entry, amount);
		},
		/** Back exactly as it was; forget everything. */
		restore() {
			for (const [m, entry] of iced) restore(m, entry);
			iced.clear();
			amount = 0;
		},
		size() { return iced.size; },
		amount() { return amount; },
	};
}
