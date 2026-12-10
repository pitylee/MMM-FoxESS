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
