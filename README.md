# homebridge-plugin-myair

## Homebridge plugin

This plugin connects Homebridge to an Advantage Air MyAir system through the wall-mounted touchscreen's HTTP API.

With it, you can control your MyAir air conditioning from the Apple Home app, Siri and HomeKit automations:

- Turn the system on and off and choose its mode (Heat, Cool, Dry or MyAuto).
- Set the fan speed or MyFan, and optionally boost the airflow until the zones are close to their set temperature.
- Open and close zones, and set the target temperature of each temperature-controlled zone or the airflow of other zones.
- See each zone's measured temperature, and changes made on the MyAir touchscreen or by MyAir itself.

### Screenshots

<p>
  <img src="docs/home-app-1.png" alt="A room in the Home app showing a MyAir zone as a thermostat" width="250">
  <img src="docs/home-app-2.png" alt="Thermostat control for a zone, with current and target temperature" width="250">
  <img src="docs/home-app-3.png" alt="The MyAir system accessory in the Home app, shown as separate tiles: the fan, and the Boost, mode, MyFan and System switches" width="250">
</p>

From left to right: a zone shown as a thermostat in its room, the thermostat control of a zone, and the system accessory shown as separate tiles: its fan, and the System, mode, MyFan and Boost switches.

### Configuration

Add **MyAirHomebridgePlugin** as a platform in Homebridge. Set the **MyAir IP address or hostname** in the Homebridge Config UI for this platform. The plugin connects to the MyAir API on port `2025`; the default is `172.16.3.30`. A stable address for the touchscreen is recommended.

The custom UI sets the address, the [options](#options), [zone groups](#zone-groups) and, under **Advanced**, how long MyAir may go without answering before HomeKit shows No Response; save them with the settings window's Save button, then restart Homebridge for the running plugin to use them. **Test** reads `/getSystemData` from the address in the field (read-only) and shows OK with the number of zones, or the error. The custom UI tests the address when it opens.

<p>
  <img src="docs/plugin-configuration.png" alt="The plugin's settings in Homebridge: the MyAir address with a successful connection test, and a zone group in which the Kitchen follows the Living zone" width="400">
</p>

The platform's `name` is used as the log prefix. The custom UI sets it to `MyAir` when it creates the platform entry; for an existing entry, set `"name": "MyAir"` in the Homebridge config.

### Accessories and controls

New zone accessories are named after their MyAir zone, e.g. "Living Air Conditioning", and "Living Airflow" for the fan that shows the airflow of a temperature-controlled zone. The name is only a starting point: they can be renamed in the Home app, and accessories that already exist keep their names, also when a zone is renamed in MyAir.

- The accessory information shows what MyAir reports: for the system its type, id and MyAir app version, and for a zone its number and name, the id of its temperature sensor, and the firmware version of the control board.
- The system accessory provides a System switch (on while the aircon is on) and separate switches for the Heat, Cool, Dry, and MyAuto modes. The system mode is only changed here: a mode is left by choosing another, so turning off the current mode's switch shows it on again.
- The system accessory also has a fan, on while the system is on, and a **MyFan** switch, on while MyAir sets the fan speed itself. A Rotation Speed up to 33% sets the fan to low, up to 66% to medium and above that to high, shown as 33, 66 and 100%. Setting a speed while MyFan is on turns MyFan off. With MyFan on, the speed shown is an estimate: MyAir does not report the actual speed, only that MyFan follows the open zones, so it is the airflow of the open zones as a percentage of all zones being fully open. Turning MyFan off sets the speed nearest to that estimate. The fan runs with the system: turning it off or its speed to 0 turns the system off, also with MyFan on, and turning it on turns the system on.
- Zones with temperature control (any zone `type` other than 0) are exposed as thermostats, with current temperature and target temperature. MyAir takes whole-degree set temperatures (16–32°C): a half degree set in HomeKit is dropped when sending (23.5 is sent as 23), as MyAir itself does. Measured temperatures are shown as MyAir reports them, halves included. Their heating/cooling mode shows what the system is doing: in MyAuto, Heat or Cool as MyAuto has chosen, and Dry as Cool, as HomeKit has no Dry. Selecting Heat, Cool or Auto only opens the zone, Off closes it, and the control reverts to what the system is doing, so a zone cannot change the mode of the whole system.
- Zones with temperature control also have a separate fan accessory that shows their airflow (this can be switched off, see [Options](#options)): on while the zone is open, with Rotation Speed as its current airflow. It is feedback only, as MyAir sets the airflow to reach the target temperature: changes to it in HomeKit are ignored, and HomeKit shows the actual values again. Use the thermostat to open or close the zone.
- Other zones are exposed as fans that control them. The On control opens or closes the zone, and Rotation Speed controls its airflow: MyAir takes 5 to 100% in steps of 5, so the speed control steps by 5 and other values are rounded to the nearest step (a speed of 0 only closes the zone).
- Turning on a zone also turns on the system (this can be switched off, see [Options](#options)). Turning off the last open zone turns off the system. If the zone being closed is the active MyZone, the plugin attempts to select another open temperature-controlled zone with a valid measured temperature first.
- Constant zones (`info.constant1`-`3`) are opened and closed by MyAir when it needs them, and are shown in HomeKit as MyAir reports them. MyAir appears to only treat a constant zone as opened by the user when the open arrives while the zone is closed; opening one that MyAir already opened by itself has no effect, so nothing is sent for it. MyAir keeps a constant zone open while it needs it, even if it is closed in HomeKit. Constant zones MyAir keeps open by itself do not stop the system from turning off when the last other zone is closed.

The plugin currently controls the first air conditioner (`ac1`).

### Options

These are in the plugin's settings; restart Homebridge after changing them.

- **Show a Boost switch** (`"boostSwitch"`, default `false`) adds a Boost switch to the system accessory. Boost sets the fan to high and closes the open constant zones, so that more air goes to the zones that need it.
  - It ends by itself once every open temperature-controlled zone is within 1°C of its set temperature (or past it), and also when the switch or the system is turned off. The fan then goes back to its previous setting, MyFan included, and the constant zones Boost closed are opened again.
  - Changing the fan during Boost, in HomeKit or on the touchscreen, ends it too, and the fan then stays as changed.
  - The constant zones are closed once: if MyAir opens them again because it needs them, they stay open. Constant zones with temperature control are not closed.
  - Boost does not start while the system is off, or when no open zone is more than 1°C away. It has no time limit; an automation can turn it off. It continues after a Homebridge restart.
- **Show the airflow of temperature-controlled zones** (`"showZoneAirflow"`, default `true`) adds the fans that show the airflow of these zones. When off, those fans are removed from HomeKit; turning it on again adds them as new accessories, without their earlier rooms, names and automations. The thermostats and the fans of other zones stay.
- **Turn the system on when a zone is turned on** (`"turnOnWithZone"`, default `true`). When off, a zone turned on while the system is off is opened in MyAir, but HomeKit shows it as off until the system is on.
- **Allow control of constant zones** (`"constantZoneControl"`, default `true`). When off, HomeKit shows constant zones, but opening, closing and airflow changes there are ignored. Boost still closes them.

### Zone groups

A zone group makes its member zones follow a primary zone, e.g. an open-plan kitchen without a temperature sensor that follows the living room's temperature-controlled zone. MyAir's own zone grouping needs a CB9 or later control board; the plugin does the same using the documented zone commands only (`state`, `value`), so it works on any board.

Create groups in the custom UI: add a group, choose the primary zone, and tick the member zones (listed by name once the connection test succeeds). A group without a primary zone or members is not saved. Save, then restart Homebridge. In the Homebridge config they are stored as:

```json
"zoneGroups": [
    { "name": "Open plan", "primary": "z01", "members": ["z09"] }
]
```

- Members are opened and closed with the primary zone, and while it is open set to its airflow.
- As in MyAir's own zone grouping, members must be zones without a temperature sensor and not constant zones. These are set by the installer, so such a member is never the MyZone and MyAir does not open or close it by itself. Other members are left out with a warning. The primary zone can be any zone.
- Members are set whenever the primary zone changes: when it is changed in HomeKit (sent together with its members), on the touchscreen, or by MyAir itself, such as its damper opening further as the room warms up. They are also set at startup.
- Changes to members in HomeKit are ignored, and HomeKit shows their state again. A member changed on the touchscreen keeps that change until the primary zone next changes. As with other changes, a member change MyAir does not apply is not resent.
- Closing a primary zone that is the last open zone turns the system off, as its members close with it.
- A zone can be in one group only. Groups with unknown zones, without a primary zone or without members are ignored with a warning.

### Sending changes

MyAir acknowledges a change straight away but takes a while to apply it, and a change sent in the meantime can be overridden by the earlier one. Therefore:

- Changes are grouped for 3 seconds and sent at most once every 15 seconds; changes made in between are queued. HomeKit shows requested values straight away.
- Zone changes are sent in this order: constant zones being opened, other zones being opened, other zones being closed, constant zones being closed, then setpoint/airflow-only changes. This way constant zones are opened while they are still closed, before closing other zones can make MyAir open them automatically.
- Only values that differ from the current system state are sent. Sending e.g. the system `"on"` while it is already on makes MyAir re-evaluate its constant zones and close one that was requested open.
- Changes are never resent. 15 seconds after sending, the plugin reads the status and logs whether MyAir applied the changes; ones it did not apply are assumed not to be actionable, and HomeKit shows the actual state again.

### Status polling

Accessories show the current values from startup, and are updated whenever a status read or a change in HomeKit changes them.


The status is read at startup and every 15 seconds in the background. When HomeKit requests values (e.g. when the Home app is opened) and before sending changes, it is read at most once every 3 seconds, and once 15 seconds after each send.

A read that fails is retried after 3 seconds, and HomeKit keeps showing the last values. When MyAir has not answered for 30 seconds (`"noResponseAfter"`: `0` to `300`, in the plugin's settings under **Advanced**), HomeKit shows **No Response**, and changes made in HomeKit are refused, until MyAir answers again. The same goes for a MyAir that does not answer when Homebridge starts; changes are then refused from the start.

### API

The MyAir HTTP API is documented in [docs/API.md](docs/API.md), with an example `getSystemData` response in [docs/myair-getSystemData.json](docs/myair-getSystemData.json).

### Logging

- info: connection, user changes, the JSON sent, whether MyAir applied it, and changes MyAir made by itself ("MyAir reports …", automatic constant zone opens/closes).
- warn: MyAir not answering, once HomeKit shows No Response (its return is logged at info), changes MyAir did not accept or apply.
- debug (Homebridge debug mode): polling, measured temperatures, values returned to HomeKit, and reports that only confirm a requested change.

### Credits

The initial version of this plugin was written by niekgroot. Additional functionality was added with Claude (Anthropic), including zone groups, the settings page's connection test and zone group editor, set temperature and airflow handling that follows MyAir's documented limits, live updates of zone changes made on the touchscreen, and a restructuring of the code for consistency.

The platform setup in `index.js` (restoring cached accessories and adding new
ones) follows the structure of
[homebridge-plugin-template](https://github.com/homebridge/homebridge-plugin-template)
by the Homebridge project (Apache-2.0).
