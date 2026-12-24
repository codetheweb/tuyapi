// Import packages
const dgram = require("dgram");
const net = require("net");
const { EventEmitter } = require("events");
const pTimeout = require("p-timeout");
const pRetry = require("p-retry");
const { default: PQueue } = require("p-queue");
const debug = require("debug")("TuyAPI");

// Helpers
const { isValidString } = require("./lib/utils");
const { MessageParser, CommandType } = require("./lib/message-parser");
const { UDP_KEY } = require("./lib/config");

const QUERY_COMMANDS = [CommandType.DP_QUERY, CommandType.DP_QUERY_NEW];
const RESPONSE_TIMEOUT = "ERR_RESPONSE_TIMEOUT";
const CONNECTION_CLOSED = "ERR_CONNECTION_CLOSED";

function requestError(code, message) {
    return Object.assign(new Error(message), { code });
}

/**
 * Represents a Tuya device.
 *
 * You *must* pass either an IP or an ID. If
 * you're experiencing problems when only passing
 * one, try passing both if possible.
 * @class
 * @param {Object} options Options object
 * @param {String} [options.ip] IP of device
 * @param {Number} [options.port=6668] port of device
 * @param {String} [options.id] ID of device (also called `devId`)
 * @param {String} [options.gwID=''] gateway ID (not needed for most devices),
 * if omitted assumed to be the same as `options.id`
 * @param {String} options.key encryption key of device (also called `localKey`)
 * @param {String} [options.productKey] product key of device (currently unused)
 * @param {Number} [options.version=3.1] protocol version
 * @param {Boolean} [options.nullPayloadOnJSONError=false] if true, emits a data event
 * containing a payload of null values for on-device JSON parsing errors
 * @param {Boolean} [options.issueGetOnConnect=true] if true, sends GET request after
 * connection is established. This should probably be `false` in synchronous usage.
 * @param {Boolean} [options.issueRefreshOnConnect=false] if true, sends DP_REFRESH request after
 * connection is established. This should probably be `false` in synchronous usage.
 * @param {Boolean} [options.issueRefreshOnPing=false] if true, sends DP_REFRESH and GET request after
 * every ping. This should probably be `false` in synchronous usage.
 * @example
 * const tuya = new TuyaDevice({id: 'xxxxxxxxxxxxxxxxxxxx',
 *                              key: 'xxxxxxxxxxxxxxxx'})
 */
class TuyaDevice extends EventEmitter {
    constructor({
        ip,
        port = 6668,
        id,
        gwID = id,
        key,
        productKey,
        version = 3.1,
        nullPayloadOnJSONError = false,
        issueGetOnConnect = true,
        issueRefreshOnConnect = false,
        issueRefreshOnPing = false,
    } = {}) {
        super();

        // Set device to user-passed options
        version = version.toString();
        this.device = { ip, port, id, gwID, key, productKey, version };
        this.globalOptions = {
            issueGetOnConnect,
            issueRefreshOnConnect,
            issueRefreshOnPing,
        };

        this.nullPayloadOnJSONError = nullPayloadOnJSONError;

        // Check arguments
        if (!(isValidString(id) || isValidString(ip))) {
            throw new TypeError("ID and IP are missing from device.");
        }

        // Check key
        if (!isValidString(this.device.key) || this.device.key.length !== 16) {
            throw new TypeError("Key is missing or incorrect.");
        }

        // Handles encoding/decoding, encrypting/decrypting messages
        this.device.parser = new MessageParser({
            key: this.device.key,
            version: this.device.version,
        });

        // Contains array of found devices when calling .find()
        this.foundDevices = [];

        // Private instance variables

        // Socket connected state
        this._connected = false;

        this._responseTimeout = 2; // Seconds
        this._connectTimeout = 5; // Seconds
        this._connectTimeoutTimer = null;
        this._pingPongPeriod = 10; // Seconds
        this._pingPongTimeout = null;
        this._lastPingAt = new Date();

        this._currentSequenceN = 0;
        this._resolvers = {};
        this._disconnectCount = 0;
        this._retryWaits = new Set();
        this._setQueue = new PQueue({
            concurrency: 1,
        });
        this._queryQueue = new PQueue({
            concurrency: 1,
        });
        this._refreshQueue = new PQueue({
            concurrency: 1,
        });

        // List of dps which needed CommandType.DP_REFRESH (command 18) to force refresh their values.
        // Power data - DP 19 on some 3.1/3.3 devices, DP 5 for some 3.1 devices.
        this._dpRefreshIds = [4, 5, 6, 18, 19, 20];
        this._tmpLocalKey = null;
        this._tmpRemoteKey = null;
        this.sessionKey = null;
    }

    /**
     * Gets a device's current status.
     * Defaults to returning only the value of the first DPS index.
     * @param {Object} [options] Options object
     * @param {Boolean} [options.schema]
     * true to return entire list of properties from device
     * @param {Number} [options.dps=1]
     * DPS index to return
     * @param {String} [options.cid]
     * if specified, use device id of zigbee gateway and cid of subdevice to get its status
     * @example
     * // get first, default property from device
     * tuya.get().then(status => console.log(status))
     * @example
     * // get second property from device
     * tuya.get({dps: 2}).then(status => console.log(status))
     * @example
     * // get all available data from device
     * tuya.get({schema: true}).then(data => console.log(data))
     * @returns {Promise<Boolean|undefined|Object>}
     * returns boolean if single property is requested, otherwise returns object of results.
     * Rejects with code `ERR_RESPONSE_TIMEOUT` if the device does not answer and with
     * `ERR_CONNECTION_CLOSED` if the connection closes first. Queries are sent one after another.
     */
    async get(options = {}) {
        const payload = {
            gwId: this.device.gwID,
            devId: this.device.id,
            t: Math.round(new Date().getTime() / 1000).toString(),
            dps: {},
            uid: this.device.id,
        };

        if (options.cid) {
            payload.cid = options.cid;
        }

        const commandByte =
            this.device.version === "3.4" || this.device.version === "3.5"
                ? CommandType.DP_QUERY_NEW
                : CommandType.DP_QUERY;

        let data;
        // Send request to read data - should work in most cases beside Protocol 3.2
        if (this.device.version !== "3.2") {
            debug("GET Payload:");
            debug(payload);

            data = await this._query(payload, commandByte);
        }

        // If data read failed with defined error messages or device uses Protocol 3.2 we need to read differently
        if (
            this.device.version === "3.2" ||
            data === "json obj data unvalid" ||
            data === "data format error" /* || data === 'devid not found' */
        ) {
            // Some devices don't respond to DP_QUERY so, for DPS get commands, fall
            // back to using SEND with null value. This appears to always work as
            // long as the DPS key exist on the device.
            // For schema there's currently no fallback options
            debug("GET needs to use SEND instead of DP_QUERY to get data");
            const setOptions = {
                dps: options.dps ? options.dps : 1,
                set: null,
                isSetCallToGetData: true,
            };
            data = await this.set(setOptions);
        }

        if (typeof data !== "object" || options.schema === true) {
            // Return whole response
            return data;
        }

        if (options.dps) {
            // Return specific property
            return data.dps[options.dps];
        }

        // Return first property by default
        return data.dps ? data.dps["1"] : undefined;
    }

    /**
     * Refresh a device's current status.
     * Defaults to returning all values.
     * @param {Object} [options] Options object
     * @param {Boolean} [options.schema]
     * true to return entire list of properties from device
     * @param {Number} [options.dps=1]
     * DPS index to return
     * @param {String} [options.cid]
     * if specified, use device id of zigbee gateway and cid of subdevice to refresh its status
     * @param {Array.Number} [options.requestedDPS=[4,5,6,18,19,20]]
     * only set this if you know what you're doing
     * @example
     * // get first, default property from device
     * tuya.refresh().then(status => console.log(status))
     * @example
     * // get second property from device
     * tuya.refresh({dps: 2}).then(status => console.log(status))
     * @example
     * // get all available data from device
     * tuya.refresh({schema: true}).then(data => console.log(data))
     * @returns {Promise<Object>}
     * returns object of results.
     * Rejects with code `ERR_RESPONSE_TIMEOUT` if the device does not answer and with
     * `ERR_CONNECTION_CLOSED` if the connection closes first. Queries are sent one after another.
     */
    refresh(options = {}) {
        const payload = {
            gwId: this.device.gwID,
            devId: this.device.id,
            t: Math.round(new Date().getTime() / 1000).toString(),
            dpId: options.requestedDPS ? options.requestedDPS : this._dpRefreshIds,
            uid: this.device.id,
        };

        if (options.cid) {
            payload.cid = options.cid;
        }

        debug("GET Payload (refresh):");
        debug(payload);

        // Send request and parse response
        return new Promise((resolve, reject) => {
            // Send request
            this._query(payload, CommandType.DP_REFRESH)
                .then(async data => {
                    if (data === "json obj data unvalid") {
                        // Some devices don't respond to DP_QUERY so, for DPS get commands, fall
                        // back to using SEND with null value. This appears to always work as
                        // long as the DPS key exist on the device.
                        // For schema there's currently no fallback options
                        const setOptions = {
                            dps: options.requestedDPS ? options.requestedDPS : this._dpRefreshIds,
                            set: null,
                            isSetCallToGetData: true,
                        };
                        data = await this.set(setOptions);
                    }

                    if (typeof data !== "object" || options.schema === true) {
                        // Return whole response
                        resolve(data);
                    } else if (options.dps) {
                        // Return specific property
                        resolve(data.dps[options.dps]);
                    } else {
                        // Return all dps by default
                        resolve(data.dps);
                    }
                })
                .catch(reject);
        });
    }

    /**
     * Sets a property on a device.
     * @param {Object} options Options object
     * @param {Number} [options.dps=1] DPS index to set
     * @param {*} [options.set] value to set
     * @param {String} [options.cid]
     * if specified, use device id of zigbee gateway and cid of subdevice to set its property
     * @param {Boolean} [options.multiple=false]
     * Whether or not multiple properties should be set with options.data
     * @param {Boolean} [options.isSetCallToGetData=false]
     * Wether or not the set command is used to get data
     * @param {Object} [options.data={}] Multiple properties to set at once. See above.
     * @param {Boolean} [options.shouldWaitForResponse=true] see
     * [#420](https://github.com/codetheweb/tuyapi/issues/420) and
     * [#421](https://github.com/codetheweb/tuyapi/pull/421) for details
     * @example
     * // set default property
     * tuya.set({set: true}).then(() => console.log('device was turned on'))
     * @example
     * // set custom property
     * tuya.set({dps: 2, set: false}).then(() => console.log('device was turned off'))
     * @example
     * // set multiple properties
     * tuya.set({
     *           multiple: true,
     *           data: {
     *             '1': true,
     *             '2': 'white'
     *          }}).then(() => console.log('device was changed'))
     * @example
     * // set custom property for a specific (virtual) deviceId
     * tuya.set({
     *           dps: 2,
     *           set: false,
     *           devId: '04314116cc50e346566e'
     *          }).then(() => console.log('device was turned off'))
     * @returns {Promise<Object>} - returns response from device
     */
    set(options) {
        // Check arguments
        if (options === undefined || Object.entries(options).length === 0) {
            throw new TypeError("No arguments were passed.");
        }

        // Defaults
        let dps;

        if (options.multiple === true) {
            dps = options.data;
        } else if (options.dps === undefined) {
            dps = {
                1: options.set,
            };
        } else {
            dps = {
                [options.dps.toString()]: options.set,
            };
        }

        options.shouldWaitForResponse =
            typeof options.shouldWaitForResponse === "undefined" ? true : options.shouldWaitForResponse;

        // When set has only null values then it is used to get data
        if (!options.isSetCallToGetData) {
            options.isSetCallToGetData = true;
            Object.keys(dps).forEach(key => {
                options.isSetCallToGetData = options.isSetCallToGetData && dps[key] === null;
            });
        }

        // Get time
        const timeStamp = parseInt(Date.now() / 1000, 10);

        // Construct payload
        let payload = {
            t: timeStamp,
            dps,
        };

        if (options.cid) {
            payload.cid = options.cid;
        } else {
            payload = {
                devId: options.devId || this.device.id,
                gwId: this.device.gwID,
                uid: "",
                ...payload,
            };
        }

        if (this.device.version === "3.4" || this.device.version === "3.5") {
            /*
      {
        "data": {
          "cid": "xxxxxxxxxxxxxxxx",
          "ctype": 0,
          "dps": {
            "1": "manual"
          }
        },
        "protocol": 5,
        "t": 1633243332
      }
      */
            payload = {
                data: {
                    ctype: 0,
                    ...payload,
                },
                protocol: 5,
                t: timeStamp,
            };
            delete payload.data.t;
        }

        debug("SET Payload:");
        debug(payload);

        const commandByte =
            this.device.version === "3.4" || this.device.version === "3.5"
                ? CommandType.CONTROL_NEW
                : CommandType.CONTROL;
        // Without a response to wait for, a failed send would go unnoticed
        if (!isValidString(this.device.ip)) {
            return this.connect();
        }

        const disconnectCount = this._disconnectCount;

        // Make sure we only resolve or reject once
        let resolvedOrRejected = false;

        // Queue this request and limit concurrent set requests to one
        return this._setQueue.add(() =>
            pTimeout(
                new Promise((resolve, reject) => {
                    if (options.shouldWaitForResponse && this._setResolver) {
                        throw new Error(
                            "A set command is already in progress. Can not issue a second one that also should return a response.",
                        );
                    }

                    if (this._disconnectCount !== disconnectCount) {
                        throw requestError(CONNECTION_CLOSED, "Connection closed before the command was sent");
                    }

                    // Send request and wait for response
                    try {
                        // Send request
                        this._send(payload, commandByte).catch(error => {
                            if (options.shouldWaitForResponse && !resolvedOrRejected) {
                                resolvedOrRejected = true;
                                this._setResolver = undefined;
                                this._setResolveAllowGet = undefined;
                                reject(error);
                            }
                        });
                        if (options.shouldWaitForResponse) {
                            this._setResolver = data => {
                                if (!resolvedOrRejected) {
                                    resolvedOrRejected = true;
                                    resolve(data);
                                }
                            };

                            this._setResolveAllowGet = options.isSetCallToGetData;
                        } else {
                            resolvedOrRejected = true;
                            resolve();
                        }
                    } catch (error) {
                        resolvedOrRejected = true;
                        reject(error);
                    }
                }),
                this._responseTimeout * 2500,
                () => {
                    // Only gets here on timeout so clear resolver function and emit error
                    this._setResolver = undefined;
                    this._setResolveAllowGet = undefined;

                    // Settle first: a throwing error listener must not leave this set() open
                    const wasSettled = resolvedOrRejected;
                    resolvedOrRejected = true;

                    this.emit("error", "Timeout waiting for status response from device id: " + this.device.id);
                    if (!wasSettled) {
                        throw new Error("Timeout waiting for status response from device id: " + this.device.id);
                    }
                },
            ),
        );
    }

    /**
     * Connects to the device if necessary and runs an action.
     * Retries up to 5 times, unless the action rejects with an `AbortError`
     * or the connection was closed in the meantime.
     * @private
     * @param {Function} action runs on an established connection
     * @returns {Promise<any>} result of the action
     */
    _withConnection(action) {
        // Without an IP, retrying can't succeed, so fail fast
        // with the error from connect() instead of retrying 5 times
        if (!isValidString(this.device.ip)) {
            return this.connect();
        }

        const disconnectCount = this._disconnectCount;

        return pRetry(
            async () => {
                this._assertNotClosedSince(disconnectCount);
                await this.connect();
                this._assertNotClosedSince(disconnectCount);
                return action();
            },
            {
                onFailedAttempt: async error => {
                    debug(`Attempt ${error.attemptNumber} failed. There are ${error.retriesLeft} retries left.`);
                    // An error listener may have disconnected already
                    if (error.retriesLeft > 0 && this._disconnectCount === disconnectCount) {
                        await this._waitForRetry(error.attemptNumber);
                    }
                },
                retries: 5,
                // _waitForRetry() waits instead, because disconnect() can't end a wait of pRetry
                minTimeout: 0,
            },
        );
    }

    /**
     * Waits 1, 2, 4, 8 and 16 seconds before the retries of a request,
     * or until the request is cancelled
     * @private
     * @param {Number} attemptNumber number of the failed attempt, starting at 1
     * @returns {Promise<void>}
     */
    _waitForRetry(attemptNumber) {
        return new Promise(resolve => {
            const endWait = () => {
                clearTimeout(timer);
                this._retryWaits.delete(endWait);
                resolve();
            };

            const timer = setTimeout(endWait, 1000 * 2 ** (attemptNumber - 1));
            this._retryWaits.add(endWait);
        });
    }

    /**
     * Cancels all requests that were issued but not sent yet
     * @private
     */
    _cancelRequests() {
        this._disconnectCount++;
        for (const endWait of this._retryWaits) {
            endWait();
        }
    }

    /**
     * Keeps a cancelled request from being sent on a later connection
     * @private
     * @param {Number} disconnectCount value of `_disconnectCount` when the request was issued
     */
    _assertNotClosedSince(disconnectCount) {
        if (this._disconnectCount !== disconnectCount) {
            throw new pRetry.AbortError(
                requestError(CONNECTION_CLOSED, "Connection closed before the request was sent"),
            );
        }
    }

    /**
     * Sends a command to the device.
     * @private
     * @param {Object} data payload of the command
     * @param {Number} commandByte command byte of the command
     * @returns {Promise<any>} returned data for the command
     */
    _send(data, commandByte) {
        return this._withConnection(() => {
            const answer = this._request({ data, commandByte, encrypted: true });
            if (this.device.version === "3.5") {
                this._currentSequenceN++;
            }

            return answer;
        });
    }

    /**
     * Sends a query to the device.
     * Some devices number their replies with their own counter, so replies can
     * only be assigned reliably while a single query of each kind is open.
     * @private
     * @param {Object} data payload of the query
     * @param {Number} commandByte command byte of the query
     * @returns {Promise<any>} returned data for the query
     */
    _query(data, commandByte) {
        const isRefresh = commandByte === CommandType.DP_REFRESH;
        const queue = isRefresh ? this._refreshQueue : this._queryQueue;

        const disconnectCount = this._disconnectCount;

        return this._withConnection(() =>
            queue.add(() => {
                this._assertNotClosedSince(disconnectCount);
                return this._request(
                    { data, commandByte },
                    {
                        cid: data.cid,
                        replyCommands: isRefresh ? [CommandType.DP_REFRESH] : QUERY_COMMANDS,
                    },
                );
            }),
        );
    }

    /**
     * Writes a packet and waits for the response.
     * Must run on an established connection: connecting resets the
     * sequence number and the key for protocol 3.4 and 3.5.
     * Once written, failures are an `AbortError` because repeating
     * a command could overwrite a newer value.
     * @private
     * @param {Object} packet see `MessageParser.encode()`
     * @param {Object} [query] set if the packet reads the current state
     * @param {String} [query.cid] cid of the addressed subdevice
     * @param {Array.<Number>} query.replyCommands command bytes that answer the query
     * @returns {Promise<any>} returned data for the packet
     */
    _request(packet, query) {
        const sequenceN = ++this._currentSequenceN;
        const buffer = this.device.parser.encode({ ...packet, sequenceN });

        return new Promise((resolve, reject) => {
            this.client.write(buffer);

            let timeout;
            const resolver = data => {
                clearTimeout(timeout);
                resolve(data);
            };

            resolver.query = query;
            resolver.fail = error => {
                clearTimeout(timeout);
                if (this._resolvers[sequenceN] === resolver) {
                    delete this._resolvers[sequenceN];
                }

                reject(new pRetry.AbortError(error));
            };

            timeout = setTimeout(() => {
                resolver.fail(
                    requestError(RESPONSE_TIMEOUT, "Timeout waiting for response from device id: " + this.device.id),
                );
            }, this._responseTimeout * 2500);
            timeout.unref();

            this._resolvers[sequenceN] = resolver;
        });
    }

    /**
     * Finds the request a packet answers.
     * @private
     * @param {Packet} packet received packet
     * @returns {Number|String|undefined} key in `_resolvers`, `undefined` if no request matches
     */
    _findRequest({ sequenceN, commandByte, payload }) {
        const openQuery = Object.keys(this._resolvers).find(key => {
            const { query } = this._resolvers[key];
            return query && query.replyCommands.includes(commandByte);
        });
        const request = openQuery === undefined ? sequenceN : openQuery;
        if (!(request in this._resolvers)) {
            return undefined;
        }

        const { query } = this._resolvers[request];
        const replyCid = payload ? payload.cid : undefined;
        if (query && replyCid && replyCid !== query.cid && (query.cid || Number(request) !== sequenceN)) {
            return undefined;
        }

        return request;
    }

    /**
     * Resolves a request and removes it
     * @private
     * @param {Number|String|undefined} request key in `_resolvers`
     * @param {any} payload data of the response
     */
    _resolveRequest(request, payload) {
        if (request !== undefined) {
            this._resolvers[request](payload);
            delete this._resolvers[request];
        }
    }

    /**
     * Reports a failed request that was issued by the library itself.
     * An unanswered or cancelled one is only logged because no caller waits for it.
     * @private
     * @param {Error} error reason of the failure
     */
    _handleAutomaticRequestError(error) {
        debug("Error in automatic request: " + error);
        if (![RESPONSE_TIMEOUT, CONNECTION_CLOSED].includes(error.code)) {
            this.emit("error", error);
        }
    }

    /**
     * Sends a heartbeat ping to the device
     * @private
     */
    async _sendPing() {
        debug(`Pinging ${this.device.ip}`);

        // Create byte buffer
        const buffer = this.device.parser.encode({
            data: Buffer.allocUnsafe(0),
            commandByte: CommandType.HEART_BEAT,
            sequenceN: ++this._currentSequenceN,
        });

        // Check for response
        const now = new Date();

        if (this._pingPongTimeout === null) {
            // If we do not expect a pong from a former ping, we need to set a timeout
            this._pingPongTimeout = setTimeout(() => {
                if (this._lastPingAt < now) {
                    this._closeConnection();
                }
            }, this._responseTimeout * 1000);
        } else {
            debug("There was no response to the last ping.");
        }

        // Send ping
        this.client.write(buffer);
        if (this.globalOptions.issueRefreshOnPing) {
            this.refresh()
                .then(() => this.get())
                .catch(error => this._handleAutomaticRequestError(error));
        }
    }

    /**
     * Create a deferred promise that resolves as soon as the connection is established.
     */
    createDeferredConnectPromise() {
        let res;
        let rej;

        this.connectPromise = new Promise((resolve, reject) => {
            res = resolve;
            rej = reject;
        });

        this.connectPromise.resolve = res;
        this.connectPromise.reject = rej;
    }

    /**
     * Reject and release a pending connection before notifying event listeners.
     * Raises no unhandled rejection if nobody awaits the connection, because
     * every failure is also emitted as `error`.
     */
    _rejectConnect(error) {
        if (this.connectPromise) {
            const promise = this.connectPromise;
            delete this.connectPromise;
            promise.catch(() => {});
            promise.reject(error);
        }
    }

    /**
     * Reject the pending connection, close its socket and report the error
     */
    _failConnect(error) {
        this._rejectConnect(error);
        this._closeConnection();
        /**
         * Emitted on socket error, usually a
         * result of a connection timeout.
         * Also emitted on parsing errors.
         * @event TuyaDevice#error
         * @property {Error} error error event
         */
        this.emit("error", error);
    }

    /**
     * Finish connecting and resolve
     */
    _finishConnect() {
        clearTimeout(this._connectTimeoutTimer);
        this._connectTimeoutTimer = null;
        this._connected = true;

        const { client, connectPromise } = this;
        delete this.connectPromise;
        if (connectPromise) {
            connectPromise.resolve(true);
        }

        /**
         * Emitted when socket is connected
         * to device. This event may be emitted
         * multiple times within the same script,
         * so don't use this as a trigger for your
         * initialization code.
         * @event TuyaDevice#connected
         */
        this.emit("connected");

        // A listener may have disconnected or already started a new attempt
        if (!this._connected || this.client !== client) {
            return;
        }

        // Periodically send heartbeat ping
        this._pingPongInterval = setInterval(async () => {
            await this._sendPing();
        }, this._pingPongPeriod * 1000);

        // Automatically ask for dp_refresh so we
        // can emit a `dp_refresh` event as soon as possible
        if (this.globalOptions.issueRefreshOnConnect) {
            this.refresh().catch(error => this._handleAutomaticRequestError(error));
        }

        // Automatically ask for current state so we
        // can emit a `data` event as soon as possible
        if (this.globalOptions.issueGetOnConnect) {
            this.get().catch(error => this._handleAutomaticRequestError(error));
        }
    }

    /**
     * Connects to the device. Can be called even
     * if device is already connected.
     * @returns {Promise<Boolean>} `true` if connect succeeds
     * @emits TuyaDevice#connected
     * @emits TuyaDevice#disconnected
     * @emits TuyaDevice#data
     * @emits TuyaDevice#error
     */
    connect() {
        if (this.isConnected()) {
            // Return if already connected
            return Promise.resolve(true);
        }

        if (this.connectPromise) {
            // If a connect approach still in progress simply return same Promise
            return this.connectPromise;
        }

        if (!isValidString(this.device.ip)) {
            // Without an IP, net.Socket#connect() would silently
            // connect to localhost instead of the device
            return Promise.reject(
                new Error(`No IP address known for device ${this.device.id}. Call find() before connecting.`),
            );
        }

        this.createDeferredConnectPromise();
        const { connectPromise } = this;

        const client = new net.Socket();
        this.client = client;

        // Bound the entire connection attempt, including session-key negotiation.
        // A socket inactivity timeout can be disabled by TCP connect or postponed
        // indefinitely by incoming data before the handshake completes.
        this._connectTimeoutTimer = setTimeout(() => {
            if (this.client !== client) {
                return;
            }

            const error = new Error("connection timed out");
            this._failConnect(error);
        }, this._connectTimeout * 1000);

        // Add event listeners to socket

        // Parse response data
        client.on("data", data => {
            if (this.client !== client) {
                return;
            }

            debug(`Received data: ${data.toString("hex")}`);

            let packets;

            try {
                packets = this.device.parser.parse(data);

                if (this.nullPayloadOnJSONError) {
                    for (const packet of packets) {
                        if (packet.payload && packet.payload === "json obj data unvalid") {
                            this.emit("error", packet.payload);

                            packet.payload = {
                                dps: {
                                    1: null,
                                    2: null,
                                    3: null,
                                    101: null,
                                    102: null,
                                    103: null,
                                },
                            };
                        }
                    }
                }
            } catch (error) {
                debug(error);
                this.emit("error", error);
                return;
            }

            packets.forEach(packet => {
                // A listener may have started a new attempt while handling an earlier packet
                if (this.client !== client) {
                    return;
                }

                debug("Parsed:");
                debug(packet);

                this._packetHandler.bind(this)(packet);
            });
        });

        // Handle errors
        client.on("error", err => {
            if (this.client !== client) {
                return;
            }

            debug("Error event from socket.", this.device.ip, err);

            this._rejectConnect(err);
            this._closeConnection();
            this.emit("error", new Error("Error from socket: " + err.message));
        });

        // Handle socket closure
        client.on("close", () => {
            // An error/disconnected listener may already have started a new attempt.
            if (this.client !== client) {
                return;
            }

            debug(`Socket closed: ${this.device.ip}`);

            if (!this.connectPromise) {
                this._closeConnection();
                return;
            }

            const error = new Error("Connection closed before it was established");
            this._failConnect(error);
        });

        client.on("connect", () => {
            if (this.client !== client || client.destroyed) {
                return;
            }

            debug("Socket connected.");

            if (this.device.version === "3.4" || this.device.version === "3.5") {
                // Negotiate session key then emit 'connected'
                // 16 bytes random + 32 bytes hmac
                try {
                    this._tmpLocalKey = this.device.parser.cipher.random();
                    const buffer = this.device.parser.encode({
                        data: this._tmpLocalKey,
                        encrypted: true,
                        commandByte: CommandType.SESS_KEY_NEG_START,
                        sequenceN: ++this._currentSequenceN,
                    });

                    debug("Protocol 3.4, 3.5: Negotiate Session Key - Send Msg 0x03");
                    client.write(buffer);
                } catch (error) {
                    debug("Error binding key for protocol 3.4, 3.5: " + error);
                    this._failConnect(error);
                }

                return;
            }

            this._finishConnect();
        });

        debug(`Connecting to ${this.device.ip}...`);
        try {
            client.connect(this.device.port, this.device.ip);
        } catch (error) {
            this._failConnect(error);
        }

        return connectPromise;
    }

    _packetHandler(packet) {
        // Protocol 3.4, 3.5 - Response to Msg 0x03
        if (packet.commandByte === CommandType.SESS_KEY_NEG_RES) {
            if (!this.connectPromise) {
                debug("Protocol 3.4, 3.5: Ignore Key exchange message because no connection in progress.");
                return;
            }

            // The payload is not a Buffer if it could not be decrypted
            if (!Buffer.isBuffer(packet.payload) || packet.payload.length < 48) {
                this._failConnect(new Error("Invalid response to the session key negotiation"));
                return;
            }

            // 16 bytes _tmpRemoteKey and hmac on _tmpLocalKey
            this._tmpRemoteKey = packet.payload.subarray(0, 16);
            debug("Protocol 3.4, 3.5: Local Random Key: " + this._tmpLocalKey.toString("hex"));
            debug("Protocol 3.4, 3.5: Remote Random Key: " + this._tmpRemoteKey.toString("hex"));

            if (this.device.version === "3.4" || this.device.version === "3.5") {
                this._currentSequenceN = packet.sequenceN - 1;
            }

            const calcLocalHmac = this.device.parser.cipher.hmac(this._tmpLocalKey).toString("hex");
            const expLocalHmac = packet.payload.slice(16, 16 + 32).toString("hex");
            if (expLocalHmac !== calcLocalHmac) {
                const err = new Error(
                    `HMAC mismatch(keys): expected ${expLocalHmac}, was ${calcLocalHmac}. ${packet.payload.toString("hex")}`,
                );
                this._failConnect(err);
                return;
            }

            // Send response 0x05
            const buffer = this.device.parser.encode({
                data: this.device.parser.cipher.hmac(this._tmpRemoteKey),
                encrypted: true,
                commandByte: CommandType.SESS_KEY_NEG_FINISH,
                sequenceN: ++this._currentSequenceN,
            });

            this.client.write(buffer);

            // Calculate session key
            this.sessionKey = Buffer.from(this._tmpLocalKey);
            for (let i = 0; i < this._tmpLocalKey.length; i++) {
                this.sessionKey[i] = this._tmpLocalKey[i] ^ this._tmpRemoteKey[i];
            }

            if (this.device.version === "3.4") {
                this.sessionKey = this.device.parser.cipher._encrypt34({ data: this.sessionKey });
            } else if (this.device.version === "3.5") {
                this.sessionKey = this.device.parser.cipher._encrypt35({
                    data: this.sessionKey,
                    iv: this._tmpLocalKey,
                });
            }

            debug("Protocol 3.4, 3.5: Session Key: " + this.sessionKey.toString("hex"));
            debug("Protocol 3.4, 3.5: Initialization done");

            this.device.parser.cipher.setSessionKey(this.sessionKey);
            this.device.key = this.sessionKey;

            return this._finishConnect();
        }

        if (packet.commandByte === CommandType.HEART_BEAT) {
            debug(`Pong from ${this.device.ip}`);
            /**
             * Emitted when a heartbeat ping is returned.
             * @event TuyaDevice#heartbeat
             */
            this.emit("heartbeat");

            clearTimeout(this._pingPongTimeout);
            this._pingPongTimeout = null;
            this._lastPingAt = new Date();

            return;
        }

        if (
            (packet.commandByte === CommandType.CONTROL || packet.commandByte === CommandType.CONTROL_NEW) &&
            packet.payload === false
        ) {
            debug("Got SET ack.");
            return;
        }

        // Returned DP refresh response is always empty. Device respond with command 8 without dps 1 instead.
        if (packet.commandByte === CommandType.DP_REFRESH) {
            const request = this._findRequest(packet);
            const { query } = request === undefined ? {} : this._resolvers[request];
            const isRefresh = query && query.replyCommands.includes(CommandType.DP_REFRESH);

            // If we did not get any STATUS packet, we need to resolve the promise.
            if (typeof this._setResolver === "function" && !isRefresh) {
                debug("Received DP_REFRESH empty response packet without STATUS packet from set command - resolve");
                this._setResolver(packet.payload);

                // Remove resolver
                this._setResolver = undefined;
                this._setResolveAllowGet = undefined;
            } else {
                debug("Received DP_REFRESH response packet");
                this._resolveRequest(request, packet.payload);
            }

            return;
        }

        // Settle first: a listener may disconnect, which fails all open requests
        this._settleRequest(packet);
        this._emitData(packet);
    }

    /**
     * Emits the data of a packet
     * @private
     * @param {Packet} packet received packet
     */
    _emitData(packet) {
        if (
            packet.commandByte === CommandType.STATUS &&
            packet.payload &&
            packet.payload.dps &&
            typeof packet.payload.dps[1] === "undefined"
        ) {
            debug("Received STATUS packet without dps 1");
            /**
             * Emitted when dp_refresh data is proactive returned from device, omitting dps 1
             * Only changed dps are returned.
             * @event TuyaDevice#dp-refresh
             * @property {Object} data received data
             * @property {Number} commandByte
             * commandByte of result( 8=proactive update from device)
             * @property {Number} sequenceN the packet sequence number
             */
            this.emit("dp-refresh", packet.payload, packet.commandByte, packet.sequenceN);
        } else {
            debug("Received DATA packet");
            debug(
                "data: " +
                    packet.commandByte +
                    " : " +
                    (Buffer.isBuffer(packet.payload) ? packet.payload.toString("hex") : JSON.stringify(packet.payload)),
            );
            /**
             * Emitted when data is returned from device.
             * @event TuyaDevice#data
             * @property {Object} data received data
             * @property {Number} commandByte
             * commandByte of result
             * (e.g. 7=requested response, 8=proactive update from device)
             * @property {Number} sequenceN the packet sequence number
             */
            this.emit("data", packet.payload, packet.commandByte, packet.sequenceN);
        }
    }

    /**
     * Settles the request a packet answers, if there is one
     * @private
     * @param {Packet} packet received packet
     */
    _settleRequest(packet) {
        // Status response to SET command
        if (packet.commandByte === CommandType.STATUS && typeof this._setResolver === "function") {
            this._setResolver(packet.payload);

            // Remove resolver
            this._setResolver = undefined;
            this._setResolveAllowGet = undefined;
            return;
        }

        // Status response to SET command which was used to GET data and returns DP_QUERY response
        if (
            packet.commandByte === CommandType.DP_QUERY &&
            typeof this._setResolver === "function" &&
            this._setResolveAllowGet === true
        ) {
            this._setResolver(packet.payload);

            // Remove resolver
            this._setResolver = undefined;
            this._setResolveAllowGet = undefined;
            return;
        }

        this._resolveRequest(this._findRequest(packet), packet.payload);
    }

    /**
     * Disconnects from the device, use to
     * close the socket and exit gracefully.
     * Also cancels requests that wait to connect again.
     */
    disconnect() {
        this._cancelRequests();
        this._closeConnection();
    }

    /**
     * Closes the socket. Requests are only cancelled if a connection was
     * established, a failed attempt to connect must not stop their retries.
     * @private
     */
    _closeConnection() {
        debug("Disconnect");

        const wasConnected = this._connected;
        this._connected = false;
        if (wasConnected) {
            this._cancelRequests();
        }

        this.device.parser.cipher.setSessionKey(null);

        for (const resolver of Object.values(this._resolvers)) {
            resolver.fail(requestError(CONNECTION_CLOSED, "Connection closed before the device answered"));
        }

        // Clear timeouts
        clearTimeout(this._connectTimeoutTimer);
        this._connectTimeoutTimer = null;
        clearInterval(this._pingPongInterval);
        clearTimeout(this._pingPongTimeout);
        this._pingPongTimeout = null;

        // AbortError stops a _send() that waits for this connection from retrying
        this._rejectConnect(
            new pRetry.AbortError(requestError(CONNECTION_CLOSED, "Connection closed before it was established")),
        );

        if (this.client) {
            this.client.destroy();
        }

        /**
         * Emitted when a socket is disconnected
         * from device. Not an exclusive event:
         * `error` and `disconnected` may be emitted
         * at the same time if, for example, the device
         * goes off the network.
         * @event TuyaDevice#disconnected
         */
        if (wasConnected) {
            this.emit("disconnected");
        }
    }

    /**
     * Returns current connection status to device.
     * @returns {Boolean}
     * (`true` if connected, `false` otherwise.)
     */
    isConnected() {
        return this._connected;
    }

    /**
     * @deprecated since v3.0.0. Will be removed in v4.0.0. Use find() instead.
     * @param {Object} options Options object
     * @returns {Promise<Boolean|Array>} Promise that resolves to `true` if device is found, `false` otherwise.
     */
    resolveId(options) {
        console.warn("resolveId() is deprecated since v4.0.0. Will be removed in v5.0.0. Use find() instead.");
        return this.find(options);
    }

    /**
     * Finds an ID or IP, depending on what's missing.
     * If you didn't pass an ID or IP to the constructor,
     * you must call this before anything else.
     * @param {Object} [options] Options object
     * @param {Boolean} [options.all]
     * true to return array of all found devices
     * @param {Number} [options.timeout=10]
     * how long, in seconds, to wait for device
     * to be resolved before timeout error is thrown
     * @example
     * tuya.find().then(() => console.log('ready!'))
     * @returns {Promise<Boolean|Array>}
     * true if ID/IP was found and device is ready to be used
     */
    find({ timeout = 10, all = false } = {}) {
        if (isValidString(this.device.id) && isValidString(this.device.ip)) {
            // Don't need to do anything
            debug("IP and ID are already both resolved.");
            return Promise.resolve(true);
        }

        // Create new listeners
        const listener = dgram.createSocket({ type: "udp4", reuseAddr: true });
        listener.bind(6666);

        const listenerEncrypted = dgram.createSocket({ type: "udp4", reuseAddr: true });
        listenerEncrypted.bind(6667);

        // Close both listeners exactly once, no matter whether
        // find() resolves, rejects or times out
        let listenersClosed = false;
        const closeListeners = () => {
            if (listenersClosed) {
                return;
            }

            listenersClosed = true;

            for (const socket of [listener, listenerEncrypted]) {
                try {
                    socket.close();
                } catch {
                    // Already closed, e.g. after a bind error
                }

                socket.removeAllListeners();
            }
        };

        const broadcastHandler = (resolve, reject) => message => {
            debug("Received UDP message.");

            const parser = new MessageParser({ key: UDP_KEY, version: this.device.version });

            let dataRes;
            try {
                dataRes = parser.parse(message)[0];
            } catch (error) {
                debug(error);

                const devParser = new MessageParser({ key: this.device.key, version: this.device.version });
                try {
                    dataRes = devParser.parse(message)[0];
                } catch (devError) {
                    debug(devError);
                    reject(error);
                    return;
                }
            }

            debug("UDP data:");
            debug(dataRes);

            if (typeof dataRes.payload === "string") {
                debug("Received string payload. Ignoring.");
                return;
            }

            if (!dataRes.payload || typeof dataRes.payload !== "object") {
                debug("Received empty payload. Ignoring.");
                return;
            }

            const thisID = dataRes.payload.gwId;
            const thisIP = dataRes.payload.ip;

            // A broadcast without ID or IP can't identify a device. Without this
            // check, `this.device.ip === thisIP` is `undefined === undefined` when
            // only the ID is known, so find() would accept any such broadcast, take
            // over a foreign gwId and resolve without an IP.
            if (!isValidString(thisID) || !isValidString(thisIP)) {
                debug("Broadcast without gwId or ip. Ignoring.");
                return;
            }

            // Try auto determine power data - DP 19 on some 3.1/3.3 devices, DP 5 for some 3.1 devices
            const thisDPS = dataRes.payload.dps;
            if (thisDPS && typeof thisDPS[19] === "undefined") {
                this._dpRefreshIds = [4, 5, 6];
            } else {
                this._dpRefreshIds = [18, 19, 20];
            }

            // Add to array if it doesn't exist
            if (!this.foundDevices.some(e => e.id === thisID && e.ip === thisIP)) {
                this.foundDevices.push({ id: thisID, ip: thisIP });
            }

            if (!all && (this.device.id === thisID || this.device.ip === thisIP) && dataRes.payload) {
                // Add IP
                this.device.ip = dataRes.payload.ip;

                // Add ID and gwID
                this.device.id = dataRes.payload.gwId;
                this.device.gwID = dataRes.payload.gwId;

                // Change product key if necessary
                this.device.productKey = dataRes.payload.productKey;

                // Change protocol version if necessary
                if (this.device.version !== dataRes.payload.version) {
                    this.device.version = dataRes.payload.version;

                    // Update the parser
                    this.device.parser = new MessageParser({
                        key: this.device.key,
                        version: this.device.version,
                    });
                }

                // Cleanup
                closeListeners();
                resolve(true);
            }
        };

        debug(`Finding missing IP ${this.device.ip} or ID ${this.device.id}`);

        // Find IP for device
        return pTimeout(
            new Promise((resolve, reject) => {
                // Timeout
                // On rejection p-timeout clears its timer, so the timeout
                // handler below never runs: close the listeners here too
                const closeAndReject = error => {
                    closeListeners();
                    reject(error);
                };

                listener.on("message", broadcastHandler(resolve, closeAndReject));

                listener.on("error", err => {
                    closeAndReject(err);
                });

                listenerEncrypted.on("message", broadcastHandler(resolve, closeAndReject));

                listenerEncrypted.on("error", err => {
                    closeAndReject(err);
                });
            }),
            timeout * 1000,
            () => {
                // Have to do this so we exit cleanly
                closeListeners();

                // Return all devices
                if (all) {
                    return this.foundDevices;
                }

                // Otherwise throw error
                throw new Error("find() timed out. Is the device powered on and the ID or IP correct?");
            },
        );
    }

    /**
     * Toggles a boolean property.
     * @param {Number} [property=1] property to toggle
     * @returns {Promise<Boolean>} the resulting state
     */
    async toggle(property = "1") {
        property = property.toString();

        // Get status
        const status = await this.get({ dps: property });

        // Set to opposite
        await this.set({ set: !status, dps: property });

        // Return new status
        return this.get({ dps: property });
    }
}

module.exports = TuyaDevice;
