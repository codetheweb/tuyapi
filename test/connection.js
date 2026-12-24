const net = require("net");
const crypto = require("crypto");
const assert = require("assert").strict;
const delay = require("delay");

const TuyAPI = require("..");
const { MessageParser, CommandType } = require("../lib/message-parser");

const key = "0123456789abcdef";

// A minimal wire-protocol peer: complete the real session-key exchange without
// relying on TuyAPI's connection state or calling its private packet handlers.
function handshakeResponse(request, version, valid = true) {
    let localNonce;
    if (version === "3.4") {
        const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
        localNonce = Buffer.concat([decipher.update(request.slice(16, -36)), decipher.final()]);
    } else {
        const decipher = crypto.createDecipheriv("aes-128-gcm", key, request.slice(18, 30));
        decipher.setAAD(request.slice(4, 18));
        decipher.setAuthTag(request.slice(-20, -4));
        localNonce = Buffer.concat([decipher.update(request.slice(30, -20)), decipher.final()]);
    }

    const hmac = crypto.createHmac("sha256", key).update(localNonce).digest();
    if (!valid) {
        hmac[0] ^= 0xff;
    }

    const payload = Buffer.concat([Buffer.alloc(16, 0x42), hmac]);
    if (version === "3.4") {
        const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
        const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
        const header = Buffer.alloc(20);
        header.writeUInt32BE(0x55aa, 0);
        header.writeUInt32BE(1, 4);
        header.writeUInt32BE(4, 8);
        header.writeUInt32BE(encrypted.length + 40, 12);
        const body = Buffer.concat([header, encrypted]);
        return Buffer.concat([
            body,
            crypto.createHmac("sha256", key).update(body).digest(),
            Buffer.from("0000aa55", "hex"),
        ]);
    }

    const header = Buffer.alloc(18);
    header.writeUInt32BE(0x6699, 0);
    header.writeUInt32BE(1, 6);
    header.writeUInt32BE(4, 10);
    header.writeUInt32BE(payload.length + 32, 14);
    const iv = Buffer.alloc(12, 0x24);
    const cipher = crypto.createCipheriv("aes-128-gcm", key, iv);
    cipher.setAAD(header.slice(4));
    const encrypted = Buffer.concat([cipher.update(Buffer.concat([Buffer.alloc(4), payload])), cipher.final()]);
    return Buffer.concat([header, iv, encrypted, cipher.getAuthTag(), Buffer.from("00009966", "hex")]);
}

async function setup(version, firstConnection) {
    const sockets = new Set();
    let attempts = 0;
    let received;
    const firstRequest = new Promise(resolve => {
        received = resolve;
    });
    const server = net.createServer(socket => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => sockets.delete(socket));
        const attempt = ++attempts;
        socket.once("data", request => {
            if (attempt === 1) {
                received();
                firstConnection(socket, request);
            } else {
                socket.write(handshakeResponse(request, version));
            }
        });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const device = new TuyAPI({
        id: "test-device",
        key,
        ip: "127.0.0.1",
        port: server.address().port,
        version,
        issueGetOnConnect: false,
    });
    const errors = [];
    device.on("error", error => errors.push(error));
    context = { device, server, sockets };
    return { device, errors, firstRequest, attempts: () => attempts };
}

// Bound failures even against the unpatched implementation, whose connect()
// never settles in the cases covered below.
async function bounded(promise) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error("Test deadline: connect() is still pending")), 1500);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

let context;

describe("connection", () => {
    afterEach(async () => {
        if (context === undefined) {
            return;
        }

        const { device, server, sockets } = context;
        context = undefined;
        device.disconnect();
        if (device.client) {
            device.client.destroy();
        }

        for (const socket of sockets) {
            socket.destroy();
        }

        await new Promise(resolve => server.close(resolve));
    });

    for (const version of ["3.4", "3.5"]) {
        it(`${version}: close during handshake rejects and permits reconnection`, async () => {
            const { device, errors, attempts } = await setup(version, socket => socket.end());
            const connecting = device.connect();
            assert.strictEqual(device.connect(), connecting);
            await assert.rejects(bounded(connecting), { message: "Connection closed before it was established" });
            assert.strictEqual(device.isConnected(), false);
            assert.strictEqual(device.client.destroyed, true);
            assert.strictEqual(device.connectPromise, undefined);
            assert.deepStrictEqual(
                errors.map(({ message }) => message),
                ["Connection closed before it was established"],
            );
            assert.strictEqual(await bounded(device.connect()), true);
            assert.strictEqual(device.isConnected(), true);
            assert.strictEqual(attempts(), 2);
        });

        it(`${version}: silent handshake times out and a successful retry stays connected`, async () => {
            const { device, errors } = await setup(version, () => {});
            device._connectTimeout = 0.15;
            await assert.rejects(bounded(device.connect()), { message: "connection timed out" });
            assert.strictEqual(device.client.destroyed, true);
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(await bounded(device.connect()), true);
            await delay(250);
            assert.strictEqual(device.isConnected(), true);
            assert.strictEqual(errors.length, 1);
        });

        it(`${version}: incoming traffic cannot postpone the handshake deadline`, async () => {
            const { device, errors } = await setup(version, socket => {
                const timer = setInterval(() => socket.write(Buffer.alloc(1)), 20);
                socket.once("close", () => clearInterval(timer));
            });
            device._connectTimeout = 0.15;
            await assert.rejects(bounded(device.connect()), { message: "connection timed out" });
            assert.strictEqual(errors.length > 1, true);
            assert.strictEqual(errors[errors.length - 1].message, "connection timed out");
            assert.strictEqual(await bounded(device.connect()), true);
            assert.strictEqual(device.isConnected(), true);
        });

        it(`${version}: cancelling a handshake permits an immediate retry`, async () => {
            const { device, firstRequest } = await setup(version, () => {});
            const rejection = assert.rejects(bounded(device.connect()), {
                message: "Connection closed before it was established",
            });
            await firstRequest;
            device.disconnect();
            const retry = device.connect();
            await rejection;
            assert.strictEqual(await bounded(retry), true);
            await delay(20);
            assert.strictEqual(device.isConnected(), true);
        });

        it(`${version}: socket errors reject and release the pending attempt`, async () => {
            const { device, errors, firstRequest } = await setup(version, () => {});
            const error = new Error("Socket failed during handshake");
            const rejection = assert.rejects(bounded(device.connect()), actual => actual === error);
            await firstRequest;
            device.client.destroy(error);
            await rejection;
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(await bounded(device.connect()), true);
            assert.strictEqual(device.isConnected(), true);
        });

        it(`${version}: authentication failure releases the socket before retrying`, async () => {
            const { device, errors } = await setup(version, (socket, request) =>
                socket.write(handshakeResponse(request, version, false)),
            );
            await assert.rejects(bounded(device.connect()), { message: /HMAC mismatch/ });
            assert.strictEqual(device.client.destroyed, true);
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(await bounded(device.connect()), true);
            assert.strictEqual(device.isConnected(), true);
        });

        it(`${version}: an error listener can retry before the old socket closes`, async () => {
            const { device } = await setup(version, () => {});
            device._connectTimeout = 0.15;
            let retry;
            device.once("error", () => {
                retry = device.connect();
            });
            await assert.rejects(bounded(device.connect()), { message: "connection timed out" });
            assert.ok(retry);
            assert.strictEqual(await bounded(retry), true);
            await delay(250);
            assert.strictEqual(device.isConnected(), true);
        });

        it(`${version}: a disconnected listener can immediately establish a new session`, async () => {
            const { device, attempts } = await setup(version, (socket, request) =>
                socket.write(handshakeResponse(request, version)),
            );
            assert.strictEqual(await bounded(device.connect()), true);
            let retry;
            device.once("disconnected", () => {
                retry = device.connect();
            });
            device.disconnect();
            assert.strictEqual(await bounded(retry), true);
            await delay(20);
            assert.strictEqual(device.isConnected(), true);
            assert.strictEqual(attempts(), 2);
        });

        it(`${version}: handshake preparation errors reject immediately`, async () => {
            const { device, errors } = await setup(version, () => {});
            const error = new Error("Cannot prepare handshake");
            device.device.parser.cipher.random = () => {
                throw error;
            };

            await assert.rejects(bounded(device.connect()), actual => actual === error);
            assert.strictEqual(device.client.destroyed, true);
            assert.deepStrictEqual(errors, [error]);
        });
    }

    for (const version of ["3.4", "3.5"]) {
        it(`${version}: disconnecting in a connected listener does not reconnect`, async () => {
            const { device, attempts } = await setup(version, (socket, request) =>
                socket.write(handshakeResponse(request, version)),
            );
            device.globalOptions.issueGetOnConnect = true;
            device.on("connected", () => device.disconnect());
            assert.strictEqual(await bounded(device.connect()), true);
            await delay(100);
            assert.strictEqual(device.isConnected(), false);
            assert.strictEqual(attempts(), 1);
        });

        it(`${version}: a retry from a connected listener resolves only once it is connected`, async () => {
            const { device, attempts } = await setup(version, (socket, request) =>
                socket.write(handshakeResponse(request, version)),
            );
            let retry;
            device.once("connected", () => {
                device.disconnect();
                retry = device.connect().then(() => device.isConnected());
            });
            assert.strictEqual(await bounded(device.connect()), true);
            assert.strictEqual(await bounded(retry), true);
            assert.strictEqual(attempts(), 2);
        });

        it(`${version}: cancelling a handshake also cancels the request waiting for it`, async () => {
            const { device, firstRequest, attempts } = await setup(version, () => {});
            const rejection = assert.rejects(bounded(device.get()), { code: "ERR_CONNECTION_CLOSED" });
            await firstRequest;
            device.disconnect();
            await rejection;
            // The first retry would reconnect after about one second
            await delay(1300);
            assert.strictEqual(device.isConnected(), false);
            assert.strictEqual(attempts(), 1);
        });

        it(`${version}: a request is retried when the peer closes during the handshake`, async () => {
            const { device, attempts } = await setup(version, socket => socket.end());
            device.get().catch(() => {});
            // The first retry follows after about one second
            await delay(1500);
            assert.strictEqual(device.isConnected(), true);
            assert.strictEqual(attempts(), 2);
        });

        it(`${version}: a missed pong does not disable the ping timeout of the next connection`, async () => {
            const { device } = await setup(version, (socket, request) =>
                socket.write(handshakeResponse(request, version)),
            );
            device._responseTimeout = 0.1;
            await device.connect();
            // A ping in the same millisecond as the device creation does not count as missed
            await delay(10);
            await device._sendPing();
            await delay(200);
            assert.strictEqual(device.isConnected(), false);
            await device.connect();
            await device._sendPing();
            await delay(200);
            assert.strictEqual(device.isConnected(), false);
        });

        it(`${version}: packets of a failed attempt do not affect a retry from an error listener`, async () => {
            const { device, errors } = await setup(version, (socket, request) => {
                const invalid = handshakeResponse(request, version, false);
                socket.write(Buffer.concat([invalid, invalid]));
            });
            let retry;
            device.once("error", () => {
                retry = device.connect();
            });
            await assert.rejects(bounded(device.connect()), { message: /HMAC mismatch/ });
            assert.strictEqual(await bounded(retry), true);
            assert.strictEqual(errors.length, 1);
        });
    }

    it("disconnect() cancels requests that wait for their next attempt", async () => {
        const { device, attempts } = await setup("3.5", socket => socket.end());
        const failed = new Promise(resolve => device.once("error", resolve));
        const rejections = [device.get(), device.refresh(), device.set({ set: true })].map(request =>
            assert.rejects(bounded(request), { code: "ERR_CONNECTION_CLOSED" }),
        );
        await failed;
        await delay(50);
        const disconnectedAt = Date.now();
        device.disconnect();
        await Promise.all(rejections);
        assert.ok(Date.now() - disconnectedAt < 500);

        // The first retry would reconnect after about one second
        await delay(1300);
        assert.strictEqual(device.isConnected(), false);
        assert.strictEqual(attempts(), 1);
        assert.strictEqual(await bounded(device.connect()), true);
    });

    it("disconnecting in an error listener cancels the request that failed to connect", async () => {
        const { device, attempts } = await setup("3.5", socket => socket.end());
        let disconnectedAt;
        device.once("error", () => {
            disconnectedAt = Date.now();
            device.disconnect();
        });
        await assert.rejects(bounded(device.get()), { code: "ERR_CONNECTION_CLOSED" });
        assert.ok(Date.now() - disconnectedAt < 500);
        assert.strictEqual(attempts(), 1);
    });

    it("a request is retried after a socket error", async () => {
        const { device, firstRequest, attempts } = await setup("3.5", () => {});
        device._waitForRetry = async () => {};
        const connected = new Promise(resolve => device.once("connected", resolve));
        device.get().catch(() => {});
        await firstRequest;
        device.client.destroy(new Error("Socket failed during handshake"));
        await bounded(connected);
        assert.strictEqual(attempts(), 2);
    });

    it("a request that never connects fails after five retries", async () => {
        const { device, errors } = await setup("3.5", () => {});
        const waits = [];
        device._waitForRetry = async attemptNumber => waits.push(attemptNumber);
        device.device.port = -1;
        await assert.rejects(bounded(device.get()), RangeError);
        assert.deepStrictEqual(waits, [1, 2, 3, 4, 5]);
        assert.strictEqual(errors.length, 6);
    });

    it("3.4: requests issued before connecting use the session key and their own sequence numbers", async () => {
        const sequenceNumbers = [];
        const { device } = await setup("3.4", (socket, request) => {
            const peer = new MessageParser({ key, version: "3.4" });
            const reply = (commandByte, sequenceN, data) => socket.write(peer.encode({ data, commandByte, sequenceN }));
            const handle = ({ commandByte, sequenceN, payload }) => {
                sequenceNumbers.push(sequenceN);
                if (commandByte === CommandType.CONTROL_NEW) {
                    reply(CommandType.STATUS, 1000, { dps: payload.dps });
                } else {
                    reply(commandByte, sequenceN, { dps: { 1: "read" } });
                }
            };

            let negotiated = false;
            socket.on("data", data => {
                if (!negotiated) {
                    negotiated = true;
                    data = peer.parsePacket(data).leftover;
                    peer.cipher.setSessionKey(device.sessionKey);
                }

                if (data) {
                    peer.parse(data).forEach(handle);
                }
            });
            socket.write(handshakeResponse(request, "3.4"));
        });

        const results = await bounded(
            Promise.all([device.set({ set: "first" }), device.set({ set: "second" }), device.get()]),
        );
        assert.deepStrictEqual([results[0].dps[1], results[1].dps[1], results[2]], ["first", "second", "read"]);
        assert.strictEqual(new Set(sequenceNumbers).size, 3);
    });

    for (const [name, change] of [
        [
            "an invalid authentication tag",
            response => {
                response[response.length - 5] ^= 0xff;
                return response;
            },
        ],
        [
            "a payload that is too short",
            () =>
                new MessageParser({ key, version: "3.5" }).encode({
                    data: Buffer.alloc(20),
                    commandByte: CommandType.SESS_KEY_NEG_RES,
                    sequenceN: 1,
                }),
        ],
    ]) {
        it(`3.5: a handshake response with ${name} rejects and permits reconnection`, async () => {
            const { device, errors } = await setup("3.5", (socket, request) => {
                const response = change(handshakeResponse(request, "3.5"));
                socket.write(response);
            });
            await assert.rejects(bounded(device.connect()), {
                message: /Invalid response to the session key negotiation/,
            });
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(await bounded(device.connect()), true);
            assert.strictEqual(device.isConnected(), true);
        });
    }

    for (const [name, firstConnection, expectedErrors] of [
        ["cancelling", () => {}, []],
        ["a peer closing", socket => socket.end(), ["Connection closed before it was established"]],
    ]) {
        it(`${name} during a handshake nobody awaits raises no unhandled rejection`, async () => {
            const { device, errors, firstRequest } = await setup("3.5", firstConnection);
            const unhandled = [];
            const listener = error => unhandled.push(error);
            process.on("unhandledRejection", listener);
            try {
                device.connect();
                await firstRequest;
                if (expectedErrors.length === 0) {
                    device.disconnect();
                }

                await delay(50);
            } finally {
                process.removeListener("unhandledRejection", listener);
            }

            assert.deepStrictEqual(unhandled, []);
            assert.deepStrictEqual(
                errors.map(({ message }) => message),
                expectedErrors,
            );
        });
    }

    it("invalid socket options reject without retaining a pending attempt", async () => {
        const { device, errors } = await setup("3.5", () => {});
        device.device.port = -1;
        await assert.rejects(device.connect(), error => {
            assert.ok(error instanceof RangeError);
            assert.strictEqual(errors.length, 1);
            assert.strictEqual(errors[0], error);
            return true;
        });
        assert.strictEqual(device.connectPromise, undefined);
        assert.strictEqual(device.client.destroyed, true);
        assert.strictEqual(device._connectTimeoutTimer, null);
    });
});
