const assert = require("assert").strict;
const delay = require("delay");

const dgram = require("dgram");

const TuyAPI = require("..");

// Wraps dgram.createSocket() to count close() calls
// on the listeners find() creates
function spyOnSockets() {
    const created = [];
    const originalCreateSocket = dgram.createSocket;

    dgram.createSocket = (...args) => {
        const socket = originalCreateSocket(...args);
        const originalClose = socket.close.bind(socket);
        socket.closeCalls = 0;
        socket.close = (...closeArgs) => {
            socket.closeCalls++;
            return originalClose(...closeArgs);
        };

        created.push(socket);
        return socket;
    };

    return {
        created,
        originalCreateSocket,
        restore: () => {
            dgram.createSocket = originalCreateSocket;
        },
    };
}

describe("find-cleanup", () => {
    it("find() closes its UDP listeners when it rejects", async () => {
        const spy = spyOnSockets();

        try {
            const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });

            const rejection = assert.rejects(device.find({ timeout: 5 }), { message: /Packet too short/ });

            // Wait for the listeners to be bound, then send a
            // packet that can't be parsed, which makes find() reject
            await delay(200);
            const sender = spy.originalCreateSocket("udp4");
            await new Promise(resolve => {
                sender.send(Buffer.from("not a tuya packet"), 6666, "127.0.0.1", () => {
                    sender.close();
                    resolve();
                });
            });

            await rejection;

            assert.strictEqual(spy.created.length, 2);
            assert.strictEqual(
                spy.created.every(socket => socket.closeCalls === 1),
                true,
            );
        } finally {
            spy.restore();
        }

        await delay(100);
    });

    for (const [index, name] of ["unencrypted", "encrypted"].entries()) {
        it(`find() closes both UDP listeners when the ${name} one fails and is already closed`, async () => {
            const spy = spyOnSockets();

            try {
                const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });

                const error = new Error("Listener failed");
                const rejection = assert.rejects(device.find({ timeout: 5 }), actual => actual === error);
                await delay(200);

                spy.created[index].close();
                spy.created[index].emit("error", error);

                await rejection;
                assert.strictEqual(spy.created[index].closeCalls, 2);
                assert.strictEqual(spy.created[1 - index].closeCalls, 1);
            } finally {
                spy.restore();
            }

            await delay(100);
        });
    }

    it("find() still closes its UDP listeners on timeout", async () => {
        const spy = spyOnSockets();

        try {
            const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });

            await assert.rejects(() => device.find({ timeout: 0.5 }), { message: /timed out/ });

            assert.strictEqual(spy.created.length, 2);
            assert.strictEqual(
                spy.created.every(socket => socket.closeCalls === 1),
                true,
            );
        } finally {
            spy.restore();
        }

        await delay(100);
    });
});
