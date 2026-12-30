const EventEmitter = require('events');

// MyAir's fan settings and the top of the HomeKit speed band for each: up to 33%
// is low, up to 66% medium, above that high.
const FAN_SPEEDS = { low: 33, medium: 66, high: 100 };
// Boost ends when every zone is this close to its set temperature (°C)
const BOOST_MARGIN = 1;

class MyAir extends EventEmitter {
    constructor(url, log, { noResponseAfter, turnOnWithZone, constantZoneControl } = {}) {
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
        // MyAir is shown as it was until it has not answered for this long; then
        // HomeKit shows No Response
        const seconds = Number(noResponseAfter ?? 30);
        this.NO_RESPONSE_AFTER = (seconds >= 0 && seconds <= 300 ? seconds : 30) * 1000;

        // Options, both on unless switched off in the settings
        this.turnOnWithZone = turnOnWithZone !== false;           // opening a zone turns the system on
        this.constantZoneControl = constantZoneControl !== false; // HomeKit can open and close constant zones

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
        this.silentSince;               // when MyAir stopped answering
        this.noResponse = false;        // shown in HomeKit as No Response
        this.lastUnexpectedResponse;    // shape of the last unexpected response that was logged
        this.zoneGroups = [];           // [{ name, primary, members }], see setZoneGroups
        this.groupTargets = {};         // member zone id -> what it was last set to follow, see syncZoneGroups
        this.syncingGroups = false;
        this.speedSet = false;          // the last fan change was a speed, see setFanState
        this.boost;                     // while Boost is on: { fan, closed }, what to go back to, see startBoost

        // Events for the accessories, which read the values they show with the
        // getters below: 'Initialised' (first status read), 'System' (system
        // on/off, mode or fan), 'Boost' (started or ended), 'Zone' (zone id: anything about that zone), 'Responding'
        // (noResponse changed). Every zone
        // accessory listens to 'System' and 'Zone', so lift Node's default limit
        // of 10 listeners per event.
        this.setMaxListeners(100);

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
                        this.checkZoneGroups();
                        this.emit('Initialised');
                    } else {
                        this.emitUpdates();
                    }
                    this.syncZoneGroups();
                    this.checkBoost();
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
    // is fine again at the next read. A failed read keeps the last good state and
    // is retried shortly; only after NO_RESPONSE_AFTER does HomeKit show No Response.
    reportPollFailed(reason) {
        const now = Date.now();
        this.silentSince ??= now;
        this.log.debug(`MyAir status read failed (${reason})`);
        if (this.noResponse || now - this.silentSince < this.NO_RESPONSE_AFTER) return;
        this.noResponse = true;
        const seconds = Math.round((now - this.silentSince) / 1000);
        this.log.warn(`No answer from MyAir at ${this.url}${seconds ? ` for ${seconds} seconds` : ''} (${reason}); HomeKit shows No Response`);
        this.emit('Responding');
    }

    // MyAir answered: end a gap, and log it
    reportConnected() {
        if (this.silentSince === undefined) return;
        const seconds = Math.round((Date.now() - this.silentSince) / 1000);
        this.silentSince = undefined;
        if (!this.noResponse) {
            this.log.debug(`MyAir did not answer for ${seconds} seconds`);
            return;
        }
        this.noResponse = false;
        this.log.info(`MyAir is answering again, after ${seconds} seconds without an answer`);
        this.emit('Responding');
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

    // Queue changes ({ ac1: { info, zones } }) to send after CHANGE_DEBOUNCE.
    queueChanges(changes) {
        this.mergeChanges(this.pendingChanges, changes);
        clearTimeout(this.pendingChangesTimer);
        this.pendingChangesTimer = setTimeout(() => {
            this.pendingChangesTimer = undefined;
            this.flushChanges();
        }, this.CHANGE_DEBOUNCE);

        // A change to a primary zone is sent together with its members following it.
        if (!this.syncingGroups) this.syncZoneGroups();
        this.checkBoost();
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

    // A zone's number (z09 -> 9), as used by info.myZone and info.constant1-3.
    zoneNumber(zone) {
        return Number(this.state.aircons['ac1'].zones[zone]?.number ?? zone.match(/\d+/)?.[0]);
    }

    // Whether a zone has temperature control (a sensor): type 0 is a percentage
    // zone, any other type is temperature controlled.
    isTemperatureZone(zone) {
        return Number(this.state.aircons['ac1'].zones[zone]?.type) > 0;
    }

    // Zone ids of MyAir's constant zones (info.constant1-3 hold zone numbers, 0 = none).
    getConstantZones() {
        const info = this.state.aircons['ac1'].info;
        const numbers = [info.constant1, info.constant2, info.constant3]
            .map(Number)
            .filter(number => number > 0);
        return new Set(Object.keys(this.state.aircons['ac1'].zones)
            .filter(zone => numbers.includes(this.zoneNumber(zone))));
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
            const { response: res, data } = await this.fetchJsonWithRetry(`${this.url}/setAircon?json=${encodeURIComponent(req)}`, 0);
            if (!res.ok) {
                this.log.warn(`MyAir did not accept the changes (HTTP ${res.status}); not resending`);
            } else if (data?.ack === false) {
                // e.g. {"ack":false,"reason":"Failed to parse message"}; the API
                // documentation has {} for an accepted change, newer apps {"ack":true}
                this.log.warn(`MyAir did not accept the changes (${data.reason ?? 'no reason given'}); not resending`);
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
        this.checkBoost();
        if (!this.pendingChangesTimer) this.flushChanges();
    }

    // Have every accessory show the current values again.
    refreshAccessories() {
        this.emit('System');
        for (const zone in this.state.aircons['ac1'].zones) this.emit('Zone', zone);
    }

    // Zone groups: the member zones of a group follow its primary zone. MyAir's
    // own zone grouping needs a CB9 or later control board; this does the same
    // with the documented zone commands. HomeKit changes to members are
    // ignored; a change on the touchscreen stays until the primary zone changes.
    //
    // Checks the configured groups' shape; the zone ids are checked once the
    // zones are known (checkZoneGroups). A zone can be in one group only.
    setZoneGroups(groups) {
        this.zoneGroups = [];
        if (groups === undefined || groups === null) return;
        if (!Array.isArray(groups)) {
            this.log.warn('Ignoring zoneGroups in the configuration: it is not a list');
            return;
        }

        const used = new Map(); // zone id -> name of the group it is in
        groups.forEach((group, index) => {
            const name = typeof group?.name === 'string' && group.name.trim() ? group.name.trim() : `Group ${index + 1}`;
            const primary = typeof group?.primary === 'string' ? group.primary.trim() : '';
            const members = Array.isArray(group?.members)
                ? [...new Set(group.members.filter(zone => typeof zone === 'string' && zone && zone !== primary))]
                : [];

            if (!primary || members.length === 0) {
                this.log.warn(`Ignoring zone group "${name}": it needs a primary zone and at least one member zone`);
                return;
            }
            const clash = [primary, ...members].find(zone => used.has(zone));
            if (clash) {
                this.log.warn(`Ignoring zone group "${name}": zone ${clash} is already in zone group "${used.get(clash)}"`);
                return;
            }

            for (const zone of [primary, ...members]) used.set(zone, name);
            this.zoneGroups.push({ name, primary, members });
        });
    }

    // Check the groups against MyAir's zones and log them. As in MyAir's own zone
    // grouping, a member must be a zone without a temperature sensor and not a
    // constant zone (both are set by the installer): such a zone is never the
    // MyZone, and MyAir does not open or close it by itself. Other members are
    // left out; the primary zone can be any zone.
    checkZoneGroups() {
        const zones = this.state.aircons['ac1'].zones ?? {};
        const constantZones = this.getConstantZones();
        const unsuitable = zone => {
            if (!zones[zone]) return 'MyAir has no such zone';
            if (this.isTemperatureZone(zone)) return 'it has a temperature sensor';
            if (constantZones.has(zone)) return 'it is a constant zone';
            return undefined;
        };

        this.zoneGroups = this.zoneGroups.filter(group => {
            if (!zones[group.primary]) {
                this.log.warn(`Ignoring zone group "${group.name}": MyAir has no zone ${group.primary}`);
                return false;
            }
            group.members = group.members.filter(zone => {
                const reason = unsuitable(zone);
                if (reason) {
                    this.log.warn(`Zone group "${group.name}": leaving out zone ${this.zonestr(zone)}, which cannot follow another zone: ${reason}`);
                }
                return !reason;
            });
            if (group.members.length === 0) {
                this.log.warn(`Ignoring zone group "${group.name}": it has no member zones that can follow`);
                return false;
            }

            const members = group.members.map(zone => this.zonestr(zone)).join(', ');
            this.log.info(`Zone group "${group.name}": zone ${members} follow${group.members.length === 1 ? 's' : ''} zone ${this.zonestr(group.primary)}`);
            return true;
        });
    }

    // HomeKit changes to a zone that follows a group are ignored (changes on the
    // touchscreen are not: they stay until the primary zone next changes).
    // HomeKit shows the zone's state again once it has applied the ignored value.
    ignoreFollowingZone(zone, what) {
        const group = this.zoneGroups.find(entry => entry.members.includes(zone));
        if (!group) return false;

        this.log.info(`Ignoring ${what} for zone ${this.zonestr(zone)}: it follows zone ${this.zonestr(group.primary)} in zone group "${group.name}"`);
        setImmediate(() => this.emit('Zone', zone));
        return true;
    }

    // HomeKit changes to a constant zone are ignored if the settings say so.
    ignoreConstantZone(zone, what) {
        if (this.constantZoneControl || !this.getConstantZones().has(zone)) return false;

        this.log.info(`Ignoring ${what} for constant zone ${this.zonestr(zone)}: constant zone control is off in the settings`);
        setImmediate(() => this.emit('Zone', zone));
        return true;
    }

    // The zones that follow this zone, if it is the primary zone of a group.
    followers(zone) {
        return this.zoneGroups.find(entry => entry.primary === zone)?.members ?? [];
    }

    // What the members are set to when their primary zone changes: its
    // open/closed state, and while it is open its airflow.
    groupTarget(primary) {
        return primary.state === 'open' ? { state: 'open', value: primary.value } : { state: 'close' };
    }

    // When what a primary zone passes on to its members changes (or at startup),
    // queue changes that make the members match it. The primary zone is taken as
    // the user expects it (requested changes included), so a change to it is sent
    // together with its members. Members are not set otherwise: a change made to
    // one on the touchscreen stays until the primary zone changes.
    syncZoneGroups() {
        if (!this.initialised || this.zoneGroups.length === 0) return;

        const view = this.getView();
        const changes = {};
        const notes = [];

        for (const group of this.zoneGroups) {
            const target = this.groupTarget(view.zones[group.primary]);
            const key = JSON.stringify(target);

            for (const member of group.members) {
                if (this.groupTargets[member] === key) continue; // the primary zone has not changed
                this.groupTargets[member] = key;

                const change = {};
                for (const [field, value] of Object.entries(target)) {
                    if (!this.sameValue(value, view.zones[member][field])) change[field] = value;
                }
                if (Object.keys(change).length === 0) continue;

                changes[member] = change;
                const description = target.state === 'open' ? `open, ${target.value}%` : 'closed';
                notes.push(`zone ${this.zonestr(member)} to ${description}`);
            }
        }

        if (Object.keys(changes).length === 0) return;

        this.log.info(`Zone groups: setting ${notes.join('; ')}`);
        this.syncingGroups = true;
        try {
            this.queueChanges({ ac1: { zones: changes } });
        } finally {
            this.syncingGroups = false;
        }
    }

    // After a status read: log what changed and tell the accessories. Changes
    // MyAir made by itself are logged at info; ones that confirm or contradict a
    // change still being applied only at debug.
    emitUpdates() {
        const aircon = this.state.aircons['ac1'];
        const previous = this.statePrevious.aircons['ac1'];
        const requested = this.getRequested();
        const constantZones = this.getConstantZones();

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

        const stateChanged = aircon.info.state !== previous.info.state;
        const modeChanged = aircon.info.mode !== previous.info.mode;
        if (stateChanged) report(['info', 'state'], aircon.info.state, `system ${aircon.info.state}`);
        if (modeChanged) report(['info', 'mode'], aircon.info.mode, `mode ${aircon.info.mode}`);
        const fanChanged = aircon.info.fan !== previous.info.fan;
        if (fanChanged) report(['info', 'fan'], aircon.info.fan, `fan ${aircon.info.fan}`);
        const autoModeChanged = aircon.info.myAutoModeCurrentSetMode !== previous.info.myAutoModeCurrentSetMode;
        if (autoModeChanged && aircon.info.mode === 'myauto') {
            this.log.info(`MyAir reports MyAuto changed to ${aircon.info.myAutoModeCurrentSetMode}`);
        }
        if (stateChanged || modeChanged || fanChanged || autoModeChanged) this.emit('System');

        for (const zone in aircon.zones) {
            const now = aircon.zones[zone];
            const before = previous.zones?.[zone] ?? {};
            const name = this.zonestr(zone);
            let changed = false;

            if (now.state != before.state) {
                changed = true;
                // Only logged while the system is on: zones are shown closed while it is off
                if (aircon.info.state == 'on') {
                    const automatic = constantZones.has(zone) && requested.zones?.[zone]?.state === undefined;
                    if (automatic) {
                        this.log.info(`MyAir ${now.state === 'open' ? 'opened' : 'closed'} constant zone ${name} automatically`);
                    } else {
                        report(['zones', zone, 'state'], now.state, `zone ${name} ${now.state === 'open' ? 'open' : 'closed'}`);
                    }
                }
            }
            if (now.measuredTemp != before.measuredTemp) {
                changed = true;
                this.log.debug(`MyAir reports zone ${name} temperature ${now.measuredTemp}°C`);
            }
            if (now.setTemp != before.setTemp) {
                changed = true;
                report(['zones', zone, 'setTemp'], now.setTemp, `zone ${name} set temperature ${now.setTemp}°C`);
            }
            if (now.value != before.value) {
                changed = true;
                this.log.debug(`MyAir reports zone ${name} airflow ${now.value}%`);
            }
            if (changed) this.emit('Zone', zone);
        }
    }

    getMeasuredTemp(zone, poll = true) {
        if (poll) this.getAPI();

        const measuredTemp = this.state.aircons['ac1'].zones[zone].measuredTemp;
        this.log.debug(`Returning measured temperature for zone ${this.zonestr(zone)} (${measuredTemp})`);

        return measuredTemp;
    }

    getSetTemp(zone, poll = true) {
        if (poll) this.getAPI();

        const setTemp = this.getView().zones[zone].setTemp;
        this.log.debug(`Returning set temperature for zone ${this.zonestr(zone)} (${setTemp})`);

        return setTemp;
    }

    // MyAir takes whole degrees only and drops a fraction (stores 23 for 23.5);
    // the plugin does the same, else the check after sending would report it
    // unapplied. Measured temperatures do have halves and are not changed.
    setTemp(zone, requested) {
        const temperature = Math.trunc(Number(requested));
        const rounded = temperature !== Number(requested) ? ` (${requested}°C; MyAir takes whole degrees)` : '';
        this.log.info(`Setting zone ${this.zonestr(zone)} temperature ${this.getView().zones[zone].setTemp}°C → ${temperature}°C${rounded}`);

        this.queueChanges({ ac1: { zones: { [zone]: { setTemp: temperature } } } });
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

    // What the system is doing: its mode, or in MyAuto the one MyAuto has chosen.
    getActiveMode() {
        const { mode, myAutoModeCurrentSetMode } = this.getView().info;
        return mode === 'myauto' ? myAutoModeCurrentSetMode : mode;
    }

    setSystemMode(mode) {
        const modes = ['heat', 'cool', 'dry', 'myauto'];
        if (!modes.includes(mode)) {
            throw new RangeError(`Unsupported MyAir system mode: ${mode}`);
        }

        this.log.info(`Setting system mode ${mode}`);
        this.queueChanges({ ac1: { info: { mode } } });
        this.emit('System');
    }

    setSystemState(state) {
        this.log.info(`Turning system ${state ? 'on' : 'off'}`);
        this.queueChanges({ ac1: { info: { state: state ? 'on' : 'off' } } });
        this.emit('System');
    }

    // Whether MyAir sets the fan speed itself: MyFan (autoAA), or the aircon
    // unit's own auto on a system without MyFan.
    isFanAuto() {
        return /^auto/i.test(this.getView().info.fan);
    }

    // The airflow of the open zones as a percentage of all zones being fully open.
    // MyAir does not report the fan speed in MyFan, only that it follows the open
    // zones, so this is an indication of it.
    estimateFanSpeed() {
        const zones = Object.values(this.getView().zones);
        const airflow = zones
            .filter(zone => zone.state === 'open')
            .reduce((total, zone) => total + (Number(zone.value) || 0), 0);
        return zones.length ? Math.min(100, Math.round(airflow / zones.length)) : 0;
    }

    // The fan speed as shown: 0 while the system is off, an estimate in MyFan,
    // else the top of the low, medium or high band.
    getFanSpeed(poll = true) {
        if (poll) this.getAPI();

        const { state, fan } = this.getView().info;
        if (state !== 'on') return 0;
        return this.isFanAuto() ? this.estimateFanSpeed() : FAN_SPEEDS[fan] ?? 0;
    }

    fanForSpeed(speed) {
        return Object.keys(FAN_SPEEDS).find(fan => speed <= FAN_SPEEDS[fan]) ?? 'high';
    }

    // The fan runs with the system, so turning it on or off does that to the
    // system. HomeKit also sends On with a speed: only a change is passed on.
    setFanState(on) {
        // A speed not sent yet was only passed while sliding to 0
        if (!on && this.speedSet) delete this.pendingChanges.ac1?.info?.fan;
        this.speedSet = false;
        if (Boolean(on) !== this.getSystemState(false)) this.setSystemState(on);
    }

    // Set the fan to low, medium or high, which also ends MyFan; 0 turns the
    // system off. HomeKit may send the speed it shows again, e.g. when the slider is
    // touched: in MyFan that is the estimate, and not a choice of speed.
    setFanSpeed(speed) {
        setImmediate(() => this.emit('System')); // shows the speed of the band, or the actual one again
        if (!(Number(speed) > 0)) {
            this.setFanState(false);
            return;
        }
        const auto = this.isFanAuto();
        if (auto && Number(speed) === this.getFanSpeed(false)) return;

        const fan = this.fanForSpeed(Number(speed));
        if (fan === this.getView().info.fan) return;
        this.log.info(`Setting fan ${fan} (${speed}%)${auto ? ', which turns MyFan off' : ''}`);
        this.speedSet = true;
        this.queueChanges({ ac1: { info: { fan } } });
    }

    // MyFan on or off. Off goes to the speed nearest to what MyFan was estimated at.
    setFanAuto(on) {
        if (Boolean(on) === this.isFanAuto()) return;

        const auto = this.state.aircons['ac1'].info.aaAutoFanModeEnabled ? 'autoAA' : 'auto';
        const fan = on ? auto : this.fanForSpeed(this.estimateFanSpeed());
        this.speedSet = false;
        this.log.info(`Turning MyFan ${on ? 'on' : 'off'} (fan ${fan})`);
        this.queueChanges({ ac1: { info: { fan } } });
        this.emit('System');
    }

    // The open temperature-controlled zones that are still more than BOOST_MARGIN
    // from their set temperature. While cooling or heating only the side still to
    // go counts: a zone that is past its set temperature is there.
    zonesAwayFromTarget() {
        const { zones } = this.getView();
        const mode = this.getActiveMode();
        return Object.keys(zones).filter(zone => {
            const measured = Number(zones[zone].measuredTemp);
            const target = Number(zones[zone].setTemp);
            // A sensor that is not reporting reads 0
            if (zones[zone].state !== 'open' || !this.isTemperatureZone(zone) || !(measured > 0) || !(target > 0)) return false;
            const above = measured - target;
            const gap = mode === 'cool' || mode === 'dry' ? above : mode === 'heat' ? -above : Math.abs(above);
            return gap > BOOST_MARGIN;
        });
    }

    // Boost: the fan on high and the constant zones closed, until every open
    // temperature-controlled zone is close to its set temperature. The constant
    // zones are closed once: MyAir may open them again when it needs them. One
    // with temperature control is left alone, as it is being heated or cooled too.
    startBoost() {
        if (this.boost) return;

        const { info, zones } = this.getView();
        const away = this.zonesAwayFromTarget();
        if (info.state !== 'on' || away.length === 0) {
            const reason = info.state !== 'on' ? 'the system is off'
                : `no open zone is more than ${BOOST_MARGIN}°C from its set temperature`;
            this.log.info(`Not starting Boost: ${reason}`);
            setImmediate(() => this.emit('System'));
            return;
        }

        const closed = [...this.getConstantZones()]
            .filter(zone => zones[zone].state === 'open' && !this.isTemperatureZone(zone));
        const closing = closed.length ? `, closing constant zone ${closed.map(zone => this.zonestr(zone)).join(', ')}` : '';
        this.log.info(`Starting Boost: fan high${closing}, until zone ${away.map(zone => this.zonestr(zone)).join(', ')} is within ${BOOST_MARGIN}°C`);

        this.boost = { fan: info.fan, closed };
        const changes = { info: { fan: 'high' } };
        if (closed.length) changes.zones = Object.fromEntries(closed.map(zone => [zone, { state: 'close' }]));
        this.queueChanges({ ac1: changes });
        this.emit('Boost');
        this.emit('System');
        for (const zone of closed) this.emit('Zone', zone);
    }

    // Go back to the fan setting from before Boost, unless it was changed since,
    // and open the constant zones that Boost closed.
    endBoost(reason, { keepFan = false } = {}) {
        if (!this.boost) return;

        const { fan, closed } = this.boost;
        this.boost = undefined;
        const { zones } = this.getView();
        const opening = closed.filter(zone => zones[zone]?.state === 'close');
        this.log.info(`Ending Boost: ${reason}`);

        const changes = {};
        if (!keepFan) changes.info = { fan };
        if (opening.length) changes.zones = Object.fromEntries(opening.map(zone => [zone, { state: 'open' }]));
        if (Object.keys(changes).length) this.queueChanges({ ac1: changes });
        this.emit('Boost');
        this.emit('System');
        for (const zone of opening) this.emit('Zone', zone);
    }

    // End Boost when it is done, or when the user changed the fan or turned the
    // system off, in HomeKit or on the touchscreen.
    checkBoost() {
        if (!this.boost) return;

        const { info } = this.getView();
        if (info.fan !== 'high') {
            this.endBoost(`the fan is on ${info.fan}`, { keepFan: true });
        } else if (info.state !== 'on') {
            this.endBoost('the system is off');
        } else if (this.zonesAwayFromTarget().length === 0) {
            this.endBoost(`every open zone is within ${BOOST_MARGIN}°C of its set temperature`);
        }
    }

    // Continue a Boost that was on when Homebridge stopped.
    resumeBoost(boost) {
        this.boost = { fan: boost.fan, closed: [...boost.closed] };
        this.log.info('Boost was on when Homebridge stopped');
        this.checkBoost();
    }

    // Whether a zone is shown as on: open while the system is on.
    getState(zone, poll = true) {
        if (poll) this.getAPI();

        const aircon = this.getView();
        const state = aircon.info.state == 'on' && aircon.zones[zone].state == 'open';

        this.log.debug(`Returning open/close state for zone ${this.zonestr(zone)} (${state})`);

        return state;
    }

    setState(zone, state) {
        const what = state ? 'open' : 'close';
        if (this.ignoreFollowingZone(zone, what) || this.ignoreConstantZone(zone, what)) return;

        // A constant zone the user changes during Boost is theirs: Boost leaves it so
        if (this.boost?.closed.includes(zone)) {
            this.boost.closed = this.boost.closed.filter(zoneId => zoneId !== zone);
            this.emit('Boost');
        }

        const info = {};
        const zoneState = { state: state ? 'open' : 'close' };
        const aircon = this.getView();
        const zones = aircon.zones;

        if (state) {
            if (aircon.info.state !== 'on') {
                if (this.turnOnWithZone) {
                    info.state = 'on';
                } else {
                    this.log.info(`The system stays off: zone ${this.zonestr(zone)} is shown as on once the system is on`);
                    setImmediate(() => this.emit('Zone', zone));
                }
            }
        } else {
            // MyAir reopens the MyZone if it is closed; moving the MyZone to
            // another open zone first lets the close stay.
            const currentZoneNumber = this.zoneNumber(zone);
            if (Number(aircon.info.myZone) === currentZoneNumber) {
                const replacement = Object.keys(zones).find(zoneId =>
                    zoneId !== zone &&
                    this.isTemperatureZone(zoneId) &&
                    zones[zoneId].state === 'open' &&
                    Number.isFinite(zones[zoneId].measuredTemp) &&
                    zones[zoneId].measuredTemp > 0
                );

                if (replacement) {
                    info.myZone = this.zoneNumber(replacement);
                    this.log.info(`Moving MyZone from zone ${currentZoneNumber} to zone ${info.myZone} before closing it`);
                } else {
                    this.log.warn(`Cannot move MyZone away from zone ${currentZoneNumber}; no other open temperature-controlled zone has a valid measured temperature`);
                }
            }

            // Constant zones MyAir keeps open by itself do not keep the system on;
            // ones the user is opening right now do. Zones that follow the zone
            // being closed close with it.
            const constantZones = this.getConstantZones();
            const requestedZones = this.getRequested().zones ?? {};
            const followers = this.followers(zone);
            const allZonesOff = Object.entries(zones)
                .every(([zoneId, zoneInfo]) => zoneId === zone || zoneInfo.state === 'close'
                    || (constantZones.has(zoneId) && requestedZones[zoneId]?.state !== 'open')
                    || followers.includes(zoneId));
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
        this.queueChanges(changes);
        if (info.state) this.emit('System'); // the system switch, and other zones shown on or off with it
    }

    // A zone's airflow as shown: its value while it is on, else 0.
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

    setAirflow(zone, value) {
        if (this.ignoreFollowingZone(zone, `airflow ${value}%`) || this.ignoreConstantZone(zone, `airflow ${value}%`)) return value;

        // HomeKit sends 0 together with turning the zone off, which closes it;
        // MyAir keeps zones at 5% or more.
        if (!(Number(value) > 0)) {
            this.log.debug(`Not setting zone ${this.zonestr(zone)} airflow ${value}%; closing the zone is handled by On`);
            return value;
        }

        // MyAir airflow is 5 to 100%, in steps of 5.
        const airflow = Math.min(100, Math.max(5, Math.round(Number(value) / 5) * 5));
        const adjusted = airflow !== Number(value) ? ` (${value}%; MyAir takes 5 to 100% in steps of 5)` : '';
        this.log.info(`Setting zone ${this.zonestr(zone)} airflow ${airflow}%${adjusted}`);

        this.queueChanges({ ac1: { zones: { [zone]: { value: airflow } } } });

        return airflow;
    }

    // A zone for logs: "09 Kitchen", or the zone id if MyAir has no such zone.
    zonestr(zone) {
        const name = this.state.aircons?.['ac1']?.zones?.[zone]?.name;
        return name ? `${zone.match(/\d+/)?.[0] ?? zone} ${name}` : zone;
    }
}

module.exports = {
    MyAir
};
