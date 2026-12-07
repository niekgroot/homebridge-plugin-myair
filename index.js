const { MyAir } = require('./MyAir.js');
const platformAccessory = require("./platformAccessory.js");

module.exports = (api) => {
    api.registerPlatform('MyAirHomebridgePlugin', MyAirHomebridgePlatform);
}

class MyAirHomebridgePlatform {
    constructor(log, config, api) {
        this.log = log;
        this.config = config;
        this.api = api;
        const ipAddress = config.ipAddress || '172.16.3.30';
        this.myAir = new MyAir(`http://${ipAddress}:2025`, log);

        this.Service = this.api.hap.Service;
        this.Characteristic = this.api.hap.Characteristic;

        this.accessories = [];

        this.ready = false;

        this.api.on('didFinishLaunching', () => {
            if (this.ready) this.discoverDevices();
            this.ready = true;
        });
        this.myAir.on('Initialised', () => {
            if (this.ready) this.discoverDevices();
            this.ready = true;
        });
    }

    configureAccessory(accessory) {
        this.log.info('Loading accessory from cache:', accessory.displayName);
        this.accessories.push(accessory);
    }

    discoverDevices() {
        this.log.info(`Discovering accessories`);

        {
            const deviceUniqueId = `MyAir`;
            const deviceDisplayName = `Air Conditioning System`;
            const uuid = this.api.hap.uuid.generate(deviceUniqueId);

            const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
            if (existingAccessory) {
                this.log.info(`Restoring existing accessory from cache: ${existingAccessory.displayName}`);

                new platformAccessory.MyAirPlugin(this, existingAccessory, this.myAir);
            } else {
                this.log.info(`Adding new accessory: ${deviceDisplayName}`);

                const accessory = new this.api.platformAccessory(deviceDisplayName, uuid);
                accessory.context.displayName = deviceDisplayName;

                new platformAccessory.MyAirPlugin(this, accessory, this.myAir);
                this.api.registerPlatformAccessories('homebridge-plugin-myair', 'MyAirHomebridgePlugin', [accessory]);
            }
        }
        for (var zone in this.myAir.state.aircons['ac1'].zones) {
            if (this.myAir.state.aircons['ac1'].zones[zone].type == 1) {
                const deviceUniqueId = `MyAirZoneThermostat-${zone}`;
                const deviceDisplayName = `Air Conditioning`;
                const uuid = this.api.hap.uuid.generate(deviceUniqueId);

                const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
                if (existingAccessory) {
                    this.log.info(`Restoring existing accessory from cache: ${existingAccessory.displayName} for zone ${this.myAir.zonestr(zone)}`);

                    new platformAccessory.MyAirZoneThermostatPlugin(this, existingAccessory, this.myAir, zone);
                } else {
                    this.log.info(`Adding new accessory: ${deviceDisplayName} for zone ${this.myAir.zonestr(zone)}`);

                    const accessory = new this.api.platformAccessory(deviceDisplayName, uuid);
                    accessory.context.displayName = deviceDisplayName;

                    new platformAccessory.MyAirZoneThermostatPlugin(this, accessory, this.myAir, zone);
                    this.api.registerPlatformAccessories('homebridge-plugin-myair', 'MyAirHomebridgePlugin', [accessory]);
                }
            }
            if (this.myAir.state.aircons['ac1'].zones[zone].type == 0) {
                const deviceUniqueId = `MyAirZoneAirflow-${zone}`;
                const deviceDisplayName = `Air Conditioning`;
                const uuid = this.api.hap.uuid.generate(deviceUniqueId);

                const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
                if (existingAccessory) {
                    this.log.info(`Restoring existing accessory from cache: ${existingAccessory.displayName} for zone ${this.myAir.zonestr(zone)}`);

                    new platformAccessory.MyAirZoneAirflowPlugin(this, existingAccessory, this.myAir, zone);
                } else {
                    this.log.info(`Adding new accessory: ${deviceDisplayName} for zone ${this.myAir.zonestr(zone)}`);

                    const accessory = new this.api.platformAccessory(deviceDisplayName, uuid);
                    accessory.context.displayName = deviceDisplayName;

                    new platformAccessory.MyAirZoneAirflowPlugin(this, accessory, this.myAir, zone);
                    this.api.registerPlatformAccessories('homebridge-plugin-myair', 'MyAirHomebridgePlugin', [accessory]);
                }
            }
        }
    }
}
