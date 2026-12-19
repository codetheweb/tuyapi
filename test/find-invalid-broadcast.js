import test from 'ava';
import delay from 'delay';

const dgram = require('dgram');

const TuyAPI = require('..');
const {MessageParser, CommandType} = require('../lib/message-parser');

const DEVICE_ID = '22325186db4a2217dc8e';

// Sends a 3.1 UDP broadcast with the given payload to the
// port find() listens on, until stop() is called
function broadcast(data) {
  const parser = new MessageParser({key: '4226aa407d5c1e2b', version: 3.1});
  const message = parser.encode({data, commandByte: CommandType.DP_QUERY});
  const sender = dgram.createSocket('udp4');

  const send = () => sender.send(message, 6666, '127.0.0.1');
  send();
  const interval = setInterval(send, 100);

  return () => {
    clearInterval(interval);
    sender.close();
  };
}

test.serial('find() ignores a broadcast without an IP', async t => {
  const device = new TuyAPI({id: DEVICE_ID, key: '4226aa407d5c1e2b'});
  const stop = broadcast({gwId: 'aaaaaaaaaaaaaaaaaaaa'});

  try {
    await t.throwsAsync(() => device.find({timeout: 1}), {message: /timed out/});
  } finally {
    stop();
  }

  t.is(device.device.id, DEVICE_ID);
  t.is(device.device.ip, undefined);

  await delay(100);
});

test.serial('find() ignores a broadcast with an empty payload', async t => {
  const device = new TuyAPI({id: DEVICE_ID, key: '4226aa407d5c1e2b'});
  const stop = broadcast('null');

  try {
    await t.throwsAsync(() => device.find({timeout: 1}), {message: /timed out/});
  } finally {
    stop();
  }

  t.is(device.device.id, DEVICE_ID);

  await delay(100);
});
