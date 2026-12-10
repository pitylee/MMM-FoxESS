"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");
const path = require("path");

const {
    ModbusFetcher,
    State,
    Families,
    combineWords,
    readSpec,
    planReads,
    mapRegisters,
    decodeG2State,
    validateConfig,
} = require("../ModbusFetcher");
const { ModbusClient, crc16, buildRtuFrame, buildTcpFrame, buildPdu, parsePdu } = require("../ModbusClient");
const { startFakeModbusServer } = require("./helpers/fakeModbusServer");

function fixture(name) {
    return require(path.join(__dirname, "fixtures", name));
}

// fixture { holding: { "31014": 1650 }, input: {...} } into the fetcher's register maps
function registersOf(name) {
    const json = fixture(name);
    const registers = { holding: new Map(), input: new Map() };
    for (const kind of ["holding", "input"]) {
        for (const [address, value] of Object.entries(json[kind] || {})) registers[kind].set(Number(address), value);
    }
    return registers;
}

function tableOf(name, kind) {
    const table = {};
    for (const [address, value] of Object.entries(fixture(name)[kind] || {})) table[Number(address)] = value;
    return table;
}

function quiet(fetcher) {
    fetcher.log = () => {};
    fetcher.error = () => {};
    return fetcher;
}

async function closedPort() {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return port;
}

// --- register decoding ---

test("16-bit words decode signed and unsigned", () => {
    assert.equal(combineWords([0xffff], true), -1);
    assert.equal(combineWords([0xffff], false), 65535);
    assert.equal(combineWords([0x8000], true), -32768);
    assert.equal(combineWords([0x7fff], true), 32767);
});

test("32-bit values: the first address holds the low word (foxess_modbus order)", () => {
    assert.equal(combineWords([0x0001, 0x0002], false), 0x00020001);
    assert.equal(combineWords([0xfffe, 0xffff], true), -2);
    assert.equal(combineWords([0xf704, 0xffff], true), -2300);
    assert.equal(combineWords([0x0000, 0x8000], true), -2147483648);
    assert.equal(combineWords([0xffff, 0xffff], false), 4294967295);
});

test("scaled values from a register table", () => {
    const registers = { holding: new Map([[31014, 0xfc18], [32000, 2], [32001, 0x531d]]), input: new Map() };
    assert.equal(readSpec(registers, { kind: "holding", addresses: [31014], scale: 0.001, signed: true }), -1);
    assert.equal(readSpec(registers, { kind: "holding", addresses: [31014], scale: 1, signed: false }), 64536);
    assert.ok(Math.abs(readSpec(registers, { kind: "holding", addresses: [32001, 32000], scale: 0.1, signed: false }) - 15234.9) < 1e-9);
    assert.equal(readSpec(registers, { kind: "holding", addresses: [39999], scale: 1, signed: true }), undefined);
    assert.equal(readSpec(registers, { kind: "input", addresses: [31014], scale: 1, signed: true }), undefined);
});

test("H1-G2 registers map to the cloud data shape", () => {
    const data = mapRegisters(Families["h1-g2"], registersOf("modbus-h1-g2-day.json"));
    assert.equal(data.inverter.pvPower, 4300);
    assert.equal(data.inverter.inverterState, "INVERTER_ON_GRID");
    assert.equal(data.load.loadPower, 1200);
    assert.equal(data.powerMeter.activePower, 1650); // feed-in
    assert.equal(data.battery.batteryChargeDischargePower, 1450); // charging, sign flipped from foxess_modbus
    assert.equal(data.battery.batterySoc, 76);
    assert.deepEqual(data.yield, { today: 18.4, cumulative: 15234.9 });
});

test("KH at night: 32-bit negative grid import, battery discharging, index state", () => {
    const data = mapRegisters(Families.kh, registersOf("modbus-kh-night.json"));
    assert.equal(data.inverter.pvPower, 0);
    assert.equal(data.powerMeter.activePower, -2300);
    assert.equal(data.battery.batteryChargeDischargePower, -900);
    assert.equal(data.battery.batterySoc, 41);
    assert.equal(data.inverter.inverterState, "INVERTER_ON_GRID"); // KH list index 3
    assert.equal(data.load.loadPower, 3200);
    assert.deepEqual(data.yield, { today: 0, cumulative: 5123.4 });
});

test("H1 over RS485 reads input registers; a negative PV string is clamped to 0", () => {
    const data = mapRegisters(Families.h1, registersOf("modbus-h1-input.json"));
    assert.equal(data.inverter.pvPower, 3100);
    assert.equal(data.inverter.inverterState, "INVERTER_ON_GRID"); // H1 list index 2
    assert.equal(data.battery.batteryChargeDischargePower, 0);
    assert.equal(data.battery.batterySoc, 100);
    assert.equal(data.powerMeter.activePower, 2300);
    assert.deepEqual(data.yield, { today: 21.5, cumulative: 9876.5 });
});

test("H3-Pro: 0.1 W grid scale, 32-bit battery and energy totals at 0.01 kWh", () => {
    const data = mapRegisters(Families["h3-pro"], registersOf("modbus-h3-pro-day.json"));
    assert.equal(data.inverter.pvPower, 6200);
    assert.equal(data.powerMeter.activePower, 2150);
    assert.equal(data.load.loadPower, 4100);
    assert.equal(data.battery.batteryChargeDischargePower, 500);
    assert.equal(data.battery.batterySoc, 88);
    assert.deepEqual(data.yield, { today: 23.45, cumulative: 12345.67 });
});

test("H3: per-phase load and grid are summed; no state register", () => {
    const registers = {
        holding: new Map([
            [31002, 1000], [31005, 500],
            [31026, 100], [31027, 200], [31028, 0xffff & -50],
            [31029, 300], [31030, 400], [31031, 500],
            [31036, 0], [31038, 55],
        ]),
        input: new Map(),
    };
    const data = mapRegisters(Families.h3, registers);
    assert.equal(data.inverter.pvPower, 1500);
    assert.equal(data.powerMeter.activePower, 250);
    assert.equal(data.load.loadPower, 1200);
    assert.equal(data.inverter.inverterState, undefined);
    assert.equal(data.yield, undefined);
});

test("G2 state bitfield", () => {
    assert.equal(decodeG2State(0x44, 0), "INVERTER_FAULT");
    assert.equal(decodeG2State(0x04, 1), "INVERTER_OFF_GRID");
    assert.equal(decodeG2State(0x04, 0), "INVERTER_ON_GRID");
    assert.equal(decodeG2State(0x01, 0), "INVERTER_STANDBY");
    assert.equal(decodeG2State(0, 0), "INVERTER_UNKNOWN");
    assert.equal(decodeG2State(undefined, 0), undefined);
});

// --- read planning ---

test("reads respect maxRead, invalid ranges and individual registers", () => {
    for (const [name, family] of Object.entries(Families)) {
        for (const maxRead of [8, 20, 100]) {
            const reads = planReads(family, maxRead);
            for (const read of reads) {
                assert.ok(read.count >= 1 && read.count <= maxRead, `${name} ${maxRead}: ${JSON.stringify(read)}`);
                for (const [from, to] of family.invalid || []) {
                    assert.ok(read.start + read.count - 1 < from || read.start > to, `${name} reads into invalid ${from}-${to}`);
                }
                for (const [from, to] of family.individual || []) {
                    if (read.start <= to && read.start + read.count - 1 >= from) assert.equal(read.count, 1);
                }
            }
        }
    }
    assert.deepEqual(planReads(Families["h1-g2"], 20), [
        { kind: "holding", start: 31014, count: 11 },
        { kind: "holding", start: 32000, count: 3 },
        { kind: "holding", start: 39063, count: 3 },
        { kind: "holding", start: 39280, count: 3 },
    ]);
    const custom = { pv: [{ kind: "holding", addresses: [9], scale: 1 }, { kind: "holding", addresses: [11], scale: 1 }], load: [], grid: [], invalid: [[10, 10]] };
    assert.deepEqual(planReads(custom, 20), [
        { kind: "holding", start: 9, count: 1 },
        { kind: "holding", start: 11, count: 1 },
    ]);
    assert.ok(planReads(Families["h3-smart"], 20).some((read) => read.start === 37612 && read.count === 1));
});

test("config validation", () => {
    assert.match(validateConfig({ host: "x", inverterModel: "h9" }), /Unknown inverterModel/);
    assert.match(validateConfig({ inverterModel: "kh" }), /host/);
    assert.match(validateConfig({ host: "x", inverterModel: "kh", protocol: "udp" }), /protocol/);
    assert.equal(validateConfig({ host: "x", inverterModel: "KH" }), null);
});

// --- frames ---

test("RTU CRC and frames", () => {
    // 01 03 00 00 00 0A -> CRC bytes C5 CD (common Modbus reference frame)
    assert.equal(crc16(Buffer.from([0x01, 0x03, 0x00, 0x00, 0x00, 0x0a])), 0xcdc5);
    assert.deepEqual([...buildRtuFrame(1, buildPdu("holding", 0, 10))], [0x01, 0x03, 0x00, 0x00, 0x00, 0x0a, 0xc5, 0xcd]);
    assert.deepEqual([...buildTcpFrame(7, 247, buildPdu("input", 11000, 2))], [0, 7, 0, 0, 0, 6, 247, 4, 0x2a, 0xf8, 0, 2]);
    assert.throws(() => buildPdu("coil", 0, 1));
    assert.throws(() => parsePdu(Buffer.from([0x83, 0x02]), "holding", 1), /exception 2/);
});

test("the client only builds read requests (function codes 3 and 4)", () => {
    assert.equal(buildPdu("holding", 1, 1)[0], 3);
    assert.equal(buildPdu("input", 1, 1)[0], 4);
    assert.equal(typeof ModbusClient.prototype.writeRegister, "undefined");
    assert.equal(typeof ModbusClient.prototype.writeRegisters, "undefined");
});

// --- client against a fake server on localhost ---

for (const protocol of ["tcp", "rtu-over-tcp"]) {
    test(`fetcher reads an H1-G2 over ${protocol} from a fake server`, async () => {
        const server = await startFakeModbusServer({ protocol, holding: tableOf("modbus-h1-g2-day.json", "holding") });
        try {
            const fetcher = quiet(new ModbusFetcher({ source: "modbus", host: "127.0.0.1", port: server.port, protocol, inverterModel: "h1-g2" }));
            const payloads = [];
            fetcher.on("DATA", (data) => payloads.push(JSON.parse(JSON.stringify(data))));
            const delay = await fetcher.poll();
            assert.equal(delay, 30000);
            assert.equal(payloads.length, 1);
            assert.equal(payloads[0].inverter.pvPower, 4300);
            assert.equal(payloads[0].battery.batteryChargeDischargePower, 1450);
            assert.deepEqual(payloads[0].yield, { today: 18.4, cumulative: 15234.9 });
            assert.ok(server.requests.length === 4);
            assert.ok(server.requests.every((request) => request.functionCode === 3 && request.unit === 247 && request.count <= 20));
        } finally {
            await server.close();
        }
    });
}

test("fetcher reads input registers for an H1 over RS485 with a custom unit id and maxRead", async () => {
    const server = await startFakeModbusServer({ unitId: 1, input: tableOf("modbus-h1-input.json", "input") });
    try {
        const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", port: server.port, unitId: 1, inverterModel: "h1", maxRead: 8 }));
        let data = null;
        fetcher.on("DATA", (payload) => { data = payload; });
        await fetcher.poll();
        assert.equal(data.inverter.pvPower, 3100);
        assert.deepEqual(data.yield, { today: 21.5, cumulative: 9876.5 });
        assert.ok(server.requests.every((request) => request.functionCode === 4 && request.count <= 8));
    } finally {
        await server.close();
    }
});

test("a Modbus exception answer becomes FOXESS_MODBUS_ERROR", async () => {
    const server = await startFakeModbusServer({ exception: 2 });
    try {
        const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", port: server.port, inverterModel: "kh" }));
        const errors = [];
        fetcher.on("ERROR", (state) => errors.push(state));
        const delay = await fetcher.poll();
        assert.deepEqual(errors, [State.MODBUS_ERROR]);
        assert.equal(delay, 30000);
        assert.equal(await fetcher.poll(), 60000); // backoff
    } finally {
        await server.close();
    }
});

test("nobody listening: FOXESS_MODBUS_UNREACHABLE", async () => {
    const port = await closedPort();
    const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", port, inverterModel: "kh" }));
    const errors = [];
    fetcher.on("ERROR", (state) => errors.push(state));
    await fetcher.poll();
    assert.deepEqual(errors, [State.UNREACHABLE]);
});

test("a server that never answers times out as unreachable", async () => {
    const server = await startFakeModbusServer({ silent: true });
    try {
        const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", port: server.port, inverterModel: "kh", requestTimeout: 200 }));
        const errors = [];
        fetcher.on("ERROR", (state) => errors.push(state));
        await fetcher.poll();
        assert.deepEqual(errors, [State.UNREACHABLE]);
    } finally {
        await server.close();
    }
});

test("bad config: one FOXESS_CONFIG_ERROR and no polling", async () => {
    const fetcher = quiet(new ModbusFetcher({ host: "127.0.0.1", inverterModel: "nope" }));
    const errors = [];
    fetcher.on("ERROR", (state) => errors.push(state));
    assert.equal(await fetcher.poll(), null);
    assert.deepEqual(errors, [State.CONFIG_ERROR]);
});

test("update interval: 30 s default, 5 s floor", () => {
    assert.equal(new ModbusFetcher({ host: "x", inverterModel: "kh" }).updateInterval, 30000);
    assert.equal(new ModbusFetcher({ host: "x", inverterModel: "kh", updateInterval: 1000 }).updateInterval, 5000);
});
