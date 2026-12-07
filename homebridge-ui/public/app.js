const PLATFORM_NAME = 'MyAirHomebridgePlugin';
const DEFAULT_ADDRESS = '172.16.3.30';
const DEFAULT_NAME = 'MyAir'; // shown as the log prefix

const addressInput = document.getElementById('ip-address');
const saveButton = document.getElementById('save-config');
const fetchButton = document.getElementById('fetch-data');
const status = document.getElementById('request-status');
const systemData = document.getElementById('system-data');

function setStatus(message, isError = false) {
    status.textContent = message;
    status.classList.toggle('text-danger', isError);
}

async function loadConfig() {
    try {
        const configs = await homebridge.getPluginConfig();
        const pluginConfig = configs.find(config => config.platform === PLATFORM_NAME);
        addressInput.value = pluginConfig?.ipAddress || DEFAULT_ADDRESS;
    } catch (error) {
        setStatus(`Could not load plugin configuration: ${error.message}`, true);
        saveButton.disabled = true;
        fetchButton.disabled = true;
    }
}

saveButton.addEventListener('click', async () => {
    const ipAddress = addressInput.value.trim();
    if (!ipAddress) {
        setStatus('Enter a MyAir IP address or hostname before saving.', true);
        return;
    }

    saveButton.disabled = true;
    setStatus('Saving configuration...');

    try {
        const configs = await homebridge.getPluginConfig();
        let config = configs.find(entry => entry.platform === PLATFORM_NAME);
        if (!config) {
            config = { platform: PLATFORM_NAME, name: DEFAULT_NAME };
            configs.push(config);
        }
        config.ipAddress = ipAddress;

        await homebridge.updatePluginConfig(configs);
        await homebridge.savePluginConfig();
        homebridge.toast.success('MyAir address saved. Restart Homebridge to apply it.', 'Configuration saved');
        setStatus('Address saved. Restart Homebridge to apply it.');
    } catch (error) {
        setStatus(`Could not save configuration: ${error.message}`, true);
    } finally {
        saveButton.disabled = false;
    }
});

fetchButton.addEventListener('click', async () => {
    const ipAddress = addressInput.value.trim();
    if (!ipAddress) {
        setStatus('Enter a MyAir IP address or hostname first.', true);
        return;
    }

    fetchButton.disabled = true;
    systemData.value = '';
    setStatus(`Fetching system data from ${ipAddress}...`);

    try {
        const data = await homebridge.request('/getSystemData', { ipAddress });
        systemData.value = JSON.stringify(data, null, 2);
        setStatus('System data received successfully.');
    } catch (error) {
        setStatus(`Could not fetch system data: ${error.message}`, true);
    } finally {
        fetchButton.disabled = false;
    }
});

loadConfig();
