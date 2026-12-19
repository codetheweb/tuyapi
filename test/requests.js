import net from 'net';
import test from 'ava';
import delay from 'delay';

const TuyAPI = require('..');
const {MessageParser, CommandType} = require('../lib/message-parser');

const key = '4226aa407d5c1e2b';

// Connects a device to a local peer that passes each received packet to onRequest
async function setup(t, onRequest, options = {}) {
  const parser = new MessageParser({key, version: 3.3});
  const requests = [];
  const server = net.createServer(socket => {
    const reply = (commandByte, sequenceN, data) => socket.write(parser.encode({data, commandByte, sequenceN}));
    socket.on('error', () => {});
    socket.on('data', data => parser.parse(data).forEach(packet => {
      requests.push(packet);
      onRequest(packet, reply, requests);
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  const device = new TuyAPI({id: '22325186db4a2217dc8e', key, ip: '127.0.0.1', port: server.address().port,
                             version: 3.3, issueGetOnConnect: false, ...options});
  device._responseTimeout = 0.1;
  const errors = [];
  device.on('error', error => errors.push(error));
  t.context = {device, server};
  await device.connect();
  return {device, requests, errors};
}

test.afterEach.always(async t => {
  const {device, server} = t.context;
  device.disconnect();
  await new Promise(resolve => server.close(resolve));
});

test.serial('get() resolves when the device answers with a different sequence number', async t => {
  const {device} = await setup(t, (packet, reply) => reply(CommandType.DP_QUERY, packet.sequenceN + 5, {dps: {1: true}}));

  t.true(await device.get());
  t.deepEqual(device._resolvers, {});
});

test.serial('a status push is not taken as the answer to a following get()', async t => {
  const {device} = await setup(t, (packet, reply) => {
    reply(CommandType.STATUS, 101, {dps: {3: 15}});
    reply(CommandType.DP_QUERY, packet.sequenceN, {dps: {1: true, 3: 15}});
  });
  device._packetHandler({commandByte: CommandType.STATUS, sequenceN: 100, payload: {dps: {3: 14}}});

  t.deepEqual(await device.get({schema: true}), {dps: {1: true, 3: 15}});
});

test.serial('replies with a different sequence number answer equal queries in order', async t => {
  const {device} = await setup(t, (packet, reply, {length}) => reply(CommandType.DP_QUERY, packet.sequenceN + 50, {dps: {1: length}}));

  t.deepEqual(await Promise.all([device.get(), device.get()]), [1, 2]);
});

test.serial('replies with a different sequence number are matched by cid', async t => {
  const {device} = await setup(t, (packet, reply, requests) => {
    if (requests.length === 2) {
      for (const {sequenceN, payload: {cid}} of [...requests].reverse()) {
        reply(CommandType.DP_QUERY, sequenceN + 50, {cid, dps: {1: cid}});
      }
    }
  });

  t.deepEqual(await Promise.all([device.get({cid: 'A'}), device.get({cid: 'B'})]), ['A', 'B']);
});

test.serial('a reply that could answer different subdevices is not assigned to any', async t => {
  const {device} = await setup(t, (packet, reply, requests) => {
    if (requests.length === 2) {
      reply(CommandType.DP_QUERY, packet.sequenceN + 50, {dps: {1: true}});
    }
  });

  await Promise.all(['A', 'B'].map(cid => t.throwsAsync(device.get({cid}), {code: 'ERR_RESPONSE_TIMEOUT'})));
});

test.serial('an unanswered get() rejects, is not sent again and leaves nothing behind', async t => {
  const {device, requests} = await setup(t, () => {});

  await t.throwsAsync(device.get(), {message: /Timeout waiting for response/});
  // A retry would follow after about one second
  await delay(1300);

  t.is(requests.length, 1);
  t.deepEqual(device._resolvers, {});
});

test.serial('a set() answered by a status update is sent once', async t => {
  const {device, requests} = await setup(t, (packet, reply) => reply(CommandType.STATUS, 0, {dps: {1: true}}));

  await device.set({set: true});
  await delay(1800);

  t.is(requests.length, 1);
  t.deepEqual(device._resolvers, {});
});

test.serial('toggle() does not write when the state could not be read', async t => {
  const {device, requests} = await setup(t, () => {});

  await t.throwsAsync(device.toggle(), {code: 'ERR_RESPONSE_TIMEOUT'});

  t.deepEqual(requests.map(({commandByte}) => commandByte), [CommandType.DP_QUERY]);
});

test.serial('an unanswered automatic get() emits no error', async t => {
  const {requests, errors} = await setup(t, () => {}, {issueGetOnConnect: true});
  await delay(700);

  t.is(requests.length, 1);
  t.deepEqual(errors, []);
});

test.serial('a queued set() does not replace an open get()', async t => {
  let getPacket;
  const {device} = await setup(t, (packet, reply) => {
    if (packet.commandByte === CommandType.DP_QUERY) {
      getPacket = packet;
    } else {
      reply(CommandType.STATUS, 0, {dps: {1: true}});
      if (getPacket) {
        reply(CommandType.DP_QUERY, getPacket.sequenceN, {dps: {1: 'read'}});
        getPacket = undefined;
      }
    }
  });

  const [, , value] = await Promise.all([device.set({set: true}), device.set({set: true}), device.get()]);
  t.is(value, 'read');
});

test.serial('replies with the sent sequence numbers may arrive in any order', async t => {
  const {device} = await setup(t, (packet, reply, requests) => {
    if (requests.length === 2) {
      reply(CommandType.DP_QUERY, requests[1].sequenceN, {dps: {1: 'second'}});
      reply(CommandType.DP_QUERY, requests[0].sequenceN, {dps: {1: 'first'}});
    }
  });

  t.deepEqual(await Promise.all([device.get(), device.get()]), ['first', 'second']);
});

test.serial('an open get() and refresh() both resolve with different sequence numbers', async t => {
  const {device} = await setup(t, ({commandByte, sequenceN}, reply) => reply(commandByte, sequenceN + 50, {dps: {1: commandByte}}));

  const results = await Promise.all([device.get({schema: true}), device.refresh({schema: true})]);
  t.deepEqual(results.map(({dps}) => dps[1]), [CommandType.DP_QUERY, CommandType.DP_REFRESH]);
});

for (const [name, offset] of [['the sent', 0], ['a different', 50]]) {
  test.serial(`a reply of another subdevice with ${name} sequence number is ignored`, async t => {
    const {device} = await setup(t, ({sequenceN}, reply) => {
      reply(CommandType.DP_QUERY, sequenceN + offset, {cid: 'A', dps: {1: 'A'}});
      reply(CommandType.DP_QUERY, sequenceN + 60, {cid: 'B', dps: {1: 'B'}});
    });

    t.is(await device.get({cid: 'B'}), 'B');
  });
}

for (const [name, sequenceN] of [['a different', () => 900], ['an old', requests => requests[0].sequenceN]]) {
  test.serial(`a request of a closed connection is not answered by ${name} sequence number`, async t => {
    const {device} = await setup(t, (packet, reply, requests) => {
      if (requests.length === 2) {
        reply(CommandType.DP_QUERY, sequenceN(requests), {dps: {1: 'new'}});
      }
    });
    const closed = t.throwsAsync(device.get(), {code: 'ERR_RESPONSE_TIMEOUT'});
    await delay(50);
    device.disconnect();
    // Let the old socket close before connecting again
    await delay(50);
    await device.connect();

    t.is(await device.get(), 'new');
    await closed;
  });
}
