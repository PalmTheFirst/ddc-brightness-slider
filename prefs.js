import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {
    ExtensionPreferences,
    gettext as _,
} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const POSITION_VALUES = ['top', 'bottom'];

export default class DdcBrightnessPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'display-brightness-symbolic',
        });
        window.add(page);

        // Quick Settings group
        const uiGroup = new Adw.PreferencesGroup({
            title: _('Quick Settings'),
        });
        page.add(uiGroup);

        const positionModel = Gtk.StringList.new([
            _('Top (with system sliders)'),
            _('Bottom (default extension area)'),
        ]);
        const positionRow = new Adw.ComboRow({
            title: _('Slider position'),
            subtitle: _('Where to place the brightness slider in Quick Settings'),
            model: positionModel,
        });

        const syncPositionRow = () => {
            const current = settings.get_string('slider-position');
            const idx = POSITION_VALUES.indexOf(current);
            const targetIdx = idx >= 0 ? idx : 0;
            if (positionRow.selected !== targetIdx)
                positionRow.selected = targetIdx;
        };
        syncPositionRow();

        positionRow.connect('notify::selected', () => {
            const value = POSITION_VALUES[positionRow.selected] ?? 'top';
            if (settings.get_string('slider-position') !== value)
                settings.set_string('slider-position', value);
        });
        const posChangedId = settings.connect('changed::slider-position', syncPositionRow);
        window.connect('close-request', () => {
            settings.disconnect(posChangedId);
            return false;
        });
        uiGroup.add(positionRow);

        const singleSliderRow = new Adw.SwitchRow({
            title: _('Single slider for all monitors only'),
            subtitle: _('Control all monitors with one slider and hide the per-monitor submenu'),
        });
        settings.bind(
            'single-slider-mode',
            singleSliderRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        uiGroup.add(singleSliderRow);

        const showPercentageRow = new Adw.SwitchRow({
            title: _('Show brightness percentage'),
            subtitle: _('Display the current percentage next to each monitor in the submenu'),
        });
        settings.bind(
            'show-percentage',
            showPercentageRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        settings.bind(
            'single-slider-mode',
            showPercentageRow,
            'sensitive',
            Gio.SettingsBindFlags.GET | Gio.SettingsBindFlags.INVERT_BOOLEAN
        );
        uiGroup.add(showPercentageRow);

        const hideEmptyRow = new Adw.SwitchRow({
            title: _('Hide slider when no monitors are found'),
            subtitle: _('Only show the slider in Quick Settings if at least one DDC monitor is detected'),
        });
        settings.bind(
            'hide-when-empty',
            hideEmptyRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        uiGroup.add(hideEmptyRow);

        const syncOnOpenRow = new Adw.SwitchRow({
            title: _('Sync brightness when opening menu'),
            subtitle: _('Re-read current monitor values from ddcutil when opening the submenu'),
        });
        settings.bind(
            'sync-on-open',
            syncOnOpenRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        settings.bind(
            'single-slider-mode',
            syncOnOpenRow,
            'sensitive',
            Gio.SettingsBindFlags.GET | Gio.SettingsBindFlags.INVERT_BOOLEAN
        );
        uiGroup.add(syncOnOpenRow);

        // ddcutil group
        const ddcGroup = new Adw.PreferencesGroup({
            title: _('Performance & Compatibility'),
        });
        page.add(ddcGroup);

        const fastI2cRow = new Adw.SwitchRow({
            title: _('Fast direct I2C writes'),
            subtitle: _('Send DDC/CI brightness directly to /dev/i2c-* in parallel for near-instant, synchronized updates (falls back to ddcutil automatically)'),
        });
        settings.bind(
            'fast-i2c-write',
            fastI2cRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        ddcGroup.add(fastI2cRow);

        const debounceRow = new Adw.SpinRow({
            title: _('Update interval while dragging (ms)'),
            subtitle: _('Minimum time between brightness updates while dragging; lower values feel smoother'),
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 1000,
                step_increment: 10,
                page_increment: 50,
            }),
            digits: 0,
        });
        settings.bind(
            'debounce-ms',
            debounceRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        ddcGroup.add(debounceRow);

        const noVerifyRow = new Adw.SwitchRow({
            title: _('Skip verification (--noverify)'),
            subtitle: _('Faster brightness updates without reading back every change from the monitor'),
        });
        settings.bind(
            'use-noverify',
            noVerifyRow,
            'active',
            Gio.SettingsBindFlags.DEFAULT
        );
        ddcGroup.add(noVerifyRow);

        const sleepRow = new Adw.SpinRow({
            title: _('Sleep multiplier'),
            subtitle: _('0.0 uses ddcutil’s default dynamic sleep; adjust only if a monitor is slow or unreliable'),
            adjustment: new Gtk.Adjustment({
                lower: 0.0,
                upper: 2.0,
                step_increment: 0.1,
                page_increment: 0.5,
            }),
            digits: 2,
        });
        settings.bind(
            'sleep-multiplier',
            sleepRow,
            'value',
            Gio.SettingsBindFlags.DEFAULT
        );
        ddcGroup.add(sleepRow);

        const pathRow = new Adw.EntryRow({
            title: _('ddcutil executable'),
        });
        settings.bind(
            'ddcutil-path',
            pathRow,
            'text',
            Gio.SettingsBindFlags.DEFAULT
        );
        ddcGroup.add(pathRow);
    }
}
