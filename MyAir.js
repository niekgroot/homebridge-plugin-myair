const EventEmitter = require('events');

class MyAir extends EventEmitter {
    constructor(url) {
        super();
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

                console.log(`MyAir request ${timedOut ? 'timed out' : 'failed'}; retrying (${attempt + 1}/${this.FETCH_RETRIES})`);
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
            console.log('MyAir Polling for status...');

            const { response: res, data } = await this.fetchJsonWithRetry(this.url + '/getSystemData');
            if (res.ok) {
                if (data.aircons?.['ac1']?.info) { // Valid JSON result
                    this.statePrevious = this.state;
                    this.state = data;

                    if (!this.initialised) {
                        this.initialised = true;
                        this.emit('Initialised');
                    } else {
                        this.emitUpdates();
                    }
                }
            } else {
                console.error(`MyAir status request failed with HTTP ${res.status}`);
            }
        }
        catch (err) {
            if (err.name === "TimeoutError" || err.name === "AbortError") {
                console.log("MyAir Operation timed out");
            } else {
                console.error(err);
            }
        }
        finally {
            this.pollInFlight = false;
            this.schedulePoll();
        }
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
            console.error('MyAir could not cache an invalid update request', err);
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
            console.log(`MyAir Making request: ${req}`);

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
            } else {
                console.error(`MyAir update request failed with HTTP ${res.status}`);
            }
        }
        catch (err) {
            if (err.name === "TimeoutError" || err.name === "AbortError") {
                console.log("MyAir Operation timed out");
            } else {
                console.error(err);
            }
        }
    }

    emitUpdates() {
        const mode = this.state.aircons['ac1'].info.mode;
        const previousMode = this.statePrevious.aircons['ac1'].info.mode;
        const systemState = this.state.aircons['ac1'].info.state;
        const previousSystemState = this.statePrevious.aircons['ac1'].info.state;
        if (mode !== previousMode || systemState !== previousSystemState) {
            this.emit('SystemMode', mode, systemState);
        }

        for (var zone in this.state.aircons['ac1'].zones) {
            // System On/Off
            {
                const state = this.state.aircons['ac1'].info.state;
                const statePrevious = this.statePrevious.aircons['ac1'].info.state;

                if (state != statePrevious) {
                    console.log(`MyAir Emitting mode update for zone ${this.zonestr(zone)} because of system on/off change (${state})`);
                    this.emit('Mode', zone, this.getMode(zone, false));
                }
            }
            // System Mode
            {
                const state = this.state.aircons['ac1'].info.mode;
                const statePrevious = this.statePrevious.aircons['ac1'].info.mode;

                if (state != statePrevious) {
                    console.log(`MyAir Emitting mode update for zone ${this.zonestr(zone)} because of system mode change (${state})`);
                    this.emit('Mode', zone, this.getMode(zone, false));
                }
            }
            // Zone Open/Close (only update when the system is on because otherwise the UI is mis-representative of the system state)
            if (this.state.aircons?.['ac1']?.info?.state == 'on') {
                const state = this.state.aircons?.['ac1']?.zones?.[zone]?.state;
                const statePrevious = this.statePrevious.aircons?.['ac1']?.zones?.[zone]?.state;

                if (state != statePrevious) {
                    console.log(`MyAir Emitting mode update for zone ${this.zonestr(zone)} (${state})`);
                    this.emit('Mode', zone, this.getMode(zone, false));
                }
            }
            // Measured Temperature
            {
                const state = this.state.aircons?.['ac1']?.zones?.[zone]?.measuredTemp;
                const statePrevious = this.statePrevious.aircons?.['ac1']?.zones?.[zone]?.measuredTemp;

                if (state != statePrevious) {
                    console.log(`MyAir Emitting measured temp change for zone ${this.zonestr(zone)} (${state})`);
                    this.emit('MeasuredTemp', zone, this.getMeasuredTemp(zone, false));
                }
            }
            // Target Temperature
            {
                const state = this.state.aircons?.['ac1']?.zones?.[zone]?.setTemp;
                const statePrevious = this.statePrevious.aircons?.['ac1']?.zones?.[zone]?.setTemp;

                if (state != statePrevious) {
                    console.log(`MyAir Emitting set temp change for zone ${this.zonestr(zone)} (${state})`);
                    this.emit('SetTemp', zone, this.getSetTemp(zone, false));
                }
            }
        }

        this.statePrevious = this.state;
    }

    getMeasuredTemp(zone, poll = true) {
        if (poll) this.getAPI();

        console.log(`MyAir Returning measured temperature for zone ${this.zonestr(zone)} (${this.state.aircons['ac1'].zones[zone].measuredTemp})`);

        this.getAPI();

        return this.state.aircons['ac1'].zones[zone].measuredTemp;
    }

    getSetTemp(zone, poll = true) {
        if (poll) this.getAPI();

        console.log(`MyAir Returning set temperature for zone ${this.zonestr(zone)} (${this.state.aircons['ac1'].zones[zone].setTemp})`);

        this.getAPI();

        return this.state.aircons['ac1'].zones[zone].setTemp;
    }

    setTemp(zone, temperature) {
        console.log(`MyAir Adjusting set temperature for zone ${this.zonestr(zone)} (${this.state.aircons['ac1'].zones[zone].setTemp} -> ${temperature})`);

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

        console.log(`MyAir Returning system state (${state})`);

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

        console.log(`MyAir Setting system mode (${mode})`);
        this.emit('SystemMode', mode, this.state.aircons['ac1'].info.state);
        this.setAPI(JSON.stringify({ ac1: { info: { mode } } }));
    }

    setSystemState(state) {
        console.log(`MyAir Setting system state (${state})`);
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

        console.log(`MyAir Returning open/close state for zone ${this.zonestr(zone)} (${state})`);

        return state;
    }

    setState(zone, state, poll = true) {
        // if (poll) this.getAPI();

        console.log(`MyAir Setting open/close state for zone ${this.zonestr(zone)} (${state})`);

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
                    console.log(`MyAir Replacing master zone ${currentZoneNumber} with zone ${info.myZone} before closing it`);
                } else {
                    console.warn(`MyAir Could not replace master zone ${currentZoneNumber}; no other active temperature-controlled zone has a valid measured temperature`);
                }
            }

            const allZonesOff = Object.entries(zones)
                .every(([zoneId, zoneInfo]) => zoneId === zone || zoneInfo.state === 'close');
            if (allZonesOff) {
                info.state = 'off';
            }
        }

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

        console.log(`MyAir Returning airflow value for zone ${this.zonestr(zone)} (${value}%)`);

        return value;
    }

    setAirflow(zone, value, poll = true) {
        // if (poll) this.getAPI();

        console.log(`MyAir Setting airflow value for zone ${this.zonestr(zone)} (${value}%)`);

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

        console.log(`MyAir Returning state/mode for zone ${this.zonestr(zone)} (${state})`);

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

        console.log(`MyAir Setting mode for zone ${this.zonestr(zone)} (${mode}); ${mode ? 'opening' : 'closing'} zone, system mode unchanged`);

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
