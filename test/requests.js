const net = require("net");
const assert = require("assert").strict;
const delay = require("delay");

const TuyAPI = require("..");
const { MessageParser, CommandType } = require("../lib/message-parser");

const key = "4226aa407d5c1e2b";

// Connects a device to a local peer that passes each received packet to onRequest
async function setup(onRequest, options = {}) {
    const parser = new MessageParser({ key, version: 3.3 });
    const requests = [];
    const server = net.createServer(socket => {
        const reply = (commandByte, sequenceN, data) => socket.write(parser.encode({ data, commandByte, sequenceN }));
        socket.on("error", () => {});
        socket.on("data", data =>
            parser.parse(data).forEach(packet => {
                requests.push(packet);
                onRequest(packet, reply, requests);
            }),
        );
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));

    const device = new TuyAPI({
        id: "22325186db4a2217dc8e",
        key,
        ip: "127.0.0.1",
        port: server.address().port,
        version: 3.3,
        issueGetOnConnect: false,
        ...options,
    });
    device._responseTimeout = 0.1;
    const errors = [];
    device.on("error", error => errors.push(error));
    context = { device, server };
    await device.connect();
    return { device, requests, errors };
}

let context;

describe("requests", () => {
    afterEach(async () => {
        if (context === undefined) {
            return;
        }

        const { device, server } = context;
        context = undefined;
        device.disconnect();
        await new Promise(resolve => server.close(resolve));
    });

    it("get() resolves when the device answers with a different sequence number", async () => {
        const { device } = await setup((packet, reply) =>
            reply(CommandType.DP_QUERY, packet.sequenceN + 5, { dps: { 1: true } }),
        );

        assert.strictEqual(await device.get(), true);
        assert.deepStrictEqual(device._resolvers, {});
    });

    it("a status push is not taken as the answer to a following get()", async () => {
        const { device } = await setup((packet, reply) => {
            reply(CommandType.STATUS, 101, { dps: { 3: 15 } });
            reply(CommandType.DP_QUERY, packet.sequenceN, { dps: { 1: true, 3: 15 } });
        });
        device._packetHandler({ commandByte: CommandType.STATUS, sequenceN: 100, payload: { dps: { 3: 14 } } });

        assert.deepStrictEqual(await device.get({ schema: true }), { dps: { 1: true, 3: 15 } });
    });

    it("replies with a different sequence number answer equal queries in order", async () => {
        const { device } = await setup((packet, reply, { length }) =>
            reply(CommandType.DP_QUERY, packet.sequenceN + 50, { dps: { 1: length } }),
        );

        assert.deepStrictEqual(await Promise.all([device.get(), device.get()]), [1, 2]);
    });

    it("an unanswered get() rejects, is not sent again and leaves nothing behind", async () => {
        const { device, requests } = await setup(() => {});

        await assert.rejects(device.get(), { message: /Timeout waiting for response/ });
        // A retry would follow after about one second
        await delay(1300);

        assert.strictEqual(requests.length, 1);
        assert.deepStrictEqual(device._resolvers, {});
    });

    it("a set() answered by a status update is sent once", async () => {
        const { device, requests } = await setup((packet, reply) => reply(CommandType.STATUS, 0, { dps: { 1: true } }));

        await device.set({ set: true });
        await delay(1800);

        assert.strictEqual(requests.length, 1);
        assert.deepStrictEqual(device._resolvers, {});
    });

    it("toggle() does not write when the state could not be read", async () => {
        const { device, requests } = await setup(() => {});

        await assert.rejects(device.toggle(), { code: "ERR_RESPONSE_TIMEOUT" });

        assert.deepStrictEqual(
            requests.map(({ commandByte }) => commandByte),
            [CommandType.DP_QUERY],
        );
    });

    it("an unanswered automatic get() emits no error", async () => {
        const { requests, errors } = await setup(() => {}, { issueGetOnConnect: true });
        await delay(700);

        assert.strictEqual(requests.length, 1);
        assert.deepStrictEqual(errors, []);
    });

    it("a queued set() does not replace an open get()", async () => {
        let getPacket;
        const { device } = await setup((packet, reply) => {
            if (packet.commandByte === CommandType.DP_QUERY) {
                getPacket = packet;
            } else {
                reply(CommandType.STATUS, 0, { dps: { 1: true } });
                if (getPacket) {
                    reply(CommandType.DP_QUERY, getPacket.sequenceN, { dps: { 1: "read" } });
                    getPacket = undefined;
                }
            }
        });

        const [, , value] = await Promise.all([device.set({ set: true }), device.set({ set: true }), device.get()]);
        assert.strictEqual(value, "read");
    });

    it("an open get() and refresh() both resolve with different sequence numbers", async () => {
        const { device } = await setup(({ commandByte, sequenceN }, reply) =>
            reply(commandByte, sequenceN + 50, { dps: { 1: commandByte } }),
        );

        const results = await Promise.all([device.get({ schema: true }), device.refresh({ schema: true })]);
        assert.deepStrictEqual(
            results.map(({ dps }) => dps[1]),
            [CommandType.DP_QUERY, CommandType.DP_REFRESH],
        );
    });

    for (const [name, offset] of [
        ["the sent", 0],
        ["a different", 50],
    ]) {
        it(`a reply of another subdevice with ${name} sequence number is ignored`, async () => {
            const { device } = await setup(({ sequenceN }, reply) => {
                reply(CommandType.DP_QUERY, sequenceN + offset, { cid: "A", dps: { 1: "A" } });
                reply(CommandType.DP_QUERY, sequenceN + 60, { cid: "B", dps: { 1: "B" } });
            });

            assert.strictEqual(await device.get({ cid: "B" }), "B");
        });
    }

    it("parallel queries of subdevices get their own data although the device counts differently", async () => {
        const { device } = await setup(({ sequenceN, payload: { cid } }, reply) => {
            // Let a second query arrive before the answer if both were sent at once
            setTimeout(() => reply(CommandType.DP_QUERY, sequenceN + 1, { dps: { 1: cid } }), 50);
        });

        assert.deepStrictEqual(await Promise.all([device.get({ cid: "A" }), device.get({ cid: "B" })]), ["A", "B"]);
    });

    it("an unanswered query does not block the next one", async () => {
        const { device } = await setup(({ sequenceN }, reply, { length }) => {
            if (length === 2) {
                reply(CommandType.DP_QUERY, sequenceN, { dps: { 1: "second" } });
            }
        });

        const unanswered = assert.rejects(device.get(), { code: "ERR_RESPONSE_TIMEOUT" });
        assert.strictEqual(await device.get(), "second");
        await unanswered;
    });

    it("a repeated reply is ignored", async () => {
        const { device, errors } = await setup(({ sequenceN }, reply) => {
            reply(CommandType.DP_QUERY, sequenceN, { dps: { 1: true } });
            reply(CommandType.DP_QUERY, sequenceN, { dps: { 1: false } });
        });

        assert.strictEqual(await device.get(), true);
        await delay(50);
        assert.deepStrictEqual(errors, []);
    });

    it("disconnect() rejects open and waiting queries without an error event", async () => {
        const { device, requests, errors } = await setup(() => {});
        const rejections = [device.get(), device.get()].map(query =>
            assert.rejects(query, { code: "ERR_CONNECTION_CLOSED" }),
        );
        await delay(50);
        device.disconnect();
        await Promise.all(rejections);

        assert.strictEqual(requests.length, 1);
        assert.deepStrictEqual(device._resolvers, {});
        assert.deepStrictEqual(errors, []);
    });

    it("a query that cannot connect does not occupy the queue", async () => {
        const { device } = await setup(() => {});
        device.connect = () => new Promise(() => {});
        device.get();
        await delay(20);

        assert.strictEqual(device._queryQueue.pending, 0);
    });

    it("the status update for a set() does not discard an open get() with the same sequence number", async () => {
        const { device } = await setup(({ commandByte, sequenceN }, reply) => {
            if (commandByte === CommandType.DP_QUERY) {
                reply(CommandType.STATUS, sequenceN, { dps: { 1: "set" } });
                reply(CommandType.DP_QUERY, sequenceN + 1, { dps: { 1: "read" } });
            }
        });

        const [update, value] = await Promise.all([device.set({ set: "set" }), device.get()]);
        assert.deepStrictEqual([update.dps[1], value], ["set", "read"]);
    });

    it("disconnect() emits no error for a cancelled automatic get()", async () => {
        const { device, requests, errors } = await setup(() => {}, { issueGetOnConnect: true });
        await delay(50);
        device.disconnect();
        await delay(50);

        assert.strictEqual(requests.length, 1);
        assert.deepStrictEqual(errors, []);
    });

    it("a set() interrupted by disconnect() rejects and does not block the next one", async () => {
        const { device } = await setup((packet, reply, { length }) => {
            if (length === 2) {
                reply(CommandType.STATUS, 0, { dps: { 1: true } });
            }
        });
        const interrupted = assert.rejects(device.set({ set: true }), { code: "ERR_CONNECTION_CLOSED" });
        await delay(50);
        device.disconnect();
        await interrupted;

        assert.deepStrictEqual(await device.set({ set: true }), { dps: { 1: true } });
    });

    it("an answered get() resolves even if a data listener disconnects", async () => {
        const { device } = await setup(({ sequenceN }, reply) =>
            reply(CommandType.DP_QUERY, sequenceN, { dps: { 1: true } }),
        );
        device.on("data", () => device.disconnect());

        assert.strictEqual(await device.get(), true);
    });

    it("an unanswered refresh() does not delay a get()", async () => {
        const { device } = await setup(({ commandByte, sequenceN }, reply) => {
            if (commandByte === CommandType.DP_QUERY) {
                reply(CommandType.DP_QUERY, sequenceN, { dps: { 1: true } });
            }
        });
        const refresh = assert.rejects(device.refresh(), { code: "ERR_RESPONSE_TIMEOUT" });
        const first = await Promise.race([device.get(), refresh.then(() => "refresh")]);

        assert.strictEqual(first, true);
        await refresh;
    });

    it("a refresh reply does not answer an open get() with the same sequence number", async () => {
        const { device } = await setup(({ commandByte, sequenceN }, reply) => {
            if (commandByte === CommandType.DP_QUERY) {
                reply(CommandType.DP_REFRESH, sequenceN, { dps: { 1: "refreshed" } });
                reply(CommandType.DP_QUERY, sequenceN + 1, { dps: { 1: "read" } });
            }
        });

        assert.deepStrictEqual(await Promise.all([device.refresh({ dps: 1 }), device.get()]), ["refreshed", "read"]);
    });

    it("a refresh reply of another subdevice is ignored", async () => {
        const { device } = await setup(({ sequenceN }, reply) => {
            reply(CommandType.DP_REFRESH, sequenceN, { cid: "A", dps: { 1: "A" } });
            reply(CommandType.DP_REFRESH, sequenceN + 1, { cid: "B", dps: { 1: "B" } });
        });

        assert.strictEqual(await device.refresh({ cid: "B", dps: 1 }), "B");
    });

    it("a status push of another subdevice does not answer a get()", async () => {
        const { device } = await setup(({ sequenceN }, reply) => {
            reply(CommandType.STATUS, sequenceN, { cid: "A", dps: { 1: "A" } });
            reply(CommandType.DP_QUERY, sequenceN, { cid: "B", dps: { 1: "B" } });
        });

        assert.strictEqual(await device.get({ cid: "B" }), "B");
    });

    it("a refresh reply does not complete a parallel set()", async () => {
        const { device } = await setup(({ commandByte, sequenceN }, reply) => {
            if (commandByte === CommandType.DP_REFRESH) {
                reply(CommandType.DP_REFRESH, sequenceN, { dps: { 1: "refreshed" } });
                reply(CommandType.STATUS, 0, { dps: { 1: "set" } });
            }
        });

        const [update, value] = await Promise.all([device.set({ set: "set" }), device.refresh({ dps: 1 })]);
        assert.deepStrictEqual([update.dps[1], value], ["set", "refreshed"]);
    });

    it("disconnect() also cancels a waiting set(), but not a later one", async () => {
        const { device, requests } = await setup(({ sequenceN, payload: { dps } }, reply) => {
            if (dps[1] === "later") {
                reply(CommandType.STATUS, sequenceN, { dps });
            }
        });
        const cancelled = ["open", "waiting"].map(set =>
            assert.rejects(device.set({ set }), { code: "ERR_CONNECTION_CLOSED" }),
        );
        await delay(50);
        device.disconnect();
        const later = device.set({ set: "later" });
        await Promise.all(cancelled);

        assert.deepStrictEqual(await later, { dps: { 1: "later" } });
        assert.deepStrictEqual(
            requests.map(({ payload }) => payload.dps[1]),
            ["open", "later"],
        );
    });

    it("a refresh packet that completes a set() does not answer an open get()", async () => {
        const { device } = await setup(({ commandByte, sequenceN }, reply) => {
            if (commandByte === CommandType.DP_QUERY) {
                reply(CommandType.DP_REFRESH, sequenceN, { dps: { 1: "set" } });
                reply(CommandType.DP_QUERY, sequenceN, { dps: { 1: "read" } });
            }
        });

        const [update, value] = await Promise.all([device.set({ set: "set" }), device.get()]);
        assert.deepStrictEqual([update.dps[1], value], ["set", "read"]);
    });

    for (const [name, request] of [
        ["set()", device => device.set({ set: true })],
        ["get()", device => device.get()],
        ["refresh()", device => device.refresh()],
    ]) {
        it(`a cancelled ${name} is not sent on the next connection`, async () => {
            const { device, requests } = await setup(() => {});
            const cancelled = assert.rejects(request(device), { code: "ERR_CONNECTION_CLOSED" });
            device.disconnect();
            await device.connect();
            await cancelled;
            await delay(50);

            assert.deepStrictEqual(requests, []);
        });
    }

    it("a waiting get() is not sent on the next connection", async () => {
        const { device, requests } = await setup(() => {});
        const cancelled = [1, 2].map(() => assert.rejects(device.get(), { code: "ERR_CONNECTION_CLOSED" }));
        await delay(50);
        device.disconnect();
        await device.connect();
        await Promise.all(cancelled);
        await delay(50);

        assert.strictEqual(requests.length, 1);
    });

    const nullDps = { 1: null, 2: null, 3: null, 101: null, 102: null, 103: null };
    for (const [name, commandByte, request, expected, emitted] of [
        ["get()", CommandType.DP_QUERY, device => device.get(), true, [{ dps: nullDps }, { dps: { 1: true } }]],
        ["refresh()", CommandType.DP_REFRESH, device => device.refresh(), { 1: true }, [{ dps: { 1: true } }]],
    ]) {
        it(`${name} reads with SEND after invalid JSON with nullPayloadOnJSONError`, async () => {
            const { device, requests, errors } = await setup(
                (packet, reply) => {
                    if (packet.commandByte === commandByte) {
                        reply(commandByte, packet.sequenceN, "json obj data unvalid");
                    } else {
                        reply(CommandType.STATUS, 0, { dps: { 1: true } });
                    }
                },
                { nullPayloadOnJSONError: true },
            );
            device._responseTimeout = 2;
            const data = [];
            device.on("data", payload => data.push(payload));

            assert.deepStrictEqual(await request(device), expected);
            assert.deepStrictEqual(
                requests.map(packet => packet.commandByte),
                [commandByte, CommandType.CONTROL],
            );
            assert.deepStrictEqual(errors, ["json obj data unvalid"]);
            assert.deepStrictEqual(data, emitted);
        });
    }
});
