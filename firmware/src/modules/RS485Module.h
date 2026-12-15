#pragma once
#include "SinglePortModule.h"
#include "concurrency/OSThread.h"

// Dual Modbus master on RAK11310 + RAK5802 (IO Slot A).
// Round-robin polls two devices sharing the same RS485 bus:
//   - Yosemitech Y4000 water sonde       @ 0x01, 11 DCBA floats
//   - DFRobot SEN0657 7-in-1 weather     @ 0x02, 14 u16 regs (SEN0657 map)

class RS485Module : public SinglePortModule, private concurrency::OSThread {
  public:
    RS485Module();
  protected:
    virtual int32_t runOnce() override;

  private:
    // ---- RAK11310 pin mapping (IO Slot A) ----
    static constexpr uint8_t  POWER_EN_PIN   = 22;   // WB_IO2 -> 3V3_S rail
    static constexpr uint8_t  RS485_TX_PIN   = 0;    // UART0 TX
    static constexpr uint8_t  RS485_RX_PIN   = 1;    // UART0 RX

    // ---- Feature flags ----
    // Set to 1 to poll the DFRobot weather station. Leave at 0 when only the
    // sonde is wired up: otherwise the Y4000's promiscuous-mode reply at 0x02
    // is interpreted as weather data and garbage packets flood the mesh.
    #define POLL_WEATHER 0

    // ---- Bus ----
    static constexpr uint32_t RS485_BAUD           = 9600;
    static constexpr uint32_t RESPONSE_TIMEOUT_MS  = 1500;
    static constexpr uint32_t FIRST_POLL_DELAY_MS  = 5000;
    static constexpr uint32_t POLL_GAP_MS          = 15000;
    static constexpr uint32_t HEARTBEAT_MS         = 5000;

    // ---- Y4000 ----
    static constexpr uint8_t  Y4000_ADDR           = 0x01;
    static constexpr uint16_t Y4000_START_REG      = 0x2600;
    static constexpr uint16_t Y4000_QTY            = 22;
    static constexpr uint8_t  Y4000_BYTE_COUNT     = 44;
    static constexpr size_t   Y4000_RESP_LEN       = 49;

    // ---- SEN0657 weather (register map from DFRobot wiki) ----
    //   0x01F4: wind speed    (×0.1 m/s)
    //   0x01F6: wind gear     (0-7)
    //   0x01F7: wind angle    (°)
    //   0x01F8: humidity      (×0.1 %RH)
    //   0x01F9: temperature   (×0.1 °C, signed)
    //   0x01FD: pressure      (×0.1 kPa)
    //   0x01FE-0x01FF: light  (32-bit Lux)
    //   0x0201: rainfall      (×0.1 mm)
    static constexpr uint8_t  WEATHER_ADDR         = 0x02;
    static constexpr uint16_t WEATHER_START_REG    = 0x01F4;
    static constexpr uint16_t WEATHER_QTY          = 14;
    static constexpr uint8_t  WEATHER_BYTE_COUNT   = 28;
    static constexpr size_t   WEATHER_RESP_LEN     = 33;

    // ---- Buffers ----
    static constexpr size_t   MAX_RESPONSE_SIZE    = 64;
    uint8_t  rxBuffer[MAX_RESPONSE_SIZE];
    size_t   rxLen = 0;

    static constexpr size_t   RAW_DUMP_SIZE        = 96;
    uint8_t  rawDump[RAW_DUMP_SIZE];
    size_t   rawDumpLen = 0;
    uint32_t rawRxCount = 0;

    // ---- State ----
    enum State { IDLE, WAITING_RESPONSE };
    State state = IDLE;

    enum CurrentDevice { DEV_NONE, DEV_Y4000, DEV_WEATHER };
    CurrentDevice currentDev = DEV_NONE;

    uint8_t  expAddr        = 0;
    uint8_t  expByteCount   = 0;
    size_t   expRespLen     = 0;

    uint32_t lastPollTime   = 0;
    uint32_t requestSentMs  = 0;
    uint32_t lastHeartbeatMs = 0;
    uint32_t totalPolls     = 0;
    uint32_t y4000Ok        = 0;
    uint32_t y4000Fail      = 0;
    uint32_t weatherOk      = 0;
    uint32_t weatherFail    = 0;
    uint8_t  nextToPoll     = 0;

    void     setDirectionTx();
    void     setDirectionRx();
    uint16_t calcCrc16(const uint8_t *data, size_t len);
    float    parseFloatDCBA(const uint8_t *bytes);
    uint16_t readU16(const uint8_t *p);
    int16_t  readS16(const uint8_t *p);
    uint32_t readU32(const uint8_t *p);
    void     sendModbusRequest(uint8_t addr, uint16_t startReg, uint16_t qty);
    void     startY4000Poll();
    void     startWeatherPoll();
    void     processResponse();
    void     processY4000Response();
    void     processWeatherResponse();
    void     dumpRaw(const char *tag);
};

extern RS485Module *rs485Module;
