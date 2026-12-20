"use strict";

// Doimus Alarmo — a local alarm panel built from devices the hub already has.
// Clean-room implementation: no hardware, no cloud, no upstream code.
// Contact and motion sensors feed a small state machine; an optional switch
// can be commanded as a siren. One virtual device publishes the panel state.

const STATUS_ID = "doimus-alarmo-panel";
const MODES = ["away", "home", "night"];
const SENSOR_KEYS = ["contact", "motion"];
const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCKOUT_MS = 30_000;

const PANEL_UI = {
  sections: [
    {
      title: "Alarm panel",
      rows: [
        { type: "toggle", key: "on", label: "Armed" },
        {
          type: "segment", key: "selected_mode", label: "Arm mode",
          options: MODES.map((mode) => ({ value: mode, label: mode[0].toUpperCase() + mode.slice(1) })),
        },
        { type: "password", key: "pin", label: "Disarm code" },
        { type: "value", key: "arm_mode", label: "Active mode" },
        { type: "value", key: "phase", label: "Phase" },
        { type: "value", key: "triggered_by", label: "Sensor" },
      ],
    },
  ],
};

let state = null;

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Alarmo] ${message}`);
  }
}

function list(value) {
  return String(value == null ? "" : value)
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function num(value, fallback) {
  const n = Number(value);
  return value === "" || value == null || !Number.isFinite(n) ? fallback : n;
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const exitMs = Math.max(0, num(cfg.exit_delay_seconds, 30)) * 1000;
  const entryMs = Math.max(0, num(cfg.entry_delay_seconds, 30)) * 1000;
  const types = list(cfg.sensor_types).filter((key) => SENSOR_KEYS.includes(key));
  const mode = String(cfg.default_mode || "away").toLowerCase();
  return {
    pin: String(cfg.pin == null ? "" : cfg.pin),
    defaultMode: MODES.includes(mode) ? mode : "away",
    sensorIds: list(cfg.sensor_ids),
    sensorTypes: types.length ? types : SENSOR_KEYS.slice(),
    rooms: list(cfg.rooms),
    sirenId: String(cfg.siren_device_id || "").trim(),
    exitMs,
    entryMs,
  };
}

// ── Mirror ───────────────────────────────────────────────────────────────────

// Snapshot devices use `id`; live events use `deviceId`.
function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id) return;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], values: {} };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (device.room !== undefined) entry.room = String(device.room);
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    entry.values = { ...entry.values, ...device.state };
  }
}

function selectedSensors(current) {
  const cfg = current.cfg;
  return [...current.mirror.values()].filter(
    (entry) =>
      entry.type === "sensor" &&
      cfg.sensorTypes.some((key) => entry.capabilities.includes(key)) &&
      (!cfg.sensorIds.length || cfg.sensorIds.includes(entry.id)) &&
      (!cfg.rooms.length || cfg.rooms.includes(String(entry.room || "").toLowerCase())),
  );
}

// Hub state values arrive as booleans from most plugins, but a few publish
// 1 / "true" for the same fact; a sensor the alarm silently ignores is worse
// than a lenient match.
function isActive(value) {
  return value === true || value === 1 || value === "true" || value === "on";
}

function activeKey(current, entry) {
  return current.cfg.sensorTypes.find((key) => isActive(entry.values[key])) || null;
}

// ── Publishing ───────────────────────────────────────────────────────────────

function subtitleFor(current, sensorCount) {
  const suffix = `${sensorCount} sensor${sensorCount === 1 ? "" : "s"}`;
  switch (current.phase) {
    case "arming": return `Arming ${current.armMode} — ${suffix}`;
    case "armed": return `Armed ${current.armMode} — ${suffix}`;
    case "pending": return `Entry delay — ${suffix}`;
    case "triggered": return `Triggered — ${current.triggeredBy || "sensor"}`;
    default: return `Disarmed — ${suffix}`;
  }
}

function publish(current) {
  if (current.stopped) return;
  const patch = {
    on: current.phase !== "disarmed",
    selected_mode: current.selectedMode,
    arm_mode: current.armMode,
    phase: current.phase,
    alarm: current.phase === "triggered",
    triggered_by: current.triggeredBy,
    sensors: selectedSensors(current).length,
  };
  current.api.updateDeviceState(STATUS_ID, patch);

  // metadata.subtitle is metadata, not state: re-register only on change.
  const subtitle = subtitleFor(current, patch.sensors);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice({
      id: STATUS_ID,
      name: "Alarm Panel",
      type: "alarm_panel",
      capabilities: ["on", "selected_mode", "alarm"],
      state: patch,
      metadata: { virtual: true, kind: "intelligence", icon: "lock", subtitle, ui: PANEL_UI },
    });
  }
}

// ── State machine ────────────────────────────────────────────────────────────

function clearTimers(current) {
  if (current.exitTimer) clearTimeout(current.exitTimer);
  if (current.entryTimer) clearTimeout(current.entryTimer);
  current.exitTimer = null;
  current.entryTimer = null;
}

function arm(current, mode, pin) {
  if (!current || current.stopped) return false;
  if (!MODES.includes(mode)) {
    log("warn", "Unknown arm mode");
    publish(current);
    return false;
  }
  // A plain switch cannot carry a PIN. Never let it cancel an entry delay or
  // silently re-arm after a trigger — that would defeat the disarm code.
  if ((current.phase === "pending" || current.phase === "triggered") && !pinMatches(current, pin)) {
    log("warn", "Disarm code required before arming again");
    publish(current);
    return false;
  }
  if (!current.cfg.pin) {
    log("error", "Set a disarm code in the plugin config before arming");
    // The hub already wrote `on: true` when the command arrived: republish so
    // the switch does not claim armed while the panel is disarmed.
    publish(current);
    return false;
  }
  clearTimers(current);
  if (current.sirenOn) commandSiren(current, false);
  current.armMode = mode;
  current.phase = "arming";
  current.triggeredBy = "";
  current.bypassed.clear();

  // A sensor already open at arm time is bypassed until it closes again.
  for (const entry of selectedSensors(current)) {
    if (activeKey(current, entry)) current.bypassed.add(entry.id);
  }

  publish(current);
  log("info", `Arming ${mode}; exit delay ${current.cfg.exitMs / 1000}s`);
  if (current.cfg.exitMs <= 0) {
    finishArming(current);
  } else {
    current.exitTimer = setTimeout(() => finishArming(current), current.cfg.exitMs);
    current.exitTimer.unref();
  }
  return true;
}

function finishArming(current) {
  if (current.stopped || current.phase !== "arming") return;
  current.exitTimer = null;
  // A sensor that opened during the exit delay is as "already open at arm
  // time" as one that was open when arming started: bypass it, or it would
  // trigger on the next event the moment the panel arms.
  for (const entry of selectedSensors(current)) {
    if (activeKey(current, entry)) current.bypassed.add(entry.id);
  }
  current.phase = "armed";
  publish(current);
  log("info", `Armed ${current.armMode}`);
}

function trigger(current, entry, key) {
  clearTimers(current);
  current.phase = "pending";
  current.triggeredBy = entry.name || entry.id;
  publish(current);
  log("info", `${entry.name || entry.id} reports ${key}; entry delay started`);
  const ms = current.cfg.entryMs;
  if (ms <= 0) {
    fire(current);
  } else {
    current.entryTimer = setTimeout(() => fire(current), ms);
    current.entryTimer.unref();
  }
}

function fire(current) {
  if (current.stopped || current.phase !== "pending") return;
  current.entryTimer = null;
  current.phase = "triggered";
  commandSiren(current, true);
  publish(current);
  log("info", "Alarm triggered");
}

function disarm(current) {
  if (!current || current.stopped) return;
  clearTimers(current);
  if (current.sirenOn) commandSiren(current, false);
  current.phase = "disarmed";
  current.armMode = "none";
  current.triggeredBy = "";
  current.bypassed.clear();
  publish(current);
  log("info", "Alarm disarmed");
}

function commandSiren(current, on) {
  const target = current.cfg.sirenId;
  if (!target) return;
  const entry = current.mirror.get(target);
  if (!entry) {
    log("warn", "Configured siren is not in the device mirror yet");
    return;
  }
  // Capabilities are the write allowlist: never command an undeclared key.
  if (!entry.capabilities.includes("on")) {
    log("warn", "Configured siren does not declare the on capability");
    return;
  }
  if (current.sirenOn === on) return;
  current.api.setDeviceValue(target, "on", on);
  current.sirenOn = on;
}

function evaluateSensors(current) {
  if (!current || current.stopped || current.phase !== "armed") return;
  for (const entry of selectedSensors(current)) {
    const key = activeKey(current, entry);
    if (!key) {
      current.bypassed.delete(entry.id);
      continue;
    }
    if (current.bypassed.has(entry.id)) continue;
    trigger(current, entry, key);
    return;
  }
}

// A short numeric code is the only thing between an intruder and the siren,
// so a wrong guess costs: after MAX_PIN_ATTEMPTS the code is refused for
// PIN_LOCKOUT_MS. A right code clears the streak.
function pinMatches(current, supplied) {
  if (!current.cfg.pin || typeof supplied !== "string") return false;
  if (current.lockedUntil > Date.now()) return false;
  if (supplied === current.cfg.pin) {
    current.failedPins = 0;
    return true;
  }
  current.failedPins += 1;
  if (current.failedPins >= MAX_PIN_ATTEMPTS) {
    current.failedPins = 0;
    current.lockedUntil = Date.now() + PIN_LOCKOUT_MS;
    log("warn", `Too many wrong codes; locked for ${PIN_LOCKOUT_MS / 1000}s`);
  }
  return false;
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  stop();
  const cfg = readConfig(config || (api.getConfig && api.getConfig()));
  state = {
    api,
    cfg,
    selectedMode: cfg.defaultMode,
    mirror: new Map(),
    phase: "disarmed",
    armMode: "none",
    triggeredBy: "",
    bypassed: new Set(),
    sirenOn: false,
    failedPins: 0,
    lockedUntil: 0,
    subtitle: "",
    exitTimer: null,
    entryTimer: null,
    disposers: [],
    stopped: false,
  };

  publish(state);

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || id !== STATUS_ID) return;
      if (key === "selected_mode") {
        const mode = String(value == null ? "" : value).toLowerCase();
        if (current.phase !== "disarmed") {
          log("warn", "Arm mode can only change while disarmed");
          return;
        }
        if (!MODES.includes(mode)) return;
        current.selectedMode = mode;
        publish(current);
        log("info", `Arm mode set to ${mode}`);
        return;
      }
      if (key !== "on") return;
      if (value === true) {
        // arm() republishes on every refusal, so the switch snaps back instead
        // of claiming armed while the panel stayed disarmed.
        arm(current, current.selectedMode);
      } else if (value === false) {
        if ((current.phase === "pending" || current.phase === "triggered") && current.cfg.pin) {
          log("warn", "Disarm code required after an alarm");
          // The hub already wrote on:false when the toggle arrived: republish
          // or the app shows a disarmed panel that is still armed.
          publish(current);
          return;
        }
        disarm(current);
      }
      // A string on `on` is deliberately not a disarm channel: the hub persists
      // it in device state and broadcasts it, so the code would be stored in
      // plaintext. Automations disarm through the alarmo.disarm action instead.
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      for (const id of current.cfg.sensorIds) {
        if (!current.mirror.has(id)) {
          log("warn", `Configured sensor ${id} is not in the hub mirror (renamed, removed, or its IP changed?)`);
        }
      }
      publish(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      noteMirror(current, event);
      if (event.deviceId === current.cfg.sirenId && event.state && "on" in event.state) {
        if (current.sirenOn && event.state.on === false) {
          current.sirenOn = false;
          log("info", "Siren switched off by hand");
        } else if (!current.sirenOn && event.state.on === true) {
          current.sirenOn = true;
        }
      }
      evaluateSensors(current);
    }),
  );

  state.disposers.push(
    api.onAction(async (action, params = {}) => {
      const current = state;
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (action === "testConfig") {
        if (!current.cfg.pin) return { ok: false, message: "Set a disarm code in the config." };
        const count = selectedSensors(current).length;
        if (!count) return { ok: false, message: "No contact or motion sensors found yet." };
        return { ok: true, message: `Ready — watching ${count} sensor${count === 1 ? "" : "s"}.` };
      }
      if (action === "alarmo.arm") {
        const mode = String(params.mode || current.selectedMode).toLowerCase();
        return arm(current, mode, params.pin)
          ? { ok: true, message: `Arming ${mode}.` }
          : { ok: false, message: "Choose away, home or night mode and set a disarm code." };
      }
      if (action === "alarmo.disarm") {
        if (!pinMatches(current, params.pin)) {
          log("warn", "Wrong disarm code");
          return { ok: false, message: "Wrong disarm code." };
        }
        disarm(current);
        return { ok: true, message: "Disarmed." };
      }
      throw new Error(`unknown action: ${action}`);
    }),
  );

  api.subscribeDeviceEvents();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  clearTimers(current);
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

// Test seam, prefixed as the plugin guide allows. Never used by the hub.
function __status() {
  return state && { phase: state.phase, armMode: state.armMode, triggeredBy: state.triggeredBy };
}

module.exports = { start, setConfig, stop, __status };
