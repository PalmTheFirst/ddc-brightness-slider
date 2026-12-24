import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {
    Extension,
    gettext as _,
    ngettext,
} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickSlider, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

import {DdcController} from './ddcController.js';

const MONITORS_CHANGED_DEBOUNCE_MS = 2000;

const DdcBrightnessSlider = GObject.registerClass(
class DdcBrightnessSlider extends QuickSlider {
    _init(extension, settings, controller) {
        super._init({
            iconName: 'display-brightness-symbolic',
            menuButtonAccessibleName: _('Open monitor brightness menu'),
        });

        this._extension = extension;
        this._settings = settings;
        this._controller = controller;

        this._isDetecting = false;
        this._lastError = null;
        this._syncingMaster = false;
        this._syncingMonitors = false;

        this._masterDebounceId = 0;
        this._lastMasterWriteUs = 0;
        this._pendingMasterValue = null;
        this._monitorEntries = new Map();

        this.slider.accessible_name = _('Monitor Brightness');
        this.menuEnabled = true;

        this.menu.setHeader(
            'display-brightness-symbolic',
            _('Monitor Brightness'),
            _('Detecting monitors…')
        );

        this._refreshButton = null;
        this._hasHeaderRefresh = typeof this.menu.addHeaderSuffix === 'function';
        if (this._hasHeaderRefresh) {
            this._refreshButton = new St.Button({
                child: new St.Icon({
                    icon_name: 'view-refresh-symbolic',
                    icon_size: 16,
                }),
                style_class: 'icon-button flat ddc-brightness-header-button',
                accessible_name: _('Refresh monitors'),
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._refreshButton.connect('clicked', () => {
                this.refreshDisplays();
            });
            this.menu.addHeaderSuffix(this._refreshButton);
        }

        this._monitorsSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._monitorsSection);

        this._footerSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._footerSeparator);

        if (!this._hasHeaderRefresh) {
            this._refreshMenuItem = this.menu.addAction(
                _('Refresh monitors'),
                () => this.refreshDisplays(),
                'view-refresh-symbolic'
            );
        }

        this._settingsMenuItem = this.menu.addAction(
            _('Settings'),
            () => {
                this.menu.close();
                Main.panel.statusArea.quickSettings.menu.close();
                this._extension.openPreferences();
            },
            'preferences-system-symbolic'
        );
        this._updateSettingsItemVisibility();

        Main.sessionMode.connectObject(
            'updated', () => this._updateSettingsItemVisibility(),
            this
        );

        this.slider.connectObject(
            'notify::value', () => this._onMasterSliderChanged(),
            'drag-end', () => this._flushMasterWrite(),
            this
        );

        this.menu.connectObject(
            'open-state-changed', (_menu, isOpen) => {
                if (isOpen && this._settings.get_boolean('sync-on-open') && !this._isDetecting)
                    this._syncBrightnessValues();
            },
            this
        );

        this._settings.connectObject(
            'changed::single-slider-mode', () => this._updateMenuEnabled(),
            'changed::show-percentage', () => this._updatePercentageVisibility(),
            'changed::hide-when-empty', () => this._updateVisibility(),
            'changed::ddcutil-path', () => this.refreshDisplays(),
            this
        );

        this.connect('destroy', () => this._onDestroy());

        this._renderLoadingState();
    }

    async refreshDisplays() {
        if (this._destroyed)
            return;

        this._setDetectingState(true);
        const result = await this._controller.detectDisplays();

        if (this._destroyed || result.stale)
            return;

        this._lastError = result.error;
        this._setDetectingState(false);
        this._rebuildMonitorsUI();
    }

    async _syncBrightnessValues() {
        const changed = await this._controller.syncBrightness();
        if (this._destroyed || !changed)
            return;

        this._syncSlidersFromController();
    }

    _setDetectingState(isDetecting) {
        this._isDetecting = isDetecting;

        if (this._refreshButton) {
            this._refreshButton.reactive = !isDetecting;
            this._refreshButton.opacity = isDetecting ? 128 : 255;
        }
        if (this._refreshMenuItem)
            this._refreshMenuItem.setSensitive(!isDetecting);

        if (isDetecting) {
            this.menu.setHeader(
                'display-brightness-symbolic',
                _('Monitor Brightness'),
                _('Detecting monitors…')
            );
            if (this._controller.displays.length === 0)
                this._renderLoadingState();
        }
        this._updateMenuEnabled();
    }

    _renderLoadingState() {
        this._clearMonitorEntries();
        this._monitorsSection.removeAll();

        const item = new PopupMenu.PopupMenuItem(_('Detecting monitors…'), {
            reactive: false,
        });
        this._monitorsSection.addMenuItem(item);
        this.slider.reactive = false;
        this._updateMenuEnabled();
        this._updateVisibility();
    }

    _renderEmptyState() {
        this._clearMonitorEntries();
        this._monitorsSection.removeAll();

        const isNotFound = this._lastError === 'not-found';
        const title = isNotFound
            ? _('ddcutil command not found')
            : _('No DDC monitors detected');
        const hint = isNotFound
            ? _('Install ddcutil or configure its path in the extension settings.')
            : _('Make sure DDC/CI is enabled in your monitor OSD and ddcutil has access to /dev/i2c-*.');

        this.menu.setHeader(
            'display-brightness-symbolic',
            _('Monitor Brightness'),
            title
        );

        const statusItem = new PopupMenu.PopupBaseMenuItem({reactive: false});
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        const titleLabel = new St.Label({
            text: title,
            style_class: 'ddc-brightness-status-title',
        });
        const hintLabel = new St.Label({
            text: hint,
            style_class: 'ddc-brightness-status-hint',
        });
        hintLabel.clutter_text.line_wrap = true;

        box.add_child(titleLabel);
        box.add_child(hintLabel);
        statusItem.add_child(box);
        this._monitorsSection.addMenuItem(statusItem);

        this._setMasterSliderValue(0);
        this.slider.reactive = false;
        this._updateMenuEnabled();
        this._updateVisibility();
    }

    _rebuildMonitorsUI() {
        const displays = this._controller.displays;
        if (displays.length === 0) {
            this._renderEmptyState();
            return;
        }

        this._clearMonitorEntries();
        this._monitorsSection.removeAll();

        const subtitle = ngettext('%d monitor', '%d monitors', displays.length)
            .replace('%d', String(displays.length));
        this.menu.setHeader(
            'display-brightness-symbolic',
            _('Monitor Brightness'),
            subtitle
        );

        const showPercentage = this._settings.get_boolean('show-percentage');

        for (const display of displays)
            this._addMonitorSlider(display, showPercentage);

        this.slider.reactive = true;
        this._setMasterSliderValue(this._controller.getAverageBrightness());
        this._updateMenuEnabled();
        this._updateVisibility();
    }

    _addMonitorSlider(display, showPercentage) {
        const headerItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            style_class: 'ddc-brightness-header-row',
        });

        const nameLabel = new St.Label({
            text: display.name,
            style_class: 'ddc-brightness-monitor-name',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const percentLabel = new St.Label({
            text: this._formatPercent(display.normalized),
            style_class: 'ddc-brightness-percent',
            y_align: Clutter.ActorAlign.CENTER,
            visible: showPercentage,
        });

        headerItem.add_child(nameLabel);
        headerItem.add_child(percentLabel);
        this._monitorsSection.addMenuItem(headerItem);

        const slider = new Slider(display.normalized);
        slider.accessible_name = display.name;

        const sliderBin = new St.Bin({
            style_class: 'slider-bin',
            child: slider,
            reactive: true,
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        slider.connectObject(
            'key-focus-in', () => sliderBin.add_style_pseudo_class('focus'),
            'key-focus-out', () => sliderBin.remove_style_pseudo_class('focus'),
            'notify::value', () => this._onMonitorSliderChanged(display.id),
            'drag-end', () => this._flushMonitorWrite(display.id),
            this
        );

        const sliderItem = new PopupMenu.PopupBaseMenuItem({reactive: false});
        sliderItem.add_child(sliderBin);
        this._monitorsSection.addMenuItem(sliderItem);

        this._monitorEntries.set(display.id, {
            display,
            slider,
            percentLabel,
            debounceId: 0,
            lastWriteUs: 0,
            pendingValue: null,
        });
    }

    _onMasterSliderChanged() {
        if (this._syncingMaster || this._controller.displays.length === 0)
            return;

        const value = this.slider.value;

        // Reflect immediately on all per-monitor sliders and cancel stale per-monitor timers
        this._syncingMonitors = true;
        try {
            for (const entry of this._monitorEntries.values()) {
                this._clearEntryDebounce(entry);
                entry.display.normalized = value;
                entry.slider.value = value;
                entry.percentLabel.text = this._formatPercent(value);
            }
        } finally {
            this._syncingMonitors = false;
        }

        this._scheduleMasterWrite(value);
    }

    _scheduleMasterWrite(value) {
        const delayMs = this._settings.get_int('debounce-ms');
        const nowUs = GLib.get_monotonic_time();
        const elapsedMs = (nowUs - this._lastMasterWriteUs) / 1000;

        if (delayMs <= 0 || (!this._masterDebounceId && elapsedMs >= delayMs)) {
            this._clearMasterDebounce();
            this._pendingMasterValue = null;
            this._lastMasterWriteUs = nowUs;
            this._controller.setAllBrightness(value);
            return;
        }

        this._pendingMasterValue = value;
        if (!this._masterDebounceId) {
            const remainingMs = Math.max(1, Math.ceil(delayMs - elapsedMs));
            this._masterDebounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, remainingMs, () => {
                this._masterDebounceId = 0;
                this._flushMasterWrite();
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _flushMasterWrite() {
        this._clearMasterDebounce();
        if (this._pendingMasterValue === null)
            return;

        const value = this._pendingMasterValue;
        this._pendingMasterValue = null;
        this._lastMasterWriteUs = GLib.get_monotonic_time();
        this._controller.setAllBrightness(value);
    }

    _onMonitorSliderChanged(displayId) {
        if (this._syncingMonitors)
            return;

        const entry = this._monitorEntries.get(displayId);
        if (!entry)
            return;

        const value = entry.slider.value;
        entry.display.normalized = value;
        entry.percentLabel.text = this._formatPercent(value);

        // Cancel any pending master write so it won't overwrite this individual monitor change
        this._clearMasterDebounce();
        this._pendingMasterValue = null;

        this._setMasterSliderValue(this._controller.getAverageBrightness());
        this._scheduleMonitorWrite(displayId, value);
    }

    _scheduleMonitorWrite(displayId, value) {
        const entry = this._monitorEntries.get(displayId);
        if (!entry)
            return;

        const delayMs = this._settings.get_int('debounce-ms');
        const nowUs = GLib.get_monotonic_time();
        const elapsedMs = (nowUs - entry.lastWriteUs) / 1000;

        if (delayMs <= 0 || (!entry.debounceId && elapsedMs >= delayMs)) {
            this._clearEntryDebounce(entry);
            entry.pendingValue = null;
            entry.lastWriteUs = nowUs;
            this._controller.setDisplayBrightness(displayId, value);
            return;
        }

        entry.pendingValue = value;
        if (!entry.debounceId) {
            const remainingMs = Math.max(1, Math.ceil(delayMs - elapsedMs));
            entry.debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, remainingMs, () => {
                entry.debounceId = 0;
                this._flushMonitorWrite(displayId);
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    _flushMonitorWrite(displayId) {
        const entry = this._monitorEntries.get(displayId);
        if (!entry)
            return;

        this._clearEntryDebounce(entry);
        if (entry.pendingValue === null)
            return;

        const value = entry.pendingValue;
        entry.pendingValue = null;
        entry.lastWriteUs = GLib.get_monotonic_time();
        this._controller.setDisplayBrightness(displayId, value);
    }

    _syncSlidersFromController() {
        this._syncingMonitors = true;
        try {
            for (const entry of this._monitorEntries.values()) {
                entry.slider.value = entry.display.normalized;
                entry.percentLabel.text = this._formatPercent(entry.display.normalized);
            }
        } finally {
            this._syncingMonitors = false;
        }

        this._setMasterSliderValue(this._controller.getAverageBrightness());
    }

    _setMasterSliderValue(value) {
        this._syncingMaster = true;
        try {
            this.slider.value = Math.max(0, Math.min(1, value));
        } finally {
            this._syncingMaster = false;
        }
    }

    _updatePercentageVisibility() {
        const visible = this._settings.get_boolean('show-percentage');
        for (const entry of this._monitorEntries.values())
            entry.percentLabel.visible = visible;
    }

    _updateMenuEnabled() {
        const singleSliderOnly = this._settings.get_boolean('single-slider-mode');
        const hasDisplays = this._controller.displays.length > 0;
        const shouldEnableMenu = !singleSliderOnly || !hasDisplays || this._isDetecting;

        if (!shouldEnableMenu && this.menu?.isOpen)
            this.menu.close();

        this.menuEnabled = shouldEnableMenu;
    }

    _updateVisibility() {
        const hideWhenEmpty = this._settings.get_boolean('hide-when-empty');
        const hasDisplays = this._controller.displays.length > 0;
        this.visible = hasDisplays || !hideWhenEmpty;
    }

    _updateSettingsItemVisibility() {
        if (this._settingsMenuItem)
            this._settingsMenuItem.visible = Main.sessionMode.allowSettings;
    }

    _formatPercent(normalized) {
        return `${Math.round(Math.max(0, Math.min(1, normalized)) * 100)}%`;
    }

    _clearMasterDebounce() {
        if (this._masterDebounceId) {
            GLib.source_remove(this._masterDebounceId);
            this._masterDebounceId = 0;
        }
    }

    _clearEntryDebounce(entry) {
        if (entry.debounceId) {
            GLib.source_remove(entry.debounceId);
            entry.debounceId = 0;
        }
    }

    _clearMonitorEntries() {
        for (const entry of this._monitorEntries.values()) {
            this._clearEntryDebounce(entry);
            entry.slider.disconnectObject(this);
        }
        this._monitorEntries.clear();
    }

    _onDestroy() {
        if (this._destroyed)
            return;

        this._destroyed = true;
        this._clearMasterDebounce();
        this._clearMonitorEntries();

        Main.sessionMode.disconnectObject(this);
        this._settings?.disconnectObject(this);
        this.slider?.disconnectObject(this);
        this.menu?.disconnectObject(this);

        if (this.menu) {
            const menu = this.menu;
            this.menu = null;
            menu.destroy();
        }
    }
});

const DdcBrightnessIndicator = GObject.registerClass(
class DdcBrightnessIndicator extends SystemIndicator {
    _init(extension, settings, controller) {
        super._init();

        this.sliderItem = new DdcBrightnessSlider(extension, settings, controller);
        this.quickSettingsItems.push(this.sliderItem);
    }

    destroy() {
        for (const item of this.quickSettingsItems)
            item.destroy();
        this.quickSettingsItems = [];
        this.sliderItem = null;

        super.destroy();
    }
});

export default class DdcBrightnessExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._monitorsChangedTimeoutId = 0;

        this._controller = new DdcController({
            getExecutable: () => this._settings.get_string('ddcutil-path'),
            getUseNoVerify: () => this._settings.get_boolean('use-noverify'),
            getFastI2cWrite: () => this._settings.get_boolean('fast-i2c-write'),
            getSleepMultiplier: () => this._settings.get_double('sleep-multiplier'),
            formatFallbackName: n => _('Display %d').replace('%d', String(n)),
        });

        this._indicator = new DdcBrightnessIndicator(this, this._settings, this._controller);

        const quickSettings = Main.panel.statusArea.quickSettings;
        quickSettings.addExternalIndicator(this._indicator, 2);
        this._applySliderPosition();

        this._settings.connectObject(
            'changed::slider-position', () => this._applySliderPosition(),
            this
        );

        Main.layoutManager.connectObject(
            'monitors-changed', () => this._scheduleMonitorRedetect(),
            this
        );

        this._indicator.sliderItem.refreshDisplays();
    }

    disable() {
        if (this._monitorsChangedTimeoutId) {
            GLib.source_remove(this._monitorsChangedTimeoutId);
            this._monitorsChangedTimeoutId = 0;
        }

        Main.layoutManager.disconnectObject(this);
        this._settings?.disconnectObject(this);

        this._controller?.destroy();
        this._controller = null;

        this._indicator?.destroy();
        this._indicator = null;

        this._settings = null;
    }

    _scheduleMonitorRedetect() {
        if (this._monitorsChangedTimeoutId) {
            GLib.source_remove(this._monitorsChangedTimeoutId);
            this._monitorsChangedTimeoutId = 0;
        }

        this._monitorsChangedTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            MONITORS_CHANGED_DEBOUNCE_MS,
            () => {
                this._monitorsChangedTimeoutId = 0;
                this._indicator?.sliderItem?.refreshDisplays();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _applySliderPosition() {
        const item = this._indicator?.sliderItem;
        if (!item)
            return;

        const parent = item.get_parent();
        if (!parent)
            return;

        const quickSettings = Main.panel.statusArea.quickSettings;
        const position = this._settings.get_string('slider-position');

        if (position === 'top') {
            const anchor =
                quickSettings._brightness?.quickSettingsItems?.at(-1) ??
                quickSettings._volumeInput?.quickSettingsItems?.at(-1) ??
                quickSettings._volumeOutput?.quickSettingsItems?.at(-1) ??
                null;

            if (anchor && anchor.get_parent() === parent)
                parent.set_child_above_sibling(item, anchor);
        } else {
            const bgApps = quickSettings._backgroundApps?.quickSettingsItems?.at(-1) ?? null;
            if (bgApps && bgApps.get_parent() === parent)
                parent.set_child_below_sibling(item, bgApps);
            else
                parent.set_child_above_sibling(item, null);
        }
    }
}
