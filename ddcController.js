import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const VCP_BRIGHTNESS = '10';
const FAST_HELPER_IDLE_TIMEOUT_S = 30;
const FAST_HELPER_PATH = Gio.File.new_for_uri(import.meta.url)
    .get_parent()
    .get_child('ddc_fast_writer.py')
    .get_path();

export class DdcNotFoundError extends Error {
    constructor(executable) {
        super(`ddcutil executable not found: ${executable}`);
        this.name = 'DdcNotFoundError';
        this.executable = executable;
    }
}

/**
 * Parse `ddcutil detect --brief` (or full `ddcutil detect`) output into
 * an array of detected monitor descriptors.
 *
 * Ignores `Invalid display` sections.
 *
 * @param {string} stdout
 * @param {(displayNumber: number) => string} [formatFallbackName]
 * @returns {Array<{
 *   id: string,
 *   displayNumber: number,
 *   bus: number | null,
 *   connector: string,
 *   mfg: string,
 *   model: string,
 *   serial: string,
 *   name: string,
 *   current: number,
 *   max: number,
 *   normalized: number,
 * }>}
 */
export function parseDetectOutput(stdout, formatFallbackName = n => `Display ${n}`) {
    if (!stdout || typeof stdout !== 'string')
        return [];

    const displays = [];
    const lines = stdout.split(/\r?\n/);
    let current = null;

    const flushCurrent = () => {
        if (!current)
            return;

        if (current.bus !== null || current.displayNumber !== null) {
            current.id = current.bus !== null
                ? `bus-${current.bus}`
                : `display-${current.displayNumber}`;
            displays.push(current);
        }
        current = null;
    };

    for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        const trimmed = line.trim();

        if (!trimmed) {
            flushCurrent();
            continue;
        }

        // Top-level block headers start at column 0
        if (!/^\s/.test(line)) {
            flushCurrent();
            const displayMatch = trimmed.match(/^Display\s+(\d+)\b/i);
            if (displayMatch) {
                current = {
                    id: '',
                    displayNumber: parseInt(displayMatch[1], 10),
                    bus: null,
                    connector: '',
                    mfg: '',
                    model: '',
                    serial: '',
                    name: '',
                    current: 50,
                    max: 100,
                    normalized: 0.5,
                };
            }
            continue;
        }

        if (!current)
            continue;

        const busMatch = trimmed.match(/^I2C\s+bus:\s*\/dev\/i2c-(\d+)/i);
        if (busMatch) {
            current.bus = parseInt(busMatch[1], 10);
            continue;
        }

        const connectorMatch = trimmed.match(/^DRM[ _]connector:\s*(\S+)/i);
        if (connectorMatch) {
            current.connector = connectorMatch[1].replace(/^card\d+-/i, '');
            continue;
        }

        // Brief output format: "Monitor: MFG:ModelName:SERIAL123"
        const monitorMatch = trimmed.match(/^Monitor:\s*(.*)$/i);
        if (monitorMatch) {
            const parts = monitorMatch[1].split(':');
            current.mfg = (parts[0] ?? '').trim();
            current.model = (parts[1] ?? '').trim();
            current.serial = parts.slice(2).join(':').trim();
            continue;
        }

        // Full output fallbacks (EDID synopsis)
        const mfgMatch = trimmed.match(/^Mfg\s+id:\s*([A-Za-z0-9]+)/i);
        if (mfgMatch && !current.mfg) {
            current.mfg = mfgMatch[1].trim();
            continue;
        }

        const modelMatch = trimmed.match(/^Model:\s*(.+)$/i);
        if (modelMatch && !current.model) {
            current.model = modelMatch[1].trim();
            continue;
        }

        const serialMatch = trimmed.match(/^Serial\s+number:\s*(.+)$/i);
        if (serialMatch && !current.serial) {
            current.serial = serialMatch[1].trim();
            continue;
        }
    }

    flushCurrent();
    return assignDisplayNames(displays, formatFallbackName);
}

/**
 * Assign human-friendly names and disambiguate identical monitor models.
 *
 * @template {{displayNumber: number, connector: string, mfg: string, model: string, serial: string, name: string}} T
 * @param {T[]} displays
 * @param {(displayNumber: number) => string} formatFallbackName
 * @returns {T[]}
 */
export function assignDisplayNames(displays, formatFallbackName = n => `Display ${n}`) {
    const baseNames = displays.map(d => {
        if (d.model)
            return d.model;
        if (d.mfg)
            return d.mfg;
        return formatFallbackName(d.displayNumber);
    });

    const baseCounts = new Map();
    for (const name of baseNames)
        baseCounts.set(name, (baseCounts.get(name) ?? 0) + 1);

    const assignedNames = displays.map((d, idx) => {
        const base = baseNames[idx];
        if ((baseCounts.get(base) ?? 0) <= 1)
            return base;

        if (d.connector)
            return `${base} (${d.connector})`;
        if (d.serial)
            return `${base} (${d.serial.slice(-4)})`;
        return `${base} (#${d.displayNumber})`;
    });

    // Final safety pass in case two disambiguated labels still collide
    const finalCounts = new Map();
    for (const name of assignedNames)
        finalCounts.set(name, (finalCounts.get(name) ?? 0) + 1);

    displays.forEach((d, idx) => {
        const candidate = assignedNames[idx];
        d.name = (finalCounts.get(candidate) ?? 0) > 1
            ? `${candidate} #${d.displayNumber}`
            : candidate;
    });

    return displays;
}

/**
 * Parse `ddcutil getvcp 10 --brief` (or verbose) output.
 *
 * Example brief line: "VCP 10 C 19 100"
 *
 * @param {string} stdout
 * @returns {{current: number, max: number} | null}
 */
export function parseVcpOutput(stdout) {
    if (!stdout || typeof stdout !== 'string')
        return null;

    // Brief format: VCP <hex> C <current> <max>
    const briefMatch = stdout.match(/VCP\s+10\s+C\s+(\d+)\s+(\d+)/i);
    if (briefMatch) {
        const current = parseInt(briefMatch[1], 10);
        const max = parseInt(briefMatch[2], 10);
        if (Number.isFinite(current) && Number.isFinite(max) && max > 0) {
            return {
                current: Math.max(0, Math.min(max, current)),
                max,
            };
        }
    }

    // Verbose fallback: current value = 19, max value = 100
    const verboseMatch = stdout.match(/current\s+value\s*=\s*(\d+).*?max\s+value\s*=\s*(\d+)/i);
    if (verboseMatch) {
        const current = parseInt(verboseMatch[1], 10);
        const max = parseInt(verboseMatch[2], 10);
        if (Number.isFinite(current) && Number.isFinite(max) && max > 0) {
            return {
                current: Math.max(0, Math.min(max, current)),
                max,
            };
        }
    }

    return null;
}

/**
 * Async controller for querying and adjusting monitor brightness.
 *
 * Uses `ddcutil` for monitor detection and VCP reads, and a persistent
 * parallel `/dev/i2c-*` DDC/CI writer for near-instant, synchronized
 * multi-monitor brightness changes (with automatic parallel `ddcutil` fallback).
 */
export class DdcController {
    /**
     * @param {object} [options]
     * @param {() => string} [options.getExecutable]
     * @param {() => boolean} [options.getUseNoVerify]
     * @param {() => boolean} [options.getFastI2cWrite]
     * @param {() => number} [options.getSleepMultiplier]
     * @param {(displayNumber: number) => string} [options.formatFallbackName]
     */
    constructor(options = {}) {
        this._getExecutable = options.getExecutable ?? (() => 'ddcutil');
        this._getUseNoVerify = options.getUseNoVerify ?? (() => true);
        this._getFastI2cWrite = options.getFastI2cWrite ?? (() => true);
        this._getSleepMultiplier = options.getSleepMultiplier ?? (() => 0.0);
        this._formatFallbackName = options.formatFallbackName ?? (n => `Display ${n}`);

        this._displays = [];
        this._displayMap = new Map();

        this._destroyed = false;
        this._cancellable = new Gio.Cancellable();
        this._detectCancellable = null;
        this._detectGeneration = 0;

        this._activeProcs = new Set();

        // Fast direct I2C persistent helper state
        this._helperProc = null;
        this._helperStdin = null;
        this._helperStdout = null;
        this._helperReqId = 0;
        this._helperIdleTimeoutId = 0;
        this._pendingFastWrites = new Map();
        this._isWritingFast = false;

        // Parallel per-display ddcutil write state (used for non-I2C or fallback)
        this._pendingDdcutilWrites = new Map();
        this._activeDdcutilDisplays = new Set();

        // Cached ddcutil flag capability probe per resolved executable path
        this._probedExecutable = null;
        this._fastFlagsPromise = null;
    }

    get displays() {
        return this._displays;
    }

    getAverageBrightness() {
        if (this._displays.length === 0)
            return 0;

        const sum = this._displays.reduce((acc, d) => acc + d.normalized, 0);
        return sum / this._displays.length;
    }

    /**
     * Detect all DDC/CI monitors and query their current brightness in parallel.
     *
     * @returns {Promise<{displays: Array, error: null | 'not-found' | 'failed', message?: string, stale?: boolean}>}
     */
    async detectDisplays() {
        if (this._destroyed)
            return {displays: [], error: null};

        // Cancel any previous in-flight detection
        this._detectCancellable?.cancel();
        const generation = ++this._detectGeneration;
        const detectCancellable = new Gio.Cancellable();
        this._detectCancellable = detectCancellable;

        // Drop stale pending writes before re-detecting
        this._pendingFastWrites.clear();
        this._pendingDdcutilWrites.clear();

        try {
            const {stdout} = await this._runDdcutil(['detect', '--brief'], detectCancellable);

            if (this._destroyed || generation !== this._detectGeneration)
                return {displays: this._displays, error: null, stale: true};

            const detected = parseDetectOutput(stdout, this._formatFallbackName);
            const fastFlags = await this._getFastFlags(detectCancellable);

            if (this._destroyed || generation !== this._detectGeneration)
                return {displays: this._displays, error: null, stale: true};

            // Read all displays in parallel for fast startup
            const readResults = await Promise.all(
                detected.map(async display => {
                    const vcp = await this._readDisplayBrightness(display, detectCancellable, fastFlags);
                    return {display, vcp};
                })
            );

            if (this._destroyed || generation !== this._detectGeneration)
                return {displays: this._displays, error: null, stale: true};

            const validDisplays = [];
            for (const {display, vcp} of readResults) {
                if (vcp) {
                    display.current = vcp.current;
                    display.max = vcp.max;
                    display.normalized = vcp.current / vcp.max;
                    validDisplays.push(display);
                }
            }

            this._displays = validDisplays;
            this._displayMap = new Map(validDisplays.map(d => [d.id, d]));

            return {displays: this._displays, error: null};
        } catch (err) {
            if (this._destroyed || generation !== this._detectGeneration || this._isCancelledError(err))
                return {displays: this._displays, error: null, stale: true};

            if (err instanceof DdcNotFoundError) {
                this._displays = [];
                this._displayMap.clear();
                return {displays: [], error: 'not-found', message: err.message};
            }

            console.warn(`[DDC Brightness Slider] Monitor detection failed: ${err.message}`);
            this._displays = [];
            this._displayMap.clear();
            return {displays: [], error: 'failed', message: err.message};
        }
    }

    /**
     * Re-read current brightness values for already-detected monitors in parallel.
     *
     * @returns {Promise<boolean>} true if values were updated
     */
    async syncBrightness() {
        if (this._destroyed || this._displays.length === 0)
            return false;

        let changed = false;
        const snapshot = [...this._displays];
        const fastFlags = await this._getFastFlags(this._cancellable);

        await Promise.all(snapshot.map(async display => {
            if (this._destroyed || this._hasPendingWrite(display.id))
                return;

            try {
                const vcp = await this._readDisplayBrightness(display, this._cancellable, fastFlags);
                if (vcp && !this._destroyed && !this._hasPendingWrite(display.id)) {
                    if (display.current !== vcp.current || display.max !== vcp.max) {
                        display.current = vcp.current;
                        display.max = vcp.max;
                        display.normalized = vcp.current / vcp.max;
                        changed = true;
                    }
                }
            } catch (err) {
                if (!this._isCancelledError(err))
                    console.warn(`[DDC Brightness Slider] Failed to read ${display.name}: ${err.message}`);
            }
        }));

        return changed;
    }

    /**
     * Queue a brightness change for a single monitor.
     *
     * @param {string} displayId
     * @param {number} normalizedValue Value in [0, 1]
     * @returns {number | null} Applied integer target value, or null if display not found
     */
    setDisplayBrightness(displayId, normalizedValue) {
        if (this._destroyed)
            return null;

        const display = this._displayMap.get(displayId);
        if (!display)
            return null;

        const clamped = Math.max(0, Math.min(1, normalizedValue));
        const target = Math.round(clamped * display.max);

        display.current = target;
        display.normalized = target / display.max;

        this._queueWrites([{display, target}]);
        return target;
    }

    /**
     * Queue a synchronized brightness change for all detected monitors.
     *
     * @param {number} normalizedValue Value in [0, 1]
     */
    setAllBrightness(normalizedValue) {
        if (this._destroyed || this._displays.length === 0)
            return;

        const clamped = Math.max(0, Math.min(1, normalizedValue));
        const jobs = [];

        for (const display of this._displays) {
            const target = Math.round(clamped * display.max);
            display.current = target;
            display.normalized = target / display.max;
            jobs.push({display, target});
        }

        this._queueWrites(jobs);
    }

    /**
     * Wait until all queued brightness writes finish (useful for tests).
     */
    async flushPendingWrites() {
        while (
            !this._destroyed &&
            (this._isWritingFast ||
                this._pendingFastWrites.size > 0 ||
                this._activeDdcutilDisplays.size > 0 ||
                this._pendingDdcutilWrites.size > 0)
        ) {
            await new Promise(resolve => {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
                    resolve();
                    return GLib.SOURCE_REMOVE;
                });
            });
        }
    }

    _hasPendingWrite(displayId) {
        return this._pendingFastWrites.has(displayId) ||
            this._pendingDdcutilWrites.has(displayId) ||
            this._activeDdcutilDisplays.has(displayId);
    }

    _queueWrites(jobs) {
        const useFastI2c = this._getFastI2cWrite();
        if (!useFastI2c && this._helperProc)
            this._stopFastHelper();

        let hasFastJobs = false;
        for (const job of jobs) {
            if (useFastI2c && job.display.bus !== null && job.display.bus !== undefined) {
                this._pendingDdcutilWrites.delete(job.display.id);
                this._pendingFastWrites.set(job.display.id, job);
                hasFastJobs = true;
            } else {
                this._pendingFastWrites.delete(job.display.id);
                this._enqueueDdcutilWrite(job.display, job.target);
            }
        }

        if (hasFastJobs)
            this._drainFastQueue();
    }

    async _drainFastQueue() {
        if (this._isWritingFast || this._destroyed)
            return;

        this._isWritingFast = true;
        try {
            while (!this._destroyed && this._pendingFastWrites.size > 0) {
                // Drain ALL currently pending displays as one synchronized parallel batch
                const batch = [...this._pendingFastWrites.values()];
                this._pendingFastWrites.clear();

                const failedBusSet = await this._sendFastBatch(batch);

                if (this._destroyed)
                    break;

                // Seamless fallback to parallel ddcutil for any display whose direct I2C write failed
                for (const job of batch) {
                    if (failedBusSet.has(job.display.bus) && !this._pendingFastWrites.has(job.display.id))
                        this._enqueueDdcutilWrite(job.display, job.target);
                }
            }
        } finally {
            this._isWritingFast = false;
            if (!this._destroyed && this._helperProc && this._pendingFastWrites.size === 0)
                this._scheduleHelperIdleStop();
        }
    }

    _clearHelperIdleStop() {
        if (this._helperIdleTimeoutId) {
            GLib.source_remove(this._helperIdleTimeoutId);
            this._helperIdleTimeoutId = 0;
        }
    }

    _scheduleHelperIdleStop() {
        this._clearHelperIdleStop();
        this._helperIdleTimeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            FAST_HELPER_IDLE_TIMEOUT_S,
            () => {
                this._helperIdleTimeoutId = 0;
                if (!this._isWritingFast && this._pendingFastWrites.size === 0)
                    this._stopFastHelper();
                return GLib.SOURCE_REMOVE;
            }
        );
    }

    _ensureFastHelper() {
        if (this._destroyed)
            return false;

        if (this._helperProc && this._helperStdin && this._helperStdout)
            return true;

        const python3 = GLib.find_program_in_path('python3');
        if (!python3 || !FAST_HELPER_PATH || !GLib.file_test(FAST_HELPER_PATH, GLib.FileTest.EXISTS))
            return false;

        try {
            const proc = Gio.Subprocess.new(
                [python3, '-u', FAST_HELPER_PATH],
                Gio.SubprocessFlags.STDIN_PIPE |
                Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE
            );
            this._helperProc = proc;
            this._helperStdin = proc.get_stdin_pipe();
            this._helperStdout = new Gio.DataInputStream({
                base_stream: proc.get_stdout_pipe(),
                close_base_stream: true,
            });
            return true;
        } catch (err) {
            console.warn(`[DDC Brightness Slider] Could not start fast I2C helper: ${err.message}`);
            this._stopFastHelper();
            return false;
        }
    }

    _stopFastHelper() {
        this._clearHelperIdleStop();

        const proc = this._helperProc;
        const stdin = this._helperStdin;
        const stdout = this._helperStdout;

        this._helperProc = null;
        this._helperStdin = null;
        this._helperStdout = null;

        try {
            stdin?.close(null);
        } catch {
            // Ignore close errors
        }
        try {
            stdout?.close(null);
        } catch {
            // Ignore close errors
        }
        try {
            proc?.force_exit();
        } catch {
            // Ignore if already exited
        }
    }

    /**
     * Send a batch of {display, target} jobs to the persistent direct I2C helper.
     *
     * @param {Array<{display: object, target: number}>} batch
     * @returns {Promise<Set<number>>} Set of bus numbers that failed and need fallback
     */
    async _sendFastBatch(batch) {
        const allBuses = new Set(batch.map(j => j.display.bus));
        this._clearHelperIdleStop();

        if (!this._ensureFastHelper())
            return allBuses;

        const reqId = ++this._helperReqId;
        const tokens = batch.map(j => `${j.display.bus}:${j.target}`);
        const requestLine = `${reqId} ${tokens.join(' ')}\n`;

        try {
            await this._writeAllAsync(this._helperStdin, requestLine, this._cancellable);
            const reply = await this._readLineAsync(this._helperStdout, this._cancellable);

            if (reply === null) {
                // Helper exited unexpectedly
                this._stopFastHelper();
                return allBuses;
            }

            const trimmed = reply.trim();
            if (trimmed === `OK ${reqId}`)
                return new Set();

            if (trimmed.startsWith(`FAIL ${reqId} `)) {
                const failedStr = trimmed.slice(`FAIL ${reqId} `.length).trim();
                const failed = new Set();
                for (const item of failedStr.split(',')) {
                    const bus = parseInt(item, 10);
                    if (Number.isFinite(bus))
                        failed.add(bus);
                }
                return failed.size > 0 ? failed : allBuses;
            }

            // Unexpected protocol response; restart helper and fall back
            this._stopFastHelper();
            return allBuses;
        } catch (err) {
            if (!this._isCancelledError(err)) {
                console.warn(`[DDC Brightness Slider] Fast I2C batch failed, falling back to ddcutil: ${err.message}`);
                this._stopFastHelper();
            }
            return this._isCancelledError(err) ? new Set() : allBuses;
        }
    }

    _enqueueDdcutilWrite(display, target) {
        this._pendingDdcutilWrites.set(display.id, {display, target});
        this._drainDdcutilForDisplay(display.id);
    }

    async _drainDdcutilForDisplay(displayId) {
        if (this._activeDdcutilDisplays.has(displayId) || this._destroyed)
            return;

        this._activeDdcutilDisplays.add(displayId);
        try {
            const fastFlags = await this._getFastFlags(this._cancellable);

            while (!this._destroyed && this._pendingDdcutilWrites.has(displayId)) {
                const job = this._pendingDdcutilWrites.get(displayId);
                this._pendingDdcutilWrites.delete(displayId);

                const args = [
                    'setvcp',
                    VCP_BRIGHTNESS,
                    String(job.target),
                    ...this._selectorArgs(job.display),
                ];

                if (this._getUseNoVerify())
                    args.push('--noverify');
                if (fastFlags.skipDdcChecks)
                    args.push('--skip-ddc-checks');
                if (fastFlags.disableLocks)
                    args.push('--disable-cross-instance-locks');
                if (fastFlags.lazySleep)
                    args.push('--lazy-sleep');

                try {
                    await this._runDdcutil(args, this._cancellable);
                } catch (err) {
                    if (!this._isCancelledError(err)) {
                        console.warn(
                            `[DDC Brightness Slider] Failed to set brightness on ${job.display.name}: ${err.message}`
                        );
                    }
                }
            }
        } finally {
            this._activeDdcutilDisplays.delete(displayId);
        }
    }

    async _readDisplayBrightness(display, cancellable, fastFlags = null) {
        const flags = fastFlags ?? await this._getFastFlags(cancellable);
        const args = [
            'getvcp',
            VCP_BRIGHTNESS,
            ...this._selectorArgs(display),
            '--brief',
        ];

        if (flags.skipDdcChecks)
            args.push('--skip-ddc-checks');
        if (flags.disableLocks)
            args.push('--disable-cross-instance-locks');

        try {
            const {stdout} = await this._runDdcutil(args, cancellable);
            return parseVcpOutput(stdout);
        } catch (err) {
            if (this._isCancelledError(err) || err instanceof DdcNotFoundError)
                throw err;
            console.warn(`[DDC Brightness Slider] Could not read VCP 10 for ${display.name}: ${err.message}`);
            return null;
        }
    }

    async _getFastFlags(cancellable) {
        let executable;
        try {
            executable = this._resolveExecutable();
        } catch {
            return {skipDdcChecks: false, disableLocks: false, lazySleep: false};
        }

        if (this._probedExecutable === executable && this._fastFlagsPromise)
            return this._fastFlagsPromise;

        this._probedExecutable = executable;
        this._fastFlagsPromise = (async () => {
            try {
                const {stdout} = await this._runRaw([executable, '--hh'], cancellable);
                return {
                    skipDdcChecks: /--skip-ddc-checks\b/.test(stdout),
                    disableLocks: /--disable-cross-instance-locks\b/.test(stdout),
                    lazySleep: /--lazy-sleep\b/.test(stdout),
                };
            } catch {
                // Reset promise so a transient cancellation can retry later
                this._fastFlagsPromise = null;
                return {skipDdcChecks: false, disableLocks: false, lazySleep: false};
            }
        })();

        return this._fastFlagsPromise;
    }

    _selectorArgs(display) {
        if (display.bus !== null && display.bus !== undefined)
            return ['--bus', String(display.bus)];
        return ['--display', String(display.displayNumber)];
    }

    _resolveExecutable() {
        const configured = (this._getExecutable() || 'ddcutil').trim() || 'ddcutil';
        const resolved = GLib.find_program_in_path(configured);
        if (!resolved)
            throw new DdcNotFoundError(configured);
        return resolved;
    }

    _runDdcutil(args, cancellable) {
        const executable = this._resolveExecutable();
        const argv = [executable];

        const sleepMultiplier = Number(this._getSleepMultiplier());
        if (Number.isFinite(sleepMultiplier) && sleepMultiplier > 0)
            argv.push('--sleep-multiplier', sleepMultiplier.toFixed(2));

        argv.push(...args);
        return this._runRaw(argv, cancellable);
    }

    _runRaw(argv, cancellable) {
        const proc = Gio.Subprocess.new(
            argv,
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );
        this._activeProcs.add(proc);

        return new Promise((resolve, reject) => {
            proc.communicate_utf8_async(null, cancellable, (sourceProc, res) => {
                this._activeProcs.delete(sourceProc);
                try {
                    const [, stdout, stderr] = sourceProc.communicate_utf8_finish(res);
                    if (sourceProc.get_successful()) {
                        resolve({
                            stdout: stdout ?? '',
                            stderr: stderr ?? '',
                        });
                    } else {
                        const exitStatus = sourceProc.get_if_exited()
                            ? sourceProc.get_exit_status()
                            : -1;
                        const detail = (stderr || stdout || '').trim();
                        reject(new Error(
                            `ddcutil exited with code ${exitStatus}${detail ? `: ${detail}` : ''}`
                        ));
                    }
                } catch (err) {
                    reject(err);
                }
            });
        });
    }

    _writeAllAsync(stream, text, cancellable) {
        const bytes = new TextEncoder().encode(text);
        return new Promise((resolve, reject) => {
            stream.write_all_async(bytes, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                try {
                    const [ok] = s.write_all_finish(res);
                    if (!ok)
                        reject(new Error('Short write to fast I2C helper'));
                    else
                        resolve();
                } catch (err) {
                    reject(err);
                }
            });
        });
    }

    _readLineAsync(dataInputStream, cancellable) {
        return new Promise((resolve, reject) => {
            dataInputStream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                try {
                    const [line] = s.read_line_finish_utf8(res);
                    resolve(line);
                } catch (err) {
                    reject(err);
                }
            });
        });
    }

    _isCancelledError(err) {
        return err instanceof GLib.Error &&
            err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
    }

    destroy() {
        this._destroyed = true;
        this._detectGeneration++;
        this._pendingFastWrites.clear();
        this._pendingDdcutilWrites.clear();

        this._detectCancellable?.cancel();
        this._detectCancellable = null;

        this._cancellable?.cancel();
        this._cancellable = null;

        this._stopFastHelper();

        for (const proc of this._activeProcs) {
            try {
                proc.force_exit();
            } catch {
                // Ignore if already exited
            }
        }
        this._activeProcs.clear();
    }
}
