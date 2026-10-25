# homebridge-plugin-myair

Original research;
https://community.hubitat.com/t/smart-air-conditioning-system-myair-by-advantage-air/25128/2

See myair-getSystemData.json for device response example

GET
http://10.0.0.10:2025/getSystemData

SET
http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"on"}}}
http://10.0.0.10:2025/setAircon?json={"ac1":{"info":{"state":"on","mode":"cool"}}}
http://10.0.0.10:2025/setAircon?json={"ac1":{"zones":{"z01":{"measuredTemp":"10.0"}}}}
