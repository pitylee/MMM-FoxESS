"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

// Load the front-end module definition with a stubbed MagicMirror Module global
let definition = null;
global.Module = { register: (name, def) => { definition = { name, ...def }; } };
global.Log = { info: () => {} };
require("../MMM-FoxESS.js");

function instance(config = {}) {
    const sent = [];
    const module = Object.create(definition);
    module.identifier = "module_0_MMM-FoxESS";
    module.config = { ...definition.defaults, ...config };
    module.data = {};
    module.updateDom = () => {};
    module.sendNotification = (notification, payload) => sent.push([notification, payload]);
    module.sendSocketNotification = (notification, payload) => sent.push([notification, payload]);
    module.sent = sent;
    return module;
}

test("watt strings follow the Huawei module's conversion", () => {
    const module = instance();
    assert.equal(module.getWattString(850), "850 W");
    assert.equal(module.getWattString(4321), "4.32 kW");
    assert.equal(module.getWattString(-1200), "-1.20 kW");
    assert.equal(instance({ wattConversionOptions: { enabled: false } }).getWattString(4321), "4321 W");
});

test("energy strings", () => {
    const module = instance();
    assert.equal(module.getEnergyString(18.4), "18.4 kWh");
    assert.equal(module.getEnergyString(15234.9), "15.23 MWh");
    assert.equal(module.getEnergyString(undefined), "");
});

test("data from another instance is ignored; own data is broadcast when enabled", () => {
    const module = instance({ broadcastGridPower: true, broadcastBatteryPower: true, broadcastSolarPower: true });
    const data = { inverter: { pvPower: 4321 }, battery: { batteryChargeDischargePower: -400 }, powerMeter: { activePower: 0 } };

    module.socketNotificationReceived("MMM-FoxESS_DATA", { identifier: "other", data });
    assert.equal(module.currentData, undefined);

    module.socketNotificationReceived("MMM-FoxESS_DATA", { identifier: module.identifier, data });
    assert.equal(module.currentData, data);
    assert.deepEqual(module.sent, [
        ["MMM-EnergyMonitor_ENERGY_STORAGE_POWER_UPDATE", -400],
        ["MMM-EnergyMonitor_GRID_POWER_UPDATE", 0],
        ["MMM-EnergyMonitor_SOLAR_POWER_UPDATE", 4321],
    ]);
});

test("error state is kept until the next data arrives", () => {
    const module = instance();
    module.socketNotificationReceived("MMM-FoxESS_ERROR", { identifier: module.identifier, error: "FOXESS_RATE_LIMITED" });
    assert.equal(module.error, "FOXESS_RATE_LIMITED");
    module.socketNotificationReceived("MMM-FoxESS_DATA", { identifier: module.identifier, data: {} });
    assert.equal(module.error, null);
});
