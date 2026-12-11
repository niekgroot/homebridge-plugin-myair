# MyAir API

API documentation for MyAir, from the Advantage Air forum (ProBoards).

## Important information

This API is not part of the product purchase, so it comes without any support and without any warranty.

Advantage Air reserve the right to change the API at any time. They will try to give advance notice of any changes.

This is the API documentation for the MyPlace system by Advantage Air. It allows third parties to connect to and control the air conditioning functions of a MyPlace system on a simple home network.

The Wall Mounted Touch Screen must have the latest versions of the following apps (by Advantage Air) from the Google Play Store:

- Android 4 tablet: AAConfig, AAService and MyPlace.
- Android 6 tablet: TapTap To Wake, AAService and MyPlace.

This API is compatible with MyAir5 and above, after updating the apps as above. It supports MyAir+ (up to 4 aircons joined together in one system).

## Terminology

- **Aircon**: one air conditioning unit and its zones.
- **Zone**: on a ducted aircon, a vent or multiple vents whose airflow is controlled by a motor.
- **System**: a collection of aircons; currently up to 4 are supported.
- **Wall Mounted Touch Screen**: the wired Android tablet on the wall that controls the system.

## 1. Connectivity

The Wall Mounted Touch Screen needs a reliable WiFi connection to the router.

The router should be connected to the internet to allow Google Play Store updates.

## 2. Discovery

There is no method for discovering the IP address of the Wall Mounted Touch Screen. The rest of this document uses `10.0.0.10` as its address.

Configure the router to give the Wall Mounted Touch Screen a static IP address.

## 3. Reading aircon data

> **Tip:** these requests can be tested in any standard browser.

To get the system data as a single JSON document, send an HTTP GET request on port `2025`:

```
http://10.0.0.10:2025/getSystemData
```

A full response from a real system is in [myair-getSystemData.json](myair-getSystemData.json). It was saved with:

```
curl http://10.0.0.10:2025/getSystemData > myair-getSystemData.json
```

A heavily edited response, showing the relevant data:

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

### Aircon fields (`aircons.acN.info`)

| Field | Description |
| --- | --- |
| `constant1`, `constant2`, `constant3` | Read-only. Constant zones 1–3: the system decides whether this zone needs to be opened automatically to protect the ductwork (0 = disabled). |
| `countDownToOff` | Minutes before the aircon unit switches off (0 = disabled, max 720). |
| `countDownToOn` | Minutes before the aircon unit switches on (0 = disabled, max 720). |
| `fan` | Fan speed: `"low"`, `"medium"` or `"high"`. Some aircon units also support `"auto"`. |
| `freshAirStatus` | Fresh air status: can be set to `"on"` or `"off"`. Not many aircon units have this fitted. |
| `mode` | Mode: `"heat"`, `"cool"` or `"vent"`. Some aircon units support `"dry"`. |
| `myZone` | MyZone: can be set to any zone that has a temperature sensor (0 = disabled). See [MyZone](#myzone). |
| `name` | Name of the aircon, max 12 displayed characters. |
| `setTemp` | Set temperature of the aircon unit (min 16, max 32). Shows the MyZone set temperature if a MyZone is set. |
| `state` | Aircon unit state: `"on"` or `"off"`. |

### Zone fields (`aircons.acN.zones.zNN`)

| Field | Description |
| --- | --- |
| `name` | Name of the zone, max 12 displayed characters. |
| `setTemp` | Set temperature of the zone (min 16, max 32). Only valid when `type` > 0. |
| `state` | State of the zone: `"open"` or `"close"`. |
| `type` | Read-only. Zone type: 0 means percentage (use `value` to change it); any other number means temperature control (use `setTemp`). |
| `value` | Percentage open (min 5, max 100, in steps of 5). Only valid when `type` = 0. |

### System fields (`system`)

| Field | Description |
| --- | --- |
| `name` | Name of the system, max 12 displayed characters. |
| `needsUpdate` | If `true`, prompt the user to update the apps on the Wall Mounted Touch Screen. |
| `noOfAircons` | Number of aircon units: 0–4. |

## 4. Sending a command to a single aircon

> **Tip:** these requests can be tested in any standard browser.

The `setAircon` command takes a subset of the JSON structure returned by `getSystemData`. Each command can only target one aircon; with multiple aircons, send one command per aircon.

After receiving a valid change request, the system returns an empty `{}` until the change is confirmed by the hardware and reflected in the JSON. This can take up to 4 seconds.

### Aircon commands

Turn the first aircon (`ac1`) on or off:

```
http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"on"}}}
http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"off"}}}
```

Set the second aircon (`ac2`) to heating mode:

```
http://10.0.0.10:2025/setAircon?json={"ac2":{"info":{"mode":"heat"}}}
```

Settings can be combined. Turn `ac1` on and set it to cooling mode:

```
http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"on","mode":"cool"}}}
```

### Zone commands

Open the second zone (`z2`) of the first aircon (`ac1`):

```
http://10.0.0.10:2025/setAircon?json={"ac1":{"zones":{"z2":{"state":"open"}}}}
```

Set the tenth zone (`z10`) of the third aircon (`ac3`) to 80%:

```
http://10.0.0.10:2025/setAircon?json={"ac3":{"zones":{"z10":{"value":80}}}}
```

Set the eighth zone (`z8`) of the second aircon (`ac2`) to 24 degrees:

```
http://10.0.0.10:2025/setAircon?json={"ac2":{"zones":{"z8":{"setTemp":24}}}}
```

### Combined aircon and zone commands

Aircon and zone settings can be combined in one command:

```
http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"on","mode":"cool"},"zones":{"z10":{"value":80}}}}
```

## 5. Extra information

### MyZone

The installer can set up temperature control on most units in one of two modes: MyZone or Return Air. This setting cannot be changed dynamically, and each mode has its own advantages and disadvantages.

- `{"info": {"myZone": 0}}`: Return Air mode. The aircon makes decisions based on the temperature of the air returning to the unit, so the bias is on the air at the Return Air Grill.
- `{"info": {"myZone": 1-10}}`: MyZone mode. The aircon makes decisions based on the temperature of the MyZone, so the bias is on the MyZone temperature.

If MyZone is enabled, one zone must be set as the MyZone. This zone cannot be closed and is fixed at 100% open. The MyZone can only be set to a zone with a temperature sensor.
