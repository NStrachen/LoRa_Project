===============================================================================
SWARM BUOY FIRMWARE
===============================================================================

Firmware for the SWARM water-monitoring capstone, built on Meshtastic for
RAKwireless WisBlock hardware. Each buoy polls sensors over RS485 and
broadcasts readings as short text messages over LoRa. A gateway board
receives those messages and forwards them to a Raspberry Pi, which writes
them into the webapp's database.


-------------------------------------------------------------------------------
HARDWARE
-------------------------------------------------------------------------------

  RAK19001 WisBlock Base Board           Carrier / power
  RAK11310 (RP2040) Core Module          MCU + LoRa (SX1262)
  RAK5802 RS485 Module (IO Slot A)       RS485 transceiver
  Yosemitech Y4000 Multiparameter Sonde  Water quality sensor
  DFRobot SEN0657 7-in-1 Weather         Weather sensor (optional)

Future revisions can swap the RAK11310 core for a RAK4631 (nRF52840) to
enable BLE OTA firmware updates, or a RAK11200 (ESP32) for WiFi OTA.


-------------------------------------------------------------------------------
PREREQUISITES
-------------------------------------------------------------------------------

  - VS Code with the PlatformIO IDE extension installed
  - Git
  - USB-C cable for flashing

INSTALLING PLATFORMIO

  1. Install VS Code from https://code.visualstudio.com/
  2. Open VS Code, go to the Extensions panel (Ctrl+Shift+X), search for
     "PlatformIO IDE", install it.
  3. Restart VS Code. PlatformIO will download its toolchains on first
     launch; this takes a few minutes.


-------------------------------------------------------------------------------
GETTING THE FIRMWARE
-------------------------------------------------------------------------------

This project is a fork of upstream Meshtastic with a custom module and two
build environments added.

    git clone https://github.com/meshtastic/firmware.git swarm
    cd swarm
    git checkout v2.8.4        # firmware version 2.8.4.0449b1a

Then copy the SWARM changes into the tree:

    src/modules/RS485Module.cpp       NEW
    src/modules/RS485Module.h         NEW
    src/modules/Modules.cpp           EDITED (one line added)
    platformio.ini                    EDITED (two envs added)

Open the folder in VS Code and PlatformIO will index the project.


-------------------------------------------------------------------------------
BUILD ENVIRONMENTS
-------------------------------------------------------------------------------

Two PlatformIO environments are defined. Pick one from the status bar at
the bottom of VS Code before pressing Upload.

  swarm_buoy      Polls RS485 sensors, broadcasts readings over LoRa
                  (flash to the buoy board)
  swarm_gateway   Receives LoRa messages, forwards to USB, no RS485 polling
                  (flash to the board plugged into the Pi)

They share the same source tree. The difference is a single preprocessor
flag: swarm_buoy defines SWARM_BUOY, which is the only reason RS485Module
gets instantiated.

Environment blocks in platformio.ini (added at the end):

    [env:swarm_buoy]
    extends = env:rak11310
    build_flags = ${env:rak11310.build_flags} -DSWARM_BUOY=1

    [env:swarm_gateway]
    extends = env:rak11310
    build_flags = ${env:rak11310.build_flags} -DSWARM_GATEWAY=1

FLASHING WORKFLOW IN VS CODE

  1. Plug the board in via USB.
  2. Click the environment name at the bottom-left of the status bar and
     pick either swarm_buoy or swarm_gateway.
  3. Click the Upload arrow in the status bar.
  4. For first-time flashes on a fresh RP2040, you may need to hold the
     BOOT button and tap RESET to put it in UF2 bootloader mode.
  5. Open the Serial Monitor (plug icon) to watch boot logs.


-------------------------------------------------------------------------------
MODULES.CPP CHANGE
-------------------------------------------------------------------------------

A single line was added in src/modules/Modules.cpp so the RS485 module is
only instantiated on buoy builds:

    #ifdef SWARM_BUOY
    rs485Module = new RS485Module();
    #endif

Place it alongside the other `new XxxModule();` instantiations near the
bottom of the setupModules() function.


-------------------------------------------------------------------------------
GPS HANDLING
-------------------------------------------------------------------------------

The RAK11310 has no GPS module. This project does not change any upstream
Meshtastic position code and does not fake GPS in firmware.

Fake coordinates are applied downstream in the Pi collector (collector.py),
which stamps each incoming reading with a point near 43.07295N, 89.40123W
(Madison, WI) and drifts northeast by about 2m per reading so the map
shows motion.

When a GPS-equipped core module becomes available (e.g. RAK4631 + RAK12500
GNSS slot), real coordinates can be emitted inside the LoRa message string
and the collector's fake-GPS block can be removed.


-------------------------------------------------------------------------------
RS485 HANDLING
-------------------------------------------------------------------------------

The custom RS485Module is a Modbus RTU master that round-robin polls up to
two sensors on one RS485 bus.

BUS SETTINGS

  Baud:              9600 8N1
  Function code:     0x03 (read holding registers)
  Checksum:          CRC-16 Modbus polynomial 0xA001
  Response timeout:  RESPONSE_TIMEOUT_MS = 1500 ms
  Poll gap:          POLL_GAP_MS = 5000 ms (lower = more frequent;
                     floor ~3000 ms on LongTurbo before LoRa saturates)

PIN MAPPING (RAK5802 in IO Slot A)

  WB_IO2 (22)          Power enable for 3V3_S rail (RS485 VCC)
  GPIO 0               UART0 TX -> RS485 DI
  GPIO 1               UART0 RX -> RS485 RO
  GPIOs 20/23/24/25/6  DE/RE direction pins (HIGH for TX, LOW for RX)

SUPPORTED SENSORS

Yosemitech Y4000 sonde
  Address:         0x01
  Start register:  0x2600
  Quantity:        22 registers (11 DCBA-ordered IEEE-754 floats)
  Parsed fields:   DO (mg/L and %), turbidity, conductivity, pH,
                   temperature, ORP, chlorophyll, OIW/BGA, salinity, TDS

DFRobot SEN0657 7-in-1 weather station
  Address:         0x02 (MUST be reconfigured from DFRobot default 0x01
                   to avoid collision with the Y4000)
  Default baud:    4800 per DFRobot wiki - must be reconfigured to 9600
                   to share the bus with the Y4000
  Start register:  0x01F4
  Quantity:        14 u16 registers (big-endian)
  Parsed fields:   wind speed/gear/angle, humidity, temperature,
                   pressure, light (32-bit lux), rainfall

WEATHER POLLING FLAG

The header defines:

    #define POLL_WEATHER 0

Set to 1 only when a working weather station is on the bus. Reason: the
Y4000 sonde replies to Modbus requests at EVERY address, including 0x02.
If the firmware polls 0x02 while only the sonde is present, it receives
garbage register contents from the sonde and broadcasts them as fake
weather values.

MESSAGE FORMAT

After every successful poll the buoy broadcasts a plain-text LoRa message
on the standard TEXT_MESSAGE_APP port, visible to any node on the same
channel:

    Y4000 DO=7.5 pH=7.81 T=22.0C Cond=420 Turb=2.6 Chl=2.1
    Weather T=21.0C RH=57% P=98.8kPa L=1 Wind=0.0m/s@0

The gateway board receives these on LoRa, forwards them to the Pi over
USB, and collector.py parses them with regex into database rows.


-------------------------------------------------------------------------------
TROUBLESHOOTING
-------------------------------------------------------------------------------

[RS485] HB polls=N y4000(ok=0 fail=N)
  Nothing responding on 0x01. Check RS485 wiring, A/B polarity, GND bond,
  sensor power.

Ch. util >25% Skip send
  POLL_GAP_MS too low. Raise to >= 3000 ms.

tophone queue full, discard oldest
  TX rate exceeds LoRa airtime. Same fix - raise POLL_GAP_MS.

Weather T=-0.9C RH=6554% P=6553.5kPa
  Y4000 replying at 0x02 with garbage memory. Set POLL_WEATHER 0 in
  RS485Module.h.

Could not exclusively lock port (on Pi)
  Two processes are using the serial port. Run:
      sudo fuser -k /dev/ttyACM0

Cannot flash: "No devices in BOOTSEL mode"
  RP2040 not in bootloader. Hold the BOOT button on the RAK11310, tap
  RESET, release BOOT. Then click Upload.


-------------------------------------------------------------------------------
VERSION HISTORY
-------------------------------------------------------------------------------

  v6 (current)   Dual Modbus master, mesh TX, dual build envs,
                 weather poll gated behind POLL_WEATHER
  v5             Weather parsing, round-robin polling
  v4             Mesh TX of Y4000 summaries
  v3             Y4000 polling only
