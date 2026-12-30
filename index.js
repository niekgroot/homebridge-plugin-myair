const { MyAir } = require('./MyAir.js');
const {
    MyAirPlugin,
    MyAirZoneThermostatPlugin,
    MyAirZoneAirflowPlugin,
    MyAirZoneAirflowFeedbackPlugin
} = require('./platformAccessory.js');

const PLUGIN_NAME = 'homebridge-plugin-myair';
const PLATFORM_NAME = 'MyAirHomebridgePlugin';

module.exports = (api) => {
    api.registerPlatform(PLATFORM_NAME, MyAirHomebridgePlatform);
};

class MyAirHomebridgePlatform {
    constructor(log, config, api) {
        this.log = log;
        this.config = config;
        this.api = api;
        this.Service = api.hap.Service;
        this.Characteristic = api.hap.Characteristic;
        this.accessories = []; // restored from the cache, see configureAccessory

        const ipAddress = config.ipAddress || '172.16.3.30';
        this.myAir = new MyAir(`http://${ipAddress}:2025`, log, {
            noResponseAfter: config.noResponseAfter,
            turnOnWithZone: config.turnOnWithZone,
            constantZoneControl: config.constantZoneControl
        });
        this.myAir.setZoneGroups(config.zoneGroups);

        // Accessories are set up once Homebridge has restored them from its cache
        // and MyAir has been read (its zones are needed), in whichever order.
        let ready = false;
        const discoverWhenReady = () => {
            if (ready) this.discoverDevices();
            ready = true;
        };
        api.on('didFinishLaunching', () => {
            if (!this.myAir.initialised) this.holdCachedAccessories();
            discoverWhenReady();
        });
        this.myAir.on('Initialised', discoverWhenReady);
    }

    configureAccessory(accessory) {
        this.log.info('Loading accessory from cache:', accessory.displayName);
        this.accessories.push(accessory);
    }

    // Until MyAir first answers, its zones are not known and the accessories are
    // not set up. Those from the cache show their last values, then No Response
    // as they would later, and refuse changes, which could not be sent. Setting
    // an accessory up replaces these handlers.
    holdCachedAccessories() {
        const { HapStatusError, HAPStatus } = this.api.hap;
        const failure = () => new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        const names = [this.Characteristic.Name.UUID, this.Characteristic.ConfiguredName.UUID];
        const held = this.accessories
            .flatMap(accessory => accessory.services)
            .filter(service => service.UUID !== this.Service.AccessoryInformation.UUID)
            .flatMap(service => service.characteristics)
            .filter(characteristic => !names.includes(characteristic.UUID));

        for (const characteristic of held) {
            characteristic.onGet(() => {
                if (this.myAir.noResponse) throw failure();
                return characteristic.value;
            });
            characteristic.onSet(() => {
                this.log.warn('Change not sent: MyAir has not answered yet');
                throw failure();
            });
        }
        this.myAir.on('Responding', () => {
            if (!this.myAir.noResponse || this.myAir.initialised) return;
            for (const characteristic of held) characteristic.updateValue(failure());
        });
    }

    discoverDevices() {
        this.log.info('Discovering accessories');

        this.setUpAccessory('MyAir', 'Air Conditioning System', undefined,
            (accessory, name) => new MyAirPlugin(this, accessory, this.myAir, name));

        for (const zone of Object.keys(this.myAir.state.aircons['ac1'].zones)) {
            const zoneName = this.zoneName(zone);
            const airConditioning = `${zoneName} Air Conditioning`;
            if (this.myAir.isTemperatureZone(zone)) {
                // The fan that shows the airflow is an accessory of its own: in one with
                // the thermostat, the Home app's tile shows what is on instead of the
                // set temperature.
                this.setUpAccessory(`MyAirZoneThermostat-${zone}`, airConditioning, zone,
                    (accessory, name) => new MyAirZoneThermostatPlugin(this, accessory, this.myAir, zone, name));
                const airflowId = `MyAirZoneAirflowFeedback-${zone}`;
                if (this.config.showZoneAirflow !== false) {
                    this.setUpAccessory(airflowId, `${zoneName} Airflow`, zone,
                        (accessory, name) => new MyAirZoneAirflowFeedbackPlugin(this, accessory, this.myAir, zone, name));
                } else {
                    this.removeAccessory(airflowId);
                }
            } else {
                this.setUpAccessory(`MyAirZoneAirflow-${zone}`, airConditioning, zone,
                    (accessory, name) => new MyAirZoneAirflowPlugin(this, accessory, this.myAir, zone, name));
            }
        }
    }

    // A zone's MyAir name for use in HomeKit, which only takes letters, digits,
    // spaces and some punctuation, and a letter or digit first and last.
    zoneName(zone) {
        const name = String(this.myAir.state.aircons['ac1'].zones[zone].name ?? '')
            .replace(/[^\p{L}\p{N} ’'.,-]+/gu, ' ')
            .replace(/\s+/g, ' ')
            .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        return name || `Zone ${this.myAir.zoneNumber(zone)}`;
    }

    // Remove the accessory with this id, if there is one, from Homebridge and HomeKit.
    removeAccessory(uniqueId) {
        const uuid = this.api.hap.uuid.generate(uniqueId);
        const cached = this.accessories.find(accessory => accessory.UUID === uuid);
        if (!cached) return;

        this.log.info(`Removing accessory: ${cached.displayName}`);
        this.accessories = this.accessories.filter(accessory => accessory !== cached);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [cached]);
    }

    // Set up the accessory with this id: the cached one, or a new one that is
    // then registered with Homebridge. HomeKit knows an accessory by this id, so it
    // must never change. Only a new one gets the name: the user may have renamed a
    // cached one.
    setUpAccessory(uniqueId, displayName, zone, create) {
        const uuid = this.api.hap.uuid.generate(uniqueId);
        const forZone = zone ? ` for zone ${this.myAir.zonestr(zone)}` : '';

        const cached = this.accessories.find(accessory => accessory.UUID === uuid);
        if (cached) {
            this.log.info(`Restoring existing accessory from cache: ${cached.displayName}${forZone}`);
            create(cached);
            return;
        }

        this.log.info(`Adding new accessory: ${displayName}${forZone}`);
        const accessory = new this.api.platformAccessory(displayName, uuid);
        accessory.context.displayName = displayName;
        create(accessory, displayName);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    }
}
