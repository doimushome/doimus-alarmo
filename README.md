# doimus-alarmo

A small, local alarm panel for Doimus. It uses the contact and motion sensors
you already have and does not add hardware, an account or a cloud service.

## What it does

- Watches the hub's contact (door/window) and motion sensors through the device
  mirror. Lights, locks and other devices are ignored.
- Arms in away, home or night mode with a configurable exit delay.
- On an open contact or motion event while armed, starts the entry delay, then
  moves to triggered and turns on an optional siren/switch device.
- Disarms from the app switch, or with a disarm code (from an automation or the
  plugin action). After an alarm has triggered, the code is required.
- Publishes one virtual panel device with a plain-language subtitle such as
  "Armed away — 2 sensors", an on/off switch, arm-mode tiles, a disarm-code field
  and read-only phase/sensor rows in the app's Intelligence detail sheet.

## Setup

1. Install the plugin. **Disarm code** is optional: leave it empty to let the
   app switch arm and disarm at any time, or set one to require the code after
   an alarm has triggered. Keep it somewhere safe: it is masked in the app and
   is never written to device state or logs.
2. Choose which mode the app switch arms (away by default). You can also pick
   Away / Home / Night directly on the panel card while it is disarmed.
3. Pick sensors. Leave **Sensor device IDs** empty to use every contact/motion
   sensor, or enter a comma-separated list of ids. **Rooms to watch** is an
   optional comma-separated room filter.
4. Optionally enter the device id of a siren/switch. It is only commanded if
   that device declares the `on` capability.
5. Set the exit and entry delays (the same values apply to every mode).
6. Save the form: the app runs the connection check and reports whether the sensors are ready (and notes when no disarm code is set).

Arm from the panel's switch, the **Arm alarm** button on the panel card (which
uses the selected mode), or the `alarmo.arm` action with `{"mode":"home"}`.
Disarm with the switch (before an alarm), with the **Disarm alarm** button after
typing the code in the panel's code field, or with the `alarmo.disarm` action and
`{"pin":"<your code>"}`.

The code is never a device-state value: the switch's `on` key accepts only
true/false, so a string sent there is ignored rather than persisted. Five wrong
codes lock the code for 30 seconds. Automations cannot invoke plugin actions in
the current app, so the panel's code field and the `alarmo.disarm` action are
the code-bearing paths. With no code set, the switch is the disarm channel and
the `alarmo.disarm` action needs no `pin` parameter.

## v1 limits — please read

- The panel is registered as an `alarm_panel`. Its `metadata.ui` descriptor
  gives the Intelligence detail sheet arm-mode tiles, a masked code field and
  phase/sensor readouts. There is still no per-sensor bypass screen, alarm
  history or dedicated notification UX.
- The on/off switch cannot carry a PIN. When a disarm code is set it refuses to
  disarm after a trigger, so use the code field plus **Disarm alarm**, or an
  action/automation. With no code set, the switch disarms freely (and can
  re-arm a pending or triggered panel).
- Only contact and motion state keys drive the alarm. No smoke, water, glass
  break, tamper, duress, chime or per-zone scheduling.
- The panel's `phase` (armed, pending, triggered) is visible in the app but is
  not an automation trigger: the app's trigger catalog offers `on` only, so an
  automation that should react to an alarm triggers on the panel's `on` key
  (true from arming until disarm) rather than on "triggered" specifically.
- No users, user codes, schedules, entry/exit per sensor, MQTT, sirens with
  custom patterns or firmware/cloud integrations.
- A sensor already open when arming completes is bypassed until it closes
  again. Bypasses are not shown in the app.
- The mirror and alarm state live in memory: a hub or plugin restart returns
  to disarmed. There is no event journal or persisted history.
- Writes go only to the configured siren through `api.setDeviceValue()`, and
  only for a key that device declares in `capabilities`.

## Development

```bash
npm test          # node:test with a fake hub API, no hardware needed
node --check index.js
```

Permissions: `devices:read`, `devices:write`, `devices:virtual` (the three
orchestrator permissions). See the hub's
[intelligence services guide](https://github.com/doimushome/doimus-core/blob/main/docs/intelligence.md)
for the pattern.

## License

Inspired by [Alarmo](https://github.com/nielsfaber/alarmo) (Apache-2.0). This
is a clean-room reimplementation for Doimus: no upstream code, assets or
decompiled material are included. See [NOTICE](NOTICE) for the full statement.

Apache-2.0 — see [LICENSE.md](LICENSE.md).
