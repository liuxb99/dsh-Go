import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DIRECTWORK_NODE_KEYS,
  createNodeIdentity,
  describeNodeIdentity,
  loadNodeIdentity,
  serializeNodeIdentity,
  validateNodeIdentity,
} from '../../../lib/android/identity.js';

const readFrom = (files) => (path) => {
  if (Object.hasOwn(files, path)) return files[path];
  const error = new Error(`ENOENT: ${path}`);
  error.code = 'ENOENT';
  throw error;
};

test('validateNodeIdentity rejects a node key outside the DirectWork whitelist', () => {
  assert.deepEqual(DIRECTWORK_NODE_KEYS, ['ODA', 'O87', 'UL7', 'MAC', 'DEBIAN']);
  assert.throws(() => validateNodeIdentity({ name: 's24', node: 'S24', deviceId: 'device-1' }), /whitelist/);
  assert.throws(() => validateNodeIdentity({ name: '', node: 'O87', deviceId: 'device-1' }), /name/);
  assert.throws(() => validateNodeIdentity({ name: 's24', node: 'O87', deviceId: 'abc' }), /deviceId/);
  assert.deepEqual(validateNodeIdentity({ name: 's24', node: 'o87', deviceId: 'device-1f3c' }), {
    name: 's24',
    node: 'O87',
    deviceId: 'device-1f3c',
  });
});

test('loadNodeIdentity returns null when nothing is configured', () => {
  assert.equal(loadNodeIdentity({ home: '/home/x', readFile: readFrom({}) }), null);
});

test('loadNodeIdentity reads $DSH_HOME/dsh-go/node.json', () => {
  const path = '/home/x/dsh-go/node.json';
  const files = { [path]: JSON.stringify({ name: 's24', node: 'O87', deviceId: 'device-1f3c' }) };
  assert.deepEqual(loadNodeIdentity({ home: '/home/x', readFile: readFrom(files) }), {
    name: 's24',
    node: 'O87',
    deviceId: 'device-1f3c',
    source: path,
  });
});

test('environment overrides win over the file', () => {
  const path = '/home/x/dsh-go/node.json';
  const files = { [path]: JSON.stringify({ name: 's24', node: 'O87', deviceId: 'device-1f3c' }) };
  const env = { DSH_NODE_NAME: 's24u', DSH_DIRECTWORK_NODE_KEY: 'ODA' };
  assert.deepEqual(loadNodeIdentity({ home: '/home/x', env, readFile: readFrom(files) }), {
    name: 's24u',
    node: 'ODA',
    deviceId: 'device-1f3c',
    source: path,
  });
});

test('invalid JSON is an error, not a silent default', () => {
  const path = '/home/x/dsh-go/node.json';
  assert.throws(
    () => loadNodeIdentity({ home: '/home/x', readFile: readFrom({ [path]: '{oops' }) }),
    /not valid JSON/,
  );
});

test('createNodeIdentity is deterministic with a fake random and round-trips', () => {
  const values = [0, 0.0625, 0.125, 0.1875, 0.25, 0.3125, 0.375, 0.4375];
  let i = 0;
  const identity = createNodeIdentity({ name: 's24', node: 'O87', random: () => values[i++] });
  assert.deepEqual(identity, { name: 's24', node: 'O87', deviceId: 'device-01234567' });
  assert.equal(
    serializeNodeIdentity(identity),
    '{\n  "name": "s24",\n  "node": "O87",\n  "deviceId": "device-01234567"\n}\n',
  );
  assert.equal(describeNodeIdentity(identity), 's24 (DirectWork node O87, device-01234567)');
});
