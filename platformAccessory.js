// HomeKit accessories for the MyAir system and its zones. Each accessory reads
// what it shows from MyAir's getters, and updates all of it when MyAir emits
// 'System' (system on/off or mode) or 'Zone' (for its zone).

// Common setup: accessory information and the MyAir events to update on.
class MyAirAccessory {
    constructor(platform, accessory, myAir, zone, information) {
        this.platform = platform;
        this.accessory = accessory;
        this.myAir = myAir;
        this.zone = zone;

        this.log = platform.log;
        this.Service = platform.Service;
        this.Characteristic = platform.Characteristic;

        const info = this.accessory.getService(this.Service.AccessoryInformation)
            .setCharacteristic(this.Characteristic.Manufacturer, 'AdvantageAir');
        for (const [characteristic, value] of Object.entries(information)) {
            info.setCharacteristic(this.Characteristic[characteristic], value);
        }
    }

    // The name the Home app starts with for a service. One that has a name, which
    // the user may have changed, keeps it. Services of accessories from before
    // these names are left alone, except for ones added to them later.
    nameService(service, name) {
        const { ConfiguredName } = this.Characteristic;
        if (service.testCharacteristic(ConfiguredName)) return;
        service.addCharacteristic(ConfiguredName);
        service.updateCharacteristic(ConfiguredName, name);
    }

    // Show the current values now, and again on system changes and on changes
    // to this accessory's zone.
    startUpdating() {
        this.update();
        this.myAir.on('System', () => this.update());
        this.myAir.on('Responding', () => this.update());
        if (this.zone) {
            this.myAir.on('Zone', zone => {
                if (zone === this.zone) this.update();
            });
        }
    }

    // Read or set something, or No Response while MyAir does not answer.
    responding(action) {
        if (this.myAir.noResponse) throw this.notAvailable();
        return action();
    }

    // Show a value in HomeKit, or No Response while MyAir does not answer.
    show(service, characteristic, value) {
        service.updateCharacteristic(characteristic, this.myAir.noResponse ? this.notAvailable() : value);
    }

    // A HomeKit "no response", also for a value MyAir does not have.
    notAvailable() {
        const { HapStatusError, HAPStatus } = this.platform.api.hap;
        return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
}

// A zone's accessory information. MyAir has no serial number for a zone: its number
// and name are shown, with the id of its temperature sensor for a thermostat. The
// firmware is that of the control board, which drives the zones.
function zoneInformation(myAir, zone, sensor = false) {
    const { info, zones } = myAir.state.aircons['ac1'];
    const sensorId = sensor && zones[zone].SensorUid;
    const information = {
        Model: `${myAir.state.system?.sysType ?? 'MyAir'}`,
        SerialNumber: `Zone ${myAir.zonestr(zone)}${sensorId ? ` (sensor ${sensorId})` : ''}`
    };
    if (Number.isInteger(info.cbFWRevMajor) && Number.isInteger(info.cbFWRevMinor)) {
        information.FirmwareRevision = `${info.cbFWRevMajor}.${info.cbFWRevMinor}`;
    }
    return information;
}

// A zone with temperature control, as a thermostat. `name` is only given for a
// new accessory, here and below.
class MyAirZoneThermostatPlugin extends MyAirAccessory {
    constructor(platform, accessory, myAir, zone, name) {
        super(platform, accessory, myAir, zone, zoneInformation(myAir, zone, true));
        const C = this.Characteristic;

        this.service = this.accessory.getService(this.Service.Thermostat) || this.accessory.addService(this.Service.Thermostat);
        this.service.setCharacteristic(C.Name, 'Thermostat');
        if (name) this.nameService(this.service, name);

        // An earlier version had the airflow fan in this accessory
        const fan = this.accessory.getService(this.Service.Fan);
        if (fan) this.accessory.removeService(fan);

        this.service.getCharacteristic(C.CurrentHeatingCoolingState)
            .onGet(() => this.responding(() => this.heatingCoolingState(true)));
        this.service.getCharacteristic(C.TargetHeatingCoolingState)
            .onGet(() => this.responding(() => this.heatingCoolingState(true)))
            .onSet(value => this.responding(() => this.handleTargetHeatingCoolingStateSet(value)));
        this.service.getCharacteristic(C.CurrentTemperature)
            .onGet(() => this.responding(() => this.measuredTemp(true)));

        // MyAir set temperatures are 16 to 32. Half degrees are allowed, as the
        // Home app steps by 0.5 (a whole-degree step makes HAP round 23.5 back
        // up to 24); MyAir.setTemp drops the half when sending.
        this.service.getCharacteristic(C.TargetTemperature)
            .setProps({ minValue: 16, maxValue: 32, minStep: 0.5 })
            .onGet(() => this.responding(() => this.setTemp(true)))
            .onSet(value => this.responding(() => this.myAir.setTemp(this.zone, value)));

        // HomeKit temperatures are always Celsius; the display unit only affects
        // how the Home app shows them, so it is just kept.
        this.service.getCharacteristic(C.TemperatureDisplayUnits)
            .onSet(value => this.log.debug(`Zone ${this.myAir.zonestr(this.zone)} temperature display unit set to ${value}`));

        this.startUpdating();
    }

    // The zone's heating/cooling state: off while it is not on, else what the
    // system is doing. In MyAuto that is the mode MyAuto has chosen. HomeKit has
    // no dry, which is shown as cool.
    heatingCoolingState(poll = false) {
        const { OFF, HEAT, COOL } = this.Characteristic.CurrentHeatingCoolingState;
        if (!this.myAir.getState(this.zone, poll)) return OFF;
        return { heat: HEAT, cool: COOL, dry: COOL }[this.myAir.getActiveMode()] ?? HEAT;
    }

    measuredTemp(poll = false) {
        const temperature = this.myAir.getMeasuredTemp(this.zone, poll);
        if (!Number.isFinite(temperature)) throw this.notAvailable();
        return temperature;
    }

    setTemp(poll = false) {
        const temperature = Number(this.myAir.getSetTemp(this.zone, poll));
        if (!(temperature > 0)) throw this.notAvailable();
        return temperature;
    }

    // A zone's Heat/Cool/Auto only opens the zone and Off closes it; the system
    // mode is never changed from a zone. HomeKit then shows the actual state.
    handleTargetHeatingCoolingStateSet(value) {
        this.myAir.setState(this.zone, value !== this.Characteristic.TargetHeatingCoolingState.OFF);
        setImmediate(() => this.update());
    }

    update() {
        const C = this.Characteristic;
        const state = this.heatingCoolingState();
        this.show(this.service, C.CurrentHeatingCoolingState, state);
        this.show(this.service, C.TargetHeatingCoolingState, state);

        // A sensor that is not reporting reads 0: keep the last temperature shown
        const measuredTemp = this.myAir.getMeasuredTemp(this.zone, false);
        if (measuredTemp || this.myAir.noResponse) this.show(this.service, C.CurrentTemperature, measuredTemp);
        const setTemp = Number(this.myAir.getSetTemp(this.zone, false));
        if (setTemp || this.myAir.noResponse) this.show(this.service, C.TargetTemperature, setTemp);
    }
}

// A percentage zone, as a fan: On opens or closes it, Rotation Speed is its airflow.
class MyAirZoneAirflowPlugin extends MyAirAccessory {
    constructor(platform, accessory, myAir, zone, name) {
        super(platform, accessory, myAir, zone, zoneInformation(myAir, zone));
        const C = this.Characteristic;

        this.service = this.accessory.getService(this.Service.Fan) || this.accessory.addService(this.Service.Fan);
        this.service.setCharacteristic(C.Name, 'Airflow');
        if (name) this.nameService(this.service, name);

        this.service.getCharacteristic(C.On)
            .onGet(() => this.responding(() => this.myAir.getState(this.zone)))
            .onSet(value => this.responding(() => this.setState(value)));
        // MyAir airflow is 5 to 100% in steps of 5 (0 = off in HomeKit)
        this.service.getCharacteristic(C.RotationSpeed)
            .setProps({ minValue: 0, maxValue: 100, minStep: 5 })
            .onGet(() => this.responding(() => this.myAir.getAirflow(this.zone)))
            .onSet(value => this.responding(() => this.setAirflow(value)));

        this.startUpdating();
    }

    update() {
        this.show(this.service, this.Characteristic.On, this.myAir.getState(this.zone, false));
        this.show(this.service, this.Characteristic.RotationSpeed, this.myAir.getAirflow(this.zone, false));
    }

    setState(value) {
        this.myAir.setState(this.zone, value);
    }

    setAirflow(value) {
        this.myAir.setAirflow(this.zone, value);
    }
}

// The airflow of a zone with temperature control, as a fan next to
// its thermostat. Feedback only: MyAir sets the airflow to reach the set temperature.
// HomeKit requires a fan's On to be writable, so changes are accepted but not
// sent, and HomeKit then shows the actual values again.
class MyAirZoneAirflowFeedbackPlugin extends MyAirZoneAirflowPlugin {
    setState(value) {
        this.ignoreChange(value ? 'on' : 'off');
    }

    setAirflow(value) {
        this.ignoreChange(`airflow ${value}%`);
    }

    ignoreChange(what) {
        this.log.info(`Ignoring ${what} for the fan of zone ${this.myAir.zonestr(this.zone)}: it only shows the airflow, use the zone's thermostat`);
        setImmediate(() => this.update());
    }
}

// The system: a System switch (on while the aircon is on), a switch per mode (on
// for the current mode), the fan with a MyFan switch, and optionally Boost.
class MyAirPlugin extends MyAirAccessory {
    constructor(platform, accessory, myAir, name) {
        const system = myAir.state.system;
        super(platform, accessory, myAir, undefined, {
            Model: `${system.sysType}`,
            SerialNumber: `${system.mid}`,
            FirmwareRevision: `${system.myAppRev}`
        });
        const C = this.Characteristic;

        // A name set in HomeKit is kept
        this.service = this.accessory.getService(this.Service.Switch) || this.accessory.addService(this.Service.Switch);
        this.service.setCharacteristic(C.Name, 'System');
        if (name) this.nameService(this.service, 'System');
        this.service.getCharacteristic(C.On)
            .onGet(() => this.responding(() => this.myAir.getSystemState()))
            .onSet(value => this.responding(() => this.myAir.setSystemState(value)));

        this.modeServices = [
            ['heat', 'Heat'],
            ['cool', 'Cool'],
            ['dry', 'Dry'],
            ['myauto', 'MyAuto']
        ].map(([mode, modeName]) => {
            const subtype = `system-mode-${mode}`;
            const service = this.accessory.getServiceById(this.Service.Switch, subtype)
                || this.accessory.addService(this.Service.Switch, modeName, subtype);
            if (name) this.nameService(service, modeName);
            service.getCharacteristic(C.On)
                .onGet(() => this.responding(() => this.myAir.getSystemMode() === mode))
                .onSet(value => this.responding(() => {
                    if (value) {
                        this.myAir.setSystemMode(mode);
                    } else {
                        // A mode is left by choosing another: show the current mode again
                        setImmediate(() => this.update());
                    }
                }));
            return { mode, service };
        });

        // The fan runs with the system: turning it on or off, or its speed to 0,
        // does that to the system. In MyFan its speed is an estimate; setting one
        // ends MyFan.
        this.fanService = this.accessory.getServiceById(this.Service.Fan, 'system-fan')
            || this.accessory.addService(this.Service.Fan, 'Fan', 'system-fan');
        this.nameService(this.fanService, 'Fan');
        this.fanService.getCharacteristic(C.On)
            .onGet(() => this.responding(() => this.myAir.getSystemState()))
            .onSet(value => this.responding(() => this.myAir.setFanState(value)));
        this.fanService.getCharacteristic(C.RotationSpeed)
            .onGet(() => this.responding(() => this.myAir.getFanSpeed()))
            .onSet(value => this.responding(() => this.myAir.setFanSpeed(value)));

        this.fanAutoService = this.setUpSwitch('MyFan', 'system-fan-auto', true,
            () => this.myAir.isFanAuto(), value => this.myAir.setFanAuto(value));

        const showBoost = platform.config.boostSwitch === true;
        this.boostService = this.setUpSwitch('Boost', 'system-boost', showBoost,
            () => Boolean(this.myAir.boost),
            value => value ? this.myAir.startBoost() : this.myAir.endBoost('turned off in HomeKit'));

        // Boost is kept with the accessory, so that it still ends after a restart
        this.myAir.on('Boost', () => {
            this.accessory.context.boost = this.myAir.boost;
            this.platform.api.updatePlatformAccessories([this.accessory]);
        });
        if (this.accessory.context.boost) {
            this.myAir.resumeBoost(this.accessory.context.boost);
            if (!showBoost) this.myAir.endBoost('its switch is off in the settings');
        }

        this.startUpdating();
        // The estimated fan speed follows the zones
        this.myAir.on('Zone', () => this.updateFan());
    }

    // A switch that is there if `shown`; one from the cache is removed if not.
    setUpSwitch(name, subtype, shown, get, set) {
        const cached = this.accessory.getServiceById(this.Service.Switch, subtype);
        if (!shown) {
            if (cached) this.accessory.removeService(cached);
            return undefined;
        }
        const service = cached || this.accessory.addService(this.Service.Switch, name, subtype);
        this.nameService(service, name);
        service.getCharacteristic(this.Characteristic.On)
            .onGet(() => this.responding(get))
            .onSet(value => this.responding(() => set(value)));
        return service;
    }

    updateFan() {
        const C = this.Characteristic;
        this.show(this.fanService, C.On, this.myAir.getSystemState(false));
        this.show(this.fanService, C.RotationSpeed, this.myAir.getFanSpeed(false));
    }

    update() {
        const C = this.Characteristic;
        this.show(this.service, C.On, this.myAir.getSystemState(false));
        const mode = this.myAir.getSystemMode(false);
        for (const { mode: serviceMode, service } of this.modeServices) {
            this.show(service, C.On, serviceMode === mode);
        }
        this.updateFan();
        this.show(this.fanAutoService, C.On, this.myAir.isFanAuto());
        if (this.boostService) this.show(this.boostService, C.On, Boolean(this.myAir.boost));
    }
}

module.exports = {
    MyAirPlugin,
    MyAirZoneThermostatPlugin,
    MyAirZoneAirflowPlugin,
    MyAirZoneAirflowFeedbackPlugin
};
