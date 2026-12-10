"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
    FoxESSFetcher,
    FoxESSApiError,
    State,
    Paths,
    buildSignature,
    buildHeaders,
    classifyError,
    mapRealData,
    mapGeneration,
    resolveApiKey,
    nextDelay,
    MIN_UPDATE_INTERVAL,
    MAX_BACKOFF,
} = require("../FoxESSFetcher");

const fixture = (name) => require(path.join(__dirname, "fixtures", `${name}.json`));

const KEY = "00000000-1111-2222-3333-444444444444";
const NOW = 1700000000000;

// A fake fetch that answers per path from fixtures and records every call
function fakeFetch(routes) {
    const calls = [];
    const fn = async (url, options) => {
        const { pathname } = new URL(url);
        calls.push({ url, pathname, options });
        const route = routes[pathname];
        if (route instanceof Error) throw route;
        if (route && route.httpStatus) {
            return { ok: false, status: route.httpStatus, json: async () => ({}) };
        }
        if (!route) return { ok: false, status: 404, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => route };
    };
    fn.calls = calls;
    return fn;
}

function makeFetcher(routes, config = {}) {
    const fetch = fakeFetch(routes);
    const fetcher = new FoxESSFetcher({ apiKey: KEY, ...config }, { fetch, now: () => NOW, env: {} });
    const events = [];
    fetcher.on("DATA", (data) => events.push(["DATA", data]));
    fetcher.on("ERROR", (state) => events.push(["ERROR", state]));
    fetcher.error = () => {};
    fetcher.log = () => {};
    return { fetcher, fetch, events };
}

// --- signature -------------------------------------------------------------

test("signature is md5 of path, token, timestamp joined by a literal backslash-r-backslash-n", () => {
    // Reference value: printf '%s' '/op/v1/device/real/query\r\n<key>\r\n1700000000000' | md5sum
    assert.equal(buildSignature(Paths.realQuery, KEY, NOW), "d1e5311f2d6a0eb6afe041d30ec47597");
    // and NOT the CRLF variant
    assert.notEqual(buildSignature(Paths.realQuery, KEY, NOW), "d38678464a2c94d36ad0089580054fbc");
});

test("signature is lowercase hex and changes with path, token and timestamp", () => {
    const base = buildSignature(Paths.realQuery, KEY, NOW);
    assert.match(base, /^[0-9a-f]{32}$/);
    assert.notEqual(buildSignature(Paths.deviceList, KEY, NOW), base);
    assert.notEqual(buildSignature(Paths.realQuery, "other", NOW), base);
    assert.notEqual(buildSignature(Paths.realQuery, KEY, NOW + 1), base);
});

test("headers carry token, lang, string timestamp and signature", () => {
    const headers = buildHeaders(Paths.generation, KEY, NOW, "en");
    assert.equal(headers.token, KEY);
    assert.equal(headers.lang, "en");
    assert.equal(headers.timestamp, "1700000000000");
    assert.equal(headers.signature, buildSignature(Paths.generation, KEY, NOW));
    assert.equal(headers["Content-Type"], "application/json");
});

test("requests sign the path only, without host or query string", async () => {
    const { fetcher, fetch } = makeFetcher({
        [Paths.realQuery]: fixture("real-query"),
        [Paths.generation]: fixture("generation"),
    }, { deviceSN: "60BH50000000TEST" });
    await fetcher.poll();
    const generation = fetch.calls.find((call) => call.pathname === Paths.generation);
    assert.ok(generation.url.includes("?sn=60BH50000000TEST"));
    assert.equal(generation.options.method, "GET");
    assert.equal(generation.options.headers.signature, buildSignature(Paths.generation, KEY, NOW));
});

// --- mapping ---------------------------------------------------------------

test("maps a daytime real-time response into Watts with EnergyMonitor signs", () => {
    const data = mapRealData(fixture("real-query").result, "60BH50000000TEST");
    assert.equal(data.inverter.inverterState, "INVERTER_ON_GRID");
    assert.equal(data.inverter.pvPower, 4321);
    assert.equal(data.inverter.activePower, 3900);
    assert.equal(data.load.loadPower, 850);
    assert.equal(data.powerMeter.activePower, 2150); // feeding into the grid: positive
    assert.equal(data.battery.batterySoc, 76);
    assert.equal(data.battery.batteryChargeDischargePower, 1200); // charging: positive
    assert.equal(data.deviceTime, "2026-06-01 12:00:00 CEST+0200");
});

test("maps a night response: grid draw and battery discharge are negative", () => {
    const data = mapRealData(fixture("real-query-night").result, "60BH50000000TEST");
    assert.equal(data.inverter.inverterState, "INVERTER_STANDBY");
    assert.equal(data.inverter.pvPower, 0);
    assert.equal(data.powerMeter.activePower, -1200);
    assert.equal(data.battery.batteryChargeDischargePower, -400);
    assert.equal(data.battery.batterySoc, 31);
});

test("an inverter without battery or meter leaves those values undefined", () => {
    const data = mapRealData(fixture("real-query-no-battery").result, "60T1000000NOBAT");
    assert.equal(data.inverter.pvPower, 750);
    assert.equal(data.battery.batterySoc, undefined);
    assert.equal(data.battery.batteryChargeDischargePower, undefined);
    assert.equal(data.powerMeter.activePower, undefined);
    assert.equal(data.load.loadPower, undefined);
});

test("unknown running state and empty results are handled", () => {
    const result = [{ deviceSN: "X", datas: [{ variable: "runningState", value: 999 }] }];
    assert.equal(mapRealData(result, "X").inverter.inverterState, "INVERTER_UNKNOWN");
    assert.equal(mapRealData([], "X"), null);
    assert.equal(mapRealData(undefined, "X"), null);
});

test("maps the generation response (kWh)", () => {
    assert.deepEqual(mapGeneration(fixture("generation").result), { today: 18.4, month: 312.7, cumulative: 15234.9 });
    assert.equal(mapGeneration(null), null);
});

// --- polling and error states ---------------------------------------------

test("a full poll resolves the first device, then emits data without the API key", async () => {
    const { fetcher, fetch, events } = makeFetcher({
        [Paths.deviceList]: fixture("device-list"),
        [Paths.realQuery]: fixture("real-query"),
        [Paths.generation]: fixture("generation"),
    });
    const delay = await fetcher.poll();
    assert.equal(delay, fetcher.updateInterval);
    assert.deepEqual(fetch.calls.map((call) => call.pathname), [Paths.deviceList, Paths.realQuery, Paths.generation]);
    assert.deepEqual(JSON.parse(fetch.calls[1].options.body).sns, ["60BH50000000TEST"]);
    assert.equal(events.length, 1);
    assert.equal(events[0][0], "DATA");
    assert.equal(events[0][1].yield.today, 18.4);
    assert.ok(!JSON.stringify(events[0][1]).includes(KEY), "payload must not contain the API key");
});

test("generation is polled less often than real-time data", async () => {
    const { fetcher, fetch } = makeFetcher({
        [Paths.realQuery]: fixture("real-query"),
        [Paths.generation]: fixture("generation"),
    }, { deviceSN: "60BH50000000TEST" });
    await fetcher.poll();
    await fetcher.poll();
    assert.equal(fetch.calls.filter((call) => call.pathname === Paths.generation).length, 1);
    assert.equal(fetch.calls.filter((call) => call.pathname === Paths.realQuery).length, 2);
});

test("missing API key: FOXESS_NO_API_KEY, no request, no further polling", async () => {
    const fetch = fakeFetch({});
    const fetcher = new FoxESSFetcher({}, { fetch, env: {} });
    const events = [];
    fetcher.on("ERROR", (state) => events.push(state));
    assert.equal(await fetcher.poll(), null);
    assert.deepEqual(events, [State.NO_API_KEY]);
    assert.equal(fetch.calls.length, 0);
});

test("invalid key (errno 41809) is FOXESS_AUTH_ERROR with a long back-off", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.realQuery]: fixture("error-invalid-token") }, { deviceSN: "X" });
    const delay = await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.AUTH_ERROR]]);
    assert.equal(delay, fetcher.updateInterval * 2);
});

test("HTTP 401 is FOXESS_AUTH_ERROR", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.realQuery]: { httpStatus: 401 } }, { deviceSN: "X" });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.AUTH_ERROR]]);
});

test("rate limit (errno 40400) is FOXESS_RATE_LIMITED and backs off exponentially", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.realQuery]: fixture("error-rate-limit") }, { deviceSN: "X" });
    const first = await fetcher.poll();
    const second = await fetcher.poll();
    assert.deepEqual(events.map((event) => event[1]), [State.RATE_LIMITED, State.RATE_LIMITED]);
    assert.equal(second, first * 2);
});

test("network failure is FOXESS_UNREACHABLE", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.realQuery]: new TypeError("fetch failed") }, { deviceSN: "X" });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.UNREACHABLE]]);
});

test("HTTP 5xx is FOXESS_UNREACHABLE", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.realQuery]: { httpStatus: 502 } }, { deviceSN: "X" });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.UNREACHABLE]]);
});

test("other errno (40256) is FOXESS_API_ERROR", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.realQuery]: fixture("error-header-missing") }, { deviceSN: "X" });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.API_ERROR]]);
});

test("an account without devices is FOXESS_NO_DEVICE", async () => {
    const { fetcher, events } = makeFetcher({ [Paths.deviceList]: fixture("device-list-empty") });
    await fetcher.poll();
    assert.deepEqual(events, [["ERROR", State.NO_DEVICE]]);
});

test("recovery after an error resets the back-off", async () => {
    const routes = { [Paths.realQuery]: fixture("error-rate-limit"), [Paths.generation]: fixture("generation") };
    const { fetcher } = makeFetcher(routes, { deviceSN: "60BH50000000TEST" });
    await fetcher.poll();
    routes[Paths.realQuery] = fixture("real-query");
    assert.equal(await fetcher.poll(), fetcher.updateInterval);
    assert.equal(fetcher.failures, 0);
});

test("error messages and logs never contain the API key", async () => {
    const logged = [];
    const { fetcher } = makeFetcher({ [Paths.realQuery]: fixture("error-invalid-token") }, { deviceSN: "X", debug: true });
    fetcher.error = (msg) => logged.push(msg);
    fetcher.log = (msg) => logged.push(msg);
    await fetcher.poll();
    assert.ok(logged.length > 0);
    assert.ok(logged.every((line) => !line.includes(KEY)));
});

test("classifyError covers the documented and community error shapes", () => {
    assert.equal(classifyError(new FoxESSApiError("x", { errno: 40400 })), State.RATE_LIMITED);
    assert.equal(classifyError(new FoxESSApiError("x", { httpStatus: 429 })), State.RATE_LIMITED);
    assert.equal(classifyError(new FoxESSApiError("x", { errno: 41808 })), State.AUTH_ERROR);
    assert.equal(classifyError(new FoxESSApiError("illegal signature", { errno: 40256 })), State.AUTH_ERROR);
    assert.equal(classifyError(new FoxESSApiError("x", { network: true })), State.UNREACHABLE);
    assert.equal(classifyError(new FoxESSApiError("x", { errno: 12345 })), State.API_ERROR);
});

// --- config ---------------------------------------------------------------

test("API key resolution: environment, then file, then config; placeholders ignored", () => {
    const read = (file) => (file === "/key" ? "file-key\n" : "");
    assert.equal(resolveApiKey({ apiKey: "cfg" }, { FOXESS_API_KEY: "env-key" }, read), "env-key");
    assert.equal(resolveApiKey({ apiKey: "cfg", apiKeyEnv: "MY_KEY" }, { MY_KEY: "mine" }, read), "mine");
    assert.equal(resolveApiKey({ apiKey: "cfg", apiKeyFile: "/key" }, {}, read), "file-key");
    assert.equal(resolveApiKey({ apiKey: "cfg" }, {}, read), "cfg");
    assert.equal(resolveApiKey({ apiKey: "**SECRET_FOXESS_API_KEY**" }, {}, read), null);
    assert.equal(resolveApiKey({}, {}, read), null);
    const throwing = () => { throw new Error("ENOENT"); };
    assert.equal(resolveApiKey({ apiKeyFile: "/missing" }, {}, throwing), null);
});

test("update interval is clamped to at least one minute; back-off is capped", () => {
    const fetcher = new FoxESSFetcher({ apiKey: KEY, updateInterval: 1000 }, { fetch: fakeFetch({}), env: {} });
    assert.equal(fetcher.updateInterval, MIN_UPDATE_INTERVAL);
    assert.equal(nextDelay(300000, 0, State.UNREACHABLE), 300000);
    assert.equal(nextDelay(300000, 1, State.UNREACHABLE), 300000);
    assert.equal(nextDelay(300000, 2, State.UNREACHABLE), 600000);
    assert.equal(nextDelay(300000, 20, State.RATE_LIMITED), MAX_BACKOFF);
});

test("default polling stays well under the 1440 calls per day limit", () => {
    const fetcher = new FoxESSFetcher({ apiKey: KEY }, { fetch: fakeFetch({}), env: {} });
    const day = 24 * 60 * 60 * 1000;
    const callsPerDay = day / fetcher.updateInterval + day / fetcher.generationInterval;
    assert.ok(callsPerDay <= 1440 / 2, `${callsPerDay} calls per day`);
});
