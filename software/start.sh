#!/bin/bash
# Raspberry Pi / Linux: start the collector + map.  (The desktop icon runs this.)
cd "$(dirname "$0")"
python3 run.py "$@"
echo; read -r -p "Meshmap stopped. Press Enter to close this window." _
