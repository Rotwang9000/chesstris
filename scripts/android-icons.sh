#!/usr/bin/env bash
# Android launcher icons and splash screens for the Capacitor app,
# made from public/img/icon-512x512.png (dark rounded square, yellow crown).
#
#   • ic_launcher.png / ic_launcher_round.png — legacy icons (Android < 8)
#   • ic_launcher_foreground.png — the crown alone, centred in the adaptive
#     icon's 66/108 safe zone, over the dark ic_launcher_background colour
#   • splash.png — the crown on the dark background, every density/orientation
#
# Needs ImageMagick (`convert`). Run from the repo root after `npx cap add android`.
set -euo pipefail

SRC=public/img/icon-512x512.png
RES=android/app/src/main/res
BG='#15151F'
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# The crown: the yellow shape cut out of the icon, background made transparent.
convert "$SRC" -crop 304x208+104+200 +repage -fuzz 20% -transparent 'rgb(21,21,31)' "$TMP/crown.png"

declare -A LEGACY=([mdpi]=48 [hdpi]=72 [xhdpi]=96 [xxhdpi]=144 [xxxhdpi]=192)
declare -A ADAPTIVE=([mdpi]=108 [hdpi]=162 [xhdpi]=216 [xxhdpi]=324 [xxxhdpi]=432)

for d in "${!LEGACY[@]}"; do
	s=${LEGACY[$d]}
	dir="$RES/mipmap-$d"
	convert "$SRC" -resize "${s}x${s}" "$dir/ic_launcher.png"
	# Round: the dark disc with the crown at the same proportions.
	convert -size "${s}x${s}" xc:none -fill "$BG" -draw "circle $((s/2)),$((s/2)) $((s/2)),0" \
		\( "$TMP/crown.png" -resize "$((s*55/100))x" \) -gravity center -composite "$dir/ic_launcher_round.png"
	a=${ADAPTIVE[$d]}
	# Crown ~50% of the full adaptive canvas: inside the 66/108 safe circle.
	convert -size "${a}x${a}" xc:none \( "$TMP/crown.png" -resize "$((a*50/100))x" \) \
		-gravity center -composite "$dir/ic_launcher_foreground.png"
done

# Adaptive-icon background colour.
cat > "$RES/values/ic_launcher_background.xml" <<EOF
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">$BG</color>
</resources>
EOF

# Splash screens: crown centred on the dark background, keeping each file's size.
for f in "$RES"/drawable*/splash.png; do
	read -r w h < <(identify -format '%w %h\n' "$f")
	m=$(( w < h ? w : h ))
	convert -size "${w}x${h}" "xc:$BG" \( "$TMP/crown.png" -resize "$((m*30/100))x" \) \
		-gravity center -composite "$f"
done

echo "android-icons: icons and splash screens written under $RES"
