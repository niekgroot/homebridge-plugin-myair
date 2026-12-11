# homebridge-plugin-myair

## Homebridge plugin

This plugin connects Homebridge to an Advantage Air MyAir system through the wall-mounted touchscreen's HTTP API.

With it, you can control your MyAir air conditioning from the Apple Home app, Siri and HomeKit automations:

- Turn the system on and off and choose its mode (Heat, Cool, Dry or MyAuto).
- Open and close zones, and set the target temperature of each temperature-controlled zone or the airflow of other zones.
- See each zone's measured temperature, and changes made on the MyAir touchscreen or by MyAir itself.

### Screenshots

<p>
  <img src="docs/screenshot-1.png" alt="A room in the Home app showing a MyAir zone as a thermostat" width="250">
  <img src="docs/screenshot-2.png" alt="Thermostat control for a zone, with current and target temperature" width="250">
  <img src="docs/screenshot-3.png" alt="The MyAir system accessory with its on/off and mode switches" width="250">
</p>

From left to right: a zone shown as a thermostat in its room, the thermostat control of a zone, and the system accessory with its on/off and mode switches.

### Configuration

Add **MyAirHomebridgePlugin** as a platform in Homebridge. Set the **MyAir IP address or hostname** in the Homebridge Config UI for this platform. The plugin connects to the MyAir API on port `2025`; the default is `172.16.3.30`. A stable address for the touchscreen is recommended.

The custom UI lets you save the address and fetch `/getSystemData` from the address currently in the field. The returned JSON is shown in a read-only text box to help verify connectivity and system data. Saving an address updates Homebridge configuration; restart Homebridge for the running plugin to use it.

The platform's `name` is used as the log prefix. The custom UI sets it to `MyAir` when it creates the platform entry; for an existing entry, set `"name": "MyAir"` in the Homebridge config.

### Accessories and controls

- The system accessory provides an on/off switch and separate switches for Heat, Cool, Dry, and MyAuto modes. The system mode is only changed here.
- Zones with temperature control are exposed as thermostats, with current temperature and target temperature. Their heating/cooling state reflects the system mode: selecting Heat, Cool or Auto only opens the zone, Off closes it, and the control reverts to the actual system mode.
- Other zones are exposed as fans. The On control opens or closes the zone, and Rotation Speed controls its airflow.
- Turning on a zone also turns on the system. Turning off the last open zone turns off the system. If the zone being closed is the active MyZone, the plugin attempts to select another open temperature-controlled zone with a valid measured temperature first.
- Constant zones (`info.constant1`-`3`) are opened and closed by MyAir when it needs them, and are shown in HomeKit as MyAir reports them. MyAir appears to only treat a constant zone as opened by the user when the open arrives while the zone is closed; opening one that MyAir already opened by itself has no effect, so nothing is sent for it. MyAir keeps a constant zone open while it needs it, even if it is closed in HomeKit. Constant zones MyAir keeps open by itself do not stop the system from turning off when the last other zone is closed.

The plugin currently controls the first air conditioner (`ac1`).

### Sending changes

MyAir acknowledges a change straight away but takes a while to apply it, and a change sent in the meantime can be overridden by the earlier one. Therefore:

- Changes are grouped for 3 seconds and sent at most once every 15 seconds; changes made in between are queued. HomeKit shows requested values straight away.
- Zone changes are sent in this order: constant zones being opened, other zones being opened, other zones being closed, constant zones being closed, then setpoint/airflow-only changes. This way constant zones are opened while they are still closed, before closing other zones can make MyAir open them automatically.
- Only values that differ from the current system state are sent. Sending e.g. the system `"on"` while it is already on makes MyAir re-evaluate its constant zones and close one that was requested open.
- Changes are never resent. 15 seconds after sending, the plugin reads the status and logs whether MyAir applied the changes; ones it did not apply are assumed not to be actionable, and HomeKit shows the actual state again.

### Status polling

The status is read at startup and every 15 seconds in the background. When HomeKit requests values (e.g. when the Home app is opened) and before sending changes, it is read at most once every 3 seconds, and once 15 seconds after each send.

### API

The MyAir HTTP API is documented in [docs/API.md](docs/API.md), with an example `getSystemData` response in [docs/myair-getSystemData.json](docs/myair-getSystemData.json).

### Logging

- info: connection, user changes, the JSON sent, whether MyAir applied it, and changes MyAir made by itself ("MyAir reports …", automatic constant zone opens/closes).
- warn: lost connection (logged once, plus recovery), changes MyAir did not accept or apply.
- debug (Homebridge debug mode): polling, measured temperatures, values returned to HomeKit, and reports that only confirm a requested change.
