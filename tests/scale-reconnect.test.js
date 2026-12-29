'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const read = file => readFileSync(join(__dirname, '..', file), 'utf8');
const modules = 'frontend/static/script/js/modules/js/';

// Drive the real manager, bridge and sales handler with a synthetic serial
// port. Run the retry callback directly so no test races the reconnect timer.
function checkout(t) {
    const usb = new EventEmitter();
    const alerts = [], logs = [], changes = [], portErrors = [], readings = [];
    const log = { log: (...args) => logs.push(args.join(' ')), warn() {}, error() {} };
    const win = {
        isDestroyed: () => false,
        webContents: { send(channel, data) {
            if (channel === 'usb-data') { readings.push(data); usb.emit('reading', data); }
            if (channel === 'port-error') portErrors.push(data);
        } },
    };
    class Port extends EventEmitter {
        constructor({ path }) { super(); this.path = path; }
        open(done) { this.isOpen = true; done(); }
        close(done) { this.isOpen = false; this.emit('close'); done?.(); }
        frame(text) { this.emit('data', Buffer.from(text + '\r')); }
    }
    const mod = { exports: {} };
    vm.runInNewContext(read('src/hardware-manager.js'), {
        module: mod, exports: mod.exports, Buffer, console: log, setInterval, clearInterval,
        setTimeout: (run, delay) => ({ run, delay }), clearTimeout() {},
        require(id) {
            if (id === 'serialport') return { SerialPort: Port };
            if (id === 'electron') return { BrowserWindow: { getAllWindows: () => [win] } };
            if (['./scale-parser', './scale-options', './scale-tcp-port'].includes(id)) return require('../src/' + id.slice(2));
            return id.startsWith('.') ? {} : require(id);
        },
    });
    const manager = new mod.exports.HardwareManager();
    manager.setMainWindow(win);
    t.after(() => manager.disconnectPort());

    const input = { value: '1', isConnected: true };
    const window = { electronAPI: { hardware: {
        onUsbData(fn) { usb.on('reading', fn); return () => usb.off('reading', fn); },
        broadcastWeight() { manager.broadcastLastWeight(); },
    } } };
    const PosnicPro = {
        local: { get: () => '{"hardware_weight_machine_enable":true}' },
        alert: kind => alerts.push(kind),
        sales: { quantity: { textOnChange: id => changes.push(id) } },
    };
    // Only the selected quantity input and its row are present.
    const context = {
        window, PosnicPro, document: { activeElement: input }, console: log, setTimeout, clearTimeout,
        $(element) {
            if (element !== input) return { text: () => 'false' };
            return {
                is: () => true,
                closest: () => ({ length: 1, attr: () => 'touch_row_7' }),
                val: value => { input.value = value; },
            };
        },
    };
    vm.runInNewContext(read(modules + 'weight-bridge.js'), context);
    const sales = read(modules + 'sales.js');
    const start = sales.indexOf('PosnicPro.sales.readWeightFromMachine = async function');
    assert.ok(start >= 0);
    vm.runInNewContext(sales.slice(start, sales.indexOf('\n};', start) + 3), context);
    return { manager, input, alerts, changes, logs, portErrors, readings, usb, weigh: PosnicPro.sales.readWeightFromMachine };
}

test('a closed scale cannot publish another reading or schedule duplicate reconnects', async t => {
    const { manager, readings, logs, portErrors } = checkout(t);
    assert.equal((await manager.connectPort('COM7')).success, true);
    const port = manager.currentPort;
    port.frame('ST,NT 500g');
    assert.equal(readings.at(-1).weight, 0.5);
    port.close();
    const retry = manager.reconnectTimer;
    assert.equal(retry.delay, 1000);
    assert.equal(readings.at(-1).isValid, false);
    const count = readings.length;
    port.frame('ST,NT 999g');
    port.emit('close');
    assert.equal(readings.length, count);
    assert.equal(manager.reconnectTimer, retry);
    await retry.run();
    assert.equal(manager.isConnected(), true);
    assert.equal(manager.lastWeight, null);
    assert.equal(manager.reconnectTimer, null);
    assert.equal(logs.filter(line => line.includes('reconnected to COM7')).length, 1);
    assert.deepEqual(portErrors, ['']);
});

test('manual entry during a pending read survives reconnect until the next explicit weigh', async t => {
    const { manager, weigh, input, alerts, changes, usb } = checkout(t);
    await manager.connectPort('COM7');
    manager.currentPort.frame('ST,NT 500g');
    await weigh();
    assert.equal(input.value, '0.500');
    manager.currentPort.close();
    const pending = weigh();
    assert.equal(usb.listenerCount('reading'), 1);
    input.value = '0.750';
    await manager.reconnectTimer.run();
    manager.currentPort.frame('US,NT 340g');
    assert.equal(usb.listenerCount('reading'), 1);
    manager.currentPort.frame('ST,NT 330g');
    await pending;
    assert.equal(usb.listenerCount('reading'), 0);
    assert.equal(input.value, '0.750');
    assert.deepEqual(changes, ['7']);
    assert.deepEqual(alerts, ['success']);
    await weigh();
    assert.equal(input.value, '0.330');
    assert.deepEqual(changes, ['7', '7']);
    assert.deepEqual(alerts, ['success', 'success']);
});
