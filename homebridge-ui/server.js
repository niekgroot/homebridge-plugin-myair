const net = require('node:net');
const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');

const REQUEST_TIMEOUT = 5000;
const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/;

class MyAirUiServer extends HomebridgePluginUiServer {
    constructor() {
        super();

        this.onRequest('/getSystemData', this.getSystemData.bind(this));
        this.ready();
    }

    async getSystemData(payload = {}) {
        const address = typeof payload?.ipAddress === 'string' ? payload.ipAddress.trim() : '';
        const addressType = net.isIP(address);

        if (
            !address ||
            (addressType === 0 && (!HOSTNAME_PATTERN.test(address) || /^[\d.]+$/.test(address)))
        ) {
            throw new RequestError('Enter a valid MyAir IP address or hostname.', { status: 400 });
        }

        const hostname = addressType === 6 ? `[${address}]` : address;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);

        try {
            const response = await fetch(`http://${hostname}:2025/getSystemData`, {
                signal: controller.signal
            });
            if (!response.ok) {
                throw new RequestError(`MyAir returned HTTP ${response.status}.`, { status: 502 });
            }

            let data;
            try {
                data = await response.json();
            } catch (error) {
                if (error instanceof SyntaxError) {
                    throw new RequestError('MyAir returned invalid JSON.', { status: 502 });
                }
                throw error;
            }

            if (!data?.aircons?.ac1?.info) {
                throw new RequestError('The response is not valid MyAir system data.', { status: 502 });
            }

            return data;
        } catch (error) {
            if (error instanceof RequestError) {
                throw error;
            }
            if (error.name === 'AbortError') {
                throw new RequestError('The MyAir request timed out.', { status: 504 });
            }
            if (error instanceof TypeError) {
                throw new RequestError(`Could not connect to MyAir at ${address}:2025.`, { status: 502 });
            }
            throw error;
        } finally {
            clearTimeout(timeout);
        }
    }
}

new MyAirUiServer();
