const assert = require("assert").strict;

const TuyAPI = require("..");

describe("arguments", () => {
    it("constructor throws error if both ID and IP are missing from device", () => {
        assert.throws(() => {
            new TuyAPI();
        });
    });

    it("constructor throws error if key is invalid", () => {
        assert.throws(() => {
            // Key is 15 characters instead of 16
            new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2" });
        });
    });

    it("set throws error if no arguments are passed", () => {
        assert.throws(() => {
            const device = new TuyAPI({ id: "22325186db4a2217dc8e", key: "4226aa407d5c1e2b" });

            device.set();
        });
    });
});
