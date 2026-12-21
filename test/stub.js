const assert = require("assert").strict;
const TuyaStub = require("@tuyapi/stub");
const clone = require("clone");
const pRetry = require("p-retry");
const delay = require("delay");

const TuyAPI = require("..");

const stub = new TuyaStub({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", state: { 1: false, 2: true } });

describe("stub", () => {
    let stubDevice;
    let thisStub;

    afterEach(() => {
        if (stubDevice) {
            stubDevice.disconnect();
            stubDevice = undefined;
        }

        if (thisStub) {
            thisStub.shutdown();
            thisStub = undefined;
        }
    });

    it("get property of device", async () => {
        stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });
        thisStub = clone(stub);
        thisStub.startServer();
        await stubDevice.connect();

        // Get status 3 different ways
        const status = await stubDevice.get();

        const schema = await stubDevice.get({ schema: true });

        const specificDPS = await stubDevice.get({ dps: "1" });

        // Check responses
        assert.strictEqual(status, thisStub.getProperty("1"));

        assert.strictEqual(schema.dps["1"], thisStub.getProperty("1"));

        assert.strictEqual(specificDPS, thisStub.getProperty("1"));
    });

    it("set property of device", async () => {
        stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });
        thisStub = clone(stub);
        thisStub.startServer();
        await stubDevice.connect();

        await stubDevice.set({ set: true });

        assert.strictEqual(true, thisStub.getProperty("1"));
    });

    it("set multiple properties at once", async () => {
        stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });
        thisStub = clone(stub);
        thisStub.startServer();
        await stubDevice.connect();

        await stubDevice.set({ multiple: true, data: { 1: true, 2: false } });

        assert.deepStrictEqual({ 1: true, 2: false }, thisStub.getState());
    });

    it("catch data event when property changes", async () => {
        stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });

        thisStub = clone(stub);
        thisStub.startServer();

        await new Promise((resolve, reject) => {
            stubDevice.on("data", data => {
                assert.strictEqual(data.dps["1"], thisStub.getProperty("1"));
                resolve();
            });

            stubDevice.on("connected", () => {
                thisStub.setProperty("1", true);
            });

            stubDevice.on("error", error => reject(error));

            stubDevice.connect();
        });
    });

    it("toggle property of device", async () => {
        stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });
        thisStub = clone(stub);
        thisStub.startServer();
        await stubDevice.connect();

        await stubDevice.toggle();

        assert.strictEqual(true, thisStub.getProperty("1"));
    });

    it("heartbeat event is fired", async () => {
        stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });

        thisStub = clone(stub);
        thisStub.startServer();

        stubDevice._pingPongPeriod = 0.5;

        await new Promise((resolve, reject) => {
            // One heartbeat must be in 1s as each one has 0.5s between
            const toleranceTimeout = setTimeout(() => reject(), 1000);

            stubDevice.on("heartbeat", () => {
                clearTimeout(toleranceTimeout);
                resolve();
            });

            stubDevice.on("error", error => reject(error));

            stubDevice.connect();
        });
    });

    it("disconnected event is fired when heartbeat times out", async () => {
        stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });

        thisStub = clone(stub);
        thisStub.respondToHeartbeat = false;
        thisStub.startServer();

        stubDevice._pingPongPeriod = 0.5;

        await stubDevice.connect();

        await new Promise(resolve => {
            stubDevice.on("disconnected", () => resolve());
        });
    });

    it("can reconnect if device goes offline", async () => {
        stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });

        thisStub = clone(stub);
        thisStub.startServer();

        stubDevice.on("error", () => {});

        await stubDevice.connect();

        thisStub.shutdown();

        await delay(500);

        thisStub.startServer();

        // Attempt to reconnect
        await pRetry(
            async () => {
                await stubDevice.connect();
            },
            { retries: 3 },
        );
    });
});
