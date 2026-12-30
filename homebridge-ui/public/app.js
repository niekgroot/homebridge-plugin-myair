// Custom settings page. Changes are passed to the Homebridge settings window with
// updatePluginConfig(); its Save button writes them to the config.
const PLATFORM_NAME = 'MyAirHomebridgePlugin';
const DEFAULT_ADDRESS = '172.16.3.30';
const DEFAULT_NAME = 'MyAir'; // shown as the log prefix
const DEFAULT_NO_RESPONSE = 30; // seconds

const addressInput = document.getElementById('ip-address');
const noResponseInput = document.getElementById('no-response-after');
const noResponseProblem = document.getElementById('no-response-problem');
// On/off options: [setting, checkbox, default]
const options = [
    ['boostSwitch', document.getElementById('boost-switch'), false],
    ['showZoneAirflow', document.getElementById('show-zone-airflow'), true],
    ['turnOnWithZone', document.getElementById('turn-on-with-zone'), true],
    ['constantZoneControl', document.getElementById('constant-zone-control'), true]
];
const testButton = document.getElementById('test-connection');
const status = document.getElementById('request-status');
const groupsContainer = document.getElementById('zone-groups');
const groupsHint = document.getElementById('zone-groups-hint');
const addGroupButton = document.getElementById('add-group');

let configs = null; // all platform configs of this plugin, as loaded
let zones = null;   // zones from the last test: [{ id, name, sensor, constant }]
let groups = [];    // zone groups being edited: [{ name, primary, members }]

function setStatus(message, kind = '') {
    status.textContent = message;
    status.className = `mt-2 ${kind === 'error' ? 'text-danger' : kind === 'ok' ? 'text-success' : 'note'}`;
}

function zoneNumber(id, zone) {
    return Number(zone?.number ?? id.match(/\d+/)?.[0]);
}

function zonesFromData(data) {
    const aircon = data.aircons.ac1;
    const info = aircon.info ?? {};
    const constants = [info.constant1, info.constant2, info.constant3].map(Number).filter(number => number > 0);
    return Object.entries(aircon.zones ?? {})
        .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
        .map(([id, zone]) => ({
            id,
            name: zone.name || id,
            sensor: Number(zone.type) > 0,
            constant: constants.includes(zoneNumber(id, zone))
        }));
}

// The zones to choose from: the tested ones, or else the ones the groups name.
function availableZones() {
    if (zones) return zones;
    const ids = new Set(groups.flatMap(group => [group.primary, ...group.members]).filter(Boolean));
    return [...ids].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map(id => ({ id, name: id, sensor: false, constant: false }));
}

function zoneLabel(zone) {
    return zone.name === zone.id ? zone.id : `${zone.name} (${zone.id})`;
}

// Zone id -> index of the group it is in.
function zonesInGroups() {
    const used = new Map();
    groups.forEach((group, index) => {
        for (const id of [group.primary, ...group.members]) {
            if (id) used.set(id, index);
        }
    });
    return used;
}

function element(tag, properties = {}, children = []) {
    const node = document.createElement(tag);
    Object.assign(node, properties);
    for (const child of children) node.append(child);
    return node;
}

function isComplete(group) {
    return Boolean(group.primary) && group.members.length > 0;
}

// The seconds entered, the default if empty, or undefined if not valid.
function noResponseAfter() {
    const text = noResponseInput.value.trim();
    if (!text) return noResponseInput.validity?.badInput ? undefined : DEFAULT_NO_RESPONSE;
    const seconds = Number(text);
    return Number.isInteger(seconds) && seconds >= 0 && seconds <= 300 ? seconds : undefined;
}

// Pass the settings and the complete groups to the settings window.
async function updateConfig() {
    if (!configs) return;
    let config = configs.find(entry => entry.platform === PLATFORM_NAME);
    if (!config) {
        config = { platform: PLATFORM_NAME, name: DEFAULT_NAME };
        configs.push(config);
    }
    config.ipAddress = addressInput.value.trim();

    const seconds = noResponseAfter();
    noResponseProblem.textContent = seconds === undefined
        ? `No Response after must be 0 to 300 whole seconds; until then ${DEFAULT_NO_RESPONSE} is used.` : '';
    if (seconds === undefined || seconds === DEFAULT_NO_RESPONSE) delete config.noResponseAfter;
    else config.noResponseAfter = seconds;

    for (const [setting, checkbox, standard] of options) {
        if (checkbox.checked === standard) delete config[setting];
        else config[setting] = checkbox.checked;
    }

    const zoneGroups = groups
        .map((group, index) => ({
            name: group.name.trim() || `Group ${index + 1}`, // as the name field's placeholder
            primary: group.primary,
            members: [...group.members]
        }))
        .filter(isComplete);
    if (zoneGroups.length > 0) {
        config.zoneGroups = zoneGroups;
    } else {
        delete config.zoneGroups;
    }

    try {
        await homebridge.updatePluginConfig(configs);
    } catch (error) {
        setStatus(`Could not update the configuration: ${error.message}`, 'error');
    }
}

// Re-render after a change to the groups, and pass it on.
function changed() {
    renderGroups();
    updateConfig();
}

function renderGroups() {
    const list = availableZones();
    const used = zonesInGroups();
    groupsContainer.replaceChildren();

    groupsHint.textContent = zones ? '' : 'Test the connection to choose zones by name.';

    groups.forEach((group, index) => {
        const body = element('div', { className: 'card-body' });
        groupsContainer.append(element('div', { className: 'card mb-3' }, [body]));

        // Name
        const nameId = `group-${index}-name`;
        const nameInput = element('input', {
            className: 'form-control', id: nameId, type: 'text', value: group.name, placeholder: `Group ${index + 1}`
        });
        nameInput.addEventListener('input', () => {
            group.name = nameInput.value;
            updateConfig();
        });
        body.append(element('div', { className: 'mb-2' }, [
            element('label', { className: 'form-label', htmlFor: nameId, textContent: 'Group name' }),
            nameInput
        ]));

        // Primary zone
        const primaryId = `group-${index}-primary`;
        const primarySelect = element('select', { className: 'form-select', id: primaryId });
        primarySelect.append(element('option', { value: '', textContent: 'Choose the zone to follow…' }));
        for (const zone of list) {
            const inOtherGroup = used.has(zone.id) && used.get(zone.id) !== index;
            primarySelect.append(element('option', {
                value: zone.id,
                textContent: zoneLabel(zone) + (inOtherGroup ? ' — in another group' : ''),
                disabled: inOtherGroup || group.members.includes(zone.id)
            }));
        }
        primarySelect.value = group.primary || '';
        primarySelect.addEventListener('change', () => {
            group.primary = primarySelect.value;
            group.members = group.members.filter(id => id !== group.primary);
            changed();
        });
        body.append(element('div', { className: 'mb-2' }, [
            element('label', { className: 'form-label', htmlFor: primaryId, textContent: 'Primary zone' }),
            primarySelect
        ]));

        // Member zones
        const members = element('div', { className: 'mb-2' }, [
            element('div', { className: 'form-label', textContent: 'Member zones (follow the primary zone)' })
        ]);
        for (const zone of list) {
            if (zone.id === group.primary) continue;
            const inOtherGroup = used.has(zone.id) && used.get(zone.id) !== index;
            const checkboxId = `group-${index}-member-${zone.id}`;
            const checkbox = element('input', {
                className: 'form-check-input',
                type: 'checkbox',
                id: checkboxId,
                checked: group.members.includes(zone.id),
                // as in MyAir's own zone grouping, zones with a sensor and constant
                // zones cannot follow (a ticked one can still be unticked)
                disabled: (inOtherGroup || zone.sensor || zone.constant) && !group.members.includes(zone.id)
            });
            checkbox.addEventListener('change', () => {
                group.members = checkbox.checked
                    ? [...group.members, zone.id]
                    : group.members.filter(id => id !== zone.id);
                changed();
            });

            const notes = [];
            if (inOtherGroup) notes.push('in another group');
            if (zone.sensor) notes.push('has a temperature sensor');
            if (zone.constant) notes.push('constant zone');
            members.append(element('div', { className: 'form-check' }, [
                checkbox,
                element('label', {
                    className: 'form-check-label',
                    htmlFor: checkboxId,
                    textContent: zoneLabel(zone) + (notes.length ? ` — ${notes.join(', ')}` : '')
                })
            ]));
        }
        if (list.length === 0) {
            members.append(element('div', { className: 'note', textContent: 'No zones yet: test the connection.' }));
        }
        body.append(members);

        if (!isComplete(group)) {
            body.append(element('div', {
                className: 'note text-warning mb-2',
                textContent: 'Choose a primary zone and at least one member zone; until then this group is not saved.'
            }));
        }

        const removeButton = element('button', {
            className: 'btn btn-sm btn-outline-danger', type: 'button', textContent: 'Remove group'
        });
        removeButton.addEventListener('click', () => {
            groups.splice(index, 1);
            changed();
        });
        body.append(removeButton);
    });
}

async function loadConfig() {
    try {
        configs = await homebridge.getPluginConfig();
        const pluginConfig = configs.find(config => config.platform === PLATFORM_NAME);
        addressInput.value = pluginConfig?.ipAddress || DEFAULT_ADDRESS;
        noResponseInput.value = pluginConfig?.noResponseAfter ?? DEFAULT_NO_RESPONSE;
        for (const [setting, checkbox, standard] of options) checkbox.checked = pluginConfig?.[setting] ?? standard;
        groups = (Array.isArray(pluginConfig?.zoneGroups) ? pluginConfig.zoneGroups : []).map(group => ({
            name: typeof group?.name === 'string' ? group.name : '',
            primary: typeof group?.primary === 'string' ? group.primary : '',
            members: Array.isArray(group?.members) ? group.members.filter(id => typeof id === 'string') : []
        }));
        renderGroups();
        return true;
    } catch (error) {
        setStatus(`Could not load the plugin configuration: ${error.message}`, 'error');
        testButton.disabled = true;
        addGroupButton.disabled = true;
        return false;
    }
}

// Read the system data (read-only) to check the connection and get the zones.
async function testConnection() {
    const ipAddress = addressInput.value.trim();
    if (!ipAddress) {
        setStatus('Enter a MyAir IP address or hostname first.', 'error');
        return;
    }

    testButton.disabled = true;
    setStatus(`Testing ${ipAddress}…`);

    try {
        const data = await homebridge.request('/getSystemData', { ipAddress });
        zones = zonesFromData(data);
        renderGroups();
        const info = data.aircons.ac1.info ?? {};
        setStatus(`OK: connected to MyAir at ${ipAddress} (${zones.length} zones, system ${info.state}, mode ${info.mode}).`, 'ok');
    } catch (error) {
        setStatus(`Failed: ${error.message}`, 'error');
    } finally {
        testButton.disabled = false;
    }
}

addressInput.addEventListener('input', updateConfig);
noResponseInput.addEventListener('input', updateConfig);
for (const [, checkbox] of options) checkbox.addEventListener('change', updateConfig);
testButton.addEventListener('click', testConnection);
addGroupButton.addEventListener('click', () => {
    groups.push({ name: '', primary: '', members: [] });
    changed();
});

// Test straight away, so groups can be edited by zone name.
loadConfig().then(loaded => {
    if (loaded) testConnection();
});
