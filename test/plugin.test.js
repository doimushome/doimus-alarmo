"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert");

const plugin = require("../index.js");

const STATUS_ID = "doimus-alarmo-panel";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Fake hub API: on* handlers return disposers, subscribe answers with a
// snapshot, and events arrive in the shape the host actually ships.
function makeHarness(config, opts = {}) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    logs: [],
    snapshotHandler: null,
    eventHandler: null,
    commandHandler: null,
    actionHandler: null,
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    subscribeDeviceEvents: () => {
      if (opts.devices) setTimeout(() => h.snapshot(opts.devices), 0);
    },
    onDeviceSnapshot: (fn) => {
      h.snapshotHandler = fn;
      return () => { if (h.snapshotHandler === fn) h.snapshotHandler = null; };
    },
    onDeviceEvent: (fn) => {
      h.eventHandler = fn;
      return () => { if (h.eventHandler === fn) h.eventHandler = null; };
    },
    onCommand: (fn) => {
      h.commandHandler = fn;
      return () => { if (h.commandHandler === fn) h.commandHandler = null; };
    },
    onAction: (fn) => {
      h.actionHandler = fn;
      return () => { if (h.actionHandler === fn) h.actionHandler = null; };
    },
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.snapshot = (devices) => h.snapshotHandler && h.snapshotHandler(devices);
  h.emit = (event) => h.eventHandler && h.eventHandler(event);
  h.command = (...args) => h.commandHandler && h.commandHandler(...args);
  h.action = (name, params) => h.actionHandler && h.actionHandler(name, params || {});
  h.lastStatus = () => h.updates.filter((u) => u.id === STATUS_ID).pop();
  h.commandsFor = (id) => h.commands.filter((c) => c.id === id);
  h.boot = () => wait(15);
  return h;
}

const CONFIG = {
  pin: "4821",
  default_mode: "away",
  sensor_ids: "",
  sensor_types: "contact,motion",
  rooms: "",
  siren_device_id: "siren-1",
  exit_delay_seconds: 0.03,
  entry_delay_seconds: 0.03,
};

function devices() {
  return [
    { id: "door-1", name: "Front door", type: "sensor", room: "Hall", capabilities: ["contact"], state: { contact: false } },
    { id: "window-1", name: "Kitchen window", type: "sensor", room: "Kitchen", capabilities: ["contact"], state: { contact: false } },
    { id: "motion-1", name: "Hall motion", type: "sensor", room: "Hall", capabilities: ["motion"], state: { motion: false } },
    { id: "lamp-1", name: "Lamp", type: "light", room: "Hall", capabilities: ["on", "brightness"], state: { on: true } },
    { id: "siren-1", name: "Siren", type: "siren", room: "Hall", capabilities: ["on"], state: { on: false } },
  ];
}

function sensorEvent(id, key, value) {
  return { deviceId: id, sourcePluginId: "zigbee", state: { [key]: value } };
}

async function armAndSettle(h) {
  h.command(STATUS_ID, "on", true);
  await wait(90);
}

describe("mirror and virtual device", () => {
  test("snapshot bootstraps only selected contact and motion sensors", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    assert.strictEqual(h.lastStatus().state.sensors, 3, "light and siren are not sensors");
    assert.strictEqual(h.lastStatus().state.phase, "disarmed");
    assert.strictEqual(h.registered.at(-1).metadata.subtitle, "Disarmed — 3 sensors");
    assert.deepStrictEqual(h.commands, [], "nothing is commanded while disarmed");
    plugin.stop();

    const cfg = { ...CONFIG, sensor_ids: "door-1, window-1" };
    const filtered = makeHarness(cfg, { devices: devices() });
    plugin.start(cfg, filtered.api);
    await filtered.boot();
    assert.strictEqual(filtered.lastStatus().state.sensors, 2, "explicit ids filter the mirror");
    plugin.stop();

    const byRoom = makeHarness({ ...CONFIG, rooms: "hall" }, { devices: devices() });
    plugin.start({ ...CONFIG, rooms: "hall" }, byRoom.api);
    await byRoom.boot();
    assert.strictEqual(byRoom.lastStatus().state.sensors, 2, "room filter keeps Hall sensors only");
    plugin.stop();

    const motionOnly = makeHarness({ ...CONFIG, sensor_types: "motion" }, { devices: devices() });
    plugin.start({ ...CONFIG, sensor_types: "motion" }, motionOnly.api);
    await motionOnly.boot();
    assert.strictEqual(motionOnly.lastStatus().state.sensors, 1, "sensor_types restricts to motion");
    plugin.stop();
  });

  test("a configured sensor id missing from the mirror is warned about", async () => {
    const cfg = { ...CONFIG, sensor_ids: "door-1, door-9" };
    const h = makeHarness(cfg, { devices: devices() });
    plugin.start(cfg, h.api);
    await h.boot();
    assert.ok(h.logs.some((l) => l.level === "warn" && l.message.includes("door-9")));
    assert.ok(!h.logs.some((l) => l.level === "warn" && l.message.includes("door-1,")));
    plugin.stop();
  });

  test("registers one alarm-panel-type virtual panel with a subtitle and readable state", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    const panel = h.registered.find((d) => d.id === STATUS_ID);
    assert.ok(panel);
    assert.strictEqual(panel.metadata.virtual, true);
    assert.strictEqual(panel.type, "alarm_panel", "panel uses the canonical alarm type");
    assert.deepStrictEqual(panel.capabilities, ["on", "selected_mode", "alarm"]);
    assert.ok(panel.metadata.ui.sections[0].rows.some((r) => r.type === "toggle" && r.key === "on"));
    assert.ok(panel.metadata.ui.sections[0].rows.some((r) => r.key === "arm_mode"));
    assert.ok(panel.metadata.ui.sections[0].rows.some((r) => r.key === "phase"));
    assert.strictEqual(typeof panel.state.arm_mode, "string");
    assert.strictEqual(typeof panel.state.phase, "string");
    const written = JSON.stringify([h.registered, h.updates, h.logs]);
    assert.ok(!written.includes(CONFIG.pin), "PIN is never logged or published");
    const res = await h.action("testConfig");
    assert.strictEqual(res.ok, true);
    plugin.stop();
  });
});

describe("state machine", () => {
  test("arming runs the exit delay before the armed state", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    h.command(STATUS_ID, "on", true);
    assert.strictEqual(plugin.__status().phase, "arming");
    assert.strictEqual(h.registered.at(-1).metadata.subtitle, "Arming away — 3 sensors");
    assert.deepStrictEqual(h.commands, []);
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "armed");
    assert.strictEqual(h.registered.at(-1).metadata.subtitle, "Armed away — 3 sensors");
    plugin.stop();
  });

  test("the selected arm mode is published, used by the switch, and locked while armed", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    h.command(STATUS_ID, "selected_mode", "night");
    assert.strictEqual(h.lastStatus().state.selected_mode, "night");
    h.command(STATUS_ID, "on", true);
    assert.match(h.registered.at(-1).metadata.subtitle, /Arming night/);
    await wait(90);
    h.command(STATUS_ID, "selected_mode", "home");
    assert.strictEqual(h.lastStatus().state.selected_mode, "night", "mode cannot change while armed");
    plugin.stop();
  });

  test("without a disarm code the panel arms and disarms from the switch", async () => {
    const cfg = { ...CONFIG, pin: "" };
    const h = makeHarness(cfg, { devices: devices() });
    plugin.start(cfg, h.api);
    await h.boot();
    const ready = await h.action("testConfig");
    assert.strictEqual(ready.ok, true, "testConfig does not require a PIN");
    assert.match(ready.message, /No disarm code set/);

    h.command(STATUS_ID, "on", true);
    assert.strictEqual(plugin.__status().phase, "arming", "no PIN is needed to arm");
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "armed");
    assert.strictEqual(h.lastStatus().state.on, true);

    h.emit(sensorEvent("door-1", "contact", true));
    assert.strictEqual(plugin.__status().phase, "pending");
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(plugin.__status().phase, "disarmed", "the switch disarms without a code");
    plugin.stop();
  });

  test("without a disarm code a triggered panel can be re-armed or disarmed from the switch", async () => {
    const cfg = { ...CONFIG, pin: "" };
    const h = makeHarness(cfg, { devices: devices() });
    plugin.start(cfg, h.api);
    await h.boot();
    await armAndSettle(h);
    h.emit(sensorEvent("door-1", "contact", true));
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "triggered");

    h.command(STATUS_ID, "on", true);
    assert.strictEqual(plugin.__status().phase, "arming", "the switch re-arms without a code");
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "armed");
    assert.deepStrictEqual(h.commandsFor("siren-1").at(-1), { id: "siren-1", key: "on", value: false }, "re-arming silences the siren");

    h.command(STATUS_ID, "on", false);
    assert.strictEqual(plugin.__status().phase, "disarmed");

    const res = await h.action("alarmo.disarm");
    assert.strictEqual(res.ok, true, "the disarm action needs no code when none is set");
    plugin.stop();
  });

  test("a sensor that opens during the exit delay is bypassed, not armed hot", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    h.command(STATUS_ID, "on", true);
    assert.strictEqual(plugin.__status().phase, "arming");
    h.emit(sensorEvent("door-1", "contact", true));
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "armed", "opened during exit is bypassed");
    plugin.stop();
  });

  test("the arm action uses the selected mode when no mode is passed", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    h.command(STATUS_ID, "selected_mode", "home");
    const result = await h.action("alarmo.arm");
    assert.strictEqual(result.ok, true);
    assert.match(h.registered.at(-1).metadata.subtitle, /Arming home/);
    plugin.stop();
  });

  test("entry delay precedes trigger, then the siren is commanded and disarm silences it", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    await armAndSettle(h);

    h.emit(sensorEvent("door-1", "contact", true));
    assert.strictEqual(plugin.__status().phase, "pending");
    assert.strictEqual(h.lastStatus().state.triggered_by, "Front door");
    assert.deepStrictEqual(h.commands, [], "no siren during entry delay");
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "triggered");
    assert.deepStrictEqual(h.commandsFor("siren-1"), [{ id: "siren-1", key: "on", value: true }]);
    assert.match(h.registered.at(-1).metadata.subtitle, /^Triggered — Front door$/);

    const res = await h.action("alarmo.disarm", { pin: CONFIG.pin });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(plugin.__status().phase, "disarmed");
    assert.deepStrictEqual(h.commandsFor("siren-1").at(-1), { id: "siren-1", key: "on", value: false });
    plugin.stop();
  });

  test("a wrong PIN does not disarm or leak either code into the log", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    await armAndSettle(h);
    h.emit(sensorEvent("motion-1", "motion", true));
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "triggered");
    h.commands.length = 0;

    const res = await h.action("alarmo.disarm", { pin: "0000" });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(plugin.__status().phase, "triggered");
    assert.deepStrictEqual(h.commands, []);
    const logText = JSON.stringify(h.logs);
    assert.ok(!logText.includes("0000") && !logText.includes(CONFIG.pin));

    // The switch cannot carry the code: a string on `on` is ignored, never disarms.
    h.command(STATUS_ID, "on", CONFIG.pin);
    assert.strictEqual(plugin.__status().phase, "triggered", "string on the switch is not a disarm");
    assert.ok(!JSON.stringify(h.updates).includes(CONFIG.pin), "code never reaches device state");
    plugin.stop();
  });

  test("a wrong code five times locks the code out", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    await armAndSettle(h);
    h.emit(sensorEvent("motion-1", "motion", true));
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "triggered");

    for (let i = 0; i < 5; i++) {
      const res = await h.action("alarmo.disarm", { pin: "9999" });
      assert.strictEqual(res.ok, false);
    }
    const locked = await h.action("alarmo.disarm", { pin: CONFIG.pin });
    assert.strictEqual(locked.ok, false, "the right code is refused while locked");
    assert.strictEqual(plugin.__status().phase, "triggered");
    assert.ok(h.logs.some((l) => /locked for/.test(l.message)));
    plugin.stop();
  });

  test("a trigger cannot be re-armed without the disarm code", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    await armAndSettle(h);
    h.emit(sensorEvent("motion-1", "motion", true));
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "triggered");

    h.command(STATUS_ID, "on", true);
    assert.strictEqual(plugin.__status().phase, "triggered", "plain switch cannot cancel a trigger");
    const noPin = await h.action("alarmo.arm", { mode: "home" });
    assert.strictEqual(noPin.ok, false);
    assert.strictEqual(plugin.__status().phase, "triggered");

    const withPin = await h.action("alarmo.arm", { mode: "home", pin: CONFIG.pin });
    assert.strictEqual(withPin.ok, true);
    assert.strictEqual(plugin.__status().phase, "arming");
    plugin.stop();
  });
});

describe("sensor and manual changes", () => {
  test("a sensor open at arm time is bypassed until it closes; manual disarm stops evaluation", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    h.emit(sensorEvent("door-1", "contact", true));
    await armAndSettle(h);
    assert.strictEqual(plugin.__status().phase, "armed", "already-open door is bypassed");

    h.emit(sensorEvent("door-1", "contact", false));
    h.emit(sensorEvent("door-1", "contact", true));
    assert.strictEqual(plugin.__status().phase, "pending", "the door can trigger again after closing");

    h.command(STATUS_ID, "on", false);
    assert.strictEqual(plugin.__status().phase, "pending", "the switch alone cannot disarm after a trigger");
    assert.strictEqual(h.lastStatus().state.on, true, "the switch republishes as still armed");
    const res = await h.action("alarmo.disarm", { pin: CONFIG.pin });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(plugin.__status().phase, "disarmed", "the code disarms manually");
    h.emit(sensorEvent("motion-1", "motion", true));
    assert.strictEqual(plugin.__status().phase, "disarmed", "sensors are inert while disarmed");
    plugin.stop();
  });

  test("siren is only commanded on a device that declares the on capability", async () => {
    const cfg = { ...CONFIG, siren_device_id: "lamp-2" };
    const graph = devices().concat([
      { id: "lamp-2", name: "Dimmer", type: "light", capabilities: ["brightness"], state: {} },
    ]);
    const h = makeHarness(cfg, { devices: graph });
    plugin.start(cfg, h.api);
    await h.boot();
    await armAndSettle(h);
    h.emit(sensorEvent("window-1", "contact", true));
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "triggered");
    assert.deepStrictEqual(h.commands, [], "undeclared key is never written");
    plugin.stop();
  });

  test("a siren switched off by hand is not fought by a later trigger", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    await armAndSettle(h);
    h.emit(sensorEvent("door-1", "contact", true));
    await wait(90);
    assert.strictEqual(plugin.__status().phase, "triggered");
    assert.deepStrictEqual(h.commandsFor("siren-1"), [{ id: "siren-1", key: "on", value: true }]);

    h.emit({ deviceId: "siren-1", state: { on: false } });
    assert.ok(h.logs.some((l) => l.message.includes("switched off by hand")));
    h.emit({ deviceId: "siren-1", state: { on: true } });
    assert.strictEqual(h.commandsFor("siren-1").length, 1, "manual on/off is not re-commanded");
    plugin.stop();
  });

  test("a sensor reporting 1 or 'true' still triggers", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    await armAndSettle(h);
    h.emit(sensorEvent("door-1", "contact", 1));
    assert.strictEqual(plugin.__status().phase, "pending");
    plugin.stop();
  });
});

describe("lifecycle", () => {
  test("stop disposes every handler and clears the pending arm timer", async () => {
    const h = makeHarness(CONFIG, { devices: devices() });
    plugin.start(CONFIG, h.api);
    await h.boot();
    h.command(STATUS_ID, "on", true);
    assert.strictEqual(plugin.__status().phase, "arming");
    const updatesBefore = h.updates.length;

    plugin.stop();
    assert.strictEqual(h.snapshotHandler, null);
    assert.strictEqual(h.eventHandler, null);
    assert.strictEqual(h.commandHandler, null);
    assert.strictEqual(h.actionHandler, null);
    assert.strictEqual(plugin.__status(), null);
    await wait(90);
    assert.strictEqual(h.updates.length, updatesBefore, "no late timer callback after stop");
    h.emit(sensorEvent("door-1", "contact", true));
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(plugin.__status(), null);
  });
});
