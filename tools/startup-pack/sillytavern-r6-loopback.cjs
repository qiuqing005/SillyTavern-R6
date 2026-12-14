const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = opts && typeof opts === 'object' ? opts.host || opts.hostname : typeof args[1] === 'string' && args[1];
    if (host && !['localhost', '127.0.0.1', '::1'].includes(host)) throw new Error('External connection blocked');
    return connect.apply(this, args);
};
const fetchLocal = globalThis.fetch;
globalThis.fetch = async (input, ...args) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('External fetch blocked');
    return fetchLocal(input, ...args);
};
