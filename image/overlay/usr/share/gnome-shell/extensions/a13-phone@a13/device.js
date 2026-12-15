// SPDX-License-Identifier: GPL-2.0-or-later
// The device this Shell runs on: the phone (Galaxy A13, 6.6", 400 ppi, at
// scale 2) or the tablet (Galaxy Tab A 10.1, SM-T510, 224 ppi, at scale 5/3).
// org.a13.phone's "device" key says which (the image's gschema override:
// the tablet's sets 'tablet'); read once, when the extension's files are
// first imported (a change needs a new Shell, as a new image does).
//
// Everything here is plain data, so the modules' constants can use it at
// import time:
// - PT_PER_MM: the Shell's points (stage units, CSS pixels: logical
//   pixels) per real millimetre of the glass. Touch targets and finger
//   travel are given in millimetres (unfold.js mm()), so one number serves
//   both devices; text and chrome stay in points.
// - pick(phone, tablet): a per-device value where millimetres are not the
//   whole story (a layout, a count, a share of the screen).
// - has(part): which parts of the extension the device has. The tablet has
//   no modem, earpiece, vibrator, torch, proximity sensor or Waydroid; the
//   assistant, the keyboard's voice input and "lift to wake" wait for
//   measurements of RAM on 2 GB (tablet council 1, 2026-12-13). Face unlock
//   stays (the owner, 12-13): its camera is a13-faced's setting
//   (/etc/a13-face.conf CAMERA=), not the Shell's.
// - HW: the kernel's names for the sensors and devices the modules read.
import Gio from 'gi://Gio';

const SCHEMA = 'org.a13.phone';

function readDevice() {
    try {
        const schema = Gio.SettingsSchemaSource.get_default()?.lookup(SCHEMA, true);
        if (schema?.has_key('device'))
            return new Gio.Settings({settings_schema: schema}).get_string('device');
    } catch (e) {
        console.warn(`a13-phone: device: ${e.message}`);
    }
    return 'phone';
}

export const DEVICE = readDevice() === 'tablet' ? 'tablet' : 'phone';
export const TABLET = DEVICE === 'tablet';
export const PHONE = !TABLET;

export const pick = (phone, tablet) => (TABLET ? tablet : phone);

// the phone: 1080x2408 pixels on 68.6x152.9 mm at scale 2 (7.9 points a
// millimetre); the tablet: 1200x1920 on 136x218 mm at scale 5/3 (5.29)
export const PT_PER_MM = pick(7.9, 5.29);

// the parts a tablet lacks; a part the device lacks is not made at all
const TABLET_LACKS = new Set([
    'calls',        // calls.js's call part: callKeys.js, proximity.js, androidCalls.js
    'android',      // Waydroid's windows (android.js)
    'emergency',    // the PIN pad's «Экстренный вызов» (emergency.js)
    'sos',          // sos.js, sosPresses.js (the power key's five presses)
    'torch',        // the quick settings' «Фонарик» (torch.js)
    'touchVibra',   // «Вибрация при нажатии» (qsPhone.js): no vibrator
    'cellular',     // «Сеть» and the SIM's indicator (qsPhone.js)
    'lift',         // lift.js: a tablet lies on tables
    'assistant',    // assistant.js: later, after RAM measurements
    'voice',        // keyboardVoice.js: later, with the assistant's recogniser
    'stillOff',     // smartStay.js: "lying still = off sooner" (a tablet on a table is read)
    'notch',        // the camera's notch and the round corners (extension.js, landscape.js)
]);

export function has(part) {
    return PHONE || !TABLET_LACKS.has(part);
}

// the kernel's names (sysfs) for what the modules read. The tablet's are from
// out/tablet/baseline-greeter-1213.txt (the GNOME trial, 12-13), confirmed
// on its kernel 7.3.0 #100 (12-14): thermal zones cpu-thermal and
// gpu-thermal (m°C), the fuel gauge s2mu005-fuel-gauge (type Battery,
// "temp" in 0.1 °C), devfreq 11500000.gpu, IIO lis2ds12.
export const PHONE_HW = {
    socZone: 'soc-thermal',          // the chip's temperature (CPU and GPU: one sensor)
    gpuZone: null,                   // a GPU zone of its own, if any
    batteryZone: 'battery-thermal',
    gpuDevfreq: '13040000.gpu',      // Mali-G52 (panfrost)
    accel: 'lis2ds12',               // IIO name
    cameraApp: 'org.gnome.Snapshot.desktop',
};

export const TABLET_HW = {
    socZone: 'cpu-thermal',
    gpuZone: 'gpu-thermal',
    batteryZone: null,               // the fuel gauge's own "temp" serves
    gpuDevfreq: '11500000.gpu',      // Mali-G71 MP2 (panfrost)
    accel: 'lis2ds12',
    cameraApp: 'org.gnome.Snapshot.desktop',
};

// (both are exported for the PC's tests, tools/test-topbar-stats.js; the
// root helper a13-gpu-top finds the GPU by its driver, panfrost, itself)
export const HW = pick(PHONE_HW, TABLET_HW);
