"use strict";
/* Magic Mirror
 * Node Helper: MMM-FoxESS
 *
 * By Beh (hello@beh.wtf)
 * MIT Licensed.
 */

const NodeHelper = require("node_helper");
const FoxESSFetcher = require("./FoxESSFetcher").FoxESSFetcher;

module.exports = NodeHelper.create({
    start: function () {
        this.fetchers = {};
    },

    initialize: function (config) {
        const identifier = config.identifier || "MMM-FoxESS";

        // One fetcher per module instance; a browser reload must not start a second poller
        if (this.fetchers[identifier]) {
            if (this.fetchers[identifier].lastPayload) {
                this.sendSocketNotification("MMM-FoxESS_DATA", { identifier, data: this.fetchers[identifier].lastPayload });
            }
            return;
        }

        const fetcher = new FoxESSFetcher({ ...config, identifier });
        this.fetchers[identifier] = fetcher;

        fetcher.on("DATA", (data) => {
            fetcher.lastPayload = data;
            this.sendSocketNotification("MMM-FoxESS_DATA", { identifier, data });
        });

        fetcher.on("ERROR", (state) => {
            this.sendSocketNotification("MMM-FoxESS_ERROR", { identifier, error: state });
        });

        this.sendSocketNotification("MMM-FoxESS_INITIALIZED", { identifier });
        fetcher.run();
    },

    stop: function () {
        Object.values(this.fetchers || {}).forEach((fetcher) => fetcher.disconnect());
    },

    socketNotificationReceived: function (notification, payload) {
        if (notification === "MMM-FoxESS_INIT") {
            this.initialize(payload);
        }
    },
});
