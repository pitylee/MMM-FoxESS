"use strict";
/* Magic Mirror
 * Module: MMM-FoxESS - Home Assistant source
 *
 * By Beh (hello@beh.wtf)
 * MIT Licensed.
 *
 * Reads entity states through the Home Assistant REST API (GET /api/states/<entity_id>)
 * with a long-lived access token. The token is only used here, server side: it is never
 * sent to the front-end and never written to a log line.
 *
 * The default entity ids are the ones the foxess_modbus integration
 * (https://github.com/nathanmarlor/foxess_modbus) creates: sensor.<key>, or
 * sensor.<prefix>_<key> when an entity id prefix was set in the integration.
 */
const { Poller, resolveSecret, backoff } = require("./Poller");

const State = {
    CONFIG_ERROR: "FOXESS_CONFIG_ERROR",
    NO_TOKEN: "FOXESS_HA_NO_TOKEN",
    AUTH_ERROR: "FOXESS_HA_AUTH_ERROR",
    UNREACHABLE: "FOXESS_HA_UNREACHABLE",
    NO_DATA: "FOXESS_HA_NO_DATA",
};

const DEFAULT_UPDATE_INTERVAL = 30 * 1000;
const MIN_UPDATE_INTERVAL = 10 * 1000;

// foxess_modbus entity keys. grid_ct: + feed-in / - import. invbatpower: + discharge / - charge.
const DefaultEntityKeys = {
    pvPower: "pv_power_now",
    loadPower: "load_power",
    gridPower: "grid_ct",
    batteryPower: "invbatpower",
    batterySoc: "battery_soc",
    inverterState: "inverter_state",
    yieldToday: "solar_energy_today",
    yieldTotal: "solar_energy_total",
};

// foxess_modbus inverter state strings (H1/KH lists and the G2 bitfield sensor)
const InverterStates = {
    "self test": "INVERTER_SELF_TEST",
    "waiting": "INVERTER_WAITING",
    "checking": "INVERTER_CHECKING",
    "on grid": "INVERTER_ON_GRID",
    "off grid / eps": "INVERTER_OFF_GRID",
    "off grid": "INVERTER_OFF_GRID",
    "recoverable fault": "INVERTER_FAULT",
    "fault": "INVERTER_FAULT",
    "unrecoverable fault": "INVERTER_PERMANENT_FAULT",
    "standby": "INVERTER_STANDBY",
};

const MissingStates = ["unavailable", "unknown", "none", ""];

class HomeAssistantError extends Error {
    constructor(message, { httpStatus = null, network = false } = {}) {
        super(message);
        this.name = "HomeAssistantError";
        this.httpStatus = httpStatus;
        this.network = network;
    }
}

// Entity map: defaults, prefixed, then per-entry overrides. An entry may be a list of
// entity ids whose values are summed (e.g. the per-phase load_power_R/S/T of an H3).
function buildEntityMap(config) {
    const prefix = config.haEntityPrefix ? `${String(config.haEntityPrefix).replace(/_+$/, "")}_` : "";
    const map = {};
    for (const [name, key] of Object.entries(DefaultEntityKeys)) map[name] = `sensor.${prefix}${key}`;
    for (const [name, value] of Object.entries(config.haEntities || {})) {
        if (!(name in DefaultEntityKeys)) continue;
        map[name] = value === null || value === false ? null : value;
    }
    return map;
}

function stateNumber(entity) {
    if (!entity || entity.state == null) return undefined;
    const raw = String(entity.state).trim();
    if (MissingStates.includes(raw.toLowerCase())) return undefined;
    const number = Number(raw);
    return Number.isFinite(number) ? number : undefined;
}

function unitOf(entity) {
    const unit = entity && entity.attributes && entity.attributes.unit_of_measurement;
    return typeof unit === "string" ? unit.trim() : "";
}

// Power into W, whatever unit the entity reports (W, kW, MW). Without a unit: W.
function powerWatts(entity) {
    const value = stateNumber(entity);
    if (value === undefined) return undefined;
    const factor = { w: 1, kw: 1000, mw: 1000000 }[unitOf(entity).toLowerCase()] || 1;
    return Math.round(value * factor);
}

// Energy into kWh (Wh, kWh, MWh). Without a unit: kWh.
function energyKwh(entity) {
    const value = stateNumber(entity);
    if (value === undefined) return undefined;
    const factor = { wh: 0.001, kwh: 1, mwh: 1000 }[unitOf(entity).toLowerCase()] || 1;
    return Math.round(value * factor * 100) / 100;
}

function inverterState(entity) {
    if (!entity || entity.state == null) return undefined;
    const raw = String(entity.state).trim().toLowerCase();
    if (MissingStates.includes(raw)) return undefined;
    return InverterStates[raw] || "INVERTER_UNKNOWN";
}

function sumOf(values) {
    const known = values.filter((value) => value !== undefined);
    return known.length ? known.reduce((a, b) => a + b, 0) : undefined;
}

// entities: { entity_id: state object or null }. Same data shape as the cloud source.
function mapEntities(map, entities, { invertBatteryPower = false, invertGridPower = false } = {}) {
    const lookup = (name, read) => {
        const ids = map[name] == null ? [] : [].concat(map[name]);
        return sumOf(ids.map((id) => read(entities[id])));
    };
    const pv = lookup("pvPower", powerWatts);
    const grid = lookup("gridPower", powerWatts);
    const battery = lookup("batteryPower", powerWatts);
    const soc = lookup("batterySoc", stateNumber);
    const state = map.inverterState ? inverterState(entities[[].concat(map.inverterState)[0]]) : undefined;

    const data = {
        inverter: { inverterState: state, pvPower: pv === undefined ? undefined : Math.max(pv, 0) },
        // foxess_modbus invbatpower is + discharge, the module wants + charge
        battery: {
            batterySoc: soc === undefined ? undefined : Math.max(0, Math.min(100, soc)),
            batteryChargeDischargePower: battery === undefined ? undefined : (invertBatteryPower ? battery : -battery) || 0,
        },
        powerMeter: { activePower: grid === undefined ? undefined : (invertGridPower ? -grid : grid) || 0 },
        load: { loadPower: lookup("loadPower", powerWatts) },
    };
    const today = lookup("yieldToday", energyKwh);
    const total = lookup("yieldTotal", energyKwh);
    data.yield = today === undefined && total === undefined ? undefined : { today, cumulative: total };
    return data;
}

function hasAnyValue(data) {
    return [data.inverter.pvPower, data.inverter.inverterState, data.battery.batterySoc, data.battery.batteryChargeDischargePower, data.powerMeter.activePower, data.load.loadPower].some(
        (value) => value !== undefined,
    );
}

function classifyHaError(error) {
    if (error && error.state) return error.state;
    if (error && (error.httpStatus === 401 || error.httpStatus === 403)) return State.AUTH_ERROR;
    return State.UNREACHABLE;
}

class HomeAssistantFetcher extends Poller {
    constructor(config, options = {}) {
        super(config, "FoxESS Home Assistant Fetcher");
        this.baseUrl = config.haUrl ? String(config.haUrl).replace(/\/+$/, "") : null;
        this.entityMap = buildEntityMap(config);
        this.invert = { invertBatteryPower: config.haInvertBatteryPower === true, invertGridPower: config.haInvertGridPower === true };
        this.timeout = config.requestTimeout || 10000;
        this.updateInterval = Math.max(MIN_UPDATE_INTERVAL, config.updateInterval || DEFAULT_UPDATE_INTERVAL);
        this.fetch = options.fetch || globalThis.fetch;
        this.now = options.now || (() => Date.now());
        this.token = resolveSecret(
            { value: config.haToken, envName: config.haTokenEnv || "HA_TOKEN", file: config.haTokenFile },
            options.env || process.env,
            options.readFile,
        );
    }

    entityIds() {
        const ids = new Set();
        for (const value of Object.values(this.entityMap)) {
            if (value != null) [].concat(value).forEach((id) => ids.add(id));
        }
        if (!this.wants("yield")) {
            [].concat(this.entityMap.yieldToday || [], this.entityMap.yieldTotal || []).forEach((id) => ids.delete(id));
        }
        return [...ids];
    }

    async getState(entityId) {
        let response;
        try {
            response = await this.fetch(`${this.baseUrl}/api/states/${encodeURIComponent(entityId)}`, {
                method: "GET",
                headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
                signal: AbortSignal.timeout(this.timeout),
            });
        } catch (error) {
            throw new HomeAssistantError(`Request for ${entityId} failed: ${error.message}`, { network: true });
        }
        if (response.status === 404) return null; // entity does not exist: treated like unavailable
        if (!response.ok) throw new HomeAssistantError(`HTTP ${response.status} for ${entityId}`, { httpStatus: response.status });
        try {
            return await response.json();
        } catch (error) {
            throw new HomeAssistantError(`Invalid JSON for ${entityId}`, { httpStatus: response.status });
        }
    }

    async poll() {
        if (!this.baseUrl) {
            this.error("homeassistant source needs haUrl");
            this.emit("ERROR", State.CONFIG_ERROR);
            return null;
        }
        if (!this.token) {
            this.emit("ERROR", State.NO_TOKEN);
            return null;
        }
        try {
            const entities = {};
            for (const id of this.entityIds()) entities[id] = await this.getState(id);
            const mapped = mapEntities(this.entityMap, entities, this.invert);
            if (!hasAnyValue(mapped)) {
                const error = new HomeAssistantError("Every mapped entity is missing, unavailable or unknown");
                error.state = State.NO_DATA;
                throw error;
            }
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
            const state = classifyHaError(error);
            this.failures++;
            this.error(`${state}: ${error.message}`);
            this.emit("ERROR", state);
            return backoff(state === State.AUTH_ERROR ? this.updateInterval * 2 : this.updateInterval, this.failures);
        }
    }
}

module.exports = {
    HomeAssistantFetcher,
    HomeAssistantError,
    State,
    DefaultEntityKeys,
    buildEntityMap,
    mapEntities,
    powerWatts,
    energyKwh,
    inverterState,
    classifyHaError,
};
