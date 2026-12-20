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

test.serial('parallel queries of subdevices get their own data although the device counts differently', async t => {
  const {device} = await setup(t, ({sequenceN, payload: {cid}}, reply) => {
    // Let a second query arrive before the answer if both were sent at once
    setTimeout(() => reply(CommandType.DP_QUERY, sequenceN + 1, {dps: {1: cid}}), 50);
  });

  t.deepEqual(await Promise.all([device.get({cid: 'A'}), device.get({cid: 'B'})]), ['A', 'B']);
});

test.serial('an unanswered query does not block the next one', async t => {
  const {device} = await setup(t, ({sequenceN}, reply, {length}) => {
    if (length === 2) {
      reply(CommandType.DP_QUERY, sequenceN, {dps: {1: 'second'}});
    }
  });

  const unanswered = t.throwsAsync(device.get(), {code: 'ERR_RESPONSE_TIMEOUT'});
  t.is(await device.get(), 'second');
  await unanswered;
});

test.serial('a repeated reply is ignored', async t => {
  const {device, errors} = await setup(t, ({sequenceN}, reply) => {
    reply(CommandType.DP_QUERY, sequenceN, {dps: {1: true}});
    reply(CommandType.DP_QUERY, sequenceN, {dps: {1: false}});
  });

  t.true(await device.get());
  await delay(50);
  t.deepEqual(errors, []);
});

test.serial('disconnect() rejects open and waiting queries without an error event', async t => {
  const {device, requests, errors} = await setup(t, () => {});
  const rejections = [device.get(), device.get()].map(query => t.throwsAsync(query, {code: 'ERR_CONNECTION_CLOSED'}));
  await delay(50);
  device.disconnect();
  await Promise.all(rejections);

  t.is(requests.length, 1);
  t.deepEqual(device._resolvers, {});
  t.deepEqual(errors, []);
});

test.serial('a query that cannot connect does not occupy the queue', async t => {
  const {device} = await setup(t, () => {});
  device.connect = () => new Promise(() => {});
  device.get();
  await delay(20);

  t.is(device._queryQueue.pending, 0);
});

test.serial('the status update for a set() does not discard an open get() with the same sequence number', async t => {
  const {device} = await setup(t, ({commandByte, sequenceN}, reply) => {
    if (commandByte === CommandType.DP_QUERY) {
      reply(CommandType.STATUS, sequenceN, {dps: {1: 'set'}});
      reply(CommandType.DP_QUERY, sequenceN + 1, {dps: {1: 'read'}});
    }
  });

  const [update, value] = await Promise.all([device.set({set: 'set'}), device.get()]);
  t.deepEqual([update.dps[1], value], ['set', 'read']);
});

test.serial('disconnect() emits no error for a cancelled automatic get()', async t => {
  const {device, requests, errors} = await setup(t, () => {}, {issueGetOnConnect: true});
  await delay(50);
  device.disconnect();
  await delay(50);

  t.is(requests.length, 1);
  t.deepEqual(errors, []);
});

test.serial('a set() interrupted by disconnect() rejects and does not block the next one', async t => {
  const {device} = await setup(t, (packet, reply, {length}) => {
    if (length === 2) {
      reply(CommandType.STATUS, 0, {dps: {1: true}});
    }
  });
  const interrupted = t.throwsAsync(device.set({set: true}), {code: 'ERR_CONNECTION_CLOSED'});
  await delay(50);
  device.disconnect();
  await interrupted;

  t.deepEqual(await device.set({set: true}), {dps: {1: true}});
});

test.serial('an answered get() resolves even if a data listener disconnects', async t => {
  const {device} = await setup(t, ({sequenceN}, reply) => reply(CommandType.DP_QUERY, sequenceN, {dps: {1: true}}));
  device.on('data', () => device.disconnect());

  t.true(await device.get());
});

test.serial('an unanswered refresh() does not delay a get()', async t => {
  const {device} = await setup(t, ({commandByte, sequenceN}, reply) => {
    if (commandByte === CommandType.DP_QUERY) {
      reply(CommandType.DP_QUERY, sequenceN, {dps: {1: true}});
    }
  });
  const refresh = t.throwsAsync(device.refresh(), {code: 'ERR_RESPONSE_TIMEOUT'});
  const first = await Promise.race([device.get(), refresh.then(() => 'refresh')]);

  t.true(first);
  await refresh;
});

test.serial('a refresh reply does not answer an open get() with the same sequence number', async t => {
  const {device} = await setup(t, ({commandByte, sequenceN}, reply) => {
    if (commandByte === CommandType.DP_QUERY) {
      reply(CommandType.DP_REFRESH, sequenceN, {dps: {1: 'refreshed'}});
      reply(CommandType.DP_QUERY, sequenceN + 1, {dps: {1: 'read'}});
    }
  });

  t.deepEqual(await Promise.all([device.refresh({dps: 1}), device.get()]), ['refreshed', 'read']);
});

test.serial('a refresh reply of another subdevice is ignored', async t => {
  const {device} = await setup(t, ({sequenceN}, reply) => {
    reply(CommandType.DP_REFRESH, sequenceN, {cid: 'A', dps: {1: 'A'}});
    reply(CommandType.DP_REFRESH, sequenceN + 1, {cid: 'B', dps: {1: 'B'}});
  });

  t.is(await device.refresh({cid: 'B', dps: 1}), 'B');
});

test.serial('a status push of another subdevice does not answer a get()', async t => {
  const {device} = await setup(t, ({sequenceN}, reply) => {
    reply(CommandType.STATUS, sequenceN, {cid: 'A', dps: {1: 'A'}});
    reply(CommandType.DP_QUERY, sequenceN, {cid: 'B', dps: {1: 'B'}});
  });

  t.is(await device.get({cid: 'B'}), 'B');
});

test.serial('a refresh reply does not complete a parallel set()', async t => {
  const {device} = await setup(t, ({commandByte, sequenceN}, reply) => {
    if (commandByte === CommandType.DP_REFRESH) {
      reply(CommandType.DP_REFRESH, sequenceN, {dps: {1: 'refreshed'}});
      reply(CommandType.STATUS, 0, {dps: {1: 'set'}});
    }
  });

  const [update, value] = await Promise.all([device.set({set: 'set'}), device.refresh({dps: 1})]);
  t.deepEqual([update.dps[1], value], ['set', 'refreshed']);
});

test.serial('disconnect() also cancels a waiting set(), but not a later one', async t => {
  const {device, requests} = await setup(t, ({sequenceN, payload: {dps}}, reply) => {
    if (dps[1] === 'later') {
      reply(CommandType.STATUS, sequenceN, {dps});
    }
  });
  const cancelled = ['open', 'waiting'].map(set => t.throwsAsync(device.set({set}), {code: 'ERR_CONNECTION_CLOSED'}));
  await delay(50);
  device.disconnect();
  const later = device.set({set: 'later'});
  await Promise.all(cancelled);

  t.deepEqual(await later, {dps: {1: 'later'}});
  t.deepEqual(requests.map(({payload}) => payload.dps[1]), ['open', 'later']);
});

test.serial('a refresh packet that completes a set() does not answer an open get()', async t => {
  const {device} = await setup(t, ({commandByte, sequenceN}, reply) => {
    if (commandByte === CommandType.DP_QUERY) {
      reply(CommandType.DP_REFRESH, sequenceN, {dps: {1: 'set'}});
      reply(CommandType.DP_QUERY, sequenceN, {dps: {1: 'read'}});
    }
  });

  const [update, value] = await Promise.all([device.set({set: 'set'}), device.get()]);
  t.deepEqual([update.dps[1], value], ['set', 'read']);
});

for (const [name, request] of [
  ['set()', device => device.set({set: true})],
  ['get()', device => device.get()],
  ['refresh()', device => device.refresh()]
]) {
  test.serial(`a cancelled ${name} is not sent on the next connection`, async t => {
    const {device, requests} = await setup(t, () => {});
    const cancelled = t.throwsAsync(request(device), {code: 'ERR_CONNECTION_CLOSED'});
    device.disconnect();
    await device.connect();
    await cancelled;
    await delay(50);

    t.deepEqual(requests, []);
  });
}

test.serial('a waiting get() is not sent on the next connection', async t => {
  const {device, requests} = await setup(t, () => {});
  const cancelled = [1, 2].map(() => t.throwsAsync(device.get(), {code: 'ERR_CONNECTION_CLOSED'}));
  await delay(50);
  device.disconnect();
  await device.connect();
  await Promise.all(cancelled);
  await delay(50);

  t.is(requests.length, 1);
});
