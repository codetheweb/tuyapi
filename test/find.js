const assert = require("assert").strict;
const TuyaStub = require("@tuyapi/stub");
const clone = require("clone");
const delay = require("delay");

const TuyAPI = require("..");

const stub = new TuyaStub({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", state: { 1: false, 2: true } });

// You may notice that at the end of each test
// there's a delay() before the function exits.
// This is to prevent race conditions that can
// occur in which a UDP broadcast lags after the
// server is torn down and is captured by the
// following test, skewing the results.

describe("find", () => {
    it("find device on network using deprecated resolveId", async () => {
        const stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });
        const thisStub = clone(stub);
        thisStub.startServer();

        thisStub.startUDPBroadcast({ interval: 1 });

        await stubDevice.resolveId();

        stubDevice.disconnect();
        thisStub.shutdown();

        await delay(100);

        assert.notStrictEqual(stubDevice.device.ip, undefined);
    });

    it("find device on network by ID", async () => {
        const stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });
        const thisStub = clone(stub);
        thisStub.startServer();

        thisStub.startUDPBroadcast({ interval: 1 });

        await stubDevice.find();

        stubDevice.disconnect();
        thisStub.shutdown();

        await delay(100);

        assert.notStrictEqual(stubDevice.device.ip, undefined);
    });

    it("find device on network by IP", async () => {
        const stubDevice = new TuyAPI({ ip: "localhost", key: "4226aa407d5c1e2b" });
        const thisStub = clone(stub);
        thisStub.startServer();

        thisStub.startUDPBroadcast({ interval: 1 });

        await stubDevice.find();

        stubDevice.disconnect();
        thisStub.shutdown();

        await delay(100);

        assert.notStrictEqual(stubDevice.device.id, undefined);
    });

    it("find returns if both ID and IP are already set", async () => {
        const stubDevice = new TuyAPI({ ip: "localhost", id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });
        const thisStub = clone(stub);
        thisStub.startServer();

        thisStub.startUDPBroadcast({ interval: 1 });

        const result = await stubDevice.find();

        stubDevice.disconnect();
        thisStub.shutdown();

        await delay(100);

        assert.strictEqual(true, result);
    });

    it("find throws timeout error", async () => {
        const stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });

        const thisStub = clone(stub);
        thisStub.startServer();

        await assert.rejects(() => {
            return stubDevice.find({ timeout: 0.1 }).catch(async error => {
                stubDevice.disconnect();
                thisStub.shutdown();

                await delay(100);

                throw error;
            });
        });
    });

    it("find with option all", async () => {
        const stubDevice = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });
        const thisStub = clone(stub);
        thisStub.startServer();

        thisStub.startUDPBroadcast({ interval: 1 });

        const foundDevices = await stubDevice.find({ all: true, timeout: 2 });

        stubDevice.disconnect();
        thisStub.shutdown();

        await delay(100);

        assert.ok(foundDevices.length);
    });
});
