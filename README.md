# MMM-FoxESS

This is a module for the [MagicMirror²](https://github.com/MichMich/MagicMirror/).

This module shows live information about FoxESS inverters and Energy Storage Systems.

## About

The module has the following features:

* Show live data of FoxESS inverters and Energy Storage Systems (ESS): inverter state, solar (PV) power, load, grid import/export, battery charge and power
* Show today's and the total energy yield
* Send power data to [MMM-EnergyMonitor](https://github.com/deg0nz/MMM-EnergyMonitor) (see below)
* The data is fetched from the official [FoxESS Cloud Open API](https://www.foxesscloud.com/public/i18n/en/OpenApiDocument.html)

The look, the configuration and the translations follow [MMM-HuaweiSolar](https://github.com/pitylee/MMM-HuaweiSolar), so both modules can sit next to each other.

Data comes from these Open API endpoints:

| Endpoint | Used for | How often
|--------- |--------- |----------
| `POST /op/v0/device/list` | Finding the inverter serial number when `deviceSN` is not set | Once, at start
| `POST /op/v1/device/real/query` | `runningState`, `pvPower`, `generationPower`, `loadsPower`, `gridConsumptionPower`, `feedinPower`, `SoC`, `batChargePower`, `batDischargePower` | Every `updateInterval`
| `GET /op/v0/device/generation` | Today's, this month's and the cumulative yield (kWh) | Every `generationInterval`

*A word about local access:* FoxESS inverters can also be read locally over Modbus (RS485 or a Modbus TCP adapter), but the register maps differ per model and firmware and are not officially published as one stable document, so this module uses the cloud Open API only.

## Installing

No native code and no dependencies are needed (Node.js 18 or newer, which MagicMirror² already requires).

Clone this repo into your modules directory:

``` bash
cd modules
git clone https://github.com/pitylee/MMM-FoxESS.git
```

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

![MMM-FoxESS](screenshots/MMM-FoxESS.png)

*Rendered with the test fixtures (daytime with the battery display, night, and the "API key invalid" state).*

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
| `apiKey`         | *Optional* The FoxESS Cloud API key. Prefer `FOXESS_API_KEY` or `apiKeyFile`, see [Keep the key secret](#keep-the-key-secret) <br><br>**Type:** `string` <br>Default: `null`
| `apiKeyEnv`      | *Optional* Name of the environment variable holding the API key <br><br>**Type:** `string` <br>Default: `FOXESS_API_KEY`
| `apiKeyFile`     | *Optional* Path of a file that contains only the API key <br><br>**Type:** `string` <br>Default: `null`
| `deviceSN`       | *Optional* Serial number of the inverter <br><br>**Type:** `string` <br>Default: `null` (the first inverter of the account)
| `baseUrl`        | *Optional* FoxESS Cloud server <br><br>**Type:** `string` <br>Default: `https://www.foxesscloud.com`
| `updateInterval` | *Optional* How often the real-time data is updated. Values below 1 minute are raised to 1 minute <br><br>**Type:** `int` (milliseconds) <br>Default: `300000` milliseconds (5 minutes)
| `generationInterval` | *Optional* How often the yield (today / total) is updated <br><br>**Type:** `int` (milliseconds) <br>Default: `900000` milliseconds (15 minutes)
| `showBatteryDisplay` | *Optional* Turns showing a battery display on and off <br><br>**Type:** `boolean` (on/off) <br>Default: `false` off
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
| `debug`          | *Optional* Extra log lines (never the API key) <br><br>**Type:** `boolean` <br>Default: `false`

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

## Development

```bash
npm test
```

The tests use recorded response fixtures shaped after the official Open API documentation (`test/fixtures`), no network and no real key.

## Issues

If you find any problems, bugs or have questions, please open a [GitHub issue](https://github.com/pitylee/MMM-FoxESS/issues) in this repository.

## Disclaimer

All product and company names are trademarks™ or registered® trademarks of their respective holders. Use of them does not imply any affiliation with or endorsement by them.
