"use strict";
/* Magic Mirror
 * Module: MMM-FoxESS - data source selection
 *
 * By Beh (hello@beh.wtf)
 * MIT Licensed.
 */
const { FoxESSFetcher } = require("./FoxESSFetcher");
const { ModbusFetcher } = require("./ModbusFetcher");
const { HomeAssistantFetcher } = require("./HomeAssistantFetcher");

// source: "cloud" (default) | "modbus" | "homeassistant"
function createFetcher(config) {
    const source = String(config.source || "cloud").toLowerCase();
    if (source === "modbus") return new ModbusFetcher(config);
    if (source === "homeassistant") return new HomeAssistantFetcher(config);
    if (source !== "cloud") console.error(`[MMM-FoxESS] Unknown source "${config.source}", using cloud`);
    return new FoxESSFetcher(config);
}

module.exports = { createFetcher };
