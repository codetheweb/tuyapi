import test from 'ava';
import TuyaStub from '@tuyapi/stub';

const TuyAPI = require('..');

test.serial('connect() rejects without IP instead of connecting to localhost', async t => {
  const device = new TuyAPI({id: '22325186db4a2217dc8e',
                             key: '4226aa407d5c1e2b'});

  await t.throwsAsync(() => device.connect(), {message: /No IP address known/});

  // No socket was created
  t.is(device.client, undefined);
  t.false(device.isConnected());
});

test.serial('get() without IP fails fast instead of retrying', async t => {
  const device = new TuyAPI({id: '22325186db4a2217dc8e',
                             key: '4226aa407d5c1e2b'});

  const start = Date.now();
  await t.throwsAsync(() => device.get(), {message: /No IP address known/});

  // Retrying would take ~31 seconds (5 retries with exponential backoff)
  t.true(Date.now() - start < 1000);
});

test.serial('set() works after an earlier set() failed without IP', async t => {
  const id = '22325186db4a2217dc8e';
  const key = '4226aa407d5c1e2b';
  const stub = new TuyaStub({id, key, state: {1: false}});
  stub.startServer();

  const device = new TuyAPI({id, key, issueGetOnConnect: false});

  try {
    await t.throwsAsync(() => device.set({set: true}), {message: /No IP address known/});

    device.device.ip = 'localhost';
    await device.set({set: true});

    t.true(stub.getProperty('1'));
  } finally {
    device.disconnect();
    stub.shutdown();
  }
});

test.serial('a late send failure of a timed out set() does not affect the next set()', async t => {
  const device = new TuyAPI({id: '22325186db4a2217dc8e',
                             key: '4226aa407d5c1e2b',
                             ip: 'localhost'});
  const failSend = [];
  device._send = () => new Promise((resolve, reject) => failSend.push(reject));
  device.on('error', () => {
    throw new Error('Listener failed');
  });

  device._responseTimeout = 0.01;
  await t.throwsAsync(device.set({set: true}), {message: 'Listener failed'});

  device._responseTimeout = 2;
  const next = device.set({set: false});
  await new Promise(resolve => setImmediate(resolve));
  failSend[0](new Error('Send failed'));
  await new Promise(resolve => setImmediate(resolve));

  t.is(typeof device._setResolver, 'function');
  device._setResolver('done');
  t.is(await next, 'done');
});

test.serial('set() without IP rejects even if no response is expected', async t => {
  const device = new TuyAPI({id: '22325186db4a2217dc8e',
                             key: '4226aa407d5c1e2b'});

  await t.throwsAsync(() => device.set({set: true, shouldWaitForResponse: false}), {message: /No IP address known/});
});

test.serial('a set() that could not be sent does not block the next one', async t => {
  const device = new TuyAPI({id: '22325186db4a2217dc8e',
                             key: '4226aa407d5c1e2b',
                             ip: 'localhost'});
  device._send = () => Promise.reject(new Error('Send failed'));

  await t.throwsAsync(() => device.set({set: true}), {message: 'Send failed'});
  await t.throwsAsync(() => device.set({set: true}), {message: 'Send failed'});
});
