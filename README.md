# DDC Brightness Slider (GNOME Shell Extension)

A GNOME Shell extension (GNOME 46–51) that lets you adjust external monitor brightness directly from **GNOME Quick Settings** using `ddcutil` and fast parallel DDC/CI I2C writes.

## Features

- **Master slider in Quick Settings**: controls the brightness of all external monitors at once with a single slider.
- **Per-monitor submenu (`>`) (optional)**: individual sliders with live brightness percentages for each monitor. Identical monitor models are automatically disambiguated by connector (e.g. `Monitor27 (DP-1)`, `Monitor27 (DP-2)`, `Monitor27 (DP-3)`). Enable *Single slider for all monitors only* in preferences to hide the submenu completely.
- **Fast & synchronized**: uses `ddcutil` for monitor detection and reading, paired with a lightweight parallel `/dev/i2c-*` DDC/CI writer (with automatic parallel `ddcutil` fallback) so all monitors update nearly instantaneously and in sync (~70 ms for 3 monitors).
- **Automatic hotplug detection**: automatically refreshes monitors when displays are connected or disconnected, plus a manual refresh button in the submenu.
- **GTK4 / Libadwaita preferences**: configure Quick Settings position (top with system sliders or bottom), single-slider mode, fast direct I2C writes, drag update interval, `--noverify`, `sleep-multiplier`, and custom `ddcutil` path.

## Installation

Clone the repository and run the install script:

```bash
git clone https://github.com/PalmTheFirst/ddc-brightness-slider.git
cd ddc-brightness-slider
./install.sh
```

This compiles the GSettings schema and translations, packs the extension bundle in `dist/ddc-brightness-slider@palm.shell-extension.zip`, and installs it via `gnome-extensions install`.

Then:

1. **On Wayland**: log out and log back in once so GNOME Shell discovers the newly installed extension.
2. **Enable the extension**:
   ```bash
   gnome-extensions enable ddc-brightness-slider@palm
   ```
   Or enable **DDC Brightness Slider** in the GNOME *Extensions* / *Extension Manager* app.

## Requirements

- `ddcutil` installed and working without `sudo`:
  ```bash
  ddcutil detect --brief
  ```
- **DDC/CI** enabled in your monitor's on-screen display (OSD) menu.
- Read/write access to `/dev/i2c-*` (add your user to the `i2c` group or install your distribution's `ddcutil` udev rules, then log out and back in).
- `python3` (standard library only) for fast direct parallel I2C writes; if unavailable, the extension falls back to parallel `ddcutil` automatically.

## Development Commands

- Build bundle without installing:
  ```bash
  ./install.sh --pack-only
  ```
- Run unit and live read-only tests:
  ```bash
  gjs -m tests/test_ddc_controller.js
  ```
- Open extension preferences:
  ```bash
  gnome-extensions prefs ddc-brightness-slider@palm
  ```
- View GNOME Shell logs:
  ```bash
  journalctl -f -o cat /usr/bin/gnome-shell
  ```

## License

This project is licensed under the [GNU General Public License v3.0](LICENSE).
