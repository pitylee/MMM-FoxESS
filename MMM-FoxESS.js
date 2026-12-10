"use strict";
/* global Module, Log */

/* Magic Mirror
 * Module: MMM-FoxESS
 *
 * By Beh (hello@beh.wtf)
 * MIT Licensed.
 */

Module.register("MMM-FoxESS", {
    defaults: {
        name: "MMM-FoxESS",
        header: null,
        source: "cloud", // "cloud" | "modbus" | "homeassistant", see README
        // cloud
        apiKey: null, // prefer the FOXESS_API_KEY environment variable or apiKeyFile, see README
        apiKeyEnv: "FOXESS_API_KEY",
        apiKeyFile: null,
        deviceSN: null, // empty: the first inverter of the account
        baseUrl: "https://www.foxesscloud.com",
        updateInterval: null, // default per source: cloud 5 min, modbus and homeassistant 30 s
        generationInterval: 15 * 60 * 1000,
        // modbus
        host: null,
        port: 502,
        unitId: 247,
        protocol: "tcp", // "tcp" | "rtu-over-tcp"
        inverterModel: null, // "h1" | "h1-lan" | "h1-g2" | "kh" | "h3" | "h3-pro" | "h3-smart"
        maxRead: 20,
        // homeassistant
        haUrl: null,
        haToken: null, // prefer the HA_TOKEN environment variable or haTokenFile, see README
        haTokenEnv: "HA_TOKEN",
        haTokenFile: null,
        haEntityPrefix: "",
        haEntities: {},
        haInvertBatteryPower: false,
        haInvertGridPower: false,
        width: '270px',
        debug: false,
        colors: true,
        hidden: false,
        wattConversionOptions: {
            enabled: true,
            numDecimalDigits: 2,
        },
        showBatteryDisplay: false,
        batteryStyle: "cabinet", // "cabinet" (drawn battery cabinet with the charge %) | "bar" (the compact image)
        batteryThresholds: { low: 20, high: 60 }, // charge % below low: red, below high: yellow, else green
        showData: {
            table: true,
            iconsOnly: true,
            inverter: true,
            battery: true,
            powerMeter: true,
            load: true,
            yield: true,
        },
        placeholder: '',
        broadcastBatteryPower: false,
        broadcastGridPower: false,
        broadcastSolarPower: false,
    },

    requiresVersion: "2.1.0", // Required version of MagicMirror

    start: function () {
        this.data.header = this.config.header;
        this.currentData = null;
        this.loaded = false;
        this.error = null;

        // Set module language
        this.language = this.config?.language || 'en';

        this.sendSocketNotification("MMM-FoxESS_INIT", { ...this.config, identifier: this.identifier });

        Log.info(`${this.name} started using language: ${this.language}`);
    },

    getTemplate: function () {
        return 'MMM-FoxESS.njk';
    },

    getTemplateData: function () {
        return {
            data: this.data,
            error: this.error,
            config: this.config,
            loaded: this.loaded,
            currentData: this.currentData,
            lastUpdate: this.getLastUpdateString(this.currentData?.lastUpdate),

            translate: this.translate.bind(this),
            getWattString: this.getWattString.bind(this),
            getEnergyString: this.getEnergyString.bind(this),
            battery: this.getBatteryView(this.currentData?.battery),
            identifier: this.identifier,
        };
    },

    getWattString: function (value) {
        const wattConversionOptions = this.config.wattConversionOptions;
        if (!wattConversionOptions?.enabled) {
            return `${value} W`;
        }

        if (Math.abs(value) >= 1000) {
            return `${(value / 1000).toFixed(wattConversionOptions.numDecimalDigits)} kW`;
        }

        return `${value} W`;
    },

    // Everything the battery cabinet drawing needs: the clamped charge, the fill rectangle inside
    // the level window of the front panel (SVG units of the template viewBox), the level colour and the charge direction.
    batteryInner: { x: 38, y: 44, width: 82, height: 152 },
    batteryPalette: { low: "#E09690", mid: "#FFE377", high: "#CDEE69", none: "#BBBBBB" },

    getBatteryView: function (battery) {
        const thresholds = { low: 20, high: 60, ...(this.config.batteryThresholds || {}) };
        const inner = this.batteryInner;
        const soc = battery?.batterySoc;
        const known = typeof soc === "number" && Number.isFinite(soc);
        const charge = known ? Math.min(100, Math.max(0, Math.round(soc))) : null;

        let level = null;
        if (known) {
            level = charge < thresholds.low ? "low" : charge < thresholds.high ? "mid" : "high";
        }

        const power = battery?.batteryChargeDischargePower;
        let flow = null;
        if (typeof power === "number" && Number.isFinite(power)) {
            flow = power > 0 ? "charging" : power < 0 ? "discharging" : "idle";
        }

        const fillHeight = known ? Math.round(inner.height * charge) / 100 : 0;
        return {
            known,
            charge,
            label: known ? String(charge) : "-",
            level,
            flow,
            color: this.config.colors && level ? this.batteryPalette[level] : this.batteryPalette.none,
            fill: { x: inner.x, y: Math.round((inner.y + inner.height - fillHeight) * 100) / 100, width: inner.width, height: fillHeight },
        };
    },

    getEnergyString: function (value) {
        if (typeof value !== 'number' || isNaN(value)) {
            return this.config.placeholder;
        }

        if (Math.abs(value) >= 1000) {
            return `${(value / 1000).toFixed(2)} MWh`;
        }

        return `${value.toFixed(1)} kWh`;
    },

    getLastUpdateString: function (timestamp) {
        if (typeof timestamp !== 'number') {
            return null;
        }

        const date = new Date(timestamp);
        const pad = (n) => String(n).padStart(2, '0');
        return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    },

    getStyles: function () {
        return [
            './MMM-FoxESS/assets/css/style.css',
        ];
    },

    // Load translations files
    getTranslations: function () {
        return {
            en: 'translations/en.json',
            hu: 'translations/hu.json',
        };
    },

    // socketNotificationReceived from helper
    socketNotificationReceived: function (notification, payload) {
        if (payload?.identifier !== this.identifier) {
            return;
        }

        if (notification === "MMM-FoxESS_INITIALIZED") {
            this.loaded = true;
        }

        if (notification === "MMM-FoxESS_ERROR") {
            this.error = payload.error;
            this.updateDom();
        }

        if (notification === "MMM-FoxESS_DATA") {
            const data = payload.data;

            if (this.config.broadcastBatteryPower && typeof data?.battery?.batteryChargeDischargePower === 'number') {
                this.sendNotification("MMM-EnergyMonitor_ENERGY_STORAGE_POWER_UPDATE", data.battery.batteryChargeDischargePower);
            }

            if (this.config.broadcastGridPower && typeof data?.powerMeter?.activePower === 'number') {
                this.sendNotification("MMM-EnergyMonitor_GRID_POWER_UPDATE", data.powerMeter.activePower);
            }

            if (this.config.broadcastSolarPower && typeof data?.inverter?.pvPower === 'number') {
                this.sendNotification("MMM-EnergyMonitor_SOLAR_POWER_UPDATE", Math.max(0, data.inverter.pvPower));
            }

            this.error = null;
            this.currentData = data;
            this.updateDom();
        }
    },
});
