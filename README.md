# STM32 FlashUtil

A browser-based tool for flashing, cloning and recovering STM32 flight controllers.
Works in Chrome or Edge on Windows, macOS, Linux and Android, and installs as an
offline app. Nothing is uploaded anywhere: all USB traffic stays in the browser.

| Feature | Connection | Files |
|---|---|---|
| Flash | USB DFU (STM32 system bootloader) | .hex, .bin |
| Flash | ArduPilot bootloader (serial) | .apj |
| Clone (read flash → save) | USB DFU | saves .hex |
| Unbrick: send BOOT `0x30 0x20` | ArduPilot bootloader (serial) | — |
| Reboot running ArduPilot → bootloader (MAVLink) | serial | — |
| Leave DFU / run firmware | USB DFU | — |

Chips: H743/H753, F405/F407, F722/F732 (primary), plus F411/F446, F745 and F765.

## Layout

```
stm32flashutil/
├── index.html        page
├── sw.js             service worker (offline / install). Must stay at the root.
├── src/
│   ├── css/style.css
│   ├── js/           app.js (UI), dfuse.js (DFU), apbl.js (ArduPilot bootloader),
│   │                 serial.js (Web Serial + WebUSB CDC), formats.js (.hex/.bin/.apj),
│   │                 profiles.js (chip detection, layouts), mavlink.js
│   ├── fonts/        Michroma + Jost (SIL OFL)
│   ├── icons/
│   └── manifest.webmanifest
├── firmware/         optional firmware library (see firmware/README.md)
└── tests/            Node tests + hardware simulators
```

No STMicroelectronics files are needed. DFU is implemented directly over WebUSB.

## Hosting

USB access requires HTTPS (or `localhost`). Upload the folder to any static host
(GitHub Pages, an internal web server, S3, etc.). Local testing:

```
cd stm32flashutil
python3 -m http.server 8000      # then open http://localhost:8000
```

Opening `index.html` directly from disk does not work (ES modules + USB need a server).

When you deploy changes, bump `VERSION` in `sw.js` (and `APP_VERSION` in
`src/js/app.js`) so installed copies pick up the update.

## Platform notes

- **Windows:** browsers can't use the ST DFU driver. Install WinUSB once for
  "STM32 BOOTLOADER" with Zadig (or ImpulseRC Driver Fixer). Serial needs no driver.
- **macOS / Linux:** works as is. On Linux, add a udev rule for 0483:df11 if Chrome
  can't open the device, and stop ModemManager (it probes serial ports and can
  hold ArduPilot bootloaders in bootloader mode).
- **Android:** Chrome + OTG cable. DFU uses WebUSB. Serial uses Web Serial where
  available (Android 17+), otherwise a built-in WebUSB CDC-ACM driver.
- Safari, iOS and Firefox are not supported (no WebUSB).

## Safety checks

- Chip family identified from the DFU memory map and option-byte address
- Image must fit inside the chip's flash. Out-of-range images are blocked.
- Vector table sanity check (stack pointer in RAM, reset vector in flash)
- Warns when an image replaces the bootloader or overwrites the ArduPilot parameter area
- Only sectors the image touches are erased, unless "Erase the whole chip" is ticked
- Read-back verify after DFU writes. CRC verify after .apj writes.
- .apj board ID must match the bootloader's board ID (override available)
- Option bytes and read protection are never touched. A read-protected chip is
  reported, not unlocked.
- Confirmation dialog before anything is written. Screen kept awake and page-close
  warning shown while busy.

## Clone layout presets

Clone splits flash into Bootloader / Parameters / Firmware using typical ArduPilot
layouts (editable in the app):

| Chip | Bootloader | Parameters | App start |
|---|---|---|---|
| H743 | 0x08000000–0x0801FFFF | 0x081C0000–0x081FFFFF | 0x08020000 |
| F405 / F722 | 0x08000000–0x08003FFF | 0x08004000–0x0800BFFF | 0x08010000 |

Check these against your hwdef (`FLASH_RESERVE_START_KB`, `STORAGE_FLASH_PAGE`).
Boards that store parameters in FRAM have none in flash.

To restore a clone, flash the .hex with **Erase the whole chip first** ticked.

## Tests

```
node tests/run.mjs        # formats, CRC, MAVLink, chip detection
node tests/dfu_sim.mjs    # DFU driver against a simulated STM32 bootloader
node tests/apbl_sim.mjs   # .apj flashing / boot command against a simulated ArduPilot bootloader
```
