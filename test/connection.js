import net from 'net';
import crypto from 'crypto';
import test from 'ava';
import delay from 'delay';

const TuyAPI = require('..');
const {MessageParser, CommandType} = require('../lib/message-parser');

const key = '0123456789abcdef';

// A minimal wire-protocol peer: complete the real session-key exchange without
// relying on TuyAPI's connection state or calling its private packet handlers.
function handshakeResponse(request, version, valid = true) {
  let localNonce;
  if (version === '3.4') {
    const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
    localNonce = Buffer.concat([decipher.update(request.slice(16, -36)), decipher.final()]);
  } else {
    const decipher = crypto.createDecipheriv('aes-128-gcm', key, request.slice(18, 30));
    decipher.setAAD(request.slice(4, 18));
    decipher.setAuthTag(request.slice(-20, -4));
    localNonce = Buffer.concat([decipher.update(request.slice(30, -20)), decipher.final()]);
  }

  const hmac = crypto.createHmac('sha256', key).update(localNonce).digest();
  if (!valid) {
    hmac[0] ^= 0xFF;
  }

  const payload = Buffer.concat([Buffer.alloc(16, 0x42), hmac]);
  if (version === '3.4') {
    const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
    const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
    const header = Buffer.alloc(20);
    header.writeUInt32BE(0x55AA, 0);
    header.writeUInt32BE(1, 4);
    header.writeUInt32BE(4, 8);
    header.writeUInt32BE(encrypted.length + 40, 12);
    const body = Buffer.concat([header, encrypted]);
    return Buffer.concat([body, crypto.createHmac('sha256', key).update(body).digest(), Buffer.from('0000aa55', 'hex')]);
  }

  const header = Buffer.alloc(18);
  header.writeUInt32BE(0x6699, 0);
  header.writeUInt32BE(1, 6);
  header.writeUInt32BE(4, 10);
  header.writeUInt32BE(payload.length + 32, 14);
  const iv = Buffer.alloc(12, 0x24);
  const cipher = crypto.createCipheriv('aes-128-gcm', key, iv);
  cipher.setAAD(header.slice(4));
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([Buffer.alloc(4), payload])), cipher.final()]);
  return Buffer.concat([header, iv, encrypted, cipher.getAuthTag(), Buffer.from('00009966', 'hex')]);
}

async function setup(t, version, firstConnection) {
  const sockets = new Set();
  let attempts = 0;
  let received;
  const firstRequest = new Promise(resolve => {
    received = resolve;
  });
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    const attempt = ++attempts;
    socket.once('data', request => {
      if (attempt === 1) {
        received();
        firstConnection(socket, request);
      } else {
        socket.write(handshakeResponse(request, version));
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const device = new TuyAPI({id: 'test-device', key, ip: '127.0.0.1', port: server.address().port, version, issueGetOnConnect: false});
  const errors = [];
  device.on('error', error => errors.push(error));
  t.context = {device, server, sockets};
  return {device, errors, firstRequest, attempts: () => attempts};
}

// Bound failures even against the unpatched implementation, whose connect()
// never settles in the cases covered below.
async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Test deadline: connect() is still pending')), 1500);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

test.afterEach.always(async t => {
  const {device, server, sockets} = t.context;
  device.disconnect();
  if (device.client) {
    device.client.destroy();
  }

  for (const socket of sockets) {
    socket.destroy();
  }

  await new Promise(resolve => server.close(resolve));
});

for (const version of ['3.4', '3.5']) {
  test.serial(`${version}: close during handshake rejects and permits reconnection`, async t => {
    const {device, errors, attempts} = await setup(t, version, socket => socket.end());
    const connecting = device.connect();
    t.is(device.connect(), connecting);
    await t.throwsAsync(bounded(connecting), {message: 'Connection closed before it was established'});
    t.false(device.isConnected());
    t.true(device.client.destroyed);
    t.is(device.connectPromise, undefined);
    t.deepEqual(errors.map(({message}) => message), ['Connection closed before it was established']);
    t.true(await bounded(device.connect()));
    t.true(device.isConnected());
    t.is(attempts(), 2);
  });

  test.serial(`${version}: silent handshake times out and a successful retry stays connected`, async t => {
    const {device, errors} = await setup(t, version, () => {});
    device._connectTimeout = 0.15;
    await t.throwsAsync(bounded(device.connect()), {message: 'connection timed out'});
    t.true(device.client.destroyed);
    t.is(errors.length, 1);
    t.true(await bounded(device.connect()));
    await delay(250);
    t.true(device.isConnected());
    t.is(errors.length, 1);
  });

  test.serial(`${version}: incoming traffic cannot postpone the handshake deadline`, async t => {
    const {device, errors} = await setup(t, version, socket => {
      const timer = setInterval(() => socket.write(Buffer.alloc(1)), 20);
      socket.once('close', () => clearInterval(timer));
    });
    device._connectTimeout = 0.15;
    await t.throwsAsync(bounded(device.connect()), {message: 'connection timed out'});
    t.true(errors.length > 1);
    t.is(errors[errors.length - 1].message, 'connection timed out');
    t.true(await bounded(device.connect()));
    t.true(device.isConnected());
  });

  test.serial(`${version}: cancelling a handshake permits an immediate retry`, async t => {
    const {device, firstRequest} = await setup(t, version, () => {});
    const rejection = t.throwsAsync(bounded(device.connect()), {message: 'Connection closed before it was established'});
    await firstRequest;
    device.disconnect();
    const retry = device.connect();
    await rejection;
    t.true(await bounded(retry));
    await delay(20);
    t.true(device.isConnected());
  });

  test.serial(`${version}: socket errors reject and release the pending attempt`, async t => {
    const {device, errors, firstRequest} = await setup(t, version, () => {});
    const error = new Error('Socket failed during handshake');
    const rejection = t.throwsAsync(bounded(device.connect()));
    await firstRequest;
    device.client.destroy(error);
    t.is(await rejection, error);
    t.is(errors.length, 1);
    t.true(await bounded(device.connect()));
    t.true(device.isConnected());
  });

  test.serial(`${version}: authentication failure releases the socket before retrying`, async t => {
    const {device, errors} = await setup(t, version, (socket, request) => socket.write(handshakeResponse(request, version, false)));
    await t.throwsAsync(bounded(device.connect()), {message: /HMAC mismatch/});
    t.true(device.client.destroyed);
    t.is(errors.length, 1);
    t.true(await bounded(device.connect()));
    t.true(device.isConnected());
  });

  test.serial(`${version}: an error listener can retry before the old socket closes`, async t => {
    const {device} = await setup(t, version, () => {});
    device._connectTimeout = 0.15;
    let retry;
    device.once('error', () => {
      retry = device.connect();
    });
    await t.throwsAsync(bounded(device.connect()), {message: 'connection timed out'});
    t.truthy(retry);
    t.true(await bounded(retry));
    await delay(250);
    t.true(device.isConnected());
  });

  test.serial(`${version}: a disconnected listener can immediately establish a new session`, async t => {
    const {device, attempts} = await setup(t, version, (socket, request) => socket.write(handshakeResponse(request, version)));
    t.true(await bounded(device.connect()));
    let retry;
    device.once('disconnected', () => {
      retry = device.connect();
    });
    device.disconnect();
    t.true(await bounded(retry));
    await delay(20);
    t.true(device.isConnected());
    t.is(attempts(), 2);
  });

  test.serial(`${version}: handshake preparation errors reject immediately`, async t => {
    const {device, errors} = await setup(t, version, () => {});
    const error = new Error('Cannot prepare handshake');
    device.device.parser.cipher.random = () => {
      throw error;
    };

    t.is(await t.throwsAsync(bounded(device.connect())), error);
    t.true(device.client.destroyed);
    t.deepEqual(errors, [error]);
  });
}

for (const version of ['3.4', '3.5']) {
  test.serial(`${version}: disconnecting in a connected listener does not reconnect`, async t => {
    const {device, attempts} = await setup(t, version, (socket, request) => socket.write(handshakeResponse(request, version)));
    device.globalOptions.issueGetOnConnect = true;
    device.on('connected', () => device.disconnect());
    t.true(await bounded(device.connect()));
    await delay(100);
    t.false(device.isConnected());
    t.is(attempts(), 1);
  });

  test.serial(`${version}: a retry from a connected listener resolves only once it is connected`, async t => {
    const {device, attempts} = await setup(t, version, (socket, request) => socket.write(handshakeResponse(request, version)));
    let retry;
    device.once('connected', () => {
      device.disconnect();
      retry = device.connect().then(() => device.isConnected());
    });
    t.true(await bounded(device.connect()));
    t.true(await bounded(retry));
    t.is(attempts(), 2);
  });

  test.serial(`${version}: cancelling a handshake also cancels the request waiting for it`, async t => {
    const {device, firstRequest, attempts} = await setup(t, version, () => {});
    const rejection = t.throwsAsync(bounded(device.get()), {code: 'ERR_CONNECTION_CLOSED'});
    await firstRequest;
    device.disconnect();
    await rejection;
    // The first retry would reconnect after about one second
    await delay(1300);
    t.false(device.isConnected());
    t.is(attempts(), 1);
  });

  test.serial(`${version}: a request is retried when the peer closes during the handshake`, async t => {
    const {device, attempts} = await setup(t, version, socket => socket.end());
    device.get().catch(() => {});
    // The first retry follows after about one second
    await delay(1500);
    t.true(device.isConnected());
    t.is(attempts(), 2);
  });

  test.serial(`${version}: a missed pong does not disable the ping timeout of the next connection`, async t => {
    const {device} = await setup(t, version, (socket, request) => socket.write(handshakeResponse(request, version)));
    device._responseTimeout = 0.1;
    await device.connect();
    // A ping in the same millisecond as the device creation does not count as missed
    await delay(10);
    await device._sendPing();
    await delay(200);
    t.false(device.isConnected());
    await device.connect();
    await device._sendPing();
    await delay(200);
    t.false(device.isConnected());
  });

  test.serial(`${version}: packets of a failed attempt do not affect a retry from an error listener`, async t => {
    const {device, errors} = await setup(t, version, (socket, request) => {
      const invalid = handshakeResponse(request, version, false);
      socket.write(Buffer.concat([invalid, invalid]));
    });
    let retry;
    device.once('error', () => {
      retry = device.connect();
    });
    await t.throwsAsync(bounded(device.connect()), {message: /HMAC mismatch/});
    t.true(await bounded(retry));
    t.is(errors.length, 1);
  });
}

test.serial('3.4: requests issued before connecting use the session key and their own sequence numbers', async t => {
  const sequenceNumbers = [];
  const {device} = await setup(t, '3.4', (socket, request) => {
    const peer = new MessageParser({key, version: '3.4'});
    const reply = (commandByte, sequenceN, data) => socket.write(peer.encode({data, commandByte, sequenceN}));
    const handle = ({commandByte, sequenceN, payload}) => {
      sequenceNumbers.push(sequenceN);
      if (commandByte === CommandType.CONTROL_NEW) {
        reply(CommandType.STATUS, 1000, {dps: payload.dps});
      } else {
        reply(commandByte, sequenceN, {dps: {1: 'read'}});
      }
    };

    let negotiated = false;
    socket.on('data', data => {
      if (!negotiated) {
        negotiated = true;
        data = peer.parsePacket(data).leftover;
        peer.cipher.setSessionKey(device.sessionKey);
      }

      if (data) {
        peer.parse(data).forEach(handle);
      }
    });
    socket.write(handshakeResponse(request, '3.4'));
  });

  const results = await bounded(Promise.all([device.set({set: 'first'}), device.set({set: 'second'}), device.get()]));
  t.deepEqual([results[0].dps[1], results[1].dps[1], results[2]], ['first', 'second', 'read']);
  t.is(new Set(sequenceNumbers).size, 3);
});

for (const [name, change] of [
  ['an invalid authentication tag', response => {
    response[response.length - 5] ^= 0xFF;
    return response;
  }],
  ['a payload that is too short', () => new MessageParser({key, version: '3.5'}).encode({data: Buffer.alloc(20), commandByte: CommandType.SESS_KEY_NEG_RES, sequenceN: 1})]
]) {
  test.serial(`3.5: a handshake response with ${name} rejects and permits reconnection`, async t => {
    const {device, errors} = await setup(t, '3.5', (socket, request) => {
      const response = change(handshakeResponse(request, '3.5'));
      socket.write(response);
    });
    await t.throwsAsync(bounded(device.connect()), {message: /Invalid response to the session key negotiation/});
    t.is(errors.length, 1);
    t.true(await bounded(device.connect()));
    t.true(device.isConnected());
  });
}

for (const [name, firstConnection, expectedErrors] of [
  ['cancelling', () => {}, []],
  ['a peer closing', socket => socket.end(), ['Connection closed before it was established']]
]) {
  test.serial(`${name} during a handshake nobody awaits raises no unhandled rejection`, async t => {
    const {device, errors, firstRequest} = await setup(t, '3.5', firstConnection);
    const unhandled = [];
    const listener = error => unhandled.push(error);
    process.on('unhandledRejection', listener);
    try {
      device.connect();
      await firstRequest;
      if (expectedErrors.length === 0) {
        device.disconnect();
      }

      await delay(50);
    } finally {
      process.removeListener('unhandledRejection', listener);
    }

    t.deepEqual(unhandled, []);
    t.deepEqual(errors.map(({message}) => message), expectedErrors);
  });
}

test.serial('invalid socket options reject without retaining a pending attempt', async t => {
  const {device, errors} = await setup(t, '3.5', () => {});
  device.device.port = -1;
  const error = await t.throwsAsync(device.connect(), {instanceOf: RangeError});
  t.deepEqual(errors, [error]);
  t.is(device.connectPromise, undefined);
  t.true(device.client.destroyed);
  t.is(device._connectTimeoutTimer, null);
});
