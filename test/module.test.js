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

test("battery cabinet: fill height, label and level follow the charge", () => {
    const module = instance();
    const view = (soc, power) => module.getBatteryView({ batterySoc: soc, batteryChargeDischargePower: power });

    const zero = view(0, 0);
    assert.equal(zero.known, true);
    assert.equal(zero.label, "0");
    assert.equal(zero.fill.height, 0);
    assert.equal(zero.level, "low");

    const one = view(1);
    assert.equal(one.label, "1");
    assert.equal(one.fill.height, 1.72);
    assert.equal(one.fill.y, 184.28);

    const half = view(50);
    assert.deepEqual(half.fill, { x: 34, y: 100, width: 76, height: 86 });
    assert.equal(half.level, "mid");
    assert.equal(half.color, "#FFE377");

    const full = view(100);
    assert.deepEqual(full.fill, { x: 34, y: 14, width: 76, height: 172 });
    assert.equal(full.level, "high");
    assert.equal(full.color, "#CDEE69");

    const over = view(130);
    assert.equal(over.charge, 100);
    assert.equal(over.label, "100");
    assert.equal(over.fill.height, 172);
    assert.equal(view(-5).charge, 0);
    assert.equal(view(49.6).label, "50");
});

test("battery cabinet: unknown charge is an empty cabinet with a dash", () => {
    const module = instance();
    for (const battery of [undefined, {}, { batterySoc: null }, { batterySoc: NaN }]) {
        const view = module.getBatteryView(battery);
        assert.equal(view.known, false);
        assert.equal(view.charge, null);
        assert.equal(view.label, "-");
        assert.equal(view.fill.height, 0);
        assert.equal(view.level, null);
        assert.equal(view.color, "#BBBBBB");
    }
});

test("battery cabinet: charging and discharging come from the battery power sign", () => {
    const module = instance();
    assert.equal(module.getBatteryView({ batterySoc: 50, batteryChargeDischargePower: 1200 }).flow, "charging");
    assert.equal(module.getBatteryView({ batterySoc: 50, batteryChargeDischargePower: -400 }).flow, "discharging");
    assert.equal(module.getBatteryView({ batterySoc: 50, batteryChargeDischargePower: 0 }).flow, "idle");
    assert.equal(module.getBatteryView({ batterySoc: 50 }).flow, null);
    // direction is known even when the charge is not
    assert.equal(module.getBatteryView({ batteryChargeDischargePower: -400 }).flow, "discharging");
});

test("battery cabinet: thresholds are configurable and colors: false is neutral", () => {
    const custom = instance({ batteryThresholds: { low: 30 } });
    assert.equal(custom.getBatteryView({ batterySoc: 25 }).level, "low");
    assert.equal(custom.getBatteryView({ batterySoc: 59 }).level, "mid");
    assert.equal(custom.getBatteryView({ batterySoc: 60 }).level, "high");
    assert.equal(instance().getBatteryView({ batterySoc: 19 }).color, "#E09690");
    assert.equal(instance().getBatteryView({ batterySoc: 20 }).level, "mid");
    const plain = instance({ colors: false }).getBatteryView({ batterySoc: 80 });
    assert.equal(plain.level, "high");
    assert.equal(plain.color, "#BBBBBB");
    assert.equal(instance().batteryStyle, undefined);
    assert.equal(instance().config.batteryStyle, "cabinet");
});
