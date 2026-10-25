const { MyAir } = require('./MyAir.js');
const myAir = new MyAir('http://172.16.1.30:2025');

const platformAccessory = require("./platformAccessory.js");

module.exports = (api) => {
    api.registerPlatform('MyAirHomebridgePlugin', MyAirHomebridgePlatform);
}

class MyAirHomebridgePlatform {
    constructor(log, config, api) {
        this.log = log;
        this.config = config;
        this.api = api;

        this.Service = this.api.hap.Service;
        this.Characteristic = this.api.hap.Characteristic;

        this.accessories = [];

        this.ready = false;

        this.api.on('didFinishLaunching', () => {
            if (this.ready) this.discoverDevices();
            this.ready = true;
        });
        myAir.on('Initialised', () => {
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

                new platformAccessory.MyAirPlugin(this, existingAccessory, myAir);
            } else {
                this.log.info(`Adding new accessory: ${deviceDisplayName}`);

                const accessory = new this.api.platformAccessory(deviceDisplayName, uuid);
                accessory.context.displayName = deviceDisplayName;

                new platformAccessory.MyAirPlugin(this, accessory, myAir);
                this.api.registerPlatformAccessories('homebridge-plugin-myair', 'MyAirHomebridgePlugin', [accessory]);
            }
        }
        for (var zone in myAir.state.aircons['ac1'].zones) {
            if (myAir.state.aircons['ac1'].zones[zone].type == 1) {
                const deviceUniqueId = `MyAirZoneThermostat-${zone}`;
                const deviceDisplayName = `Air Conditioning`;
                const uuid = this.api.hap.uuid.generate(deviceUniqueId);

                const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
                if (existingAccessory) {
                    this.log.info(`Restoring existing accessory from cache: ${existingAccessory.displayName} for zone ${myAir.zonestr(zone)}`);

                    new platformAccessory.MyAirZoneThermostatPlugin(this, existingAccessory, myAir, zone);
                } else {
                    this.log.info(`Adding new accessory: ${deviceDisplayName} for zone ${myAir.zonestr(zone)}`);

                    const accessory = new this.api.platformAccessory(deviceDisplayName, uuid);
                    accessory.context.displayName = deviceDisplayName;

                    new platformAccessory.MyAirZoneThermostatPlugin(this, accessory, myAir, zone);
                    this.api.registerPlatformAccessories('homebridge-plugin-myair', 'MyAirHomebridgePlugin', [accessory]);
                }
            }
            if (myAir.state.aircons['ac1'].zones[zone].type == 0) {
                const deviceUniqueId = `MyAirZoneAirflow-${zone}`;
                const deviceDisplayName = `Air Conditioning`;
                const uuid = this.api.hap.uuid.generate(deviceUniqueId);

                const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
                if (existingAccessory) {
                    this.log.info(`Restoring existing accessory from cache: ${existingAccessory.displayName} for zone ${myAir.zonestr(zone)}`);

                    new platformAccessory.MyAirZoneAirflowPlugin(this, existingAccessory, myAir, zone);
                } else {
                    this.log.info(`Adding new accessory: ${deviceDisplayName} for zone ${myAir.zonestr(zone)}`);

                    const accessory = new this.api.platformAccessory(deviceDisplayName, uuid);
                    accessory.context.displayName = deviceDisplayName;

                    new platformAccessory.MyAirZoneAirflowPlugin(this, accessory, myAir, zone);
                    this.api.registerPlatformAccessories('homebridge-plugin-myair', 'MyAirHomebridgePlugin', [accessory]);
                }
            }
        }
    }
}
