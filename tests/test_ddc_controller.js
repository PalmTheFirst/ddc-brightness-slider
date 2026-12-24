import GLib from 'gi://GLib';

import {
    DdcController,
    DdcNotFoundError,
    parseDetectOutput,
    parseVcpOutput,
} from '../ddcController.js';

function assert(condition, message) {
    if (!condition)
        throw new Error(`Assertion failed: ${message}`);
}

function assertEqual(actual, expected, message) {
    if (actual !== expected)
        throw new Error(`Assertion failed: ${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

function testParseDetectBriefIdenticalMonitors() {
    const sample = `
Invalid display
   I2C bus:          /dev/i2c-4
   DRM connector:    card1-eDP-1
   Monitor:          BOE:0x08B2:

Display 1
   I2C bus:          /dev/i2c-7
   DRM connector:    card1-DP-1
   drm_connector_id: 100
   Monitor:          ACME:Monitor27:SN000001

Display 2
   I2C bus:          /dev/i2c-8
   DRM connector:    card1-DP-2
   drm_connector_id: 101
   Monitor:          ACME:Monitor27:SN000002

Display 3
   I2C bus:          /dev/i2c-9
   DRM connector:    card1-DP-3
   drm_connector_id: 102
   Monitor:          ACME:Monitor27:SN000003
`;
    const displays = parseDetectOutput(sample, n => `Display ${n}`);
    assertEqual(displays.length, 3, 'Should ignore Invalid display and parse 3 displays');
    assertEqual(displays[0].bus, 7, 'Display 1 bus');
    assertEqual(displays[0].connector, 'DP-1', 'Display 1 connector');
    assertEqual(displays[0].name, 'Monitor27 (DP-1)', 'Display 1 disambiguated name');
    assertEqual(displays[1].name, 'Monitor27 (DP-2)', 'Display 2 disambiguated name');
    assertEqual(displays[2].name, 'Monitor27 (DP-3)', 'Display 3 disambiguated name');
    assertEqual(displays[2].serial, 'SN000003', 'Display 3 serial');
}

function testParseDetectDistinctAndFallbackNames() {
    const sample = `
Display 1
   I2C bus:          /dev/i2c-2
   DRM_connector:    card0-HDMI-A-1
   Monitor:          DEL:DELL U2720Q:ABC123

Display 2
   I2C bus:          /dev/i2c-3
   Monitor:          ::
`;
    const displays = parseDetectOutput(sample, n => `Display ${n}`);
    assertEqual(displays.length, 2, 'Should parse 2 displays');
    assertEqual(displays[0].name, 'DELL U2720Q', 'Unique model keeps clean name');
    assertEqual(displays[1].name, 'Display 2', 'Empty EDID falls back cleanly');
}

function testParseVcpOutput() {
    const brief = parseVcpOutput('VCP 10 C 19 100\n');
    assert(brief !== null, 'Brief VCP parses');
    assertEqual(brief.current, 19, 'Brief current');
    assertEqual(brief.max, 100, 'Brief max');

    const non100 = parseVcpOutput('VCP 10 C 128 255');
    assert(non100 !== null, 'Non-100 max VCP parses');
    assertEqual(non100.current, 128, 'Non-100 current');
    assertEqual(non100.max, 255, 'Non-100 max');

    const verbose = parseVcpOutput(
        'VCP code 0x10 (Brightness                    ): current value =    42, max value =   100'
    );
    assert(verbose !== null, 'Verbose VCP parses');
    assertEqual(verbose.current, 42, 'Verbose current');
    assertEqual(verbose.max, 100, 'Verbose max');

    assertEqual(parseVcpOutput('VCP 10 ERR'), null, 'Unsupported VCP returns null');
}

async function testNotFoundHandling() {
    const controller = new DdcController({
        getExecutable: () => 'nonexistent-ddcutil-binary-xyz',
    });
    const res = await controller.detectDisplays();
    assertEqual(res.error, 'not-found', 'Missing binary reports not-found error');
    assertEqual(res.displays.length, 0, 'Missing binary returns 0 displays');
    controller.destroy();
}

async function testLiveReadOnlyDetect() {
    const controller = new DdcController({
        formatFallbackName: n => `Display ${n}`,
    });
    const t0 = GLib.get_monotonic_time();
    const res = await controller.detectDisplays();
    const detectMs = (GLib.get_monotonic_time() - t0) / 1000;
    assertEqual(res.error, null, `Live ddcutil detect should succeed (got ${res.error}: ${res.message})`);
    assert(res.displays.length > 0, 'Should detect at least 1 real monitor on this host');
    print(`  [LIVE] detectDisplays (${res.displays.length} monitors): ${detectMs.toFixed(1)} ms`);

    for (const d of res.displays) {
        assert(d.bus !== null, `Display ${d.name} has bus`);
        assert(d.max > 0, `Display ${d.name} has positive max`);
        assert(d.normalized >= 0 && d.normalized <= 1, `Display ${d.name} normalized in [0, 1]`);
        print(`  [LIVE] ${d.name} (bus ${d.bus}): ${d.current}/${d.max} (${Math.round(d.normalized * 100)}%)`);
    }

    const avg = controller.getAverageBrightness();
    assert(avg >= 0 && avg <= 1, 'Average brightness in [0, 1]');

    // Test persistent fast I2C batch writes using each display's current brightness (no visual change)
    const originals = res.displays.map(d => ({id: d.id, normalized: d.normalized}));
    const tFast1 = GLib.get_monotonic_time();
    for (const o of originals)
        controller.setDisplayBrightness(o.id, o.normalized);
    await controller.flushPendingWrites();
    const fast1Ms = (GLib.get_monotonic_time() - tFast1) / 1000;

    const tFast2 = GLib.get_monotonic_time();
    for (const o of originals)
        controller.setDisplayBrightness(o.id, o.normalized);
    await controller.flushPendingWrites();
    const fast2Ms = (GLib.get_monotonic_time() - tFast2) / 1000;

    print(`  [LIVE] Fast direct I2C all-monitors batch: cold=${fast1Ms.toFixed(1)} ms, warm=${fast2Ms.toFixed(1)} ms`);
    assert(fast2Ms < 350, `Warm fast I2C batch should be very fast (took ${fast2Ms.toFixed(1)} ms)`);

    controller.destroy();

    // Test parallel ddcutil fallback mode as well (keeping exact current brightness)
    const fallbackController = new DdcController({
        getFastI2cWrite: () => false,
        formatFallbackName: n => `Display ${n}`,
    });
    const fbRes = await fallbackController.detectDisplays();
    assertEqual(fbRes.error, null, 'Fallback controller detect should succeed');

    const tFb = GLib.get_monotonic_time();
    for (const d of fbRes.displays)
        fallbackController.setDisplayBrightness(d.id, d.normalized);
    await fallbackController.flushPendingWrites();
    const fbMs = (GLib.get_monotonic_time() - tFb) / 1000;
    print(`  [LIVE] Parallel ddcutil fallback all-monitors write: ${fbMs.toFixed(1)} ms`);
    assert(fbMs < 1000, `Parallel ddcutil fallback should finish under 1s (took ${fbMs.toFixed(1)} ms)`);

    fallbackController.destroy();
}

const loop = new GLib.MainLoop(null, false);
let exitCode = 0;

(async () => {
    try {
        testParseDetectBriefIdenticalMonitors();
        print('PASS: testParseDetectBriefIdenticalMonitors');

        testParseDetectDistinctAndFallbackNames();
        print('PASS: testParseDetectDistinctAndFallbackNames');

        testParseVcpOutput();
        print('PASS: testParseVcpOutput');

        await testNotFoundHandling();
        print('PASS: testNotFoundHandling');

        await testLiveReadOnlyDetect();
        print('PASS: testLiveReadOnlyDetect');

        print('ALL TESTS PASSED!');
    } catch (err) {
        printerr(`TEST FAILED: ${err.message}\n${err.stack ?? ''}`);
        exitCode = 1;
    } finally {
        loop.quit();
    }
})();

loop.run();
if (exitCode !== 0)
    imports.system.exit(exitCode);
