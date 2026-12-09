/**
 * The frost on the glass while the realm is frozen (iceFreeze.js): a
 * frosted vignette with crystalline edges, a calm banner, and — on
 * thaw — hairline cracks that open as the frost melts away (~1 s).
 *
 * The overlay also takes every pointer event (nothing on the board can
 * be clicked or tapped while frozen); keys are held back by iceFreeze.
 */

export const ICE_BANNER_TEXT = '❄ The realm is frozen for a moment — back shortly';

/** The banner during the hold after a restart (null: the plain banner). */
export function iceCountdownText(seconds) {
	if (seconds === null || seconds === undefined) return ICE_BANNER_TEXT;
	const n = Math.max(0, Math.ceil(Number(seconds) || 0));
	return n > 0 ? `❄ Thawing in ${n}…` : '❄ Thawing…';
}

const OVERLAY_ID = 'ice-frost';
const BANNER_ID = 'ice-banner';
const STYLE_ID = 'ice-frost-style';

// Frost crystals for the edges: a few dendrites, drawn once as an SVG
// tile and laid along the borders by the mask below.
const CRYSTALS_SVG = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180">
<g fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="1" stroke-linecap="round">
<path d="M30 20 L30 64 M30 34 L20 26 M30 34 L40 26 M30 48 L18 40 M30 48 L42 40 M30 58 L24 54 M30 58 L36 54"/>
<path d="M120 40 L150 70 M130 50 L130 38 M130 50 L142 50 M140 60 L140 48 M140 60 L152 60"/>
<path d="M80 120 L80 160 M80 132 L70 124 M80 132 L90 124 M80 146 L68 138 M80 146 L92 138"/>
<path d="M150 130 L120 160 M140 140 L140 128 M140 140 L128 140 M130 150 L130 138 M130 150 L118 150"/>
<path d="M60 80 L100 80 M70 80 L64 72 M70 80 L64 88 M90 80 L96 72 M90 80 L96 88"/>
</g>
<g fill="rgba(255,255,255,0.35)"><circle cx="30" cy="20" r="1.4"/><circle cx="150" cy="70" r="1.2"/><circle cx="80" cy="160" r="1.3"/><circle cx="100" cy="80" r="1"/></g>
</svg>`);

// Cracks for the thaw: hairlines from the centre out, drawn in as the
// frost goes (stroke-dashoffset), then gone with it.
const CRACKS_SVG = `<svg class="ice-cracks" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
<g fill="none" stroke="rgba(255,255,255,0.85)" stroke-width="0.22" stroke-linecap="round" stroke-linejoin="round">
<path pathLength="1" d="M50 50 L41 38 L36 22 L28 9 L24 0"/>
<path pathLength="1" d="M50 50 L62 41 L76 37 L88 26 L100 22"/>
<path pathLength="1" d="M50 50 L57 63 L60 78 L69 90 L72 100"/>
<path pathLength="1" d="M50 50 L37 57 L22 58 L10 67 L0 70"/>
<path pathLength="1" d="M41 38 L30 40 L18 33"/>
<path pathLength="1" d="M62 41 L64 28 L72 16"/>
<path pathLength="1" d="M57 63 L70 64 L82 74"/>
<path pathLength="1" d="M37 57 L34 70 L25 82"/>
</g></svg>`;

const CSS = `
#${OVERLAY_ID} {
	position: fixed; inset: 0; z-index: 99990; pointer-events: auto; cursor: default;
	background:
		radial-gradient(ellipse at 50% 50%, rgba(210,235,255,0) 52%, rgba(205,230,250,0.22) 72%, rgba(232,245,255,0.55) 92%, rgba(245,251,255,0.72) 100%),
		linear-gradient(180deg, rgba(200,228,250,0.10), rgba(200,228,250,0.06));
	box-shadow: inset 0 0 60px 18px rgba(235,246,255,0.55), inset 0 0 6px 2px rgba(255,255,255,0.7);
	backdrop-filter: saturate(0.75) brightness(1.04);
	-webkit-backdrop-filter: saturate(0.75) brightness(1.04);
	opacity: 0; transition: opacity 700ms ease-out;
}
#${OVERLAY_ID}.ice-on { opacity: 1; }
#${OVERLAY_ID}::before {
	content: ''; position: absolute; inset: 0; pointer-events: none;
	background-image: url("data:image/svg+xml,${CRYSTALS_SVG}");
	background-size: 180px 180px;
	-webkit-mask-image: radial-gradient(ellipse at 50% 50%, transparent 58%, #000 88%);
	mask-image: radial-gradient(ellipse at 50% 50%, transparent 58%, #000 88%);
	opacity: 0.75;
}
#${OVERLAY_ID} .ice-cracks {
	position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; opacity: 0;
}
#${OVERLAY_ID} .ice-cracks path { stroke-dasharray: 1; stroke-dashoffset: 1; }
#${OVERLAY_ID}.ice-thawing { opacity: 0; transition: opacity 650ms ease-in 300ms; pointer-events: none; }
#${OVERLAY_ID}.ice-thawing .ice-cracks { opacity: 1; transition: opacity 200ms; }
#${OVERLAY_ID}.ice-thawing .ice-cracks path { stroke-dashoffset: 0; transition: stroke-dashoffset 420ms ease-out; }
#${BANNER_ID} {
	position: fixed; left: 0; right: 0; margin: 0 auto; width: max-content; top: 16%; z-index: 99991;
	padding: 10px 18px; border-radius: 10px; max-width: min(88vw, 520px); text-align: center;
	font: 600 16px/1.35 Georgia, 'Times New Roman', serif; letter-spacing: 0.01em;
	color: #20405e; background: rgba(240,248,255,0.86);
	border: 1px solid rgba(255,255,255,0.9);
	box-shadow: 0 4px 18px rgba(40,80,120,0.25), inset 0 0 12px rgba(200,230,255,0.8);
	pointer-events: none; opacity: 0; transition: opacity 500ms ease-out;
}
#${BANNER_ID}.ice-on { opacity: 1; }
#${BANNER_ID}.ice-thawing { opacity: 0; transition: opacity 400ms ease-in; }
@media (prefers-reduced-motion: reduce) {
	#${OVERLAY_ID}, #${BANNER_ID}, #${OVERLAY_ID} .ice-cracks path { transition: none !important; }
}
`;

/**
 * Top HUD items the banner never covers: the sea readout always (it is
 * top centre, like the banner); the rest only where they reach into the
 * banner's column (on a phone the Next panel and the Longship button do;
 * on a wide screen they sit off to the side).
 */
const CLEAR_ALWAYS = ['#tetches-sea-hud'];
const CLEAR_IN_COLUMN = ['#next-tetromino-display', '#turn-action-stack', '#longship-button',
	'#hud-menu-toggle', '#audio-mute-toggle', '#activity-log-toggle', '.game-title'];
/** The banner's usual place, as a share of the screen height. */
const BANNER_TOP_SHARE = 0.16;
/** Past this share of the screen it stops avoiding the side HUD (a squat screen). */
const BANNER_TOP_MAX_SHARE = 0.5;

/**
 * Where the banner goes (CSS px from the top): its usual 16% down, or
 * just under the top HUD that would otherwise sit behind it.
 * @param {Document} [doc]
 * @param {{left:number, right:number}} [column] the banner's span across
 *   the screen (default: the middle third)
 */
export function iceBannerTop(doc = typeof document !== 'undefined' ? document : null, column = null) {
	const win = doc && doc.defaultView;
	const vh = (win && win.innerHeight) || 0;
	const vw = (win && win.innerWidth) || 0;
	const span = column || { left: vw / 3, right: (vw * 2) / 3 };
	let top = Math.round(vh * BANNER_TOP_SHARE);
	const rectOf = (sel) => {
		const el = doc && doc.querySelector(sel);
		if (!el || typeof el.getBoundingClientRect !== 'function') return null;
		const r = el.getBoundingClientRect();
		return r.height > 0 && r.bottom > 0 ? r : null;
	};
	for (const sel of CLEAR_ALWAYS) {
		const r = rectOf(sel);
		if (r) top = Math.max(top, Math.round(r.bottom + 10));
	}
	for (const sel of CLEAR_IN_COLUMN) {
		const r = rectOf(sel);
		if (!r || r.right <= span.left || r.left >= span.right) continue;
		const below = Math.round(r.bottom + 10);
		if (below <= vh * BANNER_TOP_MAX_SHARE) top = Math.max(top, below);
	}
	return top;
}

function placeBanner(doc, banner) {
	try {
		// (its own span across the screen; centred, so only its width matters)
		const r = banner.getBoundingClientRect();
		const column = r && r.width > 0 ? { left: r.left, right: r.right } : null;
		banner.style.top = `${iceBannerTop(doc, column)}px`;
	} catch (_e) { /* no layout */ }
}

function ensureStyle(doc) {
	if (doc.getElementById(STYLE_ID)) return;
	const style = doc.createElement('style');
	style.id = STYLE_ID;
	style.textContent = CSS;
	(doc.head || doc.documentElement).appendChild(style);
}

/**
 * @param {Document} [doc]
 */
export function createIceOverlay(doc = typeof document !== 'undefined' ? document : null) {
	let removeTimer = null;
	const swallow = (e) => { e.preventDefault(); e.stopPropagation(); };

	function remove() {
		if (removeTimer) { clearTimeout(removeTimer); removeTimer = null; }
		if (!doc) return;
		for (const id of [OVERLAY_ID, BANNER_ID]) {
			const el = doc.getElementById(id);
			if (el && el.parentNode) el.parentNode.removeChild(el);
		}
	}

	return {
		show() {
			if (!doc || !doc.body) return;
			remove();
			ensureStyle(doc);
			const frost = doc.createElement('div');
			frost.id = OVERLAY_ID;
			frost.setAttribute('aria-hidden', 'true');
			frost.innerHTML = CRACKS_SVG;
			// Nothing under the frost can be pressed, scrolled or zoomed.
			for (const type of ['pointerdown', 'pointerup', 'click', 'dblclick', 'wheel', 'touchstart', 'touchmove', 'contextmenu']) {
				frost.addEventListener(type, swallow, { passive: false });
			}
			const banner = doc.createElement('div');
			banner.id = BANNER_ID;
			banner.setAttribute('role', 'status');
			banner.setAttribute('aria-live', 'polite');
			banner.textContent = ICE_BANNER_TEXT;
			doc.body.appendChild(frost);
			doc.body.appendChild(banner);
			placeBanner(doc, banner);
			// (next frame, so the fade-in runs)
			const on = () => { frost.classList.add('ice-on'); banner.classList.add('ice-on'); };
			if (typeof requestAnimationFrame === 'function') requestAnimationFrame(on); else on();
		},
		/** Crack and melt away over `ms`, then remove. */
		melt(ms = 1000) {
			if (!doc) return;
			const frost = doc.getElementById(OVERLAY_ID);
			const banner = doc.getElementById(BANNER_ID);
			if (frost) { frost.classList.remove('ice-on'); frost.classList.add('ice-thawing'); }
			if (banner) { banner.classList.remove('ice-on'); banner.classList.add('ice-thawing'); }
			if (removeTimer) clearTimeout(removeTimer);
			removeTimer = setTimeout(remove, ms);
		},
		/**
		 * The hold after a restart: `seconds` left ("❄ Thawing in 3…"),
		 * 0 for "❄ Thawing…", null for the plain frozen banner.
		 */
		setCountdown(seconds) {
			if (!doc) return;
			const banner = doc.getElementById(BANNER_ID);
			if (!banner) return;
			const text = iceCountdownText(seconds);
			// (an aria-live region: written only when the words change, so a
			// screen reader says each second once, not four times)
			if (banner.textContent === text) return;
			banner.textContent = text;
			// (the sea readout may have come or moved since the frost went on)
			placeBanner(doc, banner);
		},
		remove,
		isShown() { return !!(doc && doc.getElementById(OVERLAY_ID)); },
	};
}
