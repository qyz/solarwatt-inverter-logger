# solarwatt-inverter-logger

> **Disclaimer**
>
> This code is being placed in the public domain without any restriction.
> More than 90% of the code is AI-generated anyway.
>
> This is a proof of concept only. It comes with no guarantees of any kind
> and no support of any kind. Every use of this code is solely at your own
> risk and responsibility.
>
> This project interacts with electrical appliances (inverters, batteries,
> mains-connected equipment) over Modbus. Messing with electrical
> appliances may damage devices, interrupt your power supply, or void
> warranties. Proceed at your own risk.

Polls a SOLARWATT Inverter vision three over Modbus TCP, logs readings as
JSON Lines to a file, and publishes each reading as JSON to an MQTT topic.

Tracked values: PV power, battery SoC/power, grid power, house load power,
and total/today energy yield.

## Hardware compatibility

SOLARWATT does not publish a Modbus register map for the Inverter vision
line. The Inverter vision three is a rebadged **FoxESS H3 / H3 Pro**, and it
exposes Modbus TCP natively over its Ethernet/LAN port (no RS485 adapter
needed). The register addresses, word order, and scale factors used in
`main.js` come from third-party reverse-engineering (see **Sources** below)
and were empirically confirmed against a live device on 2026-07-01 via
internal energy-balance checks (PV power minus load power matched the
decoded grid export power to within ~2%). They are not from an official
spec, so if you're on different firmware, cross-check with `--dump` (see
below) before trusting the output.

## Requirements

- Node.js (or Docker)
- The inverter's LAN IP address, with Modbus TCP reachable (port 502 by
  default; some FoxESS-based inverters need this enabled in an
  installer-level settings menu)
- An MQTT broker to publish readings to

## Configuration

All configuration is via environment variables:

| Variable | Required | Default | Description |
|---|---|---|---|
| `INVERTER_IP` | yes | — | LAN IP address of the inverter |
| `INVERTER_PORT` | no | `502` | Modbus TCP port |
| `UNIT_ID` | no | `247` | Modbus unit/slave ID (247 is the common FoxESS default) |
| `POLL_INTERVAL_MS` | no | `60000` | Time between polls, in milliseconds |
| `OUTPUT_PATH` | no | `./inverter-log.jsonl` | Path to the JSON Lines log file |
| `MQTT_URL` | no | — | MQTT broker URL, e.g. `mqtt://broker.local:1883`. If unset, MQTT publishing is disabled and readings are only written to `OUTPUT_PATH`. |
| `MQTT_TOPIC` | required if `MQTT_URL` is set | — | MQTT topic that JSON readings are published to |

## Usage

```
npm install
INVERTER_IP=<ip> MQTT_URL=<url> MQTT_TOPIC=<topic> npm start
```

Raw register dump mode (prints raw register values for cross-checking
against the SOLARWATT app, without decoding or publishing anything):

```
INVERTER_IP=<ip> MQTT_URL=<url> MQTT_TOPIC=<topic> npm run dump
```

### Docker

```
docker compose up --build
```

Configure via a `.env` file or exported shell variables (see the table
above); `docker-compose.yml` documents each one inline. The output file is
written to `./data/inverter-log.jsonl` on the host via a volume mount.

## Output

Each poll appends one JSON document per line (JSON Lines) to `OUTPUT_PATH`,
with a fixed key order so identical fields land in the same byte position
on every line (better gzip/log-shipper compression):

```
{"timestamp":"...","pv_power_w":...,"battery_soc_pct":...,"battery_power_w":...,"battery_voltage_1_v":...,"battery_current_1_a":...,"battery_power_1_w":...,"battery_voltage_2_v":...,"battery_current_2_a":...,"battery_power_2_w":...,"grid_power_w":...,"load_power_w":...,"grid_voltage_r_v":...,"grid_voltage_s_v":...,"grid_voltage_t_v":...,"grid_current_r_a":...,"grid_current_s_a":...,"grid_current_t_a":...,"grid_active_power_r_w":...,"grid_active_power_s_w":...,"grid_active_power_t_w":...,"total_grid_active_power_w":...,"grid_reactive_power_r_var":...,"grid_reactive_power_s_var":...,"grid_reactive_power_t_var":...,"total_grid_reactive_power_var":...,"grid_apparent_power_r_va":...,"grid_apparent_power_s_va":...,"grid_apparent_power_t_va":...,"total_grid_apparent_power_va":...,"grid_frequency_hz":...,"total_yield_kwh":...,"today_yield_kwh":...,"unverified":{...}}
```

The same object, minus `unverified`, is also published to `MQTT_TOPIC`:

| Field | Unit | Description |
|---|---|---|
| `timestamp` | ISO 8601 | Time the poll completed |
| `pv_power_w` | W | Total PV power (sum of PV1-3 strings) |
| `battery_soc_pct` | % | Battery state of charge |
| `battery_power_w` | W | Battery power (positive = charging, negative = discharging) |
| `battery_voltage_1_v` / `battery_voltage_2_v` | V | Per-bank battery voltage (bank 2 is `0` on this single-battery system) |
| `battery_current_1_a` / `battery_current_2_a` | A | Per-bank battery current |
| `battery_power_1_w` / `battery_power_2_w` | W | Per-bank battery power |
| `grid_power_w` | W | Grid power from the dedicated grid register (sign convention unconfirmed) |
| `load_power_w` | W | Load power (magnitude is much smaller than whole-house consumption; likely a specific circuit/port, not total house load) |
| `grid_voltage_r_v` / `_s_v` / `_t_v` | V | Grid-side voltage, phases R/S/T |
| `grid_current_r_a` / `_s_a` / `_t_a` | A | Grid-side current, phases R/S/T |
| `grid_active_power_r_w` / `_s_w` / `_t_w` | W | Grid-side active power, phases R/S/T |
| `total_grid_active_power_w` | W | Grid-side active power, sum of all phases (independently measured from `grid_power_w`; may not agree exactly) |
| `grid_reactive_power_r_var` / `_s_var` / `_t_var` | var | Grid-side reactive power, phases R/S/T |
| `total_grid_reactive_power_var` | var | Grid-side reactive power, sum of all phases |
| `grid_apparent_power_r_va` / `_s_va` / `_t_va` | VA | Grid-side apparent power, phases R/S/T |
| `total_grid_apparent_power_va` | VA | Grid-side apparent power, sum of all phases |
| `grid_frequency_hz` | Hz | Grid frequency (averaged across phases R/S/T) |
| `total_yield_kwh` | kWh | Lifetime energy yield |
| `today_yield_kwh` | kWh | Energy yield today |

The `battery_voltage_1/2_v`, `battery_current_1/2_a`, and `battery_power_1/2_w`
fields (registers 39227-39236) *are* documented — `entity_descriptions.py`
(see **Sources**) labels them "Inverter Battery 1/2" voltage/current/power,
tagged for the `VSN_ONE`/`EVO` model constants this hardware reports as.
Bank 2 reads `0` across the board, consistent with this being a
single-battery system. The source separately flags a known firmware-
dependent word-order bug for the bank 2 *power* register specifically
(`foxess_modbus` discussions #516 and #685); not verified here since it's
always `0` on this device.

The `grid_*` per-phase (R/S/T) voltage/current fields (registers
39239-39247) and the frequency fields (39272-39274) aren't in any of the
sources below — they were identified on 2026-07-01 by live-testing against
a real device: values matched expected magnitudes (~230V, ~50Hz) and passed
physics sanity checks (voltage × current ≈ active power, per-phase sum ≈
total, `sqrt(active² + reactive²)` ≈ apparent). Frequency is collapsed to a
single field since all three phases ride the same AC cycle. The
active/reactive/apparent power fields in between (39248-39271, excluding
the four `total_*` pairs) turned out to *be* documented after all —
`entity_descriptions.py` labels them "Inverter Power" (same AC-side
registers as here, just not literally called "grid power"). The `total_*`
pairs themselves are still unconfirmed by any source. Note
`total_grid_active_power_w` and `grid_power_w` are two independently-
measured readings of roughly the same quantity (different registers) and
may not always agree exactly.

`unverified` holds the raw value of every register in the `load_battery_pv`
block (see `RANGE_LOAD_BATTERY_PV` in `main.js`), keyed by register address —
including the ones already decoded above, for cross-checking. Only a
handful of registers (39275-39278) are still fully unidentified:
39275-39277 always read `0` and 39278 always reads `60000` regardless of
load, so it's likely a static nameplate/config value rather than a live
measurement. Keeping the raw values around lets patterns be spotted over
time from real logged data and turned into named, scaled fields later. It's
file-only for now — kept out of the (much more size-sensitive) MQTT payload
until specific fields are worth promoting.

## Possible write/control settings (not implemented)

This project only reads from the inverter. Research into the same
`foxess_modbus` source (see **Sources**) turned up settings that could
plausibly be *written* on the underlying H3 Pro/H3 Smart platform, in case
this is extended later — none of this has been tested against the real
device, and register numbers below come from lossy AI summarization of the
source rather than a verbatim read, so verify against the actual source
before writing anything to production hardware:

- **Work mode** — holding register `49203` (H3_PRO_SET / H3_SMART / EVO).
  `1` = Self Use, `2` = Feed-in First, `3` = Back-up, `4` = Peak Shaving.
- **Min SoC (on-grid)** — holding `41001`, 0-100%. Floor the battery won't
  discharge below in Self Use mode.
- **Max charge current** — holding `41002`, 0-200A.
- **Max discharge current** — holding `41003`, 0-200A.
- **Export power limit** — holding `41004`, 0-30kW (0.001 scale).
- **Force charge / force discharge** — not a simple register write. A
  separate "remote control" mechanism: `remote_enable` (~`44000`) activates
  it, `timeout_set` (~`44001`) sets a watchdog timeout, and a signed
  `active_power` setpoint register drives charge (positive) or discharge
  (negative). The timeout means the setpoint must be re-written periodically
  or control reverts — clearly designed for an external dynamic-tariff/smart-
  charging controller, which is presumably why the simon42 community thread
  (see **Sources**) needed a Modbus proxy to run such a controller alongside
  SOLARWATT Manager without the two fighting over the same state.
- **Charging the battery from the grid**: there's no dedicated "charge from
  grid" flag for this hardware (see the scheduled-charge-period gap below),
  but the Force Charge remote-control override above should achieve it —
  writing a positive `active_power` setpoint should make the battery charge
  and pull the shortfall from the grid if PV output isn't enough to cover
  it. Not yet tested against the real device.
- **Not available**: scheduled time-window charge periods (start/end time +
  "charge from grid" flag — the classic TOU battery scheduling feature) are
  only implemented in `foxess_modbus` for H1/KH/EVO models; no H3-family
  model tag appears in that code at all. Either FoxESS doesn't expose
  scheduled charge windows over Modbus for H3 Pro, or nobody's reverse-
  engineered it yet — the real-time "remote control" override above appears
  to be the only Modbus-exposed lever for automated charging strategy on
  this hardware.
- **Not available**: a maximum-SoC charge cap/cutoff (to enhance battery
  longevity by not charging to 100%) also isn't exposed — checked the full
  `foxess_modbus` charge-period register block (start time, end time,
  "charge from grid" flag only) and found no such field for *any* model,
  not just H3. The closest lever is **Max charge current** (`41002`)
  above, which limits charge *rate*/C-rate but not charge *level* — it
  won't stop the battery from eventually reaching 100% SoC. A SoC ceiling
  would have to be built in software: poll `battery_soc_pct` and use the
  Force Charge override above to zero the setpoint once a target SoC is
  hit.

Also worth remembering: writing settings is a different risk class than the
read-only polling this script does, and only one Modbus TCP client may be
tolerated at a time on some of these setups (see **Hardware compatibility**
above) — SOLARWATT Manager or another controller may already be issuing its
own commands.

## Sources used for reverse-engineering the register map

- [Solarwatt Vision steuern via Modbus](https://community.simon42.com/t/solarwatt-vision-steuern-via-modbus/67335) — community thread confirming the Inverter vision/Battery vision are rebadged FoxESS devices, reachable via Modbus TCP directly (IP/port 502/unit ID 247 example), referencing the FoxESS H3 Pro Modbus protocol spec.
- [thokaro/solarwatt-manager-homeassistant](https://github.com/thokaro/solarwatt-manager-homeassistant) — Home Assistant integration for the SOLARWATT Manager; points Vision-battery users needing Modbus write/control to the FoxESS integration below.
- [nathanmarlor/foxess_modbus](https://github.com/nathanmarlor/foxess_modbus) — Home Assistant integration for FoxESS H-series inverters over Modbus TCP; source of the candidate register addresses for PV power, battery SoC/power, grid power, load power, and yield.
- [entity_descriptions.py](https://raw.githubusercontent.com/nathanmarlor/foxess_modbus/master/custom_components/foxess_modbus/entities/entity_descriptions.py) — the specific file in the above repo containing the H3/H3 Pro register address constants used as a starting point here.
- [WiIIiam278/foxess_modbus (feat/ivo-and-ivt branch)](https://github.com/WiIIiam278/foxess_modbus/tree/feat/ivo-and-ivt) — a fork adding explicit support for "IVO"/"IVT" (SOLARWATT Inverter vision one/three), corroborating that this hardware is Modbus-compatible with the FoxESS H3 register map.
- [modbus_work_mode_select.py](https://raw.githubusercontent.com/nathanmarlor/foxess_modbus/master/custom_components/foxess_modbus/entities/modbus_work_mode_select.py) and [modbus_charge_period_config.py](https://raw.githubusercontent.com/nathanmarlor/foxess_modbus/master/custom_components/foxess_modbus/entities/modbus_charge_period_config.py) — source for the work-mode and time-window charge-period write mechanisms described in **Possible write/control settings** above.
- [charge_period_descriptions.py](https://raw.githubusercontent.com/nathanmarlor/foxess_modbus/master/custom_components/foxess_modbus/entities/charge_period_descriptions.py) — per-model register map for scheduled charge periods; confirms no H3-family model tag is present.
- [remote_control_description.py](https://raw.githubusercontent.com/nathanmarlor/foxess_modbus/master/custom_components/foxess_modbus/entities/remote_control_description.py) — source for the real-time remote-control force-charge/force-discharge mechanism.
- [foxess_modbus discussion #516](https://github.com/nathanmarlor/foxess_modbus/discussions/516#discussioncomment-9569558) and [#685](https://github.com/nathanmarlor/foxess_modbus/discussions/685#discussioncomment-10811413) — flags a firmware-dependent word-order bug specific to the battery-2 power register (39235-39236), referenced as a comment in `entity_descriptions.py`.

Word order (which register of a pair holds the high/low word) and the
`/10` and `/100` scale factors for grid power and yield were not found in
any of the above sources and were determined empirically by comparing raw
`--dump` output against expected values on 2026-07-01, not by a documented
spec.
