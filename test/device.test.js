'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-device-root-'));
process.env.TOKEN_TRACKER_DIR = root;

const { test } = require('node:test');
const assert = require('node:assert/strict');
const device = require('../src/device');

test('device.json is created once (0600) and the deviceId is stable', () => {
    assert.ok(!fs.existsSync(device.DEVICE_FILE));
    const a = device.loadDevice();
    assert.match(a.deviceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(a.createdAt);
    const b = device.loadDevice();
    assert.deepEqual(b, a);
    assert.equal(JSON.parse(fs.readFileSync(device.DEVICE_FILE, 'utf8')).deviceId, a.deviceId);
    if (process.platform !== 'win32') assert.equal(fs.statSync(device.DEVICE_FILE).mode & 0o777, 0o600);
});

test('deviceInfo carries hostname/os/osUser/client within limits', () => {
    const info = device.deviceInfo();
    assert.equal(info.deviceId, device.loadDevice().deviceId);
    assert.ok(info.hostname.length > 0 && info.hostname.length <= 64);
    assert.equal(info.os, process.platform);
    assert.ok(info.osUser.length > 0 && info.osUser.length <= 64);
    assert.match(info.client, /^token-tracker@\d+\.\d+\.\d+/);
});

test('a corrupt device.json is replaced with a fresh valid id', () => {
    fs.writeFileSync(device.DEVICE_FILE, '{not json');
    const d = device.loadDevice();
    assert.match(d.deviceId, /^[0-9a-f-]{36}$/);
    assert.equal(device.loadDevice().deviceId, d.deviceId);
});
