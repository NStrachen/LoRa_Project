#!/usr/bin/env bash
# One-time Raspberry Pi setup. From the meshmap folder:
#   bash deploy/install-pi.sh              # desktop icon (start it yourself, see packets live)
#   bash deploy/install-pi.sh --autostart  # also start in the background on every boot
set -euo pipefail
cd "$(dirname "$0")/.."
DIR="$(pwd)"; ME="$(whoami)"

echo "== Packages"
sudo apt-get install -y python3-venv >/dev/null
sudo usermod -aG dialout "$ME"                 # permission to open the USB radio

echo "== Turning off the old meshmap services (they hold the radio)"
sudo systemctl disable --now meshmap-gateway meshmap-web 2>/dev/null || true

echo "== Python environment + meshtastic library (one time)"
python3 run.py --help >/dev/null 2>&1 || true   # quick syntax check
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/pip install -q -r requirements.txt

echo "== Desktop icons"
chmod +x start.sh run.py
make_icon() {   # file name, label, extra arguments
  for target in "$HOME/Desktop" "$HOME/.local/share/applications"; do
    mkdir -p "$target"
    cat > "$target/$1.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=$2
Comment=Buoy collector + map
Exec=$DIR/start.sh $3
Icon=applications-science
Terminal=true
Categories=Science;
DESK
    chmod +x "$target/$1.desktop"
  done
  gio set "$HOME/Desktop/$1.desktop" metadata::trusted true 2>/dev/null || true
}
make_icon meshmap "Meshmap" ""
make_icon meshmap-demo "Meshmap Demo (simulated)" "--simulate"

if [ "${1:-}" = "--autostart" ]; then
  echo "== Start on boot"
  sed -e "s#/home/pi/meshmap#$DIR#g" -e "s#^User=pi#User=$ME#" deploy/meshmap.service \
    | sudo tee /etc/systemd/system/meshmap.service >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl enable --now meshmap
  echo "Running in the background. Live radio log:  journalctl -u meshmap -f"
fi

echo
echo "Done. Double-click 'Meshmap' on the desktop to start it"
echo "(or 'Meshmap Demo' for simulated buoys, no radio needed)."
echo "Map: http://$(hostname -I | awk '{print $1}'):8000"
echo "(If this is the first install, reboot once so the USB permission takes effect.)"
