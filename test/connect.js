import test from 'ava';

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
