// Real recorded replies, from github.com/syssi/esphome-daly-bms (Apache-2.0).
// The demo combines the status of one BMS (24 cells) with the settings of another (4 cells).
const SAMPLES = {
  d2Status: 'd2037c0cdc0cdb0cdc0cdc0cdc0cdc0cde0cdc0cdc0cdc0cdc0cdc0cdc0cdc0cde0cdc0cdc0cdc0cdc0cdc0cdc0cde0cdc0cdc000000000000000000000000000000000038003600380038000000000000000003167530014d0cde0cdb00380036000004150018000400000000000100010cdc0003000000000000000000004967',
  d2Settings: 'd20352041a0c80000100040000000000010000000000001c200dac0dac0a280a28008c008c0068006874cc74cc749075d00055005500280028006e006e0027002700ff00ff00ff00ff0c8000140001000102a800577f8b',
  bytes: (h) => h.match(/../g).map((x) => parseInt(x, 16)),
  demo() {
    return { name: 'הדגמה', proto: 'D2', version: null,
      status: Daly.toRegisters(this.bytes(this.d2Status), 0, {}), settings: Daly.toRegisters(this.bytes(this.d2Settings), 0x80, {}) };
  },
};
