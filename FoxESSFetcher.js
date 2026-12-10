"use strict";
/* Magic Mirror
 * Module: MMM-FoxESS - FoxESS Cloud Open API fetcher
 *
 * By Beh (hello@beh.wtf)
 * MIT Licensed.
 *
 * Source: FoxESS Cloud Open API documentation
 * https://www.foxesscloud.com/public/i18n/en/OpenApiDocument.html
 *
 * The API key is only ever used here, server side, to sign requests.
 * It is never emitted to the front-end and never written to a log line.
 */
const EventEmitter = require("events");
const crypto = require("crypto");
const fs = require("fs");

const DEFAULT_BASE_URL = "https://www.foxesscloud.com";

const Paths = {
    deviceList: "/op/v0/device/list",
    realQuery: "/op/v1/device/real/query",
    generation: "/op/v0/device/generation",
};

// Real-time variables requested from /op/v1/device/real/query
const RealVariables = [
    "runningState",
    "pvPower",
    "generationPower",
    "loadsPower",
    "gridConsumptionPower",
    "feedinPower",
    "SoC",
    "batChargePower",
    "batDischargePower",
];

// Limits from the Open API documentation:
// 1440 calls per inverter per day, query interfaces at most once per second each.
const MIN_UPDATE_INTERVAL = 60 * 1000;
const DEFAULT_UPDATE_INTERVAL = 5 * 60 * 1000;
const DEFAULT_GENERATION_INTERVAL = 15 * 60 * 1000;
const MAX_BACKOFF = 60 * 60 * 1000;

const State = {
    NO_API_KEY: "FOXESS_NO_API_KEY",
    AUTH_ERROR: "FOXESS_AUTH_ERROR",
    RATE_LIMITED: "FOXESS_RATE_LIMITED",
    UNREACHABLE: "FOXESS_UNREACHABLE",
    NO_DEVICE: "FOXESS_NO_DEVICE",
    API_ERROR: "FOXESS_API_ERROR",
};

// errno values: 40400 is documented ("requests too frequent").
// 41807 / 41808 / 41809 (wrong credentials / token expired / token invalid) are
// community-reported, not in the official table.
const RateLimitErrnos = [40400];
const AuthErrnos = [41807, 41808, 41809];

// runningState enum from the real-time variable table
const RunningState = {
    160: "INVERTER_SELF_TEST",
    161: "INVERTER_WAITING",
    162: "INVERTER_CHECKING",
    163: "INVERTER_ON_GRID",
    164: "INVERTER_OFF_GRID",
    165: "INVERTER_FAULT",
    166: "INVERTER_PERMANENT_FAULT",
    167: "INVERTER_STANDBY",
    168: "INVERTER_UPGRADING",
    169: "INVERTER_FCT",
    170: "INVERTER_ILLEGAL",
};

class FoxESSApiError extends Error {
    constructor(message, { errno = null, httpStatus = null, network = false } = {}) {
        super(message);
        this.name = "FoxESSApiError";
        this.errno = errno;
        this.httpStatus = httpStatus;
        this.network = network;
    }
}

function md5(text) {
    return crypto.createHash("md5").update(text, "utf8").digest("hex");
}

// Signature = md5(path + "\r\n" + token + "\r\n" + timestamp), where "\r\n" is the
// literal four-character sequence backslash r backslash n, exactly as the official
// Python sample builds it with a raw f-string: fr'{path}\r\n{token}\r\n{timestamp}'
function buildSignature(path, token, timestamp) {
    return md5(`${path}\\r\\n${token}\\r\\n${timestamp}`);
}

function buildHeaders(path, token, timestamp, lang = "en") {
    return {
        "Content-Type": "application/json",
        "User-Agent": "MMM-FoxESS (MagicMirror module)",
        token: token,
        lang: lang,
        timestamp: String(timestamp),
        signature: buildSignature(path, token, timestamp),
    };
}

function classifyError(error) {
    if (!error) return State.API_ERROR;
    if (error.state && Object.values(State).includes(error.state)) return error.state;
    if (RateLimitErrnos.includes(error.errno) || error.httpStatus === 429) return State.RATE_LIMITED;
    if (AuthErrnos.includes(error.errno) || error.httpStatus === 401 || error.httpStatus === 403) return State.AUTH_ERROR;
    if (error.errno != null && /token|signature/i.test(error.message || "")) return State.AUTH_ERROR;
    if (error.network || (error.httpStatus != null && error.httpStatus >= 500)) return State.UNREACHABLE;
    if (error.name === "AbortError" || error.name === "TimeoutError" || error.name === "TypeError") return State.UNREACHABLE;
    return State.API_ERROR;
}

function toNumber(value) {
    const number = typeof value === "number" ? value : parseFloat(value);
    return Number.isFinite(number) ? number : undefined;
}

// kW (or kWh) values from the cloud into Watts
function toWatts(value, unit) {
    const number = toNumber(value);
    if (number === undefined) return undefined;
    const factor = typeof unit === "string" && unit.trim().toLowerCase() === "w" ? 1 : 1000;
    return Math.round(number * factor);
}

function getRunningState(value) {
    const number = toNumber(value);
    if (number === undefined) return undefined;
    return RunningState[number] || "INVERTER_UNKNOWN";
}

// Map the /op/v1/device/real/query result into the module's data shape.
// Signs follow MMM-EnergyMonitor: battery > 0 charging, < 0 discharging;
// grid > 0 feeding into the grid, < 0 drawing from the grid.
function mapRealData(result, deviceSN) {
    const devices = Array.isArray(result) ? result : [];
    const device = devices.find((item) => item && item.deviceSN === deviceSN) || devices[0];
    if (!device || !Array.isArray(device.datas)) {
        return null;
    }

    const values = {};
    const units = {};
    let time = null;
    for (const item of device.datas) {
        if (!item || typeof item.variable !== "string") continue;
        values[item.variable] = item.value;
        units[item.variable] = item.unit;
        if (item.time && !time) time = item.time;
    }

    const watts = (name) => toWatts(values[name], units[name]);
    const data = { inverter: {}, battery: {}, powerMeter: {}, load: {}, deviceTime: time };

    data.inverter.inverterState = getRunningState(values.runningState);
    data.inverter.pvPower = watts("pvPower");
    data.inverter.activePower = watts("generationPower");

    const soc = toNumber(values.SoC);
    data.battery.batterySoc = soc === undefined ? undefined : Math.max(0, Math.min(100, soc));
    const charge = watts("batChargePower");
    const discharge = watts("batDischargePower");
    if (charge !== undefined || discharge !== undefined) {
        data.battery.batteryChargeDischargePower = (charge || 0) - (discharge || 0);
    }

    const feedin = watts("feedinPower");
    const consumption = watts("gridConsumptionPower");
    if (feedin !== undefined || consumption !== undefined) {
        data.powerMeter.activePower = (feedin || 0) - (consumption || 0);
    }

    data.load.loadPower = watts("loadsPower");

    return data;
}

// Map the /op/v0/device/generation result (kWh)
function mapGeneration(result) {
    if (!result || typeof result !== "object") return null;
    return {
        today: toNumber(result.today),
        month: toNumber(result.month),
        cumulative: toNumber(result.cumulative),
    };
}

function isPlaceholder(value) {
    return typeof value === "string" && /^\*\*SECRET_.*\*\*$/.test(value.trim());
}

// The API key is read server side: environment variable first, then a file, then the
// module config (which MagicMirror also serves to the browser, so it is the last resort).
function resolveApiKey(config, env = process.env, readFile = (file) => fs.readFileSync(file, "utf8")) {
    const envName = config.apiKeyEnv || "FOXESS_API_KEY";
    if (env[envName] && env[envName].trim()) return env[envName].trim();
    if (config.apiKeyFile) {
        try {
            const key = readFile(config.apiKeyFile).trim();
            if (key) return key;
        } catch (error) {
            // Unreadable file: fall through, the module shows "API key missing"
        }
    }
    if (typeof config.apiKey === "string" && config.apiKey.trim() && !isPlaceholder(config.apiKey)) {
        return config.apiKey.trim();
    }
    return null;
}

function nextDelay(updateInterval, failures, state) {
    if (!failures) return updateInterval;
    const base = state === State.RATE_LIMITED || state === State.AUTH_ERROR ? updateInterval * 2 : updateInterval;
    return Math.min(MAX_BACKOFF, base * 2 ** (failures - 1));
}

class FoxESSFetcher extends EventEmitter {
    constructor(config, options = {}) {
        super();
        this.configDebug = config.debug;
        this.showData = config.showData || {};
        this.identifier = config.identifier || "MMM-FoxESS";
        this.baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
        this.deviceSN = config.deviceSN || null;
        this.lang = config.apiLanguage || "en";
        this.timeout = config.requestTimeout || 15000;
        this.updateInterval = Math.max(MIN_UPDATE_INTERVAL, config.updateInterval || DEFAULT_UPDATE_INTERVAL);
        this.generationInterval = Math.max(this.updateInterval, config.generationInterval || DEFAULT_GENERATION_INTERVAL);

        this.fetch = options.fetch || globalThis.fetch;
        this.now = options.now || (() => Date.now());
        this.env = options.env || process.env;
        this.apiKey = resolveApiKey(config, this.env, options.readFile);

        this.data = { timestamps: {} };
        this.lastGenerationFetch = 0;
        this.failures = 0;
        this.timer = null;
        this.stopped = false;
    }

    async request(method, path, { body = null, query = null } = {}) {
        const timestamp = this.now();
        const url = `${this.baseUrl}${path}${query ? `?${new URLSearchParams(query)}` : ""}`;
        let response;
        try {
            response = await this.fetch(url, {
                method,
                headers: buildHeaders(path, this.apiKey, timestamp, this.lang),
                body: body ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(this.timeout),
            });
        } catch (error) {
            throw new FoxESSApiError(`Request to ${path} failed: ${error.message}`, { network: true });
        }

        if (!response.ok) {
            throw new FoxESSApiError(`HTTP ${response.status} from ${path}`, { httpStatus: response.status });
        }

        let json;
        try {
            json = await response.json();
        } catch (error) {
            throw new FoxESSApiError(`Invalid JSON from ${path}`, { httpStatus: response.status });
        }

        if (!json || json.errno !== 0) {
            const errno = json && typeof json.errno === "number" ? json.errno : null;
            throw new FoxESSApiError(`errno ${errno} from ${path}${json && json.msg ? `: ${json.msg}` : ""}`, { errno });
        }

        return json.result;
    }

    async resolveDevice() {
        if (this.deviceSN) return this.deviceSN;
        const result = await this.request("POST", Paths.deviceList, { body: { currentPage: 1, pageSize: 10 } });
        const devices = result && Array.isArray(result.data) ? result.data : [];
        if (!devices.length || !devices[0].deviceSN) {
            const error = new FoxESSApiError("No device on this FoxESS Cloud account");
            error.state = State.NO_DEVICE;
            throw error;
        }
        this.deviceSN = devices[0].deviceSN;
        this.log(`Using the first inverter of the account (${devices.length} found).`);
        return this.deviceSN;
    }

    wants(type) {
        return this.showData[type] !== false;
    }

    // One polling round. Returns the delay until the next round.
    async poll() {
        if (!this.apiKey) {
            this.emit("ERROR", State.NO_API_KEY);
            return null; // nothing to poll without a key
        }

        try {
            const sn = await this.resolveDevice();
            const nowSeconds = Math.floor(this.now() / 1000);

            const real = await this.request("POST", Paths.realQuery, { body: { sns: [sn], variables: RealVariables } });
            const mapped = mapRealData(real, sn);
            if (mapped) {
                for (const type of ["inverter", "battery", "powerMeter", "load"]) {
                    this.data[type] = mapped[type];
                    this.data.timestamps[type] = nowSeconds;
                }
                this.data.deviceTime = mapped.deviceTime;
            }

            if (this.wants("yield") && this.now() - this.lastGenerationFetch >= this.generationInterval) {
                const generation = await this.request("GET", Paths.generation, { query: { sn } });
                this.data.yield = mapGeneration(generation);
                this.data.timestamps.yield = nowSeconds;
                this.lastGenerationFetch = this.now();
            }

            this.data.lastUpdate = this.now();
            this.failures = 0;
            this.emit("DATA", this.data);
            return this.updateInterval;
        } catch (error) {
            const state = classifyError(error);
            this.failures++;
            this.error(`${state}: ${error.message}`);
            this.emit("ERROR", state);
            return nextDelay(this.updateInterval, this.failures, state);
        }
    }

    async run() {
        if (this.stopped) return;
        const delay = await this.poll();
        if (delay === null || this.stopped) return;
        this.debug(`Next poll in ${Math.round(delay / 1000)}s`);
        this.timer = setTimeout(() => this.run(), delay);
    }

    disconnect() {
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    log(msg) {
        console.log(`[FoxESS Data Fetcher (${this.identifier})] ${msg}`);
    }

    debug(msg) {
        if (this.configDebug === true) {
            console.debug(`[FoxESS Data Fetcher (${this.identifier})] ${msg}`);
        }
    }

    error(msg) {
        console.error(`[FoxESS Data Fetcher (${this.identifier})] ${msg}`);
    }
}

module.exports = {
    FoxESSFetcher,
    FoxESSApiError,
    State,
    Paths,
    RealVariables,
    buildSignature,
    buildHeaders,
    classifyError,
    mapRealData,
    mapGeneration,
    resolveApiKey,
    nextDelay,
    DEFAULT_UPDATE_INTERVAL,
    MIN_UPDATE_INTERVAL,
    MAX_BACKOFF,
};
