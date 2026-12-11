# homebridge-plugin-myair

## Homebridge plugin

This plugin connects Homebridge to an Advantage Air MyAir system through the wall-mounted touchscreen's HTTP API.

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

### Logging

- info: connection, user changes, the JSON sent, whether MyAir applied it, and changes MyAir made by itself ("MyAir reports …", automatic constant zone opens/closes).
- warn: lost connection (logged once, plus recovery), changes MyAir did not accept or apply.
- debug (Homebridge debug mode): polling, measured temperatures, values returned to HomeKit, and reports that only confirm a requested change.

# MyAir API

API Documentation for MyAir from their proboards:

Important Information

This API is not part of the product purchase and thus comes without any kind of support and without any kind of warranty.

Advantage Air reserve the right to change the API at any time. We will however try and give you advance notice of any changes.

This is the API documentation for the MyPlace system by Advantage Air, this allows third parties to connect and control the airconditioning functions of a MyPlace system within a simple home network.

The Wall Mounted Touch Screen must have the latest versions of the following apps (Apps by Advantage Air) from the Google Play Store:
Android 4 Tablet: AAConfig, AAService and MyPlace.
Android 6 Tablet: TapTap To Wake, AAService and MyPlace.

This API is compatible with MyAir5 and above - after updating the apps as above.
This API does support MyAir+ (up to 4 aircons joined together in one system).

Terminology:

Aircon - one air conditioning unit and associated zones.
Zone - on a ducted aircon a zone is a vent or multiple vents to which the airflow is controlled via a motor.
System - a system is a collection of air conditioners - currently we support up to 4 aircons.
Wall Mounted Touch Screen - the wired android tablet on the wall that controls the system.

1) Connectivity

The Wall Mounted Touch Screen needs to be connected and have a reliable WiFi connection to the router.

We suggest that the router is connected to the internet to allow Google Play Store updates.

2) Discovery

We do not provide a method for discovering the IP address of the Wall Mounted Touch Screen. For the rest of the document we will use 10.0.0.10 as the Wall Mounted Touch Screen IP address.

We suggest that you configure the router to provide the Wall Mounted Touch Screen with a "static" IP address.

3) Read aircon data

Tip: The following commands can be tested using any standard browser.

To get the system data as a single JSON file, send an HTTP GET request on port 2025:

```
http://10.0.0.10:2025/getSystemData
```

Here is a heavily edited response to show the relevant data:

```json
{
  "aircons": {
    "ac1": {
      "info": {
        "constant1": 1,
        "constant2": 2,
        "constant3": 0,
        "countDownToOff": 0,
        "countDownToOn": 0,
        "fan": "high",
        "freshAirStatus": "none",
        "mode": "heat",
        "myZone": 0,
        "name": "AirconHome",
        "setTemp": 24.0,
        "state": "on"
      },
      "zones": {
        "z01": {
          "name": "FREEGGVFUX",
          "setTemp": 25.0,
          "state": "open",
          "type": 0,
          "value": 20
        }
      }
    }
  },
  "system": {
    "name": "MyPlaceSystem",
    "needsUpdate": false,
    "noOfAircons": 1
  }
}
```

Aircon fields (`aircons.acN.info`):

| Field | Description |
| --- | --- |
| `constant1`, `constant2`, `constant3` | Read-only. Constant zones 1–3: the system decides whether this zone needs to be opened automatically to protect the ductwork (0 = disabled). |
| `countDownToOff` | Minutes before the aircon unit switches off (0 = disabled, max 720). |
| `countDownToOn` | Minutes before the aircon unit switches on (0 = disabled, max 720). |
| `fan` | Fan speed: `"low"`, `"medium"` or `"high"`. Some aircon units also support `"auto"`. |
| `freshAirStatus` | Fresh air status: can be set to `"on"` or `"off"`. Not many aircon units have this fitted. |
| `mode` | Mode: `"heat"`, `"cool"` or `"vent"`. Some aircon units support `"dry"`. |
| `myZone` | MyZone: can be set to any zone that has a temperature sensor (0 = disabled). See Extra information below. |
| `name` | Name of the aircon, max 12 displayed characters. |
| `setTemp` | Set temperature of the aircon unit (min 16, max 32). Shows the MyZone set temperature if a MyZone is set. |
| `state` | Aircon unit state: `"on"` or `"off"`. |

Zone fields (`aircons.acN.zones.zNN`):

| Field | Description |
| --- | --- |
| `name` | Name of the zone, max 12 displayed characters. |
| `setTemp` | Set temperature of the zone (min 16, max 32). Only valid when `type` > 0. |
| `state` | State of the zone: `"open"` or `"close"`. |
| `type` | Read-only. Zone type: 0 means percentage (use `value` to change it); any other number means temperature control (use `setTemp`). |
| `value` | Percentage open (min 5, max 100, in steps of 5). Only valid when `type` = 0. |

System fields (`system`):

| Field | Description |
| --- | --- |
| `name` | Name of the system, max 12 displayed characters. |
| `needsUpdate` | If `true`, prompt the user to update the apps on the Wall Mounted Touch Screen. |
| `noOfAircons` | Number of aircon units: 0–4. |

4) Sending a command to a single aircon

Tip: The following commands can be tested using any standard browser.
The set command uses a subset of the JSON structure from the getSystem command. However each command can only target one aircon unit. If you have multiple aircons you will have to send one command message per aircon.

Note: Receive a valid change request, we transmit empty "{}" until the state change is confirmed by our hardware and reflected in the json, this can take up to 4 seconds.

Example aircon unit commands:

To set the first aircon (ac1) state on or off use the following:

http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"on"}}}http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"off"}}}
To set the second aircon (ac2) mode to heating (heat) use the following:

http://10.0.0.10:2025/setAircon?json={"ac2":{"info":{"mode":"heat"}}}
You can also combine messages, so to set aircon ac1 to state=on and mode=cool

http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"on","mode":"cool"}}}
Example zone commands:

To set the first aircon (ac1), second zone (z2) state to open.

http://10.0.0.10:2025/setAircon?json={ac1:{"zones":{"z2":{"state":"open"}}}}
To set the third aircon (ac3), tenth zone (z10) value to 80%.

http://10.0.0.10:2025/setAircon?json={ac1:{"zones":{"z10":{"value":80}}}}
To set the second aircon (ac2), eighth zone (z8) value to 24 degrees.

http://10.0.0.10:2025/setAircon?json={ac2:{"zones":{"z8":{"setTemp":24}}}}

Example aircon unit and zone commands:

For a combination of settings you can use the one command

http://10.0.0.10:2025/setAircon?json={ac1:{"info":{"state":"on","mode":"cool"},"zones":{"z10":{"value":80}}}}}

5) Extra information

i) MyZone - temperature control can be setup by the installer on most units in two modes - MyZone or Return Air mode. Unfortunately you can't change this setting dynamically and each has their own advantages and disadvantages.

{"info": {"myZone": 0}} - Return Air mode the aircon unit makes decisions based on the temperature of the air returning to the unit, so the bias is on the air returning to the Return Air Grill.

{"info": {"myZone": 1-10}} - In MyZone mode the aircon unit makes decisions based on the temperature of the MyZone, the bias is on the MyZone temperature.

If MyZone is enabled, one zone must be set as the MyZone, this zone cannot be closed and is fixed at 100% open all the time. The MyZone can only be set to a zone with a temperature sensor

# Push to HomeBridge as static Node.js module
Run from inside the repository folder. The `./` source copies the folder's contents; without the trailing slash rsync would create a nested `homebridge-plugin-myair/` folder on the server. Add `-n` for a dry run first.

homebridge-plugin-myair % rsync -avz --exclude='.git' --exclude='node_modules' --exclude='.DS_Store' ./ homebridge-host:/home/user/homebridge/data/homebridge/node_modules_static/homebridge-plugin-myair/

If `package.json` or `package-lock.json` changed, install dependencies on the server:

$ cd /home/user/homebridge/data/homebridge/node_modules_static/homebridge-plugin-myair && npm ci --omit=dev

Then restart Homebridge.

# Device response example
curl http://10.0.0.10:2025/getSystemData > myair-getSystemData.json
