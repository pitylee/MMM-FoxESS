# MMM-FoxESS

This is a module for the [MagicMirror²](https://github.com/MichMich/MagicMirror/).

This module shows live information about FoxESS inverters and Energy Storage Systems.

## About

The module has the following features:

* Show live data of FoxESS inverters and Energy Storage Systems (ESS): inverter state, solar (PV) power, load, grid import/export, battery charge and power
* Show today's and the total energy yield
* Send power data to [MMM-EnergyMonitor](https://github.com/deg0nz/MMM-EnergyMonitor) (see below)
* Three data sources: the official [FoxESS Cloud Open API](https://www.foxesscloud.com/public/i18n/en/OpenApiDocument.html), the inverter itself over Modbus TCP (read-only), or Home Assistant (see [Data sources](#data-sources))

The look, the configuration and the translations follow [MMM-HuaweiSolar](https://github.com/pitylee/MMM-HuaweiSolar), so both modules can sit next to each other.

## Installing

No native code and no dependencies are needed (Node.js 18 or newer, which MagicMirror² already requires).

Clone this repo into your modules directory:

``` bash
cd modules
git clone https://github.com/pitylee/MMM-FoxESS.git
```

## Data sources

The module can read the inverter in three ways. Pick one with `source`; all three fill the same table, use the same signs and show problems the same way.

| `source` | Reads from | Needs | Default `updateInterval`
|--------- |----------- |------ |------------------------
| `cloud` (default) | FoxESS Cloud Open API | Internet, an API key | 5 minutes (minimum 1 minute)
| `modbus` | The inverter itself, over Modbus TCP on your LAN | A Modbus TCP adapter (or the inverter's LAN port) and the model family | 30 seconds (minimum 5 seconds)
| `homeassistant` | Your Home Assistant, over its REST API | Home Assistant with the inverter already in it, a long-lived token | 30 seconds (minimum 10 seconds)

### Which source to pick

* **You already have the inverter in Home Assistant** (for example with [foxess_modbus](https://github.com/nathanmarlor/foxess_modbus)): use `homeassistant`. Only one program then talks to the inverter, and most Modbus adapters accept only one client at a time.
* **No Home Assistant, but a Modbus adapter or LAN connection on the inverter:** use `modbus`. Fast updates, no internet, no FoxESS account.
* **Neither of these, or the inverter is far away:** use `cloud`. Nothing to wire, but the data is only refreshed every few minutes and needs the internet.

### Cloud

See [Getting an API key](#getting-an-api-key) and [Rate limits](#rate-limits). Data comes from these Open API endpoints:

| Endpoint | Used for | How often
|--------- |--------- |----------
| `POST /op/v0/device/list` | Finding the inverter serial number when `deviceSN` is not set | Once, at start
| `POST /op/v1/device/real/query` | `runningState`, `pvPower`, `generationPower`, `loadsPower`, `gridConsumptionPower`, `feedinPower`, `SoC`, `batChargePower`, `batDischargePower` | Every `updateInterval`
| `GET /op/v0/device/generation` | Today's, this month's and the cumulative yield (kWh) | Every `generationInterval`

### Modbus

The node helper connects straight to the inverter (or its Modbus adapter) and reads the registers. **It only reads**: the Modbus client in this module can send read requests (function codes 3 and 4) and nothing else, so it cannot change any inverter setting.

The register maps are ported from [foxess_modbus](https://github.com/nathanmarlor/foxess_modbus) (MIT License, Copyright (c) 2021 nathanmarlor), the Home Assistant integration. Only models and connections that foxess_modbus describes are covered; the module has no register guesses of its own.

```js
{
    module: 'MMM-FoxESS',
    position: 'top_right',
    config: {
        source: "modbus",
        host: "192.168.1.50",   // the adapter or the inverter
        inverterModel: "h1-g2",
        // port: 502, unitId: 247, protocol: "tcp", maxRead: 20
    }
}
```

`inverterModel` is required, the module does not guess it. "RS485 adapter" means the inverter RS485 port wired to one of the network adapters below:

| `inverterModel` | Models (as in foxess_modbus) | Connection | Not shown
|---------------- |----------------------------- |----------- |---------
| `h1` | H1, AC1, AIO-H1, AIO-AC1 (G1) | RS485 adapter | -
| `h1-lan` | H1, AC1, AIO-H1 (G1) | The inverter's own LAN port | Yield (not in the LAN register map)
| `h1-g2` | H1 G2, AC1 G2, P1 | RS485 adapter | -
| `kh` | KH series, firmware 1.33 or newer | RS485 adapter | -
| `h3` | H3, AC3, AIO-H3 | RS485 adapter | Inverter state (no register in the map)
| `h3-pro` | H3 Pro, P3 Pro, firmware 1.22 or newer | RS485 adapter | -
| `h3-smart` | H3 Smart (also `-M`), P3 Smart | RS485 adapter | -

Network adapters listed by foxess_modbus:

| Adapter | `protocol` | `maxRead`
|-------- |----------- |---------
| Direct LAN connection (`h1-lan`) | `tcp` | up to `100`
| Elfin EW11 | `tcp` | up to `100`
| USR-TCP232-304 | `rtu-over-tcp` | up to `100`
| USR-TCP232-410s | `tcp` | up to `100`
| Waveshare RS485 to ETH (B) | `tcp` | up to `100`
| Ebyte NA111 series | `tcp` | up to `100`
| USR-W610 | `tcp` | `8`
| Other network adapter | `tcp` or `rtu-over-tcp` | `8`

The defaults follow foxess_modbus: port `502`, unit (slave) id `247`, at most `20` registers per read (`maxRead`). Raise it for the adapters above that allow it, lower it to `8` for a USR-W610 or an unknown adapter. The module opens one connection per update and closes it straight after, so another tool can use the adapter between updates, but **do not point two programs at the same adapter at once** (for example this module and Home Assistant); use the `homeassistant` source instead.

Not covered (yet): direct serial / USB RS485 connections, UDP, KH firmware older than 1.33, H1-US, EVO, H3 Pro firmware older than 1.22.

### Home Assistant

The node helper reads entity states from Home Assistant's REST API (`GET /api/states/<entity_id>`). It only reads; it does not connect to MQTT or to the inverter.

```js
{
    module: 'MMM-FoxESS',
    position: 'top_right',
    config: {
        source: "homeassistant",
        haUrl: "http://homeassistant.local:8123",
        // The token is read from the HA_TOKEN environment variable,
        // or: haTokenFile: "/home/pi/.ha-token",
    }
}
```

**Token:** in Home Assistant open your profile -> **Security** -> **Long-lived access tokens** -> **Create token**. Treat it like the FoxESS API key (see [Keep the key secret](#keep-the-key-secret)): it is checked in the order environment variable `HA_TOKEN` (name configurable with `haTokenEnv`), file `haTokenFile`, then `haToken` in `config.js`. It is only used in the node helper, never sent to the front-end and never logged. A read-only Home Assistant user is enough.

**Entities:** the defaults are the entity ids that [foxess_modbus](https://github.com/nathanmarlor/foxess_modbus) creates:

| Value | Default entity
|------ |--------------
| Solar power | `sensor.pv_power_now`
| Load | `sensor.load_power`
| Grid (positive = feeding in) | `sensor.grid_ct`
| Battery (foxess_modbus: positive = discharging; the module flips it) | `sensor.invbatpower`
| Battery charge | `sensor.battery_soc`
| Inverter state | `sensor.inverter_state`
| Yield today | `sensor.solar_energy_today`
| Yield total | `sensor.solar_energy_total`

If foxess_modbus was set up with an entity prefix (for example `house`), set `haEntityPrefix: "house"` and the module reads `sensor.house_pv_power_now` and so on. Any entry can be replaced with `haEntities`; a list is summed, `null` turns the value off:

```js
haEntities: {
    loadPower: ["sensor.load_power_r", "sensor.load_power_s", "sensor.load_power_t"], // H3: per phase
    gridPower: "sensor.my_grid_meter",
    yieldTotal: null,
}
```

Keys: `pvPower`, `loadPower`, `gridPower`, `batteryPower`, `batterySoc`, `inverterState`, `yieldToday`, `yieldTotal`. Units are taken from the entity (`W`, `kW`, `MW`; `Wh`, `kWh`, `MWh`). Entities that are `unavailable` or `unknown` are shown as missing (`placeholder`), the other values stay. If your own entities use the opposite signs, set `haInvertBatteryPower` or `haInvertGridPower`.

## Getting an API key

1. Log in to [FoxESS Cloud](https://www.foxesscloud.com) with the account that owns the inverter.
2. Open your profile (top right), then **User Profile** -> **API Management**.
3. Generate an API key and copy it.
4. Optional: note the inverter serial number (Device -> Inverter). Without it, the module uses the first inverter of the account.

### Keep the key secret

The API key gives access to your FoxESS account. This module only uses it in `node_helper.js` (server side) to sign requests; it is never sent to the module's front-end, never put into the page and never written to the log.

MagicMirror² itself serves the whole `config.js` to the browser, so **do not put the key into `config.js` if your mirror is reachable by others**. Use one of these instead (checked in this order):

1. **Environment variable** `FOXESS_API_KEY` (name configurable with `apiKeyEnv`) in the environment that starts MagicMirror² (pm2, systemd, docker).
2. **A file** that only contains the key, given as `apiKeyFile`.
3. `apiKey` in `config.js` (simplest, but visible in the browser and at `/config`).

With MagicMirror² `hideConfigSecrets` the browser only receives `**SECRET_...**` placeholders, and this module's node helper gets its config from the browser side, so a `SECRET_` placeholder in `apiKey` is ignored. Use option 1 or 2 when you need the key hidden.

## Status

The current development status of this module is: **maintained**

This means: I'm open for feature requests, pull requests, bug reports, ...

## Screenshots

![MMM-FoxESS](screenshots/MMM-FoxESS-cabinet-2.png)

*Rendered with the test fixtures: daytime with the battery cabinet charging, night discharging, and the "API key invalid" state.*

## Using the module

To use this module, add the following configuration block to the modules array in the `config/config.js` file:

```js
var config = {
    modules: [
        {
            module: 'MMM-FoxESS',
            position: 'top_right',
            config: {
                // The API key is read from the FOXESS_API_KEY environment variable,
                // or: apiKeyFile: "/home/pi/.foxess-api-key",
                deviceSN: "60BH5000000000", // Optional, the first inverter of the account if empty
            }
        }
    ]
}
```

## Configuration options

Please refer to [MMM-FoxESS default configuration](MMM-FoxESS.js) to prevent syntax errors.

| Option           | Description
|----------------- |-----------
| `source`         | *Optional* Where the data comes from: `cloud`, `modbus` or `homeassistant`, see [Data sources](#data-sources) <br><br>**Type:** `string` <br>Default: `cloud`
| `apiKey`         | *Optional* (cloud) The FoxESS Cloud API key. Prefer `FOXESS_API_KEY` or `apiKeyFile`, see [Keep the key secret](#keep-the-key-secret) <br><br>**Type:** `string` <br>Default: `null`
| `apiKeyEnv`      | *Optional* (cloud) Name of the environment variable holding the API key <br><br>**Type:** `string` <br>Default: `FOXESS_API_KEY`
| `apiKeyFile`     | *Optional* (cloud) Path of a file that contains only the API key <br><br>**Type:** `string` <br>Default: `null`
| `deviceSN`       | *Optional* (cloud) Serial number of the inverter <br><br>**Type:** `string` <br>Default: `null` (the first inverter of the account)
| `baseUrl`        | *Optional* (cloud) FoxESS Cloud server <br><br>**Type:** `string` <br>Default: `https://www.foxesscloud.com`
| `updateInterval` | *Optional* How often the data is updated. Lower values are raised to the minimum of the source <br><br>**Type:** `int` (milliseconds) <br>Default: cloud `300000` (5 minutes, minimum 1 minute), modbus `30000` (minimum 5 seconds), homeassistant `30000` (minimum 10 seconds)
| `generationInterval` | *Optional* (cloud) How often the yield (today / total) is updated <br><br>**Type:** `int` (milliseconds) <br>Default: `900000` milliseconds (15 minutes)
| `host`           | *Required* (modbus) IP address or host name of the Modbus adapter or the inverter <br><br>**Type:** `string` <br>Default: `null`
| `port`           | *Optional* (modbus) TCP port <br><br>**Type:** `int` <br>Default: `502`
| `unitId`         | *Optional* (modbus) Modbus unit (slave) id of the inverter <br><br>**Type:** `int` <br>Default: `247`
| `protocol`       | *Optional* (modbus) `tcp` (Modbus TCP) or `rtu-over-tcp` (RTU frames over a TCP socket) <br><br>**Type:** `string` <br>Default: `tcp`
| `inverterModel`  | *Required* (modbus) Register map: `h1`, `h1-lan`, `h1-g2`, `kh`, `h3`, `h3-pro`, `h3-smart`, see [Modbus](#modbus) <br><br>**Type:** `string` <br>Default: `null`
| `maxRead`        | *Optional* (modbus) Most registers per read request (1 to 100) <br><br>**Type:** `int` <br>Default: `20`
| `requestTimeout` | *Optional* (modbus, homeassistant) Time to wait for an answer <br><br>**Type:** `int` (milliseconds) <br>Default: modbus `5000`, homeassistant `10000`
| `haUrl`          | *Required* (homeassistant) Base URL of Home Assistant <br><br>**Type:** `string` <br>Default: `null` (example: `http://homeassistant.local:8123`)
| `haToken`        | *Optional* (homeassistant) Long-lived access token. Prefer `HA_TOKEN` or `haTokenFile` <br><br>**Type:** `string` <br>Default: `null`
| `haTokenEnv`     | *Optional* (homeassistant) Name of the environment variable holding the token <br><br>**Type:** `string` <br>Default: `HA_TOKEN`
| `haTokenFile`    | *Optional* (homeassistant) Path of a file that contains only the token <br><br>**Type:** `string` <br>Default: `null`
| `haEntityPrefix` | *Optional* (homeassistant) The entity prefix set in foxess_modbus <br><br>**Type:** `string` <br>Default: `""`
| `haEntities`     | *Optional* (homeassistant) Replaces default entity ids; a list is summed, `null` turns a value off, see [Home Assistant](#home-assistant) <br><br>**Type:** `object` <br>Default: `{}`
| `haInvertBatteryPower` | *Optional* (homeassistant) Flip the sign of the battery entity <br><br>**Type:** `boolean` <br>Default: `false`
| `haInvertGridPower` | *Optional* (homeassistant) Flip the sign of the grid entity <br><br>**Type:** `boolean` <br>Default: `false`
| `showBatteryDisplay` | *Optional* Turns showing a battery display on and off <br><br>**Type:** `boolean` (on/off) <br>Default: `false` off
| `batteryStyle` | *Optional* How the battery display looks. `cabinet`: a drawn off-white battery cabinet like the FoxESS unit, with the charge % on its front and a level window that fills from the bottom, coloured by level, and an arrow plus side LED for charging (up) or discharging (down). Unknown charge shows an empty cabinet with `-`. Scales with `width`. `bar`: the earlier compact battery image <br><br>**Type:** `string` <br>Default: `cabinet`
| `batteryThresholds` | *Optional* Charge levels for the cabinet fill colour (with `colors` on): below `low` red, below `high` yellow, otherwise green. With `colors: false` the fill is grey <br><br>**Type:** `object` <br>Default: `{ low: 20, high: 60 }`
| `showData`       | *Optional* Which rows are shown: `table`, `iconsOnly`, `inverter`, `battery`, `powerMeter`, `load`, `yield` <br><br>**Type:** `object` <br>Default: all `true`
| `colors`         | *Optional* Turns colors on and off <br><br>**Type:** `boolean` (on/off) <br>Default: `true` on
| `width`          | *Optional* Width of the module <br><br>**Type:** `string` (CSS) <br>Default: `270px`
| `placeholder`    | *Optional* Text shown when a value is missing <br><br>**Type:** `string` <br>Default: `''`
| `wattConversionOptions` | *Optional* Configures if and how Watts should be converted to kW <br><br>**Type:** `object` <br>See configuration below
| `wattConversionOptions`.`enabled` | *Optional* Turns the feature on/off <br><br>**Type:** `boolean` (on/off)<br>Default: `true` (on)
| `wattConversionOptions`.`numDecimalDigits` | *Optional* To how many decimal digits should the converted value be shortened (keep this value low to prevent UI glitches) <br><br>**Type:** `int` <br>Default: `2` (example: 1.45 kW)
| `broadcastGridPower` | *Optional* Should grid power data be broadcasted to [MMM-EnergyMonitor](https://github.com/deg0nz/MMM-EnergyMonitor) <br><br>**Type:** `boolean` (on/off)<br>Default: `false` off
| `broadcastBatteryPower` | *Optional* Should battery power data be broadcasted to [MMM-EnergyMonitor](https://github.com/deg0nz/MMM-EnergyMonitor) <br><br>**Type:** `boolean` (on/off)<br>Default: `false` off
| `broadcastSolarPower` | *Optional* Should solar power data be broadcasted to [MMM-EnergyMonitor](https://github.com/deg0nz/MMM-EnergyMonitor) <br><br>**Type:** `boolean` (on/off)<br>Default: `false` off
| `debug`          | *Optional* Extra log lines (never the API key or the token) <br><br>**Type:** `boolean` <br>Default: `false`

Signs follow MMM-EnergyMonitor: battery power is positive when charging and negative when discharging; grid power is positive when feeding into the grid and negative when drawing from it.

## Rate limits

The Open API allows **1440 calls per inverter per day** and one call per second per endpoint. With the defaults the module makes about 384 calls a day (288 real-time + 96 yield), so the FoxESS app and other tools still have room. Do not set `updateInterval` much lower: FoxESS Cloud itself only refreshes the real-time data every few minutes.

When the API answers "too frequent" or cannot be reached, the module keeps the last values, shows the problem under the table and retries later with a growing delay (up to 1 hour).

## Troubleshooting

The module shows the problem in place of the data:

| Message | Meaning
|-------- |--------
| FoxESS API key missing | No key found in the environment variable, the key file or `apiKey`
| FoxESS API key invalid | FoxESS rejected the key; generate a new one in API Management
| FoxESS rate limit, retrying later | Too many calls today or too frequent calls; other tools may use the same key
| FoxESS Cloud unreachable | No network, a timeout or a FoxESS server error
| No inverter on this FoxESS account | The account has no device; check `deviceSN` and the account
| FoxESS API error | Any other error; set `debug: true` and check the MagicMirror² log
| FoxESS module configuration error | A required option is missing or wrong (`host` / `inverterModel` for modbus, `haUrl` for homeassistant); the log says which
| Inverter unreachable over Modbus | No TCP connection to `host`:`port`, or no answer within `requestTimeout`; check the address, `protocol` and `unitId`
| Modbus read error | The inverter answered with a Modbus error; usually a wrong `inverterModel` or a firmware the map does not cover
| Home Assistant token missing | No token in `HA_TOKEN`, the token file or `haToken`
| Home Assistant token invalid | Home Assistant answered 401 / 403; create a new long-lived token
| Home Assistant unreachable | No network, a timeout or a Home Assistant server error; check `haUrl`
| No FoxESS data in Home Assistant | None of the entities exists or has a value; check `haEntityPrefix` / `haEntities`

## Development

```bash
npm test
```

The tests use fixtures only (`test/fixtures`): Open API responses shaped after the official documentation, register snapshots for the Modbus families, and Home Assistant state answers. The Modbus tests run against a small fake Modbus TCP server on `127.0.0.1` (`test/helpers/fakeModbusServer.js`, Modbus TCP and RTU over TCP). No network, no real inverter, no real Home Assistant and no real key or token.

## Issues

If you find any problems, bugs or have questions, please open a [GitHub issue](https://github.com/pitylee/MMM-FoxESS/issues) in this repository.

## Disclaimer

All product and company names are trademarks™ or registered® trademarks of their respective holders. Use of them does not imply any affiliation with or endorsement by them.
