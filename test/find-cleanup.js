import test from 'ava';
import delay from 'delay';

const dgram = require('dgram');

const TuyAPI = require('..');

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

  return {created, originalCreateSocket, restore: () => {
    dgram.createSocket = originalCreateSocket;
  }};
}

test.serial('find() closes its UDP listeners when it rejects', async t => {
  const spy = spyOnSockets();

  try {
    const device = new TuyAPI({id: '22325186db4a2217dc8e',
                               key: '4226aa407d5c1e2b'});

    const finding = device.find({timeout: 5});

    // Wait for the listeners to be bound, then send a
    // packet that can't be parsed, which makes find() reject
    await delay(200);
    const sender = spy.originalCreateSocket('udp4');
    await new Promise(resolve => {
      sender.send(Buffer.from('not a tuya packet'), 6666, '127.0.0.1', () => {
        sender.close();
        resolve();
      });
    });

    await t.throwsAsync(finding);

    t.is(spy.created.length, 2);
    t.true(spy.created.every(socket => socket.closeCalls === 1));
  } finally {
    spy.restore();
  }

  await delay(100);
});

test.serial('find() still closes its UDP listeners on timeout', async t => {
  const spy = spyOnSockets();

  try {
    const device = new TuyAPI({id: '22325186db4a2217dc8e',
                               key: '4226aa407d5c1e2b'});

    await t.throwsAsync(() => device.find({timeout: 0.5}), {message: /timed out/});

    t.is(spy.created.length, 2);
    t.true(spy.created.every(socket => socket.closeCalls === 1));
  } finally {
    spy.restore();
  }

  await delay(100);
});
