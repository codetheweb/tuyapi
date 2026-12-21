const assert = require("assert").strict;
const TuyaStub = require("@tuyapi/stub");

const TuyAPI = require("..");

describe("connect", () => {
    it("connect() rejects without IP instead of connecting to localhost", async () => {
        const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });

        await assert.rejects(() => device.connect(), { message: /No IP address known/ });

        // No socket was created
        assert.strictEqual(device.client, undefined);
        assert.strictEqual(device.isConnected(), false);
    });

    it("get() without IP fails fast instead of retrying", async () => {
        const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });

        const start = Date.now();
        await assert.rejects(() => device.get(), { message: /No IP address known/ });

        // Retrying would take ~31 seconds (5 retries with exponential backoff)
        assert.strictEqual(Date.now() - start < 1000, true);
    });

    it("set() works after an earlier set() failed without IP", async () => {
        const id = "22325186db4a2217dc8e";
        const key = "4226aa407d5c1e2b";
        const stub = new TuyaStub({ id, key, state: { 1: false } });
        stub.startServer();

        const device = new TuyAPI({ id, key, issueGetOnConnect: false });

        try {
            await assert.rejects(() => device.set({ set: true }), { message: /No IP address known/ });

            device.device.ip = "localhost";
            await device.set({ set: true });

            assert.strictEqual(stub.getProperty("1"), true);
        } finally {
            device.disconnect();
            stub.shutdown();
        }
    });

    it("a late send failure of a timed out set() does not affect the next set()", async () => {
        const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });
        const failSend = [];
        device._send = () => new Promise((resolve, reject) => failSend.push(reject));
        device.on("error", () => {
            throw new Error("Listener failed");
        });

        device._responseTimeout = 0.01;
        await assert.rejects(device.set({ set: true }), { message: "Listener failed" });

        device._responseTimeout = 2;
        const next = device.set({ set: false });
        await new Promise(resolve => setImmediate(resolve));
        failSend[0](new Error("Send failed"));
        await new Promise(resolve => setImmediate(resolve));

        assert.strictEqual(typeof device._setResolver, "function");
        device._setResolver("done");
        assert.strictEqual(await next, "done");
    });

    it("set() without IP rejects even if no response is expected", async () => {
        const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });

        await assert.rejects(() => device.set({ set: true, shouldWaitForResponse: false }), {
            message: /No IP address known/,
        });
    });

    it("a set() that could not be sent does not block the next one", async () => {
        const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b", ip: "localhost" });
        device._send = () => Promise.reject(new Error("Send failed"));

        await assert.rejects(() => device.set({ set: true }), { message: "Send failed" });
        await assert.rejects(() => device.set({ set: true }), { message: "Send failed" });
    });
});
