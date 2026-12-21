const assert = require("assert").strict;

const { MessageParser, CommandType } = require("../lib/message-parser");

describe("parser", () => {
    it("encode and decode message", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({
            data: payload,
            commandByte: CommandType.DP_QUERY,
            sequenceN: 2,
        });

        const parsed = parser.parse(encoded)[0];

        assert.deepStrictEqual(parsed.payload, payload);
        assert.deepStrictEqual(parsed.commandByte, CommandType.DP_QUERY);
        assert.strictEqual(parsed.sequenceN, 2);
    });

    it("encode and decode get message with protocol 3.3", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser({ key: "bbe88b3f4106d354", version: "3.3" });
        const encoded = parser.encode({
            data: payload,
            commandByte: CommandType.DP_QUERY,
            sequenceN: 2,
        });

        const parsed = parser.parse(encoded)[0];

        assert.deepStrictEqual(parsed.payload, payload);
        assert.deepStrictEqual(parsed.commandByte, CommandType.DP_QUERY);
        assert.strictEqual(parsed.sequenceN, 2);
    });

    it("encode and decode set message with protocol 3.3", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser({ key: "bbe88b3f4106d354", version: "3.3" });
        const encoded = parser.encode({ data: payload, commandByte: CommandType.CONTROL });

        const parsed = parser.parse(encoded)[0];

        assert.deepStrictEqual(parsed.payload, payload);
        assert.deepStrictEqual(parsed.commandByte, CommandType.CONTROL);
    });

    it("constructor throws with incorrect key length", () => {
        assert.throws(() => {
            new MessageParser({ key: "bbe88b3f4106d35" });
        });
    });

    it("decode empty message", () => {
        const payload = "";

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });

        const parsed = parser.parse(encoded)[0];
        assert.ok(!parsed.payload);
    });

    it("decode message where payload is not a JSON object", () => {
        const payload = "gw id invalid";

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });

        const parsed = parser.parse(encoded)[0];

        assert.deepStrictEqual(payload, parsed.payload);
    });

    it("decode message where payload is not a JSON object 2", () => {
        const payload = "gw id invalid";

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });

        const parsed = parser.parse(encoded)[0];
        assert.deepStrictEqual(payload, parsed.payload);
    });

    it("decode corrupt (shortened) message", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });

        assert.throws(() => {
            parser.parse(encoded.slice(0, -10));
        });
    });

    it("decode corrupt (shorter than possible) message", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });

        assert.throws(() => {
            parser.parse(encoded.slice(0, 23));
        });
    });

    it("decode corrupt (prefix mismatch) message", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });
        encoded.writeUInt32BE(0xdeadbeef, 0);

        assert.throws(() => {
            parser.parse(encoded);
        });
    });

    it("decode corrupt (suffix mismatch) message", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });
        encoded.writeUInt32BE(0xdeadbeef, encoded.length - 4);

        assert.throws(() => {
            parser.parse(encoded);
        });
    });

    it("decode corrupt (crc mismatch) message", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });
        encoded.writeUInt32BE(0xdeadbeef, encoded.length - 8);

        assert.throws(() => {
            parser.parse(encoded);
        });
    });

    it("decode message with two packets", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });

        const parsed = parser.parse(Buffer.concat([encoded, encoded]))[0];

        assert.deepStrictEqual(parsed.payload, payload);
        assert.strictEqual(parsed.commandByte, 10);
    });

    it("throw when called with invalid command byte", () => {
        const parser = new MessageParser();

        assert.throws(() => {
            parser.encode({ data: {}, commandByte: 1000 });
        });
    });

    it("decode corrupt (shorter than possible) message 2", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });

        assert.throws(() => {
            parser.parse(encoded.slice(0, 23));
        });
    });

    it("decode corrupt (prefix mismatch) message 2", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });
        encoded.writeUInt32BE(0xdeadbeef, 0);

        assert.throws(() => {
            parser.parse(encoded);
        });
    });

    it("decode corrupt (suffix mismatch) message 2", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });
        encoded.writeUInt32BE(0xdeadbeef, encoded.length - 4);

        assert.throws(() => {
            parser.parse(encoded);
        });
    });

    it("decode message with two packets 2", () => {
        const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

        const parser = new MessageParser();
        const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY });

        const parsed = parser.parse(Buffer.concat([encoded, encoded]))[0];
        assert.deepStrictEqual(parsed.payload, payload);
        assert.strictEqual(parsed.commandByte, 10);
    });

    for (const version of ["3.1", "3.3", "3.4", "3.5"]) {
        for (const sequenceN of [0x0000aa55, 0x00009966]) {
            it(`decode two packets with protocol ${version} and sequence number holding suffix bytes 0x${sequenceN.toString(16)}`, () => {
                const payload = { devId: "002004265ccf7fb1b659", dps: { 1: true, 2: 0 } };

                const parser = new MessageParser({ key: "bbe88b3f4106d354", version });
                const baseline = parser.parse(
                    parser.encode({ data: payload, commandByte: CommandType.DP_QUERY, sequenceN: 1 }),
                )[0];
                const encoded = parser.encode({ data: payload, commandByte: CommandType.DP_QUERY, sequenceN });

                const parsed = parser.parse(Buffer.concat([encoded, encoded]));

                assert.strictEqual(parsed.length, 2);
                for (const packet of parsed) {
                    assert.strictEqual(packet.sequenceN, sequenceN);
                    assert.strictEqual(packet.commandByte, CommandType.DP_QUERY);
                    assert.deepStrictEqual(packet.payload, baseline.payload);
                }
            });
        }
    }
});
