class MyAirZoneThermostatPlugin {
    constructor(platform, accessory, myAir, zone) {
        this.platform = platform;
        this.accessory = accessory;

        this.myAir = myAir;
        this.zone = zone;

        this.log = platform.log;
        this.config = platform.config;
        this.api = platform.api;

        this.Service = this.platform.Service;
        this.Characteristic = this.platform.Characteristic;

        // set accessory information
        this.accessory.getService(this.Service.AccessoryInformation)
            .setCharacteristic(this.Characteristic.Manufacturer, 'AdvantageAir')
            .setCharacteristic(this.Characteristic.Model, 'MyAir')
            .setCharacteristic(this.Characteristic.SerialNumber, `Zone ${myAir.zonestr(zone)}`);

        this.thermostatService = this.accessory.getService(this.Service.Thermostat) || this.accessory.addService(this.Service.Thermostat);
        this.thermostatService.setCharacteristic(this.Characteristic.Name, 'Thermostat');
        {
            this.thermostatService.getCharacteristic(this.Characteristic.CurrentHeatingCoolingState)
                .onGet(this.handleCurrentHeatingCoolingStateGet.bind(this));

            this.thermostatService.getCharacteristic(this.Characteristic.TargetHeatingCoolingState)
                .onGet(this.handleTargetHeatingCoolingStateGet.bind(this))
                .onSet(this.handleTargetHeatingCoolingStateSet.bind(this));

            this.thermostatService.getCharacteristic(this.Characteristic.CurrentTemperature)
                .onGet(this.handleCurrentTemperatureGet.bind(this));

            this.thermostatService.getCharacteristic(this.Characteristic.TargetTemperature)
                .onGet(this.handleTargetTemperatureGet.bind(this))
                .onSet(this.handleTargetTemperatureSet.bind(this));

            this.thermostatService.getCharacteristic(this.Characteristic.TemperatureDisplayUnits)
                .onGet(this.handleTemperatureDisplayUnitsGet.bind(this))
                .onSet(this.handleTemperatureDisplayUnitsSet.bind(this));

            // update characteristics with new values as they become available
            this.myAir
                .on('Mode', (zone, mode) => {
                    if (zone == this.zone) {
                        this.thermostatService.updateCharacteristic(this.Characteristic.CurrentHeatingCoolingState, this.handleCurrentHeatingCoolingStateGet());
                        this.thermostatService.updateCharacteristic(this.Characteristic.TargetHeatingCoolingState, this.handleTargetHeatingCoolingStateGet());
                    }
                })
                .on('MeasuredTemp', (zone, temperature) => {
                    if ((zone == this.zone) && temperature) {
                        this.thermostatService.updateCharacteristic(this.Characteristic.CurrentTemperature, this.handleCurrentTemperatureGet());
                    }
                })
                .on('SetTemp', (zone, temperature) => {
                    if ((zone == this.zone) && temperature) {
                        this.thermostatService.updateCharacteristic(this.Characteristic.TargetTemperature, this.handleTargetTemperatureGet());
                    }
                })
        }
    }

    /**
     * Handle requests to get the current value of the "Current Heating Cooling State" characteristic
     */
    handleCurrentHeatingCoolingStateGet() {
        this.log.debug('Triggered GET CurrentHeatingCoolingState');

        // set this to a valid value for CurrentHeatingCoolingState
        const currentValue = this.myAir.getMode(this.zone);

        return currentValue;
    }

    /**
     * Handle requests to get the current value of the "Target Heating Cooling State" characteristic
     */
    handleTargetHeatingCoolingStateGet() {
        this.log.debug('Triggered GET TargetHeatingCoolingState');

        // set this to a valid value for TargetHeatingCoolingState
        const currentValue = this.myAir.getMode(this.zone);

        return currentValue;
    }

    /**
     * Handle requests to set the "Target Heating Cooling State" characteristic
     */
    handleTargetHeatingCoolingStateSet(value) {
        this.log.debug('Triggered SET TargetHeatingCoolingState:' + value);

        this.myAir.setMode(this.zone, value);

        // The zone's heat/cool state is feedback of the independently controlled
        // system mode, so revert a heat/cool/auto selection to the actual mode.
        if (value) {
            const systemZoneMode = this.myAir.getSystemZoneMode();
            if (value !== systemZoneMode) {
                setImmediate(() => {
                    this.thermostatService.updateCharacteristic(this.Characteristic.TargetHeatingCoolingState, systemZoneMode);
                });
            }
        }
    }

    /**
     * Handle requests to get the current value of the "Current Temperature" characteristic
     */
    handleCurrentTemperatureGet() {
        this.log.debug('Triggered GET CurrentTemperature');

        var currentValue = this.myAir.getMeasuredTemp(this.zone);

        if (this.thermostatService.getCharacteristic(this.Characteristic.TemperatureDisplayUnits).value == this.Characteristic.TemperatureDisplayUnits.FAHRENHEIT) {
            currentValue = currentValue * 9/5 + 32;
        }

        return currentValue;
    }

    /**
     * Handle requests to get the current value of the "Target Temperature" characteristic
     */
    handleTargetTemperatureGet() {
        this.log.debug('Triggered GET TargetTemperature');

        var currentValue = this.myAir.getSetTemp(this.zone);
        if (!currentValue) return new Error('Not available');

        if (this.thermostatService.getCharacteristic(this.Characteristic.TemperatureDisplayUnits).value == this.Characteristic.TemperatureDisplayUnits.FAHRENHEIT) {
            currentValue = currentValue * 9/5 + 32;
        }

        return currentValue;
    }

    /**
     * Handle requests to set the "Target Temperature" characteristic
     */
    handleTargetTemperatureSet(value) {
        this.log.debug('Triggered SET TargetTemperature:' + value);

        this.myAir.setTemp(this.zone, value);
    }

    /**
     * Handle requests to get the current value of the "Temperature Display Units" characteristic
     */
    handleTemperatureDisplayUnitsGet() {
        this.log.debug('Triggered GET TemperatureDisplayUnits');

        // set this to a valid value for TemperatureDisplayUnits
        const currentValue = this.thermostatService.getCharacteristic(this.Characteristic.TemperatureDisplayUnits).value;

        return currentValue;
    }

    /**
     * Handle requests to set the "Temperature Display Units" characteristic
     */
    handleTemperatureDisplayUnitsSet(value) {
        this.log.debug('Triggered SET TemperatureDisplayUnits:' + value);

        this.thermostatService.getCharacteristic(this.Characteristic.TemperatureDisplayUnits).updateValue(value);
        this.thermostatService.updateCharacteristic(this.Characteristic.CurrentTemperature, this.handleCurrentTemperatureGet());
        this.thermostatService.updateCharacteristic(this.Characteristic.CurrentTemperature, this.handleTergetTemperatureGet());
    }
}

class MyAirZoneAirflowPlugin {
    constructor(platform, accessory, myAir, zone) {
        this.platform = platform;
        this.accessory = accessory;

        this.myAir = myAir;
        this.zone = zone;

        this.log = platform.log;
        this.config = platform.config;
        this.api = platform.api;

        this.Service = this.platform.Service;
        this.Characteristic = this.platform.Characteristic;

        // set accessory information
        this.accessory.getService(this.Service.AccessoryInformation)
            .setCharacteristic(this.Characteristic.Manufacturer, 'AdvantageAir')
            .setCharacteristic(this.Characteristic.Model, 'MyAir')
            .setCharacteristic(this.Characteristic.SerialNumber, `Zone ${myAir.zonestr(zone)}`);

        this.fanService = this.accessory.getService(this.Service.Fan) || this.accessory.addService(this.Service.Fan);
        this.fanService.setCharacteristic(this.Characteristic.Name, 'Airflow');
        {
            this.fanService.getCharacteristic(this.Characteristic.On)
                .onGet(this.handleFanOnGet.bind(this))
                .onSet(this.handleFanOnSet.bind(this));
            this.fanService.getCharacteristic(this.Characteristic.RotationSpeed)
                .onGet(this.handleFanRotationSpeedGet.bind(this))
                .onSet(this.handleFanRotationSpeedSet.bind(this));
        }
    }

    handleFanOnGet() {
        this.log.debug('Triggered GET On');

        return this.myAir.getState(this.zone);
    }

    handleFanOnSet(value) {
        this.log.debug('Triggered SET On:', value);

        this.myAir.setState(this.zone, value);
    }

    handleFanRotationSpeedGet() {
        this.log.debug('Triggered GET On');

        return this.myAir.getAirflow(this.zone);
    }

    handleFanRotationSpeedSet(value) {
        this.log.debug('Triggered SET On:', value);

        this.myAir.setAirflow(this.zone, value)
    }
}

class MyAirPlugin {
    constructor(platform, accessory, myAir) {
        this.platform = platform;
        this.accessory = accessory;

        this.myAir = myAir;

        this.log = platform.log;
        this.config = platform.config;
        this.api = platform.api;

        this.Service = this.platform.Service;
        this.Characteristic = this.platform.Characteristic;

        // set accessory information
        this.accessory.getService(this.Service.AccessoryInformation)
            .setCharacteristic(this.Characteristic.Manufacturer, 'AdvantageAir')
            .setCharacteristic(this.Characteristic.Model, `${this.myAir.state.system.sysType}`)
            .setCharacteristic(this.Characteristic.SerialNumber, `${this.myAir.state.system.mid}`)
            .setCharacteristic(this.Characteristic.FirmwareRevision, `${this.myAir.state.system.myAppRev}`);

        this.service = this.accessory.getService(this.Service.Switch) || this.accessory.addService(this.Service.Switch);
        this.service.setCharacteristic(this.Characteristic.Name, `AC Off`);

        this.service.getCharacteristic(this.Characteristic.On)
            .onGet(this.handleOnGet.bind(this))
            .onSet(this.handleOnSet.bind(this));

        this.systemModeServices = [
            ['heat', 'AC Heat'],
            ['cool', 'AC Cool'],
            ['dry', 'AC Dry'],
            ['myauto', 'AC MyAuto']
        ].map(([mode, name]) => {
            const subtype = `system-mode-${mode}`;
            const service = this.accessory.getServiceById(this.Service.Switch, subtype)
                || this.accessory.addService(this.Service.Switch, name, subtype);
            service.getCharacteristic(this.Characteristic.On)
                .onGet(() => this.myAir.getSystemMode() === mode)
                .onSet(value => {
                    if (value) this.myAir.setSystemMode(mode);
                });

            return { mode, service };
        });

        this.myAir.on('SystemMode', this.updateSystemModeIndicators.bind(this));
        this.updateSystemModeIndicators(
            this.myAir.getSystemMode(false),
            this.myAir.getSystemState(false) ? 'on' : 'off'
        );
    }

    updateSystemModeIndicators(mode, systemState) {
        const systemOn = systemState === 'on';
        this.service.updateCharacteristic(this.Characteristic.On, systemOn);

        for (const systemMode of this.systemModeServices) {
            systemMode.service.updateCharacteristic(
                this.Characteristic.On,
                systemMode.mode === mode
            );
        }
    }

    handleOnGet() {
        return this.myAir.getSystemState();
    }

    handleOnSet(value) {
        this.myAir.setSystemState(value);
    }
}

module.exports = {
    MyAirPlugin, 
    MyAirZoneThermostatPlugin, 
    MyAirZoneAirflowPlugin
}
