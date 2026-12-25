#!/data/data/com.termux/files/usr/bin/bash
# Rora setup: run inside Termux on the old phone.
#   curl -fsSL https://hsk-555.github.io/rora/setup.sh | bash
# Safe to run again (it never overwrites your config.json).
set -e
BASE="${RORA_BASE:-https://hsk-555.github.io/rora}"
echo "== Rora setup =="
echo "1/4 Installing Node.js and Termux:API tools (a few minutes the first time)…"
pkg update -y >/dev/null 2>&1 || true
pkg install -y nodejs termux-api >/dev/null
echo "2/4 Downloading the Rora files…"
mkdir -p ~/rora ~/rora/jobs ~/media
cd ~/rora
for f in rora.mjs movies.mjs rora.sh config.example.json; do curl -fsSL "$BASE/$f" -o "$f"; done
chmod +x rora.sh
[ -f config.json ] || cp config.example.json config.json
ln -sf ~/rora/rora.sh "$PREFIX/bin/rora"
echo "3/4 Start automatically when Termux opens (and after a reboot if Termux:Boot is installed)…"
grep -q "rora autostart" ~/.bashrc 2>/dev/null || cat >> ~/.bashrc <<'EOF'

# rora autostart: opening Termux starts Rora if it isn't running
rora start >/dev/null 2>&1
EOF
mkdir -p ~/.termux/boot
printf '#!/data/data/com.termux/files/usr/bin/sh\ntermux-wake-lock\nrora start\n' > ~/.termux/boot/rora.sh
chmod +x ~/.termux/boot/rora.sh
echo "4/4 Starting…"
rora start
echo
echo "Done! Next:"
echo "  • Telegram: run  rora telegram  and paste your bot token from @BotFather"
echo "  • Test:     rora test psc   |   rora send \"hello\""
echo "  • Movies:   copy videos into ~/media, open http://<phone-ip>:8090 on the TV"
echo "  • Keep it alive: Termux notification → 'Acquire wakelock'; Settings → Battery → Termux → no restrictions"
