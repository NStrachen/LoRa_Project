#!/bin/bash
# Mac: double-click to start the collector + map. (First time: right-click > Open.)
cd "$(dirname "$0")"
python3 run.py "$@"
echo; read -r -p "Meshmap stopped. Press Enter to close this window." _
