# SWARM

See `Project Description` for an overview of the project.

## software

Meshmap: the collector and web app that run on the Raspberry Pi. The collector receives buoy data over the LoRa mesh and saves it to a database. The web app shows it on a map and dashboard in your browser.

To run, open a terminal in the `software` folder and enter:

```
python3 run.py
```

To run it with simulated buoys instead of real hardware:

```
python3 run.py --simulate
```

The map opens in your browser at `http://localhost:8000`. Raspberry Pi setup and full instructions are in `software/README.txt`.

## firmware

The custom Meshtastic device firmware.

- Current device: RAK11310
- Enabled modules: RAK5802 RS485 serial module

I use the PlatformIO extension in VS Code to make changes to the files, then build and upload the firmware to the RAK11310 module. You can also open a serial monitor to get the raw data off the node.

The firmware is based on [Meshtastic](https://github.com/meshtastic/firmware). See `firmware/LICENSE` for its license.
