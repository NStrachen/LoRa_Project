#!/bin/bash
# Mac: double-click for demo mode: 5 simulated buoys on Lake Mendota, live data, no radio needed.
cd "$(dirname "$0")"
python3 run.py --simulate "$@"
echo; read -r -p "Meshmap stopped. Press Enter to close this window." _
