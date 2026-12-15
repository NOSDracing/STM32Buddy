# firmware/

Put firmware builds here (.hex, .bin, .apj) and list them in `index.json` to
show them in the app's "From firmware library…" menu:

```json
{
  "firmware": [
    { "name": "ArduCopter 4.7.2 + bootloader", "file": "archer_h743/arducopter_with_bl.hex", "board": "H743" },
    { "name": "ArduCopter 4.7.2", "file": "archer_h743/arducopter.apj", "board": "H743" }
  ]
}
```

`file` is relative to this folder. Files are cached for offline use the first
time they are opened from the library.
