MESHMAP
=======

Meshmap is the shore-station software for the SWARM buoy network. It receives
water-quality and weather readings sent by buoys over a Meshtastic LoRa mesh, saves
them, and shows them in a web browser as a live map and dashboard.

It runs on a Raspberry Pi with a Meshtastic radio plugged into USB. Any computer or
phone on the same network can open the page.

    Sensors
      -> (RS485)      Buoy radio
      -> (LoRa mesh)  Gateway radio
      -> (USB)        Raspberry Pi: collector -> data.db -> webapp
      -> (network)    Your browser

-   Collector (collector/): listens to the gateway radio, decodes each message and saves
    the readings to a SQLite database.
-   Webapp (webapp/): reads the database and serves the map and dashboard.

One launcher, run.py, starts both.


WHAT YOU NEED
=============

-   Raspberry Pi running Raspberry Pi OS with the desktop, and Python 3.8 or newer
-   A Meshtastic radio for the gateway (this project uses a RAK WisBlock board) and a
    USB data cable
-   At least one buoy radio running the SWARM firmware, on the same LoRa region and
    channel as the gateway
-   Internet for the first install, and for the map background while you use it.
    Collecting data doesn't need internet.

Attach the LoRa antenna before powering any radio. Transmitting without one can damage
it.


INSTALL ON THE RASPBERRY PI
===========================

1.  Copy the meshmap folder onto the Pi. These instructions use ~/LoRa_Project/meshmap,
    but any folder works.

2.  Run the installer:

        cd ~/LoRa_Project/meshmap
        bash deploy/install-pi.sh

    It installs the Meshtastic library, turns off older Meshmap services that would hold
    the radio, and adds Meshmap and Meshmap Demo (simulated) icons to the desktop. The
    library step can take a few minutes without printing anything.

3.  After the first install, reboot so the Pi has permission to use the USB radio:

        sudo reboot

If you move the folder later, delete the .venv folder inside it and run the installer
again.


START AND STOP
==============

1.  Plug the gateway radio into the Pi.

2.  Double-click the Meshmap icon, or run:

        cd ~/LoRa_Project/meshmap
        python3 run.py

3.  Wait for connected to radio on /dev/ttyACM0. The port number may differ. The radio
    can also be plugged in after starting, and the collector reconnects by itself if
    it's unplugged.

The map opens in the Pi's browser, and each message prints in the window as it arrives.
To stop, press Ctrl+C or close the window.

Start automatically when the Pi boots
-------------------------------------

    bash deploy/install-pi.sh --autostart

Meshmap then runs in the background. To see the live radio log:

    journalctl -u meshmap -f

To turn this off: sudo systemctl disable --now meshmap

Launcher options
----------------

  Option                 What it does
  ---------------------- ----------------------------------------------------------------
  --radio /dev/ttyACM0   Use this USB port instead of finding the radio automatically
  --web-port 8080        Use a different web port (default 8000)
  --no-browser           Don't open a browser
  --web-only             Run the map without the collector
  --simulate             Also start the simulated buoys, and open the page on Simulated

On a Mac or Windows computer
----------------------------

Double-click Start Meshmap.command (Mac) or Start Meshmap.bat (Windows). If a Mac blocks
the file, run python3 run.py from the folder in Terminal.


OPEN THE MAP FROM ANOTHER DEVICE
================================

Connect the device to the same network as the Pi, then open:

    http://<pi-hostname>.local:8000

If that doesn't load, run hostname -I on the Pi and use the first address, for example
http://192.168.1.50:8000. Type the http:// part.

There is no login. Anyone on the same network can open the page, so use a network you
trust and don't expose the port to the internet.


USING THE PAGE
==============

-   Map, Hybrid, Dashboard: switch views in the top bar. In Hybrid, drag the tab between
    the two sides to resize them. Phones show the map above the dashboard.
-   Real or Simulated: chooses which database you're looking at. Use Real for buoy data.
-   Time period: 24 hours, 3 days, 7 days, 30 days or all.
-   Buoys: choose which buoys appear on the map and dashboard.
-   Map measurement: pick what the map shows, such as pH or turbidity. The heat surface
    estimates values between readings and leaves areas far from any reading blank.
-   Map layers: simple, street, satellite or topographic backgrounds, plus overlays.
-   Dashboard cards: show the current value, a chart over time and the minimum, average
    and maximum. Customize lets you move, pin, resize or hide cards.
-   Download CSV: exports the readings for Excel or other tools. Times are in UTC.
-   Settings: appearance, multiple lakes and the simulator controls.

Buoy names come from each radio's Meshtastic long name. Change them in the Meshtastic
app.


DEMO WITHOUT HARDWARE
=====================

Double-click Meshmap Demo (simulated), or run python3 run.py --simulate. Five simulated
buoys appear on Lake Mendota.

Simulated readings go into their own database, sim.db, and never mix with real data.
Season, weather, algae bloom, sensor noise and packet loss can be changed under Settings
-> Simulator while viewing Simulated.


MESSAGES THE COLLECTOR ACCEPTS
==============================

    Water quality (Y4000)
        Text: Y4000 DO=7.5 pH=7.81 T=22.0C Cond=420 Turb=2.6 Chl=2.1
        Position: Placeholder (see below)

    Weather
        Text: Weather T=21.0C RH=57% P=98.8kPa L=1 Wind=0.0m/s@0
        Position: Placeholder (see below)

    Buoy packet
        Binary on Meshtastic port 256, layout in collector/payload.py
        Position: The buoy's GPS position, sent in the packet

Other messages on the mesh are ignored.


KNOWN LIMITATIONS
=================

-   Text messages use placeholder positions. The Y4000 and Weather messages don't
    include GPS. The collector gives them made-up positions that start in Madison, WI
    and drift slightly northeast with each reading. The sensor values are real, but the
    location isn't. Real positions require the binary buoy packet. The starting point is
    DEFAULT_LAT and DEFAULT_LON in collector/collector.py.
-   Light is stored as solar. The weather sensor's light reading is in lux, but it's
    saved under the solar measurement, so ignore the unit shown there.
-   The heat surface is an estimate and doesn't follow the shoreline. Lower the heat
    reach if it spreads onto land.


YOUR DATA
=========

Real readings are in collector/data.db. The page can't delete them.

To back up: stop Meshmap, then copy every file in collector/ whose name starts with
data.db.

  Table      Columns
  ---------- -----------------------------------------------------
  readings   node_id, ts, rx_ts, lat, lon, param, depth_m, value
  nodes      node_id, name, lat, lon, last_seen, snr, rssi

To print the 15 newest readings:

    cd ~/LoRa_Project/meshmap
    .venv/bin/python -c "import sqlite3; [print(r) for r in sqlite3.connect('collector/data.db').execute('select node_id, datetime(rx_ts, \'unixepoch\', \'localtime\'), param, value from readings order by rx_ts desc limit 15')]"


CONFIGURATION
=============

These environment variables are optional. For autostart, set them as Environment= lines
in deploy/meshmap.service, then run the installer with --autostart again
and restart it with: sudo systemctl restart meshmap

  Variable             Default        Purpose
  -------------------- -------------- ------------------------------------------------------------
  MESHMAP_TITLE        Buoy Network   Title shown on the page
  MESHMAP_INTERVAL     30             Expected minutes between messages, used to flag late buoys
  MESHMAP_PORT         8000           Web port
  MESHMAP_RADIO_PORT   automatic      USB port of the gateway radio


TROUBLESHOOTING
===============

    No radio found
        Use a USB cable that carries data, not a charge-only one. Run
        .venv/bin/python collector/collector.py --list to see the ports, then start
        with --radio <port>.

    Permission denied on the port
        Reboot after the first install.

    Could not exclusively lock port
        Another program has the radio. Close other Meshmap windows and Meshtastic
        tools. If autostart is on, run sudo systemctl stop meshmap. For an older
        install, run sudo systemctl stop meshmap-gateway.

    Connected, but no messages
        Check that both radios use the same region and channel, both have antennas,
        and the buoy's send interval has passed.

    Messages print, but the map is empty
        Select Real, set the time period to All, and check that the buoy is ticked
        under Buoys.

    Page won't open on another device
        Check that Meshmap is running and both devices are on the same network.
        Campus and guest Wi-Fi often block devices from reaching each other; a phone
        hotspot avoids that.

    Map background is blank
        The background needs internet. Readings still show without it.

    Port 8000 already in use
        Meshmap may already be running. Open http://localhost:8000, or start with
        --web-port 8080.


PROJECT LAYOUT
==============

    meshmap/
    ├── run.py                   starts the collector and webapp together
    ├── start.sh                 Raspberry Pi / Linux launcher (used by the desktop icon)
    ├── Start Meshmap.command    Mac launcher
    ├── Start Meshmap.bat        Windows launcher
    ├── requirements.txt         Python libraries
    ├── collector/
    │   ├── collector.py         listens to the radio and saves readings
    │   ├── gateway.py           handles binary buoy packets
    │   ├── payload.py           binary packet layout (must match the firmware)
    │   ├── params.py            list of measurements, units and color ranges
    │   ├── db.py                database tables and storage
    │   ├── simulate.py          simulated buoys
    │   └── tools/               RS485 test scripts
    ├── webapp/
    │   ├── server.py            web server and data API
    │   └── static/              the page: HTML, CSS, JavaScript and map library
    └── deploy/
        ├── install-pi.sh        Raspberry Pi installer
        └── meshmap.service      start-on-boot settings

To add a measurement to the binary packet, add an ID to params.py and the matching ID in
the firmware's buoy_payload.h. Never renumber existing IDs.
