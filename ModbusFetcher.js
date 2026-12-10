"use strict";
/* Magic Mirror
 * Module: MMM-FoxESS - local Modbus source
 *
 * By Beh (hello@beh.wtf)
 * MIT Licensed.
 *
 * The register map below is ported from foxess_modbus by nathanmarlor and contributors
 * (https://github.com/nathanmarlor/foxess_modbus, MIT License, Copyright (c) 2021 nathanmarlor),
 * files custom_components/foxess_modbus/entities/entity_descriptions.py,
 * inverter_profiles.py, inverter_adapters.py and modbus_controller.py.
 * Only registers that project defines are used here. Read-only: nothing is ever written.
 */
const { Poller, backoff } = require("./Poller");
const { ModbusClient, ModbusError, Protocols } = require("./ModbusClient");

const State = {
    CONFIG_ERROR: "FOXESS_CONFIG_ERROR",
    UNREACHABLE: "FOXESS_MODBUS_UNREACHABLE",
    MODBUS_ERROR: "FOXESS_MODBUS_ERROR",
};

const DEFAULT_UPDATE_INTERVAL = 30 * 1000;
const MIN_UPDATE_INTERVAL = 5 * 1000;
const DEFAULT_MAX_READ = 20; // foxess_modbus _DEFAULT_MAX_READ, "be safe by default"
const DEFAULT_PORT = 502; // foxess_modbus adapter flow default
const DEFAULT_UNIT_ID = 247; // foxess_modbus adapter flow default slave id

// A register value: one address (16 bit) or two (32 bit, the FIRST address holds the
// LOW word, as in foxess_modbus ModbusController.read). scale converts to kW or kWh.
function holding(addresses, scale, signed = true) {
    return { kind: "holding", addresses: [].concat(addresses), scale, signed };
}
function input(addresses, scale, signed = true) {
    return { kind: "input", addresses: [].concat(addresses), scale, signed };
}

// foxess_modbus H1_INVERTER_STATES / KH_INVERTER_STATES (the register is an index)
const H1_STATES = ["INVERTER_WAITING", "INVERTER_CHECKING", "INVERTER_ON_GRID", "INVERTER_OFF_GRID", "INVERTER_FAULT", "INVERTER_PERMANENT_FAULT"];
const KH_STATES = ["INVERTER_SELF_TEST", ...H1_STATES];

const H1_INVALID = [[11096, 39999]];
const H3_INVALID = [[41001, 41006], [41012, 41013], [41015, 41015]];
const H3_PRO_INVALID = [[37633, 37699], ...H3_INVALID];
const KH_INVALID = [[41001, 41006], [41012, 41012], [41019, 43999], [31055, 31999]];

// Families, keyed by the `inverterModel` config value.
// pv / load / grid: lists summed together. grid > 0 = feed-in, battery > 0 = discharging
// (foxess_modbus sign conventions; the module flips the battery sign on output).
const Families = {
    // H1 / AC1 / AIO-H1 (first generation) through an RS485 adapter: input registers
    "h1": {
        models: "H1, AC1, AIO-H1 (G1) over RS485",
        pv: [input(11002, 0.001), input(11005, 0.001)],
        load: [input(11023, 0.001)],
        grid: [input(11021, 0.001)],
        battery: input(11008, 0.001),
        soc: input(11036, 1, false),
        state: { type: "index", spec: input(11056, 1, false), states: H1_STATES },
        today: input(11071, 0.1, false),
        total: input([11070, 11069], 0.1, false),
        invalid: H1_INVALID,
    },
    // H1 / AC1 / AIO-H1 (first generation) on its own LAN port: holding registers.
    // foxess_modbus: the 32xxx energy registers are only reachable over RS485.
    "h1-lan": {
        models: "H1, AC1, AIO-H1 (G1) over the inverter LAN port",
        pv: [holding(31002, 0.001), holding(31005, 0.001)],
        load: [holding(31016, 0.001)],
        grid: [holding(31014, 0.001)],
        battery: holding(31022, 0.001),
        soc: holding(31024, 1, false),
        state: { type: "index", spec: holding(31027, 1, false), states: H1_STATES },
        today: null,
        total: null,
        invalid: [],
    },
    // H1-G2, AC1-G2, P1. PV1/PV2 are read as 16 bit (foxess_modbus: the upper word is not written)
    "h1-g2": {
        models: "H1-G2, AC1-G2, P1",
        pv: [holding(39280, 0.001), holding(39282, 0.001)],
        load: [holding(31016, 0.001)],
        grid: [holding(31014, 0.001)],
        battery: holding(31022, 0.001),
        soc: holding(31024, 1, false),
        state: { type: "g2", status1: holding(39063, 1, false), status3: holding(39065, 1, false) },
        today: holding(32002, 0.1, false),
        total: holding([32001, 32000], 0.1, false),
        invalid: [],
    },
    // KH, manager firmware 1.33 or newer
    "kh": {
        models: "KH (manager firmware 1.33 or newer)",
        pv: [holding([39280, 39279], 0.001), holding([39282, 39281], 0.001), holding([39284, 39283], 0.001), holding([39286, 39285], 0.001)],
        load: [holding(31016, 0.001)],
        grid: [holding([39169, 39168], 0.001)],
        battery: holding(31022, 0.001),
        soc: holding(31024, 1, false),
        state: { type: "index", spec: holding(31027, 1, false), states: KH_STATES },
        today: holding(32002, 0.1, false),
        total: holding([32001, 32000], 0.1, false),
        invalid: KH_INVALID,
    },
    // H3, AC3, AIO-H3 (not the H3-Pro / H3-Smart). Load and grid are per phase, summed here.
    // foxess_modbus has no inverter state for this family (only a raw state code).
    "h3": {
        models: "H3, AC3, AIO-H3",
        pv: [holding(31002, 0.001), holding(31005, 0.001)],
        load: [holding(31029, 0.001), holding(31030, 0.001), holding(31031, 0.001)],
        grid: [holding(31026, 0.001), holding(31027, 0.001), holding(31028, 0.001)],
        battery: holding(31036, 0.001),
        soc: holding(31038, 1, false),
        state: null,
        today: holding(32002, 0.1, false),
        total: holding([32001, 32000], 0.1, false),
        invalid: H3_INVALID,
    },
    // H3-Pro / P3-Pro, manager firmware 1.22 or newer (older firmware uses scale 0.1 for the energy totals)
    "h3-pro": {
        models: "H3-Pro, P3-Pro (manager firmware 1.22 or newer)",
        pv: [39280, 39282, 39284, 39286, 39288, 39290].map((low) => holding([low, low - 1], 0.001)),
        load: [holding([39226, 39225], 0.001)],
        grid: [holding([38815, 38814], 0.0001)],
        battery: holding([39238, 39237], 0.001),
        soc: holding(37612, 1, false),
        state: { type: "g2", status1: holding(39063, 1, false), status3: holding(39065, 1, false) },
        today: holding([39604, 39603], 0.01, false),
        total: holding([39602, 39601], 0.01, false),
        invalid: H3_PRO_INVALID,
    },
    // H3-Smart, P3-Smart. The off-grid flag lives in 39066 on this model (foxess_modbus note).
    "h3-smart": {
        models: "H3-Smart, P3-Smart",
        pv: [39280, 39282, 39284, 39286].map((low) => holding([low, low - 1], 0.001)),
        load: [holding([39226, 39225], 0.001)],
        grid: [holding([38815, 38814], 0.0001)],
        battery: holding([39238, 39237], 0.001),
        soc: holding(37612, 1, false),
        state: { type: "g2", status1: holding(39063, 1, false), status3: holding(39066, 1, false) },
        today: holding([39604, 39603], 0.01, false),
        total: holding([39602, 39601], 0.01, false),
        invalid: H3_INVALID,
        individual: [[37609, 37620], [37632, 37636]],
    },
};

// Combine 16-bit words into one integer. words[0] is the low word.
function combineWords(words, signed) {
    let value = 0n;
    words.forEach((word, i) => {
        value |= BigInt(word & 0xffff) << BigInt(i * 16);
    });
    if (signed) {
        const signBit = 1n << BigInt(words.length * 16 - 1);
        value = (value & (signBit - 1n)) - (value & signBit);
    }
    return Number(value);
}

// registers: { holding: Map(address -> word), input: Map(...) }
function readSpec(registers, spec) {
    if (!spec) return undefined;
    const table = registers[spec.kind];
    const words = [];
    for (const address of spec.addresses) {
        if (!table || !table.has(address)) return undefined;
        words.push(table.get(address));
    }
    return combineWords(words, spec.signed) * spec.scale;
}

function specsOf(family) {
    const specs = [...family.pv, ...family.load, ...family.grid, family.battery, family.soc, family.today, family.total];
    if (family.state && family.state.type === "index") specs.push(family.state.spec);
    if (family.state && family.state.type === "g2") specs.push(family.state.status1, family.state.status3);
    return specs.filter(Boolean);
}

function inRanges(address, ranges) {
    return (ranges || []).some(([from, to]) => from <= address && address <= to);
}

function overlapsRanges(start, end, ranges) {
    return (ranges || []).some(([from, to]) => from <= end && start <= to);
}

// Group the wanted addresses into reads of at most maxRead registers, never spanning an
// invalid range and reading "individual" registers one at a time (foxess_modbus rules).
function planReads(family, maxRead = DEFAULT_MAX_READ) {
    const byKind = {};
    for (const spec of specsOf(family)) {
        byKind[spec.kind] = byKind[spec.kind] || new Set();
        spec.addresses.forEach((address) => byKind[spec.kind].add(address));
    }
    const reads = [];
    for (const kind of Object.keys(byKind).sort()) {
        const addresses = [...byKind[kind]].sort((a, b) => a - b);
        let current = null;
        for (const address of addresses) {
            const individual = inRanges(address, family.individual);
            const fits =
                current &&
                !individual &&
                !current.individual &&
                address - current.start + 1 <= maxRead &&
                !overlapsRanges(current.start, address, family.invalid);
            if (fits) {
                current.count = address - current.start + 1;
            } else {
                current = { kind, start: address, count: 1, individual };
                reads.push(current);
            }
        }
    }
    return reads.map(({ kind, start, count }) => ({ kind, start, count }));
}

function toWatts(kw) {
    return kw === undefined ? undefined : Math.round(kw * 1000);
}

function sumOf(values) {
    const known = values.filter((value) => value !== undefined);
    return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
}

function round(value, digits) {
    if (value === undefined) return undefined;
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

// foxess_modbus ModbusG2InverterStateSensorDescription: bit 6 fault, status3 bit 0 off-grid,
// bit 2 operation (on-grid), bit 0 standby
function decodeG2State(status1, status3) {
    if (status1 === undefined || status3 === undefined) return undefined;
    if (status1 & 0x40) return "INVERTER_FAULT";
    if (status3 & 0x01) return "INVERTER_OFF_GRID";
    if (status1 & 0x04) return "INVERTER_ON_GRID";
    if (status1 & 0x01) return "INVERTER_STANDBY";
    return "INVERTER_UNKNOWN";
}

function decodeState(family, registers) {
    const state = family.state;
    if (!state) return undefined;
    if (state.type === "g2") return decodeG2State(readSpec(registers, state.status1), readSpec(registers, state.status3));
    const index = readSpec(registers, state.spec);
    if (index === undefined) return undefined;
    return state.states[index] || "INVERTER_UNKNOWN";
}

// Registers into the module's data shape (same as the cloud source).
// Signs follow MMM-EnergyMonitor: battery > 0 charging, grid > 0 feeding in.
function mapRegisters(family, registers) {
    const pv = sumOf(family.pv.map((spec) => readSpec(registers, spec)).map((kw) => (kw === undefined ? undefined : Math.max(kw, 0))));
    const load = sumOf(family.load.map((spec) => readSpec(registers, spec)));
    const grid = sumOf(family.grid.map((spec) => readSpec(registers, spec)));
    const battery = readSpec(registers, family.battery);
    const soc = readSpec(registers, family.soc);

    const data = {
        inverter: { inverterState: decodeState(family, registers), pvPower: toWatts(pv) },
        battery: {
            batterySoc: soc === undefined ? undefined : Math.max(0, Math.min(100, soc)),
            batteryChargeDischargePower: battery === undefined ? undefined : -toWatts(battery) || 0,
        },
        powerMeter: { activePower: toWatts(grid) },
        load: { loadPower: toWatts(load) },
    };
    const today = readSpec(registers, family.today);
    const total = readSpec(registers, family.total);
    data.yield = today === undefined && total === undefined ? undefined : { today: round(today, 2), cumulative: round(total, 2) };
    return data;
}

function classifyModbusError(error) {
    if (error && error.state) return error.state;
    if (error instanceof ModbusError && error.network) return State.UNREACHABLE;
    return State.MODBUS_ERROR;
}

function validateConfig(config) {
    const family = Families[String(config.inverterModel || "").toLowerCase()];
    if (!family) return `Unknown inverterModel "${config.inverterModel}", use one of ${Object.keys(Families).join(", ")}`;
    if (!config.host) return "modbus source needs host";
    if (config.protocol && !Protocols.includes(config.protocol)) return `Unknown protocol "${config.protocol}", use tcp or rtu-over-tcp`;
    return null;
}

class ModbusFetcher extends Poller {
    constructor(config, options = {}) {
        super(config, "FoxESS Modbus Fetcher");
        this.configError = validateConfig(config);
        this.family = Families[String(config.inverterModel || "").toLowerCase()];
        this.clientOptions = {
            host: config.host,
            port: config.port || DEFAULT_PORT,
            unitId: config.unitId == null ? DEFAULT_UNIT_ID : config.unitId,
            protocol: config.protocol || "tcp",
            timeout: config.requestTimeout || 5000,
        };
        this.maxRead = Math.max(1, Math.min(100, config.maxRead || DEFAULT_MAX_READ));
        this.updateInterval = Math.max(MIN_UPDATE_INTERVAL, config.updateInterval || DEFAULT_UPDATE_INTERVAL);
        this.createClient = options.createClient || ((clientOptions) => new ModbusClient(clientOptions));
        this.now = options.now || (() => Date.now());
    }

    async readAll() {
        const client = this.createClient(this.clientOptions);
        const registers = { holding: new Map(), input: new Map() };
        try {
            await client.connect();
            for (const read of planReads(this.family, this.maxRead)) {
                const values = await client.readRegisters(read.kind, read.start, read.count);
                values.forEach((value, i) => registers[read.kind].set(read.start + i, value));
            }
        } finally {
            client.close(); // one connection per round: many adapters only accept a single client
        }
        return registers;
    }

    async poll() {
        if (this.configError) {
            this.error(this.configError);
            this.emit("ERROR", State.CONFIG_ERROR);
            return null;
        }
        try {
            const registers = await this.readAll();
            const mapped = mapRegisters(this.family, registers);
            const nowSeconds = Math.floor(this.now() / 1000);
            for (const type of ["inverter", "battery", "powerMeter", "load"]) {
                this.data[type] = mapped[type];
                this.data.timestamps[type] = nowSeconds;
            }
            if (mapped.yield && this.wants("yield")) {
                this.data.yield = mapped.yield;
                this.data.timestamps.yield = nowSeconds;
            }
            this.data.lastUpdate = this.now();
            this.failures = 0;
            this.emit("DATA", this.data);
            return this.updateInterval;
        } catch (error) {
            const state = classifyModbusError(error);
            this.failures++;
            this.error(`${state}: ${error.message}`);
            this.emit("ERROR", state);
            return backoff(this.updateInterval, this.failures);
        }
    }
}

module.exports = {
    ModbusFetcher,
    State,
    Families,
    combineWords,
    readSpec,
    planReads,
    mapRegisters,
    decodeG2State,
    classifyModbusError,
    validateConfig,
    DEFAULT_MAX_READ,
    DEFAULT_UNIT_ID,
    DEFAULT_PORT,
};
