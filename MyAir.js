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
        this.SEND_INTERVAL = 15000;     // minimum time between sends, for MyAir to apply changes
        this.POLL_INTERVAL = 3000;
        this.BACKGROUND_POLL_INTERVAL = 15000;
        this.FAILURES_BEFORE_WARNING = 3; // failed status reads in a row before warning

        this.url = url;
        this.state = {};
        this.statePrevious = {};
        this.pendingChanges = {};
        this.pendingChangesTimer;
        this.sent;                      // changes sent less than SEND_INTERVAL ago
        this.holdTimer;
        this.sending = false;
        this.pollTimer;
        this.backgroundPollTimer;
        this.pollPending = false;
        this.pollInFlight = false;
        this.initialised;
        this.lastPollAt;
        this.connected;
        this.failedPolls = 0;           // failed status reads in a row
        this.lastUnexpectedResponse;    // shape of the last unexpected response that was logged

        this.getAPI();
        this.backgroundPollTimer = setInterval(() => this.getAPI(), this.BACKGROUND_POLL_INTERVAL);
        this.backgroundPollTimer.unref();
    }

    async fetchJsonWithRetry(url, retries = this.FETCH_RETRIES) {
        for (let attempt = 0; attempt <= retries; attempt++) {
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
                if (!retryable || attempt === retries) {
                    throw err;
                }

                this.log.debug(`Request ${timedOut ? 'timed out' : 'failed'}; retrying (${attempt + 1}/${retries})`);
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

        let ok = false;
        try {
            this.log.debug('Polling for status');

            const { response: res, data } = await this.fetchJsonWithRetry(this.url + '/getSystemData');
            if (res.ok) {
                if (data?.aircons?.['ac1']?.info) { // Valid JSON result
                    ok = true;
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
                    this.logUnexpectedResponse(data);
                    this.reportPollFailed('the response is not valid MyAir system data');
                }
            } else {
                this.reportPollFailed(`HTTP ${res.status}`);
            }
        }
        catch (err) {
            this.reportPollFailed(this.describeError(err));
        }
        finally {
            this.pollInFlight = false;
            if (!ok) this.pollPending = true; // retry after POLL_INTERVAL instead of the background interval
            this.schedulePoll();
        }
        return ok;
    }

    // MyAir occasionally answers with something other than its system data, and
    // is fine again at the next read. A single failed read keeps the last good
    // state and is retried shortly; only several in a row count as a lost
    // connection.
    reportPollFailed(reason) {
        this.failedPolls++;
        if (this.failedPolls === this.FAILURES_BEFORE_WARNING) {
            this.log.warn(`Cannot reach MyAir at ${this.url} (${reason}, ${this.failedPolls} reads in a row); will keep retrying`);
            this.connected = false;
        } else {
            this.log.debug(`MyAir status read failed (${reason}, ${this.failedPolls} in a row)`);
        }
    }

    reportConnected() {
        if (this.connected === false) {
            this.log.info(`Connection to MyAir at ${this.url} restored`);
        } else if (this.failedPolls > 0) {
            this.log.debug(`MyAir status read succeeded after ${this.failedPolls} failed`);
        }
        this.connected = true;
        this.failedPolls = 0;
    }

    // Log what MyAir returned instead of its system data, to find out what it is.
    // Logged at info when its shape differs from the last one logged, else debug.
    logUnexpectedResponse(data) {
        const text = JSON.stringify(data) ?? String(data);
        const shape = data && typeof data === 'object'
            ? `keys: ${Object.keys(data).sort().join(', ') || 'none'}; aircons: ${Object.keys(data.aircons ?? {}).join(', ') || 'none'}; ac1: ${Object.keys(data.aircons?.ac1 ?? {}).join(', ') || 'none'}`
            : `type: ${typeof data}`;
        const message = `MyAir returned unexpected data (${shape}, ${text.length} chars): ${text.slice(0, 300)}`;
        if (shape !== this.lastUnexpectedResponse) {
            this.lastUnexpectedResponse = shape;
            this.log.info(message);
        } else {
            this.log.debug(message);
        }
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

        this.mergeChanges(this.pendingChanges, changes);
        clearTimeout(this.pendingChangesTimer);
        this.pendingChangesTimer = setTimeout(() => {
            this.pendingChangesTimer = undefined;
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

    // Zone ids of MyAir's constant zones (info.constant1-3 hold zone numbers, 0 = none).
    getConstantZones() {
        const aircon = this.state.aircons['ac1'];
        const numbers = [aircon.info.constant1, aircon.info.constant2, aircon.info.constant3]
            .map(Number)
            .filter(number => number > 0);
        return new Set(Object.entries(aircon.zones)
            .filter(([zoneId, zoneInfo]) => numbers.includes(Number(zoneInfo.number ?? zoneId.match(/\d+/)?.[0])))
            .map(([zoneId]) => zoneId));
    }

    // Zone changes in the order MyAir should process them. MyAir appears to only
    // treat a constant zone as opened by the user when the open arrives while the
    // zone is closed: if closing other zones first makes MyAir open the constant
    // zone automatically, the user's open is ignored and MyAir closes the zone
    // again later. So: constant zones being opened, other zones being opened,
    // other zones being closed, constant zones being closed, then zones with only
    // setpoint/airflow changes.
    orderZoneChanges(changes) {
        const zones = changes.ac1?.zones;
        if (!zones) return changes;

        const constantZones = this.getConstantZones();
        const rank = ([zoneId, zone]) => {
            const constant = constantZones.has(zoneId);
            if (zone.state === 'open') return constant ? 0 : 1;
            if (zone.state === 'close') return constant ? 3 : 2;
            return 4;
        };
        const ordered = Object.entries(zones)
            .map((entry, index) => ({ entry, index }))
            .sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
            .map(({ entry }) => entry);
        return { ...changes, ac1: { ...changes.ac1, zones: Object.fromEntries(ordered) } };
    }

    // Changes the user made that MyAir may not have applied yet: the ones sent
    // in the last SEND_INTERVAL, overridden by changes queued since.
    getRequested() {
        const requested = {};
        if (this.sent) this.mergeChanges(requested, this.sent);
        this.mergeChanges(requested, this.pendingChanges);
        return requested.ac1 ?? {};
    }

    // The state as the user expects it: the reported state with requested changes
    // applied. Used for HomeKit values and for decisions about new changes, so
    // neither jumps back while MyAir is still applying changes. Constant zones are
    // shown as MyAir reports them, including automatic opens.
    getView() {
        const aircon = structuredClone(this.state.aircons['ac1']);
        this.mergeChanges(aircon, this.getRequested());
        return aircon;
    }

    sameValue(a, b) {
        if (a == b) return true;
        return a !== '' && b !== '' && a !== null && b !== null && Number(a) === Number(b);
    }

    // The requested values in `expected` that `actual` does not have.
    findUnapplied(expected, actual) {
        const result = {};
        for (const [key, value] of Object.entries(expected)) {
            if (value && typeof value === 'object') {
                const nested = this.findUnapplied(value, actual?.[key] ?? {});
                if (Object.keys(nested).length > 0) result[key] = nested;
            } else if (!this.sameValue(value, actual?.[key])) {
                result[key] = value;
            }
        }
        return result;
    }

    // Read the status now rather than waiting for the poll interval.
    async pollNow() {
        while (this.pollInFlight) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        this.lastPollAt = undefined;
        return await this.getAPI();
    }

    // Leave out requested values MyAir already has: only what is necessary is
    // actioned. Sending e.g. "on" while the system is already on makes MyAir
    // re-evaluate its constant zones and close one that was requested open. (An
    // open of a constant zone MyAir already opened by itself would not make it the
    // user's choice either.)
    withoutUnchanged(changes) {
        const aircon = this.state.aircons['ac1'];
        const result = structuredClone(changes);
        const info = result.ac1?.info ?? {};
        for (const key of Object.keys(info)) {
            if (this.sameValue(info[key], aircon.info[key])) delete info[key];
        }
        for (const [zoneId, zone] of Object.entries(result.ac1?.zones ?? {})) {
            for (const key of ['state', 'setTemp', 'value']) {
                if (key in zone && this.sameValue(zone[key], aircon.zones[zoneId]?.[key])) delete zone[key];
            }
            if (Object.keys(zone).length === 0) delete result.ac1.zones[zoneId];
        }
        if (result.ac1?.info && Object.keys(result.ac1.info).length === 0) delete result.ac1.info;
        if (result.ac1?.zones && Object.keys(result.ac1.zones).length === 0) delete result.ac1.zones;
        if (result.ac1 && Object.keys(result.ac1).length === 0) delete result.ac1;
        return result;
    }

    // MyAir acknowledges a change straight away but takes a while to apply it, and
    // a change sent in the meantime can be overridden by the earlier one. So
    // changes are sent at most once every SEND_INTERVAL; changes made in between
    // are queued. Changes are never resent: ones MyAir does not apply are assumed
    // not to be actionable (and resending would only wear the zone motors).
    flushChanges() {
        if (Object.keys(this.pendingChanges).length === 0) return;
        if (this.holdTimer || this.sending) {
            this.log.debug('Holding queued changes until MyAir has had time to apply the previous ones');
            return;
        }
        this.sendChanges();
    }

    async sendChanges() {
        this.sending = true;
        if (this.lastPollAt === undefined || Date.now() - this.lastPollAt > this.POLL_INTERVAL) {
            await this.pollNow(); // compare against the current state, not a stale one
        }

        const changes = this.orderZoneChanges(this.withoutUnchanged(this.pendingChanges));
        this.pendingChanges = {};
        this.sending = false;
        if (Object.keys(changes).length === 0) {
            this.log.info('Nothing to send; MyAir already has the requested values');
            this.refreshAccessories();
            return;
        }

        this.sent = changes;
        this.holdTimer = setTimeout(() => this.endHold(), this.SEND_INTERVAL);

        // Only the requested changes are sent; zones the user did not change are
        // left alone (constant zones are otherwise managed by MyAir).
        const req = JSON.stringify(changes);
        this.log.info(`Sending: ${req}`);

        try {
            const { response: res, data } = await this.fetchJsonWithRetry(this.url + '/setAircon?json=' + req, 0);
            if (!res.ok) {
                this.log.warn(`MyAir did not accept the changes (HTTP ${res.status}); not resending`);
            } else if (!data?.ack) {
                this.log.warn('MyAir did not acknowledge the changes; not resending');
            }
        }
        catch (err) {
            this.log.warn(`MyAir did not accept the changes (${this.describeError(err)}); not resending`);
        }
    }

    // After SEND_INTERVAL: read the status, log whether MyAir applied the sent
    // changes, show the actual state in HomeKit, and send any queued changes.
    async endHold() {
        let read = await this.pollNow();
        if (!read) { // one more try shortly after an unexpected response
            await new Promise(resolve => setTimeout(resolve, this.POLL_INTERVAL));
            read = await this.pollNow();
        }

        const unapplied = read ? this.findUnapplied(this.sent, this.state.aircons) : {};

        // MyAir keeps a constant zone open while it needs it; that is expected.
        const unappliedZones = unapplied.ac1?.zones ?? {};
        for (const zoneId of this.getConstantZones()) {
            if (unappliedZones[zoneId]?.state === 'close') {
                this.log.info(`MyAir kept constant zone ${this.zonestr(zoneId)} open because it needs it`);
                delete unappliedZones[zoneId].state;
                if (Object.keys(unappliedZones[zoneId]).length === 0) delete unappliedZones[zoneId];
            }
        }
        if (unapplied.ac1?.zones && Object.keys(unapplied.ac1.zones).length === 0) delete unapplied.ac1.zones;
        if (unapplied.ac1 && Object.keys(unapplied.ac1).length === 0) delete unapplied.ac1;

        if (!read) {
            this.log.warn('Could not read the MyAir status to check whether the changes were applied');
        } else if (Object.keys(unapplied).length === 0) {
            this.log.info(`MyAir applied the changes within ${this.SEND_INTERVAL / 1000}s`);
        } else {
            this.log.warn(`MyAir has not applied ${JSON.stringify(unapplied)} after ${this.SEND_INTERVAL / 1000}s; not resending`);
        }

        this.sent = undefined;
        this.holdTimer = undefined;
        this.refreshAccessories();
        if (!this.pendingChangesTimer) this.flushChanges();
    }

    refreshAccessories() {
        this.emit('SystemMode', this.getSystemMode(false), this.getSystemState(false) ? 'on' : 'off');
        for (const zone in this.state.aircons['ac1'].zones) {
            this.emit('Mode', zone, this.getMode(zone, false));
            this.emit('SetTemp', zone, this.getSetTemp(zone, false));
        }
    }

    emitUpdates() {
        const aircon = this.state.aircons['ac1'];
        const previous = this.statePrevious.aircons['ac1'];
        const requested = this.getRequested();
        const constantZones = this.getConstantZones();

        // Changes the system made by itself are logged at info; ones that confirm
        // or contradict a change still being applied only at debug.
        const report = (path, value, message) => {
            const expected = path.reduce((obj, key) => obj?.[key], requested);
            if (expected === undefined) {
                this.log.info(`MyAir reports ${message}`);
            } else if (this.sameValue(expected, value)) {
                this.log.debug(`MyAir confirms ${message}`);
            } else {
                this.log.debug(`MyAir reports ${message}; waiting for requested ${expected}`);
            }
        };

        const systemChanged = aircon.info.state !== previous.info.state;
        const modeChanged = aircon.info.mode !== previous.info.mode;
        if (systemChanged) report(['info', 'state'], aircon.info.state, `system ${aircon.info.state}`);
        if (modeChanged) report(['info', 'mode'], aircon.info.mode, `mode ${aircon.info.mode}`);
        if (systemChanged || modeChanged) {
            this.emit('SystemMode', this.getSystemMode(false), this.getSystemState(false) ? 'on' : 'off');
        }

        for (const zone in aircon.zones) {
            const now = aircon.zones[zone];
            const before = previous.zones?.[zone] ?? {};
            const name = this.zonestr(zone);
            let modeUpdate = systemChanged || modeChanged;

            // Zone Open/Close (only update when the system is on because otherwise the UI is mis-representative of the system state)
            if (aircon.info.state == 'on' && now.state != before.state) {
                const automatic = constantZones.has(zone) && requested.zones?.[zone]?.state === undefined;
                if (automatic) {
                    this.log.info(`MyAir ${now.state === 'open' ? 'opened' : 'closed'} constant zone ${name} automatically`);
                } else {
                    report(['zones', zone, 'state'], now.state, `zone ${name} ${now.state === 'open' ? 'open' : 'closed'}`);
                }
                modeUpdate = true;
            }
            if (modeUpdate) {
                this.emit('Mode', zone, this.getMode(zone, false));
            }
            if (now.measuredTemp != before.measuredTemp) {
                this.log.debug(`MyAir reports zone ${name} temperature ${now.measuredTemp}°C`);
                this.emit('MeasuredTemp', zone, this.getMeasuredTemp(zone, false));
            }
            if (now.setTemp != before.setTemp) {
                report(['zones', zone, 'setTemp'], now.setTemp, `zone ${name} set temperature ${now.setTemp}°C`);
                this.emit('SetTemp', zone, this.getSetTemp(zone, false));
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

        const setTemp = this.getView().zones[zone].setTemp;
        this.log.debug(`Returning set temperature for zone ${this.zonestr(zone)} (${setTemp})`);

        return setTemp;
    }

    setTemp(zone, temperature) {
        this.log.info(`Setting zone ${this.zonestr(zone)} temperature ${this.getView().zones[zone].setTemp}°C → ${temperature}°C`);

        this.setAPI(
            `{"ac1":{"zones":{"${zone}":{"setTemp":"${temperature}"}}}}`
        );
    }

    getSystemState(poll = true) {
        if (poll) this.getAPI();

        const state = this.getView().info.state == 'on';

        this.log.debug(`Returning system state (${state})`);

        return state;
    }

    getSystemMode(poll = true) {
        if (poll) this.getAPI();

        return this.getView().info.mode;
    }

    setSystemMode(mode) {
        const modes = ['heat', 'cool', 'dry', 'myauto'];
        if (!modes.includes(mode)) {
            throw new RangeError(`Unsupported MyAir system mode: ${mode}`);
        }

        this.log.info(`Setting system mode ${mode}`);
        this.setAPI(JSON.stringify({ ac1: { info: { mode } } }));
        this.emit('SystemMode', mode, this.getView().info.state);
    }

    setSystemState(state) {
        this.log.info(`Turning system ${state ? 'on' : 'off'}`);
        this.setAPI(JSON.stringify({ ac1: { info: { state: state ? 'on' : 'off' } } }));
        this.emit('SystemMode', this.getView().info.mode, state ? 'on' : 'off');
    }

    getState(zone, poll = true) {
        if (poll) this.getAPI();

        const aircon = this.getView();
        const state = aircon.info.state == 'on' && aircon.zones[zone].state == 'open';

        this.log.debug(`Returning open/close state for zone ${this.zonestr(zone)} (${state})`);

        return state;
    }

    setState(zone, state, poll = true) {
        // if (poll) this.getAPI();

        const info = {};
        const zoneState = { state: state ? 'open' : 'close' };
        const aircon = this.getView();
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

            // Constant zones MyAir keeps open by itself do not keep the system on;
            // ones the user is opening right now do.
            const constantZones = this.getConstantZones();
            const requestedZones = this.getRequested().zones ?? {};
            const allZonesOff = Object.entries(zones)
                .every(([zoneId, zoneInfo]) => zoneId === zone || zoneInfo.state === 'close'
                    || (constantZones.has(zoneId) && requestedZones[zoneId]?.state !== 'open'));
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

        const aircon = this.getView();
        let value = 0;

        if (aircon.info.state == 'on' && aircon.zones[zone].state == 'open') {
            value = aircon.zones[zone].value;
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

        const aircon = this.getView();
        let state = 0;

        if (aircon.info.state == 'on' && aircon.zones[zone].state == 'open') {
            state = 1; // For on/off zones without temperature sensors, which will be represented as switches

            if (aircon.zones[zone].type == 1) { // zones with temperature sensors, which will be represented as thermostats
                state = this.getSystemZoneMode();
            }
        }

        this.log.debug(`Returning state/mode for zone ${this.zonestr(zone)} (${state})`);

        return state;
    }

    // Zone heating/cooling state that reflects the system mode, which is controlled
    // independently from the zones (1 = heat, 2 = cool).
    getSystemZoneMode() {
        return ['cool', 'dry', 'myauto'].includes(this.getView().info.mode) ? 2 : 1;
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
