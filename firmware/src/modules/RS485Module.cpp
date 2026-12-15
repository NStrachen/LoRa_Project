#include "RS485Module.h"
#include "configuration.h"
#include "MeshService.h"
#include <string.h>

RS485Module *rs485Module;

static const uint8_t DIR_PINS[] = {20, 23, 24, 25, 6};
static constexpr size_t DIR_PINS_COUNT = sizeof(DIR_PINS) / sizeof(DIR_PINS[0]);

RS485Module::RS485Module()
    : SinglePortModule("rs485", meshtastic_PortNum_PRIVATE_APP),
      concurrency::OSThread("RS485") {

    pinMode(POWER_EN_PIN, OUTPUT);
    digitalWrite(POWER_EN_PIN, HIGH);
    delay(50);

    for (size_t i = 0; i < DIR_PINS_COUNT; i++) {
        pinMode(DIR_PINS[i], OUTPUT);
        digitalWrite(DIR_PINS[i], LOW);
    }
    delay(10);

    Serial1.setTX(RS485_TX_PIN);
    Serial1.setRX(RS485_RX_PIN);
    Serial1.begin(RS485_BAUD);

    LOG_INFO("=========================================\n");
    LOG_INFO("SWARM Dual Modbus Master v6 (mesh TX)\n");
    LOG_INFO("  Y4000           @ 0x%02X\n", Y4000_ADDR);
    LOG_INFO("  DFRobot weather @ 0x%02X\n", WEATHER_ADDR);
    LOG_INFO("=========================================\n");

    lastPollTime    = millis();
    lastHeartbeatMs = millis();
}

// Pack a short text message and broadcast it over the mesh so other nodes
// see it in their TextMessage logs.
static void sendMeshText(const char *msg)
{
    if (!service) return;
    meshtastic_MeshPacket *p = router->allocForSending();
    if (!p) return;
    p->to = NODENUM_BROADCAST;
    p->decoded.portnum = meshtastic_PortNum_TEXT_MESSAGE_APP;
    size_t len = strlen(msg);
    if (len > sizeof(p->decoded.payload.bytes)) len = sizeof(p->decoded.payload.bytes);
    memcpy(p->decoded.payload.bytes, msg, len);
    p->decoded.payload.size = len;
    service->sendToMesh(p, RX_SRC_LOCAL, true);
    LOG_INFO("[RS485] -> mesh: %s\n", msg);
}

int32_t RS485Module::runOnce() {
    uint32_t now = millis();

    if (now - lastHeartbeatMs >= HEARTBEAT_MS) {
        LOG_INFO("[RS485] HB polls=%u y4000(ok=%u fail=%u) weather(ok=%u fail=%u) state=%s\n",
                 (unsigned)totalPolls,
                 (unsigned)y4000Ok,  (unsigned)y4000Fail,
                 (unsigned)weatherOk, (unsigned)weatherFail,
                 state == IDLE ? "IDLE" : "WAITING");
        lastHeartbeatMs = now;
    }

    switch (state) {
    case IDLE: {
        uint32_t wait = (totalPolls == 0) ? FIRST_POLL_DELAY_MS : POLL_GAP_MS;
        if (now - lastPollTime >= wait) {
#if POLL_WEATHER
            if (nextToPoll == 0) { startY4000Poll();   nextToPoll = 1; }
            else                 { startWeatherPoll(); nextToPoll = 0; }
#else
            // Weather station not installed. Polling 0x02 picks up the Y4000's
            // promiscuous-mode reply and the garbage registers inside get
            // broadcast as fake weather data, saturating LoRa airtime.
            startY4000Poll();
#endif
            lastPollTime   = now;
            requestSentMs  = now;
            rxLen          = 0;
            rawRxCount     = 0;
            rawDumpLen     = 0;
            state          = WAITING_RESPONSE;
        }
        break;
    }
    case WAITING_RESPONSE: {
        while (Serial1.available() > 0 && rxLen < MAX_RESPONSE_SIZE) {
            uint8_t b = (uint8_t)Serial1.read();
            rawRxCount++;
            if (rawDumpLen < sizeof(rawDump)) rawDump[rawDumpLen++] = b;

            if (rxLen == 0) {
                if (b != expAddr) continue;
            } else if (rxLen == 1) {
                if (b != 0x03) {
                    rxLen = 0;
                    if (b == expAddr) rxBuffer[rxLen++] = b;
                    continue;
                }
            } else if (rxLen == 2) {
                if (b != expByteCount) {
                    rxLen = 0;
                    if (b == expAddr) rxBuffer[rxLen++] = b;
                    continue;
                }
            }
            rxBuffer[rxLen++] = b;
        }

        if (rxLen >= expRespLen) {
            dumpRaw("sync");
            processResponse();
            state = IDLE;
            currentDev = DEV_NONE;
        } else if (now - requestSentMs > RESPONSE_TIMEOUT_MS) {
            const char *n = (currentDev == DEV_Y4000)   ? "Y4000"   :
                            (currentDev == DEV_WEATHER) ? "Weather" : "?";
            if (currentDev == DEV_Y4000)   y4000Fail++;
            if (currentDev == DEV_WEATHER) weatherFail++;
            LOG_WARN("[RS485] [%s] no valid response (rxLen=%u rawRx=%u after %u ms)\n",
                     n, (unsigned)rxLen, (unsigned)rawRxCount,
                     (unsigned)RESPONSE_TIMEOUT_MS);
            dumpRaw("timeout");
            state = IDLE;
            currentDev = DEV_NONE;
        }
        break;
    }
    }
    return 10;
}

void RS485Module::dumpRaw(const char *tag) {
    if (rawDumpLen == 0) { LOG_INFO("[RS485] raw(%s): (empty)\n", tag); return; }
    for (size_t off = 0; off < rawDumpLen; off += 24) {
        char line[128];
        int p = snprintf(line, sizeof(line), "[RS485] raw(%s) %02u:", tag, (unsigned)off);
        size_t end = off + 24; if (end > rawDumpLen) end = rawDumpLen;
        for (size_t i = off; i < end && p < (int)sizeof(line) - 4; i++)
            p += snprintf(line + p, sizeof(line) - p, " %02X", rawDump[i]);
        LOG_INFO("%s\n", line);
    }
}

void RS485Module::setDirectionTx() {
    for (size_t i = 0; i < DIR_PINS_COUNT; i++) digitalWrite(DIR_PINS[i], HIGH);
    delayMicroseconds(100);
}
void RS485Module::setDirectionRx() {
    Serial1.flush();
    delayMicroseconds(200);
    for (size_t i = 0; i < DIR_PINS_COUNT; i++) digitalWrite(DIR_PINS[i], LOW);
}

uint16_t RS485Module::calcCrc16(const uint8_t *data, size_t len) {
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (int j = 0; j < 8; j++)
            crc = (crc & 1) ? (crc >> 1) ^ 0xA001 : (crc >> 1);
    }
    return crc;
}

float RS485Module::parseFloatDCBA(const uint8_t *b) {
    uint32_t raw = ((uint32_t)b[3] << 24) | ((uint32_t)b[2] << 16) |
                   ((uint32_t)b[1] <<  8) |  (uint32_t)b[0];
    float r; memcpy(&r, &raw, 4); return r;
}
uint16_t RS485Module::readU16(const uint8_t *p) { return ((uint16_t)p[0] << 8) | p[1]; }
int16_t  RS485Module::readS16(const uint8_t *p) { return (int16_t)(((uint16_t)p[0] << 8) | p[1]); }
uint32_t RS485Module::readU32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16) |
           ((uint32_t)p[2] <<  8) |  (uint32_t)p[3];
}

void RS485Module::sendModbusRequest(uint8_t addr, uint16_t startReg, uint16_t qty) {
    while (Serial1.available() > 0) (void)Serial1.read();

    uint8_t r[8];
    r[0] = addr; r[1] = 0x03;
    r[2] = (startReg >> 8) & 0xFF; r[3] = startReg & 0xFF;
    r[4] = (qty      >> 8) & 0xFF; r[5] = qty      & 0xFF;
    uint16_t crc = calcCrc16(r, 6);
    r[6] = crc & 0xFF; r[7] = (crc >> 8) & 0xFF;

    totalPolls++;
    LOG_INFO("[RS485] poll #%u -> 0x%02X: TX %02X %02X %02X %02X %02X %02X %02X %02X\n",
             (unsigned)totalPolls, addr,
             r[0],r[1],r[2],r[3],r[4],r[5],r[6],r[7]);

    setDirectionTx();
    Serial1.write(r, 8);
    setDirectionRx();
}

void RS485Module::startY4000Poll() {
    currentDev = DEV_Y4000;
    expAddr = Y4000_ADDR; expByteCount = Y4000_BYTE_COUNT; expRespLen = Y4000_RESP_LEN;
    sendModbusRequest(Y4000_ADDR, Y4000_START_REG, Y4000_QTY);
}
void RS485Module::startWeatherPoll() {
    currentDev = DEV_WEATHER;
    expAddr = WEATHER_ADDR; expByteCount = WEATHER_BYTE_COUNT; expRespLen = WEATHER_RESP_LEN;
    sendModbusRequest(WEATHER_ADDR, WEATHER_START_REG, WEATHER_QTY);
}

void RS485Module::processResponse() {
    uint16_t calc = calcCrc16(rxBuffer, expRespLen - 2);
    uint16_t rxc  = ((uint16_t)rxBuffer[expRespLen - 1] << 8) | rxBuffer[expRespLen - 2];
    if (calc != rxc) {
        if (currentDev == DEV_Y4000)   y4000Fail++;
        if (currentDev == DEV_WEATHER) weatherFail++;
        LOG_WARN("[RS485] CRC mismatch: calc=0x%04X rx=0x%04X\n", calc, rxc);
        return;
    }
    if (currentDev == DEV_Y4000)   processY4000Response();
    if (currentDev == DEV_WEATHER) processWeatherResponse();
}

void RS485Module::processY4000Response() {
    const uint8_t *d = &rxBuffer[3];
    float doMgL = parseFloatDCBA(d+0);   float turb = parseFloatDCBA(d+4);
    float cond  = parseFloatDCBA(d+8);   float pH   = parseFloatDCBA(d+12);
    float temp  = parseFloatDCBA(d+16);  float orp  = parseFloatDCBA(d+20);
    float chl   = parseFloatDCBA(d+24);  float oiw  = parseFloatDCBA(d+28);
    float sal   = parseFloatDCBA(d+32);  float tds  = parseFloatDCBA(d+36);
    float doPct = parseFloatDCBA(d+40);

    y4000Ok++;
    LOG_INFO("[Y4000] read #%u OK:\n", (unsigned)y4000Ok);
    LOG_INFO("  DO:           %.3f mg/L  (%.1f %%)\n", doMgL, doPct * 100.0f);
    LOG_INFO("  Turbidity:    %.3f NTU\n",   turb);
    LOG_INFO("  Conductivity: %.3f uS/cm\n", cond);
    LOG_INFO("  pH:           %.3f\n",       pH);
    LOG_INFO("  Temperature:  %.3f C\n",     temp);
    LOG_INFO("  ORP:          %.3f mV\n",    orp);
    LOG_INFO("  Chlorophyll:  %.3f ug/L\n",  chl);
    LOG_INFO("  OIW/BGA:      %.3f\n",       oiw);
    LOG_INFO("  Salinity:     %.3f\n",       sal);
    LOG_INFO("  TDS:          %.3f\n",       tds);

    // Ship a compact summary over the mesh so board 2 sees it
    char msg[128];
    snprintf(msg, sizeof(msg),
             "Y4000 DO=%.1f pH=%.2f T=%.1fC Cond=%.0f Turb=%.1f Chl=%.1f",
             doMgL, pH, temp, cond, turb, chl);
    sendMeshText(msg);
}

void RS485Module::processWeatherResponse() {
    const uint8_t *d = &rxBuffer[3];
    uint16_t windSpdRaw = readU16(d + 0);
    uint16_t windGear   = readU16(d + 4);
    uint16_t windAngle  = readU16(d + 6);
    uint16_t humRaw     = readU16(d + 8);
    int16_t  tempRaw    = readS16(d + 10);
    uint16_t pressRaw   = readU16(d + 18);
    uint32_t lightLux   = readU32(d + 20);
    uint16_t rainRaw    = readU16(d + 26);

    weatherOk++;
    LOG_INFO("[Weather] read #%u OK:\n", (unsigned)weatherOk);
    LOG_INFO("  Wind speed:   %.1f m/s\n",   windSpdRaw * 0.1f);
    LOG_INFO("  Wind dir:     %u deg (gear %u)\n", (unsigned)windAngle, (unsigned)windGear);
    LOG_INFO("  Temperature:  %.1f C\n",     tempRaw * 0.1f);
    LOG_INFO("  Humidity:     %.1f %%RH\n",  humRaw  * 0.1f);
    LOG_INFO("  Pressure:     %.2f kPa\n",   pressRaw * 0.1f);
    LOG_INFO("  Light:        %u Lux\n",     (unsigned)lightLux);
    LOG_INFO("  Rainfall:     %.2f mm\n",    rainRaw * 0.1f);

    char msg[128];
    snprintf(msg, sizeof(msg),
             "Weather T=%.1fC RH=%.0f%% P=%.1fkPa L=%u Wind=%.1fm/s@%u",
             tempRaw * 0.1f, humRaw * 0.1f, pressRaw * 0.1f,
             (unsigned)lightLux, windSpdRaw * 0.1f, (unsigned)windAngle);
    sendMeshText(msg);
}
