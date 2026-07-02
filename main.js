// Modbus TCP logger for a SOLARWATT Inverter vision three.
//
// The Inverter vision three is a rebadged FoxESS H3/H3 Pro. SOLARWATT does not
// publish its own Modbus register map, so the addresses below were taken from
// third-party reverse-engineering of the FoxESS H3/H3 Pro protocol. Tested live
// against the real device on 2026-07-01: pv_power_w/load_power_w/battery_power_w
// held up via internal energy-balance checks (PV minus load matched grid export
// to within ~2%) and pv3/battery readings matched the idle/unused state expected
// at the time (battery at 100% SoC, 0 W; unused 3rd MPPT string at 0 W). Still
// worth a quick cross-check against the SOLARWATT app's live numbers (run with
// --dump to see raw registers) since this wasn't verified against an official spec.
import ModbusRTU from "modbus-serial";
import mqtt from "mqtt";
import { appendFile } from "node:fs/promises";

function loadConfig() {
  const ip = process.env.INVERTER_IP;
  if (!ip) {
    console.error("INVERTER_IP environment variable is required (the inverter's LAN IP address)");
    process.exit(1);
  }
  const mqttUrl = process.env.MQTT_URL;
  const mqttTopic = process.env.MQTT_TOPIC;
  if (mqttUrl && !mqttTopic) {
    console.error("MQTT_TOPIC environment variable is required when MQTT_URL is set");
    process.exit(1);
  }
  if (!mqttUrl) {
    console.log("MQTT_URL not set; MQTT publishing is disabled.");
  }
  return {
    ip,
    port: Number(process.env.INVERTER_PORT ?? 502),
    unitId: Number(process.env.UNIT_ID ?? 247),
    pollIntervalMs: Number(process.env.POLL_INTERVAL_MS ?? 60000),
    outputPath: process.env.OUTPUT_PATH ?? "./inverter-log.jsonl",
    mqttUrl,
    mqttTopic,
  };
}

// Candidate holding register ranges (start address, register count) that cover
// all the fields we care about. Grouped into as few contiguous reads as possible.
const RANGE_BATTERY_SOC = { start: 37612, length: 1 };
const RANGE_GRID = { start: 38814, length: 2 };
const RANGE_LOAD_BATTERY_PV = { start: 39225, length: 60 }; // covers load, battery power, pv1-3
const RANGE_YIELD = { start: 39621, length: 4 };

const REQUEST_TIMEOUT_MS = 10000;

async function connect(config) {
  const client = new ModbusRTU();
  client.setTimeout(REQUEST_TIMEOUT_MS);
  await client.connectTCP(config.ip, { port: config.port });
  client.setID(config.unitId);
  return client;
}

// Combines two adjacent 16-bit registers into a 32-bit value.
// Confirmed against a live device on 2026-07-01: the LOWER address holds the
// HIGH word, the higher address holds the low word (e.g. pv3 read as 0/0 at
// 39283/39284 while pv1/pv2 gave plausible non-zero watt values with this
// order, and the PV-minus-load vs. grid-power energy balance matched to ~2%).
function combine32(registers, offset, signed) {
  const high = registers[offset];
  const low = registers[offset + 1];
  let raw = high * 0x10000 + low;
  if (signed && raw > 0x7fffffff) raw -= 0x100000000;
  return raw;
}

function toSigned16(raw) {
  return raw > 0x7fff ? raw - 0x10000 : raw;
}

async function dump(client) {
  const ranges = [
    ["battery_soc", RANGE_BATTERY_SOC],
    ["grid", RANGE_GRID],
    ["load_battery_pv", RANGE_LOAD_BATTERY_PV],
    ["yield", RANGE_YIELD],
  ];
  for (const [label, range] of ranges) {
    const result = await client.readHoldingRegisters(range.start, range.length);
    console.log(`\n[${label}] registers ${range.start}..${range.start + range.length - 1}`);
    result.data.forEach((value, idx) => {
      console.log(`  ${range.start + idx}: ${value}`);
    });
  }
}

async function pollOnce(client) {
  const soc = await client.readHoldingRegisters(RANGE_BATTERY_SOC.start, RANGE_BATTERY_SOC.length);
  const grid = await client.readHoldingRegisters(RANGE_GRID.start, RANGE_GRID.length);
  const main = await client.readHoldingRegisters(RANGE_LOAD_BATTERY_PV.start, RANGE_LOAD_BATTERY_PV.length);
  const yields = await client.readHoldingRegisters(RANGE_YIELD.start, RANGE_YIELD.length);

  const m = main.data;
  const base = RANGE_LOAD_BATTERY_PV.start;
  const loadPower = combine32(m, 39225 - base, true);
  const batteryPower = combine32(m, 39237 - base, true);
  const pv1 = combine32(m, 39279 - base, true);
  const pv2 = combine32(m, 39281 - base, true);
  const pv3 = combine32(m, 39283 - base, true);

  // Per-bank battery breakdown. Documented in nathanmarlor/foxess_modbus's
  // entity_descriptions.py (_invbatvolt/_invbatcurrent/_invbatpower, tagged
  // for the VSN_ONE/EVO models this hardware reports as) as "Inverter
  // Battery 1/2" voltage/current/power - see README Sources. Bank 2 reads
  // 0 on this single-battery system. The source flags a known firmware-
  // dependent word-order bug for bank 2 power specifically (foxess_modbus
  // discussions #516, #685); not verified here since it's always 0.
  const battery1Voltage = toSigned16(m[39227 - base]) / 10;
  const battery1Current = combine32(m, 39228 - base, true) / 1000;
  const battery1Power = combine32(m, 39230 - base, true);
  const battery2Voltage = toSigned16(m[39232 - base]) / 10;
  const battery2Current = combine32(m, 39233 - base, true) / 1000;
  const battery2Power = combine32(m, 39235 - base, true);

  // Registers 39239-39274: per-phase (R/S/T) voltage, current,
  // active/reactive/apparent power, and frequency. Confirmed live against a
  // real device on 2026-07-01: values matched expected magnitudes (~230V,
  // ~50Hz) and passed physics sanity checks (V*I ≈ active power, per-phase
  // sum ≈ total, sqrt(active²+reactive²) ≈ apparent). Frequency is
  // collapsed to one field since all three phases ride the same AC cycle
  // and differ only by measurement noise.
  //
  // Of these, only the active/reactive/apparent power registers
  // (39248-39271, excluding the four total_* pairs) turned out to be
  // documented - nathanmarlor/foxess_modbus's entity_descriptions.py labels
  // them "Inverter Power" (same AC-side registers, not literally "grid
  // power"). The voltage/current registers (39239-39247), the total_*
  // pairs, and the frequency registers (39272-39274) still aren't in any
  // source we found (see README Sources).
  const voltageR = m[39239 - base] / 10;
  const voltageS = m[39240 - base] / 10;
  const voltageT = m[39241 - base] / 10;
  const currentR = combine32(m, 39242 - base, false) / 1000;
  const currentS = combine32(m, 39244 - base, false) / 1000;
  const currentT = combine32(m, 39246 - base, false) / 1000;
  const activePowerR = combine32(m, 39248 - base, true);
  const activePowerS = combine32(m, 39250 - base, true);
  const activePowerT = combine32(m, 39252 - base, true);
  const activePowerTotal = combine32(m, 39254 - base, true);
  const reactivePowerR = combine32(m, 39256 - base, true);
  const reactivePowerS = combine32(m, 39258 - base, true);
  const reactivePowerT = combine32(m, 39260 - base, true);
  const reactivePowerTotal = combine32(m, 39262 - base, true);
  const apparentPowerR = combine32(m, 39264 - base, true);
  const apparentPowerS = combine32(m, 39266 - base, true);
  const apparentPowerT = combine32(m, 39268 - base, true);
  const apparentPowerTotal = combine32(m, 39270 - base, true);
  const frequencyHz = (m[39272 - base] + m[39273 - base] + m[39274 - base]) / 3 / 100;

  // Registers 39275-39278 are the only ones in this block still fully
  // unidentified (39275-39277 always read 0, 39278 always reads 60000 -
  // looks like a static config/nameplate value, not live telemetry; not in
  // any source we found). Keep the raw value of every register in the
  // block anyway, keyed by address, including the ones decoded above, for
  // cross-checking - patterns can be spotted over time and turned into
  // named fields later.
  const unverified = {};
  m.forEach((value, i) => {
    unverified[base + i] = value;
  });

  return {
    pv_power_w: pv1 + pv2 + pv3,
    battery_soc_pct: soc.data[0],
    battery_power_w: batteryPower,
    battery_voltage_1_v: battery1Voltage,
    battery_current_1_a: battery1Current,
    battery_power_1_w: battery1Power,
    battery_voltage_2_v: battery2Voltage,
    battery_current_2_a: battery2Current,
    battery_power_2_w: battery2Power,
    grid_power_w: combine32(grid.data, 0, true) / 10,
    load_power_w: loadPower,
    grid_voltage_r_v: voltageR,
    grid_voltage_s_v: voltageS,
    grid_voltage_t_v: voltageT,
    grid_current_r_a: currentR,
    grid_current_s_a: currentS,
    grid_current_t_a: currentT,
    grid_active_power_r_w: activePowerR,
    grid_active_power_s_w: activePowerS,
    grid_active_power_t_w: activePowerT,
    total_grid_active_power_w: activePowerTotal,
    grid_reactive_power_r_var: reactivePowerR,
    grid_reactive_power_s_var: reactivePowerS,
    grid_reactive_power_t_var: reactivePowerT,
    total_grid_reactive_power_var: reactivePowerTotal,
    grid_apparent_power_r_va: apparentPowerR,
    grid_apparent_power_s_va: apparentPowerS,
    grid_apparent_power_t_va: apparentPowerT,
    total_grid_apparent_power_va: apparentPowerTotal,
    grid_frequency_hz: frequencyHz,
    total_yield_kwh: combine32(yields.data, 0, false) / 100,
    today_yield_kwh: combine32(yields.data, 2, false) / 100,
    unverified,
  };
}

// One JSON document per line, with a fixed key order (set by `record`'s
// construction in runLoop) so identical fields land in the same byte
// position on every line for better gzip/log-shipper compression.
async function appendReading(outputPath, record) {
  await appendFile(outputPath, JSON.stringify(record) + "\n");
}

async function runLoop(config) {
  let client;
  while (!client) {
    try {
      client = await connect(config);
    } catch (err) {
      console.error(`Connect failed: ${err instanceof Error ? err.message : err}. Retrying in ${config.pollIntervalMs}ms...`);
      await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
    }
  }
  console.log(`Connected to ${config.ip}:${config.port} (unit ${config.unitId}). Logging to ${config.outputPath} every ${config.pollIntervalMs}ms.`);

  let mqttClient = null;
  if (config.mqttUrl) {
    mqttClient = mqtt.connect(config.mqttUrl);
    mqttClient.on("error", (err) => console.error(`MQTT error: ${err.message}`));
    mqttClient.on("connect", () => console.log(`Connected to MQTT broker ${config.mqttUrl}, publishing to ${config.mqttTopic}.`));
  }

  let stopped = false;
  let sleepTimer = null;
  const stop = () => {
    stopped = true;
    if (sleepTimer) clearTimeout(sleepTimer);
    mqttClient?.end();
    client.close(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopped) {
    try {
      const reading = await pollOnce(client);
      const record = { timestamp: new Date().toISOString(), ...reading };
      await appendReading(config.outputPath, record);
      if (mqttClient) {
        const { unverified, ...publishable } = record;
        mqttClient.publish(config.mqttTopic, JSON.stringify(publishable));
      }
      console.log(`[${record.timestamp}] pv=${reading.pv_power_w}W soc=${reading.battery_soc_pct}% batt=${reading.battery_power_w}W grid=${reading.grid_power_w}W load=${reading.load_power_w}W`);
    } catch (err) {
      console.error(`Poll failed: ${err instanceof Error ? err.message : err}. Reconnecting...`);
      try {
        client.close(() => {});
      } catch {
        // ignore close errors, we're reconnecting anyway
      }
      try {
        client = await connect(config);
      } catch (reconnectErr) {
        console.error(`Reconnect failed: ${reconnectErr instanceof Error ? reconnectErr.message : reconnectErr}`);
      }
    }
    if (!stopped) {
      await new Promise((resolve) => {
        sleepTimer = setTimeout(resolve, config.pollIntervalMs);
      });
    }
  }
}

async function main() {
  const config = loadConfig();
  const isDump = process.argv.includes("--dump");

  if (isDump) {
    const client = await connect(config);
    await dump(client);
    client.close(() => {});
    return;
  }

  await runLoop(config);
}

await main();
