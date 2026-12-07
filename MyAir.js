const EventEmitter = require('events');

class MyAir extends EventEmitter {
    constructor(url, log) {
        super();
        // Homebridge logger: adds timestamp and plugin prefix; debug only shows in debug mode
        this.log = log ?? {
            info: (...args) => console.log(...args),
            warn: (...args) => console.warn(...args),
            error: (...args) => console.error(...args),
            debug: () => {},
        };
        this.HTTP_TIMEOUT = 3000;
        this.FETCH_RETRIES = 2;
        this.CHANGE_DEBOUNCE = 3000;
        this.STATUS_SYNC_DELAY = 3000;
        this.POLL_INTERVAL = 3000;
        this.BACKGROUND_POLL_INTERVAL = 15000;

        this.url = url;
        this.state = {};
        this.statePrevious = {};
        this.pendingChanges = {};
        this.pendingChangesTimer;
        this.statusSyncTimer;
        this.pollTimer;
        this.backgroundPollTimer;
        this.pollPending = false;
        this.pollInFlight = false;
        this.changeVersion = 0;
        this.initialised;
        this.lastPollAt;
        this.connected;

        this.getAPI();
        this.backgroundPollTimer = setInterval(() => this.getAPI(), this.BACKGROUND_POLL_INTERVAL);
        this.backgroundPollTimer.unref();
    }

    async fetchJsonWithRetry(url) {
        for (let attempt = 0; attempt <= this.FETCH_RETRIES; attempt++) {
            const controller = new AbortController();
            let timedOut = false;
            const timeout = setTimeout(() => {
                timedOut = true;
                controller.abort();
            }, this.HTTP_TIMEOUT);

            try {
                const response = await fetch(url, { signal: controller.signal });
                const data = response.ok ? await response.json() : null;
                return { response, data };
            }
            catch (err) {
                const retryable = timedOut || err.name === 'TypeError';
                if (!retryable || attempt === this.FETCH_RETRIES) {
                    throw err;
                }

                this.log.debug(`Request ${timedOut ? 'timed out' : 'failed'}; retrying (${attempt + 1}/${this.FETCH_RETRIES})`);
            }
            finally {
                clearTimeout(timeout);
            }

            await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
        }
    }

    async getAPI() {
        if (this.pollInFlight) {
            this.pollPending = true;
            return false;
        }

        const elapsed = this.lastPollAt === undefined ? this.POLL_INTERVAL : Date.now() - this.lastPollAt;
        if (elapsed < this.POLL_INTERVAL) {
            this.pollPending = true;
            this.schedulePoll();
            return false;
        }

        clearTimeout(this.pollTimer);
        this.pollTimer = undefined;
        this.pollPending = false;
        this.lastPollAt = Date.now();
        this.pollInFlight = true;

        try {
            this.log.debug('Polling for status');

            const { response: res, data } = await this.fetchJsonWithRetry(this.url + '/getSystemData');
            if (res.ok) {
                if (data.aircons?.['ac1']?.info) { // Valid JSON result
                    this.statePrevious = this.state;
                    this.state = data;
                    this.reportConnected();

                    if (!this.initialised) {
                        this.initialised = true;
                        const info = data.aircons['ac1'].info;
                        this.log.info(`Connected to MyAir at ${this.url} (${Object.keys(data.aircons['ac1'].zones ?? {}).length} zones, system ${info.state}, mode ${info.mode})`);
                        this.emit('Initialised');
                    } else {
                        this.emitUpdates();
                    }
                } else {
                    this.reportDisconnected('the response is not valid MyAir system data');
                }
            } else {
                this.reportDisconnected(`HTTP ${res.status}`);
            }
        }
        catch (err) {
            this.reportDisconnected(this.describeError(err));
        }
        finally {
            this.pollInFlight = false;
            this.schedulePoll();
        }
    }

    // Log a lost connection once, and its recovery, instead of every failed poll.
    reportDisconnected(reason) {
        if (this.connected !== false) {
            this.log.warn(`Cannot reach MyAir at ${this.url} (${reason}); will keep retrying`);
        } else {
            this.log.debug(`MyAir still unreachable (${reason})`);
        }
        this.connected = false;
    }

    reportConnected() {
        if (this.connected === false) {
            this.log.info(`Connection to MyAir at ${this.url} restored`);
        }
        this.connected = true;
    }

    describeError(err) {
        if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timed out';
        return err.cause?.code ?? err.message;
    }

    schedulePoll() {
        if (!this.pollPending || this.pollTimer) return;

        const elapsed = Date.now() - this.lastPollAt;
        const delay = Math.max(0, this.POLL_INTERVAL - elapsed);
        this.pollTimer = setTimeout(() => {
            this.pollTimer = undefined;
            this.getAPI();
        }, delay);
    }

    setAPI(req) {
        let changes;
        try {
            changes = JSON.parse(req);
        }
        catch (err) {
            this.log.error(`Could not queue an invalid update request: ${err.message}`);
            return;
        }

        this.changeVersion++;
        clearTimeout(this.statusSyncTimer);
        this.statusSyncTimer = undefined;
        this.mergeChanges(this.pendingChanges, changes);
        clearTimeout(this.pendingChangesTimer);
        this.pendingChangesTimer = setTimeout(() => {
            this.flushChanges();
        }, this.CHANGE_DEBOUNCE);
    }

    mergeChanges(target, changes) {
        for (const [key, value] of Object.entries(changes)) {
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) {
                    target[key] = {};
                }
                this.mergeChanges(target[key], value);
            } else {
                target[key] = value;
            }
        }
    }

    // Constant zones can be opened and closed automatically by the system. A zone
    // open/close change therefore pushes every zone's cached open/close state and
    // the MyZone selection (as re-evaluated by setState, otherwise the cached one),
    // so the system ends up in the state the user saw and changed. System on/off
    // and mode are only sent when the user changed them, and other changes
    // (setpoints, airflow) are sent as-is so that a temporary constant-zone state
    // is not made permanent.
    withFullZoneState(changes) {
        const zoneChanges = changes.ac1?.zones ?? {};
        const hasZoneStateChange = Object.values(zoneChanges).some(zone => zone && 'state' in zone);
        if (!hasZoneStateChange) return changes;

        const aircon = this.state.aircons['ac1'];
        const fullState = { ac1: { zones: {} } };
        if (aircon.info.myZone !== undefined) {
            fullState.ac1.info = { myZone: aircon.info.myZone };
        }
        for (const [zoneId, zoneInfo] of Object.entries(aircon.zones)) {
            fullState.ac1.zones[zoneId] = { state: zoneInfo.state };
        }
        this.mergeChanges(fullState, changes);
        return fullState;
    }

    // Current system state with queued changes applied, so decisions made for a
    // new change take earlier, not yet sent changes into account.
    getEffectiveAircon() {
        const aircon = structuredClone(this.state.aircons['ac1']);
        if (this.pendingChanges.ac1) {
            this.mergeChanges(aircon, this.pendingChanges.ac1);
        }
        return aircon;
    }

    async flushChanges() {
        const changes = this.pendingChanges;
        const changeVersion = this.changeVersion;
        this.pendingChanges = {};
        this.pendingChangesTimer = undefined;

        if (Object.keys(changes).length === 0) return;

        const req = JSON.stringify(this.withFullZoneState(changes));
        try {
            this.log.debug(`Sending ${req}`);

            const { response: res, data } = await this.fetchJsonWithRetry(this.url + '/setAircon?json=' + req);
            if (res.ok) {
                if (data.ack && changeVersion === this.changeVersion) {
                    clearTimeout(this.statusSyncTimer);
                    this.statusSyncTimer = setTimeout(() => {
                        if (changeVersion === this.changeVersion) {
                            this.getAPI();
                        }
                    }, this.STATUS_SYNC_DELAY);
                }
                if (!data.ack) {
                    this.log.warn(`MyAir did not acknowledge the change: ${req}`);
                }
            } else {
                this.log.error(`Could not send change to MyAir (HTTP ${res.status}): ${req}`);
            }
        }
        catch (err) {
            this.log.error(`Could not send change to MyAir (${this.describeError(err)}): ${req}`);
        }
    }

    emitUpdates() {
        const mode = this.state.aircons['ac1'].info.mode;
        const previousMode = this.statePrevious.aircons['ac1'].info.mode;
        const systemState = this.state.aircons['ac1'].info.state;
        const previousSystemState = this.statePrevious.aircons['ac1'].info.state;
        if (systemState !== previousSystemState) {
            this.log.info(`MyAir reports system ${systemState}`);
        }
        if (mode !== previousMode) {
            this.log.info(`MyAir reports mode ${mode}`);
        }
        if (mode !== previousMode || systemState !== previousSystemState) {
            this.emit('SystemMode', mode, systemState);
        }

        for (var zone in this.state.aircons['ac1'].zones) {
            // System On/Off
            {
                const state = this.state.aircons['ac1'].info.state;
                const statePrevious = this.statePrevious.aircons['ac1'].info.state;

                if (state != statePrevious) {
                    this.emit('Mode', zone, this.getMode(zone, false));
                }
            }
            // System Mode
            {
                const state = this.state.aircons['ac1'].info.mode;
                const statePrevious = this.statePrevious.aircons['ac1'].info.mode;

                if (state != statePrevious) {
                    this.emit('Mode', zone, this.getMode(zone, false));
                }
            }
            // Zone Open/Close (only update when the system is on because otherwise the UI is mis-representative of the system state)
            if (this.state.aircons?.['ac1']?.info?.state == 'on') {
                const state = this.state.aircons?.['ac1']?.zones?.[zone]?.state;
                const statePrevious = this.statePrevious.aircons?.['ac1']?.zones?.[zone]?.state;

                if (state != statePrevious) {
                    this.log.info(`MyAir reports zone ${this.zonestr(zone)} ${state === 'open' ? 'open' : 'closed'}`);
                    this.emit('Mode', zone, this.getMode(zone, false));
                }
            }
            // Measured Temperature
            {
                const state = this.state.aircons?.['ac1']?.zones?.[zone]?.measuredTemp;
                const statePrevious = this.statePrevious.aircons?.['ac1']?.zones?.[zone]?.measuredTemp;

                if (state != statePrevious) {
                    this.log.debug(`MyAir reports zone ${this.zonestr(zone)} temperature ${state}°C`);
                    this.emit('MeasuredTemp', zone, this.getMeasuredTemp(zone, false));
                }
            }
            // Target Temperature
            {
                const state = this.state.aircons?.['ac1']?.zones?.[zone]?.setTemp;
                const statePrevious = this.statePrevious.aircons?.['ac1']?.zones?.[zone]?.setTemp;

                if (state != statePrevious) {
                    this.log.info(`MyAir reports zone ${this.zonestr(zone)} set temperature ${state}°C`);
                    this.emit('SetTemp', zone, this.getSetTemp(zone, false));
                }
            }
        }

        this.statePrevious = this.state;
    }

    getMeasuredTemp(zone, poll = true) {
        if (poll) this.getAPI();

        this.log.debug(`Returning measured temperature for zone ${this.zonestr(zone)} (${this.state.aircons['ac1'].zones[zone].measuredTemp})`);

        return this.state.aircons['ac1'].zones[zone].measuredTemp;
    }

    getSetTemp(zone, poll = true) {
        if (poll) this.getAPI();

        this.log.debug(`Returning set temperature for zone ${this.zonestr(zone)} (${this.state.aircons['ac1'].zones[zone].setTemp})`);

        return this.state.aircons['ac1'].zones[zone].setTemp;
    }

    setTemp(zone, temperature) {
        this.log.info(`Setting zone ${this.zonestr(zone)} temperature ${this.state.aircons['ac1'].zones[zone].setTemp}°C → ${temperature}°C`);

        this.setAPI(
            `{"ac1":{"zones":{"${zone}":{"setTemp":"${temperature}"}}}}`
        );
    }

    getSystemState(poll = true) {
        if (poll) this.getAPI();

        var state = false;

        if (this.state.aircons['ac1'].info.state == 'on') {
            state = true;
        }

        this.log.debug(`Returning system state (${state})`);

        return state;
    }

    getSystemMode(poll = true) {
        if (poll) this.getAPI();

        return this.state.aircons['ac1'].info.mode;
    }

    setSystemMode(mode) {
        const modes = ['heat', 'cool', 'dry', 'myauto'];
        if (!modes.includes(mode)) {
            throw new RangeError(`Unsupported MyAir system mode: ${mode}`);
        }

        this.log.info(`Setting system mode ${mode}`);
        this.emit('SystemMode', mode, this.state.aircons['ac1'].info.state);
        this.setAPI(JSON.stringify({ ac1: { info: { mode } } }));
    }

    setSystemState(state) {
        this.log.info(`Turning system ${state ? 'on' : 'off'}`);
        this.emit(
            'SystemMode',
            this.state.aircons['ac1'].info.mode,
            state ? 'on' : 'off'
        );

        if (state) {
            this.setAPI(`{"ac1":{"info":{"state":"on"}}}`);
        } else {
            this.setAPI(`{"ac1":{"info":{"state":"off"}}}`);
        }
    }

    getState(zone, poll = true) {
        if (poll) this.getAPI();

        var state = false;

        if (
            (this.state.aircons['ac1'].info.state == 'on') && 
            (this.state.aircons['ac1'].zones[zone].state == 'open')
        ) {
            state = true;
        }

        this.log.debug(`Returning open/close state for zone ${this.zonestr(zone)} (${state})`);

        return state;
    }

    setState(zone, state, poll = true) {
        // if (poll) this.getAPI();

        const info = {};
        const zoneState = { state: state ? 'open' : 'close' };
        const aircon = this.getEffectiveAircon();
        const zones = aircon.zones;

        if (state) {
            if (aircon.info.state !== 'on') {
                info.state = 'on';
            }
        } else {
            const currentZoneNumber = Number(zones[zone].number ?? zone.match(/\d+/)?.[0]);
            if (Number(aircon.info.myZone) === currentZoneNumber) {
                const replacement = Object.entries(zones).find(([zoneId, zoneInfo]) =>
                    zoneId !== zone &&
                    zoneInfo.type > 0 &&
                    zoneInfo.state === 'open' &&
                    Number.isFinite(zoneInfo.measuredTemp) &&
                    zoneInfo.measuredTemp > 0
                );

                if (replacement) {
                    const [replacementId, replacementInfo] = replacement;
                    info.myZone = Number(replacementInfo.number ?? replacementId.match(/\d+/)?.[0]);
                    this.log.info(`Moving MyZone from zone ${currentZoneNumber} to zone ${info.myZone} before closing it`);
                } else {
                    this.log.warn(`Cannot move MyZone away from zone ${currentZoneNumber}; no other open temperature-controlled zone has a valid measured temperature`);
                }
            }

            const allZonesOff = Object.entries(zones)
                .every(([zoneId, zoneInfo]) => zoneId === zone || zoneInfo.state === 'close');
            if (allZonesOff) {
                info.state = 'off';
            }
        }

        const systemNote = info.state ? ` (turning system ${info.state})` : '';
        this.log.info(`${state ? 'Opening' : 'Closing'} zone ${this.zonestr(zone)}${systemNote}`);

        const changes = { ac1: {} };
        if (Object.keys(info).length > 0) {
            changes.ac1.info = info;
        }
        changes.ac1.zones = { [zone]: zoneState };
        this.setAPI(JSON.stringify(changes));
    }

    getAirflow(zone, poll = true) {
        if (poll) this.getAPI();

        var value = 0;

        if (
            (this.state.aircons['ac1'].info.state == 'on') && 
            (this.state.aircons['ac1'].zones[zone].state == 'open')
        ) {
            value = this.state.aircons['ac1'].zones[zone].value;
        }

        this.log.debug(`Returning airflow value for zone ${this.zonestr(zone)} (${value}%)`);

        return value;
    }

    setAirflow(zone, value, poll = true) {
        // if (poll) this.getAPI();

        this.log.info(`Setting zone ${this.zonestr(zone)} airflow ${value}%`);

        this.setAPI(`{"ac1":{"zones":{"${zone}":{"value":"${value}"}}}}`);
        /*
        if (value) {
            if (this.state.aircons['ac1'].info.state != 'on') {
                this.setAPI(`{"ac1":{"info":{"state":"on"}}}`);
            }
            if (this.state.aircons['ac1'].zones[zone].state != 'open') {
                this.setAPI(`{"ac1":{"zones":{"${zone}":{"state":"open"}}}}`);
            }
            this.setAPI(`{"ac1":{"zones":{"${zone}":{"value":"${value}"}}}}`);
        } else {
            if (this.state.aircons['ac1'].zones[zone].state != 'close') {
                this.setAPI(`{"ac1":{"zones":"{${zone}":{"state":"close"}}}}`);
            }
        }
        */

        return value;
    }

    getMode(zone, poll = true) {
        if (poll) this.getAPI();

        var state = 0;

        if (
            (this.state.aircons['ac1'].info.state == 'on') && 
            (this.state.aircons['ac1'].zones[zone].state == 'open')
        ) {
            state = 1; // For on/off zones without temperature sensors, which will be represented as switches

            if (this.state.aircons['ac1'].zones[zone].type == 1) { // zones with temperature sensors, which will be represented as thermostats
                state = this.getSystemZoneMode();
            }
        }

        this.log.debug(`Returning state/mode for zone ${this.zonestr(zone)} (${state})`);

        return state;
    }

    // Zone heating/cooling state that reflects the system mode, which is controlled
    // independently from the zones (1 = heat, 2 = cool).
    getSystemZoneMode() {
        return ['cool', 'dry', 'myauto'].includes(this.state.aircons['ac1'].info.mode) ? 2 : 1;
    }

    // A zone's heat/cool/auto selection only opens the zone and off closes it; the
    // system mode is never changed from a zone.
    setMode(zone, mode, poll = true) {
        // if (poll) this.getAPI();

        this.log.debug(`Zone ${this.zonestr(zone)} heating/cooling state set to ${mode}; ${mode ? 'opening' : 'closing'} zone, system mode unchanged`);

        this.setState(zone, Boolean(mode), poll);
    }

    zonestr(zone) {
        if (this.state.aircons?.['ac1']?.zones?.[zone]?.name) {
            return `${zone.match(/\d+/g)} ${this.state.aircons['ac1'].zones[zone].name}`;
        }
    }
}

module.exports = {
    MyAir
};
