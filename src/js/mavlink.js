// mavlink.js — just enough MAVLink v1 to ask running ArduPilot firmware to
// reboot into its bootloader (MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN, param1 = 3),
// which is what Mission Planner does before uploading firmware.

const MSG_COMMAND_LONG = 76;
const CRC_EXTRA_COMMAND_LONG = 152;
const MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN = 246;

function crcAccumulate(b, crc) {
  let tmp = b ^ (crc & 0xff);
  tmp = (tmp ^ (tmp << 4)) & 0xff;
  return ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
}
export function x25crc(bytes, crc = 0xffff) {
  for (const b of bytes) crc = crcAccumulate(b, crc);
  return crc;
}

let seq = 0;
export function commandLongV1({ targetSystem = 1, targetComponent = 1, command, params = [] }) {
  const payload = new Uint8Array(33);
  const dv = new DataView(payload.buffer);
  for (let i = 0; i < 7; i++) dv.setFloat32(i * 4, params[i] ?? 0, true);
  dv.setUint16(28, command, true);
  payload[30] = targetSystem; payload[31] = targetComponent; payload[32] = 0;
  const header = new Uint8Array([payload.length, seq++ & 0xff, 255, 190, MSG_COMMAND_LONG]);
  let crc = x25crc(header);
  crc = x25crc(payload, crc);
  crc = crcAccumulate(CRC_EXTRA_COMMAND_LONG, crc);
  const pkt = new Uint8Array(1 + header.length + payload.length + 2);
  pkt[0] = 0xfe; pkt.set(header, 1); pkt.set(payload, 6);
  pkt[pkt.length - 2] = crc & 0xff; pkt[pkt.length - 1] = crc >> 8;
  return pkt;
}

export function rebootToBootloaderPackets() {
  // send to the default target and as a broadcast, like uploader.py does
  return [
    commandLongV1({ targetSystem: 1, targetComponent: 1, command: MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN, params: [3] }),
    commandLongV1({ targetSystem: 0, targetComponent: 0, command: MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN, params: [3] }),
  ];
}
